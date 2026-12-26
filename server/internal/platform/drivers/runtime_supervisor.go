package drivers

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

const (
	supervisorFrameSpawnReq  byte = 1
	supervisorFrameStdin     byte = 2
	supervisorFrameStdinEOF  byte = 3
	supervisorFrameKill      byte = 4
	supervisorFrameTerminate byte = 5
	supervisorFrameSpawnResp byte = 10
	supervisorFrameStdout    byte = 11
	supervisorFrameStderr    byte = 12
	supervisorFrameExit      byte = 13

	maxSupervisorFrameBytes = 4 << 20 // 4 MiB
)

// ErrPeerUIDMismatch indicates a Unix domain socket client's kernel-verified UID
// did not match the supervisor's allowed peer UID.
var ErrPeerUIDMismatch = errors.New("runtime(supervisor): unauthorized peer uid")

type supervisorSpawnResp struct {
	PID   int    `json:"pid,omitempty"`
	Error string `json:"error,omitempty"`
}

type supervisorExitEvent struct {
	ExitCode int    `json:"exit_code"`
	Error    string `json:"error,omitempty"`
}

// SupervisorRuntime implements RuntimeDriver by delegating process spawning over a
// Unix Domain Socket to a dedicated unprivileged UID 10002 supervisor process.
// This achieves full Dual-UID isolation under cap_drop=ALL + no-new-privileges=true
// without requiring setuid/CAP_SETUID inside the UID 10001 fdbased control plane.
type SupervisorRuntime struct {
	socketPath      string
	defaultAgentUID int
	defaultAgentGID int
	currentEUID     func() int               // Optional hook for tests; defaults to os.Geteuid.
	peerUIDFn       func(net.Conn) (int, error) // Optional hook for tests; defaults to getUnixPeerUID.
}

var _ RuntimeDriver = (*SupervisorRuntime)(nil)

// NewSupervisorRuntime creates a RuntimeDriver client targeting a UID 10002 supervisor UDS.
func NewSupervisorRuntime(socketPath string, defaultAgentUID, defaultAgentGID int) *SupervisorRuntime {
	return &SupervisorRuntime{
		socketPath:      strings.TrimSpace(socketPath),
		defaultAgentUID: defaultAgentUID,
		defaultAgentGID: defaultAgentGID,
	}
}

func (r *SupervisorRuntime) Name() string { return DriverSupervisor }

func (r *SupervisorRuntime) Capabilities() RuntimeCapabilities {
	return RuntimeCapabilities{
		DriverName:                 DriverSupervisor,
		SupportsDualUID:            true,
		SupportsProcessGroupKill:   true,
		SupportsOOMScoreAdj:        runtime.GOOS == "linux",
		SupportsContainerIsolation: false,
	}
}

