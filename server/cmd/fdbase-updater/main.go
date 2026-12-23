// Command fdbase-updater is a minimal (<1.5k LOC, CGO_ENABLED=0) socket-activated privileged
// upgrade daemon for Linux systemd and OEM appliances.
//
// Security boundary:
//   - Listens exclusively on a Unix domain socket (/run/fdbase-updater/updater.sock or systemd FD 3)
//   - Enforces kernel SO_PEERCRED (UID == 10001 fdbased or UID == 0 root)
//   - Independently verifies Ed25519 manifest signatures and SHA-256 checksums before touching disk
//   - Drops privileges to UID/GID 10001 for PG17 pg_dump backup and --migrate-only
//   - Performs atomic rename(2) symlink flips on /opt/fdbase/current with 60s /readyz auto-rollback
//   - Auto-exits after 30s idle (zero resident memory between upgrades)
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"sync"
	"syscall"
	"time"
)

func main() {
	var (
		socketPath    = flag.String("socket", "/run/fdbase-updater/updater.sock", "Unix domain socket path (ignored when systemd socket-activated via LISTEN_FDS)")
		optDir        = flag.String("opt-dir", "/opt/fdbase", "Release installation root containing releases/, current, previous")
		dataDir       = flag.String("data-dir", "/var/lib/fdbase", "FDBase data directory (writes cache/updates/upgrade-events.jsonl)")
		readyzURL     = flag.String("readyz-url", "http://127.0.0.1:8080/api/v1/readyz", "Local fdbased /api/v1/readyz URL for post-upgrade watchdog")
		serviceName   = flag.String("service", "fdbased.service", "systemd unit name to restart")
		avahiFile     = flag.String("avahi-file", "/etc/avahi/services/fdbase.service", "Optional Avahi mDNS service file for TXT version refresh")
		fdbasedUID    = flag.Uint("fdbased-uid", defaultFDBasedUID, "Allowed peer UID and unprivileged execution UID")
		fdbasedGID    = flag.Uint("fdbased-gid", defaultFDBasedGID, "Unprivileged execution GID")
		idleTimeout   = flag.Duration("idle-timeout", defaultIdleTimeout, "Auto-exit after this idle duration (0 disables)")
		healthTimeout = flag.Duration("health-timeout", defaultHealthTimeout, "Watchdog timeout waiting for /api/v1/readyz")
	)
	flag.Parse()

	logger := slog.New(slog.NewJSONHandler(os.Stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	ln, cleanupSock, err := acquireUnixListener(*socketPath)
	if err != nil {
		logger.Error("failed to acquire unix listener", "error", err)
		os.Exit(1)
	}
	defer cleanupSock()

	if err := runDaemon(ctx, ln, EngineConfig{
		OptDir:        *optDir,
		DataDir:       *dataDir,
		ReadyzURL:     *readyzURL,
		ServiceName:   *serviceName,
		AvahiFile:     *avahiFile,
		FDBasedUID:    uint32(*fdbasedUID),
		FDBasedGID:    uint32(*fdbasedGID),
		HealthTimeout: *healthTimeout,
	}, *idleTimeout, logger); err != nil {
		logger.Error("fdbase-updater exited with error", "error", err)
		os.Exit(1)
	}
}

// acquireUnixListener adopts systemd socket activation FD 3 when LISTEN_PID/LISTEN_FDS are set,
// otherwise creates a fresh Unix domain socket at socketPath (0660).
func acquireUnixListener(socketPath string) (net.Listener, func(), error) {
	if pidStr := os.Getenv("LISTEN_PID"); pidStr != "" {
		if pid, err := strconv.Atoi(pidStr); err == nil && pid == os.Getpid() {
			if fds, err := strconv.Atoi(os.Getenv("LISTEN_FDS")); err == nil && fds >= 1 {
				f := os.NewFile(3, "systemd-socket")
				if f != nil {
					ln, lErr := net.FileListener(f)
					_ = f.Close()
					if lErr == nil {
						return ln, func() { _ = ln.Close() }, nil
					}
				}
			}
		}
	}

	if err := os.MkdirAll(filepath.Dir(socketPath), 0o755); err != nil {
		return nil, func() {}, err
	}
	_ = os.Remove(socketPath)
	ln, err := net.Listen("unix", socketPath)
	if err != nil {
		return nil, func() {}, err
	}
	_ = os.Chmod(socketPath, 0o660)
	return ln, func() {
		_ = ln.Close()
		_ = os.Remove(socketPath)
	}, nil
}

// peerCredListener wraps a net.Listener and rejects any Unix peer whose UID is neither 0 nor allowedUID.
type peerCredListener struct {
	net.Listener
	allowedUID uint32
	logger     *slog.Logger
}

func (l *peerCredListener) Accept() (net.Conn, error) {
	for {
		conn, err := l.Listener.Accept()
		if err != nil {
			return nil, err
		}
		if err := verifyUnixPeerCred(conn, l.allowedUID); err != nil {
			if l.logger != nil {
				l.logger.Warn("rejected unauthorized unix socket peer", "error", err)
			}
			_ = conn.Close()
			continue
		}
		return conn, nil
	}
}

func runDaemon(ctx context.Context, ln net.Listener, cfg EngineConfig, idleTimeout time.Duration, logger *slog.Logger) error {
	var (
		timerMu   sync.Mutex
		idleTimer *time.Timer
	)
	resetIdle := func() {
		if idleTimeout <= 0 {
			return
		}
		timerMu.Lock()
		if idleTimer != nil {
			idleTimer.Reset(idleTimeout)
		}
		timerMu.Unlock()
	}

	cfg.OnActivity = resetIdle
	engine := NewEngine(cfg)

	srv := &http.Server{
		Handler:           engine.Handler(),
		ReadHeaderTimeout: 5 * time.Second,
	}

	wrappedLn := &peerCredListener{
		Listener:   ln,
		allowedUID: engine.cfg.FDBasedUID,
		logger:     logger,
	}

	errCh := make(chan error, 1)
	go func() {
		if err := srv.Serve(wrappedLn); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
		close(errCh)
	}()

	idleTriggered := make(chan struct{}, 1)
	if idleTimeout > 0 {
		timerMu.Lock()
		idleTimer = time.AfterFunc(idleTimeout, func() {
			if engine.IsBusy() {
				resetIdle()
				return
			}
			select {
			case idleTriggered <- struct{}{}:
			default:
			}
		})
		timerMu.Unlock()
		defer func() {
			timerMu.Lock()
			if idleTimer != nil {
				idleTimer.Stop()
			}
			timerMu.Unlock()
		}()
	}

	select {
	case <-ctx.Done():
	case <-idleTriggered:
		if logger != nil {
			logger.Info("fdbase-updater idle timeout reached; shutting down cleanly", "idle_timeout", idleTimeout.String())
		}
	case err := <-errCh:
		if err != nil {
			return fmt.Errorf("serve unix socket: %w", err)
		}
	}

	shutCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = srv.Shutdown(shutCtx)
	engine.Wait()
	return nil
}