func (r *SupervisorRuntime) Spawn(ctx context.Context, cfg ProcessConfig) (ProcessHandle, error) {
	if strings.TrimSpace(r.socketPath) == "" {
		return nil, fmt.Errorf("%w: supervisor socket path is required", ErrInvalidProcessConfig)
	}
	if cfg.AgentUID == 0 && r.defaultAgentUID > 0 {
		cfg.AgentUID = r.defaultAgentUID
	}
	if cfg.AgentGID == 0 && r.defaultAgentGID > 0 {
		cfg.AgentGID = r.defaultAgentGID
	}
	if cfg.ChildOOMScoreAdj == 0 {
		cfg.ChildOOMScoreAdj = DefaultChildOOMScoreAdj
	}
	getEUID := os.Geteuid
	if r.currentEUID != nil {
		getEUID = r.currentEUID
	}
	callerUID := getEUID()
	// Dual-UID separation requires distinct non-root control-plane and agent UIDs.
	// Validate caller-side non-root + distinct-UID invariants before dialing the remote supervisor.
	if cfg.RequireDualUID {
		if cfg.AgentUID <= 0 || cfg.AgentGID <= 0 {
			return nil, fmt.Errorf("%w: RequireDualUID demands non-root AgentUID>0 and AgentGID>0", ErrDualUIDViolation)
		}
		if callerUID == cfg.AgentUID {
			return nil, fmt.Errorf("%w: control plane EUID %d must differ from AgentUID %d when RequireDualUID is enabled", ErrDualUIDViolation, callerUID, cfg.AgentUID)
		}
	}
	validateCfg := cfg
	validateCfg.RequireDualUID = false
	if err := validateCfg.Validate(); err != nil {
		return nil, err
	}

	dialer := &net.Dialer{Timeout: 5 * time.Second}
	conn, err := dialer.DialContext(ctx, "unix", r.socketPath)
	if err != nil {
		return nil, fmt.Errorf("runtime(supervisor): dial %s: %w", r.socketPath, err)
	}

	// Reverse-authenticate the supervisor socket server's kernel-verified UID via
	// SO_PEERCRED / LOCAL_PEERCRED BEFORE transmitting any ProcessConfig or environment payload.
	peerUIDLookup := getUnixPeerUID
	if r.peerUIDFn != nil {
		peerUIDLookup = r.peerUIDFn
	}
	serverUID, credErr := peerUIDLookup(conn)
	if credErr != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("%w: inspect supervisor socket server uid: %v", ErrPeerUIDMismatch, credErr)
	}
	if cfg.RequireDualUID {
		if serverUID != cfg.AgentUID {
			_ = conn.Close()
			return nil, fmt.Errorf("%w: supervisor server uid %d != expected AgentUID %d", ErrPeerUIDMismatch, serverUID, cfg.AgentUID)
		}
	} else if serverUID != callerUID && (cfg.AgentUID <= 0 || serverUID != cfg.AgentUID) {
		_ = conn.Close()
		return nil, fmt.Errorf("%w: supervisor server uid %d matches neither caller uid %d nor AgentUID %d", ErrPeerUIDMismatch, serverUID, callerUID, cfg.AgentUID)
	}

	reqRaw, err := json.Marshal(cfg)
	if err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("runtime(supervisor): marshal spawn request: %w", err)
	}
	if err := writeSupervisorFrame(conn, supervisorFrameSpawnReq, reqRaw); err != nil {
		// If the supervisor rejected the connection (e.g. peer UID mismatch) and closed
		// the socket before our request write finished, surface its buffered error frame.
		_ = conn.SetReadDeadline(time.Now().Add(200 * time.Millisecond))
		if ft, p, rerr := readSupervisorFrame(conn); rerr == nil && ft == supervisorFrameSpawnResp {
			var resp supervisorSpawnResp
			if json.Unmarshal(p, &resp) == nil && resp.Error != "" {
				_ = conn.Close()
				return nil, fmt.Errorf("runtime(supervisor): %s", resp.Error)
			}
		}
		_ = conn.Close()
		return nil, fmt.Errorf("runtime(supervisor): send spawn request: %w", err)
	}

	frameType, payload, err := readSupervisorFrame(conn)
	if err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("runtime(supervisor): read spawn response: %w", err)
	}
	if frameType != supervisorFrameSpawnResp {
		_ = conn.Close()
		return nil, fmt.Errorf("runtime(supervisor): unexpected response frame %d", frameType)
	}
	var resp supervisorSpawnResp
	if err := json.Unmarshal(payload, &resp); err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("runtime(supervisor): decode spawn response: %w", err)
	}
	if resp.Error != "" {
		_ = conn.Close()
		return nil, fmt.Errorf("runtime(supervisor): %s", resp.Error)
	}

	stdoutR, stdoutW := io.Pipe()
	stderrR, stderrW := io.Pipe()

	h := &supervisorProcessHandle{
		pid:     resp.PID,
		conn:    conn,
		stdoutR: stdoutR,
		stderrR: stderrR,
		doneCh:  make(chan struct{}),
	}
	h.stdinW = &supervisorStdinWriter{handle: h}

	go h.readLoop(stdoutW, stderrW)
	go func() {
		select {
		case <-ctx.Done():
			_ = h.KillTree()
		case <-h.doneCh:
		}
	}()

	return h, nil
}

type supervisorProcessHandle struct {
	pid     int
	conn    net.Conn
	writeMu sync.Mutex

	stdinW  io.WriteCloser
	stdoutR io.ReadCloser
	stderrR io.ReadCloser

	doneCh   chan struct{}
	doneOnce sync.Once
	waitErr  error
}

func (h *supervisorProcessHandle) PID() int              { return h.pid }
func (h *supervisorProcessHandle) Stdin() io.WriteCloser { return h.stdinW }
func (h *supervisorProcessHandle) Stdout() io.ReadCloser { return h.stdoutR }
func (h *supervisorProcessHandle) Stderr() io.ReadCloser { return h.stderrR }

func (h *supervisorProcessHandle) writeFrame(frameType byte, payload []byte) error {
	h.writeMu.Lock()
	defer h.writeMu.Unlock()
	return writeSupervisorFrame(h.conn, frameType, payload)
}

func (h *supervisorProcessHandle) TerminateTree() error {
	return h.writeFrame(supervisorFrameTerminate, nil)
}

func (h *supervisorProcessHandle) KillTree() error {
	_ = h.writeFrame(supervisorFrameKill, nil)
	return nil
}

func (h *supervisorProcessHandle) Wait() error {
	<-h.doneCh
	return h.waitErr
}

func (h *supervisorProcessHandle) finish(err error) {
	h.doneOnce.Do(func() {
		h.waitErr = err
		close(h.doneCh)
		_ = h.conn.Close()
	})
}

func (h *supervisorProcessHandle) readLoop(stdoutW, stderrW *io.PipeWriter) {
	defer func() {
		_ = stdoutW.Close()
		_ = stderrW.Close()
	}()
	for {
		frameType, payload, err := readSupervisorFrame(h.conn)
		if err != nil {
			if errors.Is(err, io.EOF) {
				h.finish(errors.New("runtime(supervisor): connection closed before child exit"))
			} else {
				h.finish(err)
			}
			return
		}
		switch frameType {
		case supervisorFrameStdout:
			if len(payload) > 0 {
				_, _ = stdoutW.Write(payload)
			}
		case supervisorFrameStderr:
			if len(payload) > 0 {
				_, _ = stderrW.Write(payload)
			}
		case supervisorFrameExit:
			var ev supervisorExitEvent
			if uErr := json.Unmarshal(payload, &ev); uErr != nil {
				h.finish(fmt.Errorf("runtime(supervisor): decode exit event: %w", uErr))
				return
			}
			if ev.Error != "" {
				h.finish(errors.New(ev.Error))
			} else if ev.ExitCode != 0 {
				h.finish(fmt.Errorf("exit status %d", ev.ExitCode))
			} else {
				h.finish(nil)
			}
			return
		}
	}
}

type supervisorStdinWriter struct {
	handle *supervisorProcessHandle
	once   sync.Once
}

func (w *supervisorStdinWriter) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	if err := w.handle.writeFrame(supervisorFrameStdin, p); err != nil {
		return 0, err
	}
	return len(p), nil
}

func (w *supervisorStdinWriter) Close() error {
	var err error
	w.once.Do(func() {
		err = w.handle.writeFrame(supervisorFrameStdinEOF, nil)
	})
	return err
}

// AgentSupervisorConfig configures the UID 10002 AgentSupervisorServer UDS listener.
type AgentSupervisorConfig struct {
	SocketPath     string
	SocketGID      int  // Optional group ownership for 0660 UDS (e.g. fdbased GID 10001)
	ExpectedUID    int  // When > 0, refuses to serve unless os.Geteuid() == ExpectedUID
	AllowedPeerUID *int // Kernel-verified peer UID allowed over UDS; defaults to os.Geteuid() when nil
}

// AgentSupervisorServer runs as unprivileged UID 10002 (cap_drop=ALL, no-new-privileges=true)
// and spawns strictly env-whitelisted agent child processes on behalf of UID 10001 fdbased.
type AgentSupervisorServer struct {
	cfg            AgentSupervisorConfig
	allowedPeerUID int
	peerUIDFn      func(net.Conn) (int, error)
	listener       net.Listener
	mu             sync.Mutex
	closed         bool
	wg             sync.WaitGroup
}

// NewAgentSupervisorServer creates and binds the 0660 Unix Domain Socket listener.
func NewAgentSupervisorServer(cfg AgentSupervisorConfig) (*AgentSupervisorServer, error) {
	sockPath := strings.TrimSpace(cfg.SocketPath)
	if sockPath == "" {
		return nil, fmt.Errorf("%w: supervisor socket path is required", ErrInvalidProcessConfig)
	}
	if cfg.ExpectedUID > 0 && os.Geteuid() != cfg.ExpectedUID {
		return nil, fmt.Errorf("%w: agent supervisor expected UID %d, running as %d", ErrDualUIDViolation, cfg.ExpectedUID, os.Geteuid())
	}
	dir := filepath.Dir(sockPath)
	if err := os.MkdirAll(dir, os.ModeSticky|0o750); err != nil {
		return nil, fmt.Errorf("runtime(supervisor): create socket dir: %w", err)
	}
	if err := removeStaleSocket(sockPath); err != nil {
		return nil, err
	}

	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		return nil, fmt.Errorf("runtime(supervisor): listen %s: %w", sockPath, err)
	}
	if err := os.Chmod(sockPath, 0o660); err != nil {
		_ = ln.Close()
		_ = os.Remove(sockPath)
		return nil, fmt.Errorf("runtime(supervisor): chmod socket 0660: %w", err)
	}
	if cfg.SocketGID > 0 {
		_ = os.Chown(sockPath, -1, cfg.SocketGID)
	}

	allowedPeerUID := os.Geteuid()
	if cfg.AllowedPeerUID != nil {
		allowedPeerUID = *cfg.AllowedPeerUID
	}

	return &AgentSupervisorServer{
		cfg:            cfg,
		allowedPeerUID: allowedPeerUID,
		listener:       ln,
	}, nil
}

// Serve accepts incoming UDS spawn sessions until ctx is canceled or Close is called.
func (s *AgentSupervisorServer) Serve(ctx context.Context) error {
	go func() {
		<-ctx.Done()
		_ = s.Close()
	}()

	for {
		conn, err := s.listener.Accept()
		if err != nil {
			s.mu.Lock()
			closed := s.closed
			s.mu.Unlock()
			if closed || ctx.Err() != nil {
				s.wg.Wait()
				return nil
			}
			return err
		}
		s.wg.Add(1)
		go func(c net.Conn) {
			defer s.wg.Done()
			s.handleConn(ctx, c)
		}(conn)
	}
}

// Close shuts down the UDS listener and removes the socket file.
func (s *AgentSupervisorServer) Close() error {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	s.mu.Unlock()

	err := s.listener.Close()
	_ = removeStaleSocket(s.cfg.SocketPath)
	return err
}

// removeStaleSocket verifies via os.Lstat that an existing path is a Unix domain socket
// before removing it, refusing to unlink regular files, directories, or symlinks.
func removeStaleSocket(sockPath string) error {
	fi, err := os.Lstat(sockPath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("runtime(supervisor): lstat socket %s: %w", sockPath, err)
	}
	if fi.Mode()&os.ModeSocket == 0 {
		return fmt.Errorf("runtime(supervisor): refusing to remove non-socket path %s (mode %s)", sockPath, fi.Mode())
	}
	if err := os.Remove(sockPath); err != nil && !os.IsNotExist(err) {
		return fmt.Errorf("runtime(supervisor): remove stale socket %s: %w", sockPath, err)
	}
	return nil
}

func (s *AgentSupervisorServer) handleConn(ctx context.Context, conn net.Conn) {
	defer conn.Close()

	var writeMu sync.Mutex
	sendFrame := func(frameType byte, payload []byte) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		return writeSupervisorFrame(conn, frameType, payload)
	}
	sendResp := func(resp supervisorSpawnResp) {
		raw, _ := json.Marshal(resp)
		_ = sendFrame(supervisorFrameSpawnResp, raw)
	}

	// Authenticate UDS peer UID via kernel credentials (SO_PEERCRED / LOCAL_PEERCRED)
	// BEFORE reading any command bytes from the connection.
	peerUIDLookup := getUnixPeerUID
	if s.peerUIDFn != nil {
		peerUIDLookup = s.peerUIDFn
	}
	peerUID, credErr := peerUIDLookup(conn)
	if credErr != nil {
		sendResp(supervisorSpawnResp{Error: fmt.Sprintf("%s: %v", ErrPeerUIDMismatch, credErr)})
		return
	}
	if peerUID != s.allowedPeerUID {
		sendResp(supervisorSpawnResp{Error: fmt.Sprintf("%s: peer uid %d != allowed uid %d", ErrPeerUIDMismatch, peerUID, s.allowedPeerUID)})
		return
	}

	frameType, payload, err := readSupervisorFrame(conn)
	if err != nil || frameType != supervisorFrameSpawnReq {
		sendResp(supervisorSpawnResp{Error: "expected spawn request frame"})
		return
	}

	var procCfg ProcessConfig
	if err := json.Unmarshal(payload, &procCfg); err != nil {
		sendResp(supervisorSpawnResp{Error: fmt.Sprintf("invalid spawn request: %v", err)})
		return
	}
	if procCfg.ChildOOMScoreAdj == 0 {
		procCfg.ChildOOMScoreAdj = DefaultChildOOMScoreAdj
	}
	// Validate command, OOM bounds, and forbidden env secrets (defense-in-depth).
	// Clear RequireDualUID for local ProcessConfig.Validate because this supervisor process
	// ALREADY runs as the target AgentUID (so AgentUID == supervisor's own EUID is expected).
	requireDual := procCfg.RequireDualUID
	procCfg.RequireDualUID = false
	if err := procCfg.Validate(); err != nil {
		sendResp(supervisorSpawnResp{Error: err.Error()})
		return
	}
	if requireDual {
		if os.Geteuid() == 0 {
			sendResp(supervisorSpawnResp{Error: ErrDualUIDViolation.Error() + ": supervisor must not run as root"})
			return
		}
		if procCfg.AgentUID <= 0 {
			sendResp(supervisorSpawnResp{Error: ErrDualUIDViolation.Error() + ": RequireDualUID demands non-root AgentUID>0"})
			return
		}
		if os.Geteuid() != procCfg.AgentUID {
			sendResp(supervisorSpawnResp{Error: fmt.Sprintf("%s: supervisor EUID %d != requested AgentUID %d", ErrDualUIDViolation, os.Geteuid(), procCfg.AgentUID)})
			return
		}
	}

	// Never attempt setuid inside the UID 10002 supervisor; spawn directly as current UID with Setpgid.
	procCfg.AgentUID = 0
	procCfg.AgentGID = 0

	childCtx, cancelChild := context.WithCancel(ctx)
	defer cancelChild()

	cmd := exec.CommandContext(childCtx, procCfg.Command, procCfg.Args...)
	if procCfg.WorkDir != "" {
		cmd.Dir = procCfg.WorkDir
	}
	cmd.Env = procCfg.BuildEnvSlice()
	if err := configureSysProcAttr(cmd, procCfg); err != nil {
		sendResp(supervisorSpawnResp{Error: err.Error()})
		return
	}

	stdin, err := cmd.StdinPipe()
	if err != nil {
		sendResp(supervisorSpawnResp{Error: fmt.Sprintf("stdin pipe: %v", err)})
		return
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		sendResp(supervisorSpawnResp{Error: fmt.Sprintf("stdout pipe: %v", err)})
		return
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		sendResp(supervisorSpawnResp{Error: fmt.Sprintf("stderr pipe: %v", err)})
		return
	}

	if err := cmd.Start(); err != nil {
		sendResp(supervisorSpawnResp{Error: fmt.Sprintf("start process: %v", err)})
		return
	}
	applyChildOOMScoreAdj(cmd.Process.Pid, procCfg.ChildOOMScoreAdj)
	sendResp(supervisorSpawnResp{PID: cmd.Process.Pid})

	// Pump stdin & kill signals from client.
	go func() {
		defer stdin.Close()
		for {
			ft, data, rErr := readSupervisorFrame(conn)
			if rErr != nil {
				// Client disconnected: kill child tree so orphans never linger.
				_ = killProcessTree(cmd.Process, procCfg.Setpgid)
				cancelChild()
				return
			}
			switch ft {
			case supervisorFrameStdin:
				if len(data) > 0 {
					_, _ = stdin.Write(data)
				}
			case supervisorFrameStdinEOF:
				_ = stdin.Close()
			case supervisorFrameTerminate:
				_ = terminateProcessTree(cmd.Process, procCfg.Setpgid)
			case supervisorFrameKill:
				_ = killProcessTree(cmd.Process, procCfg.Setpgid)
				cancelChild()
			}
		}
	}()

	var ioWG sync.WaitGroup
	pump := func(r io.Reader, frameType byte) {
		defer ioWG.Done()
		buf := make([]byte, 16*1024)
		for {
			n, rErr := r.Read(buf)
			if n > 0 {
				if sendErr := sendFrame(frameType, buf[:n]); sendErr != nil {
					return
				}
			}
			if rErr != nil {
				return
			}
		}
	}
	ioWG.Add(2)
	go pump(stdout, supervisorFrameStdout)
	go pump(stderr, supervisorFrameStderr)

	ioWG.Wait()
	waitErr := cmd.Wait()

	ev := supervisorExitEvent{}
	if waitErr != nil {
		ev.Error = waitErr.Error()
		var exitErr *exec.ExitError
		if errors.As(waitErr, &exitErr) {
			ev.ExitCode = exitErr.ExitCode()
		} else {
			ev.ExitCode = 1
		}
	}
	rawExit, _ := json.Marshal(ev)
	_ = sendFrame(supervisorFrameExit, rawExit)
}

func writeSupervisorFrame(w io.Writer, frameType byte, payload []byte) error {
	if len(payload) > maxSupervisorFrameBytes {
		return fmt.Errorf("supervisor frame exceeds max %d bytes", maxSupervisorFrameBytes)
	}
	var hdr [5]byte
	hdr[0] = frameType
	binary.BigEndian.PutUint32(hdr[1:5], uint32(len(payload)))
	if _, err := w.Write(hdr[:]); err != nil {
		return err
	}
	if len(payload) > 0 {
		if _, err := w.Write(payload); err != nil {
			return err
		}
	}
	return nil
}

func readSupervisorFrame(r io.Reader) (byte, []byte, error) {
	var hdr [5]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return 0, nil, err
	}
	length := binary.BigEndian.Uint32(hdr[1:5])
	if length > maxSupervisorFrameBytes {
		return 0, nil, fmt.Errorf("supervisor frame length %d exceeds max %d", length, maxSupervisorFrameBytes)
	}
	if length == 0 {
		return hdr[0], nil, nil
	}
	payload := make([]byte, length)
	if _, err := io.ReadFull(r, payload); err != nil {
		return 0, nil, err
	}
	return hdr[0], payload, nil
}
