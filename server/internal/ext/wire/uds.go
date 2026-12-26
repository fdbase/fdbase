package wire

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"sync"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const udsInlineAllocThreshold = 128 * 1024

// ErrPeerUIDMismatch is returned when an incoming UDS connection fails OS-level peer credential verification.
var ErrPeerUIDMismatch = errors.New("wire/uds: peer credential uid mismatch")

// udsTransport implements length-prefixed Framed JSON-RPC 2.0 over a local Unix Domain Socket.
// Wire format: 4-byte big-endian uint32 frame length followed by raw UTF-8 JSON bytes.
type udsTransport struct {
	conn        net.Conn
	maxBytes    uint32
	readTimeout time.Duration

	readMu        sync.Mutex
	r             *bufio.Reader
	rdHdr         [4]byte
	hasRdDeadline bool
	watchCtx      context.Context
	stopWatch     func() bool
	watchDone     chan struct{}

	writeMu       sync.Mutex
	hasWrDeadline bool
	hdrBuf        [4]byte
	smallWrBuf    [4096]byte
}

func newUDSTransport(conn net.Conn, maxBytes uint32, readTimeout time.Duration) *udsTransport {
	if maxBytes == 0 {
		maxBytes = DefaultMaxFrameBytes
	}
	if readTimeout <= 0 {
		readTimeout = defaultReadTimeout
	}
	return &udsTransport{
		conn:        conn,
		maxBytes:    maxBytes,
		readTimeout: readTimeout,
		r:           bufio.NewReaderSize(conn, 64*1024),
	}
}

func (t *udsTransport) Kind() extsdk.TransportType {
	return extsdk.TransportUnixSocket
}

func (t *udsTransport) stopConnWatcherLocked() {
	if t.stopWatch != nil {
		if !t.stopWatch() && t.watchDone != nil {
			<-t.watchDone
		}
		t.stopWatch = nil
		t.watchDone = nil
		t.watchCtx = nil
		t.hasRdDeadline = true
	}
}

func (t *udsTransport) ReadFrame(ctx context.Context) ([]byte, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	t.readMu.Lock()
	defer t.readMu.Unlock()

	dl, hasDL := ctx.Deadline()
	// Reuse a single connection-scoped AfterFunc watcher when ReadFrame is called
	// repeatedly with the same cancel-only Peer context (0 allocs/frame).
	if hasDL {
		t.stopConnWatcherLocked()
		_ = t.conn.SetReadDeadline(dl)
		t.hasRdDeadline = true
		defer func() {
			_ = t.conn.SetReadDeadline(time.Time{})
			t.hasRdDeadline = false
		}()
		if ctx.Done() != nil {
			cancelDone := make(chan struct{})
			stopCancel := context.AfterFunc(ctx, func() {
				defer close(cancelDone)
				_ = t.conn.SetReadDeadline(time.Now())
			})
			defer func() {
				if !stopCancel() {
					<-cancelDone
				}
			}()
			if err := ctx.Err(); err != nil {
				return nil, err
			}
		}
	} else {
		if ctx != t.watchCtx {
			t.stopConnWatcherLocked()
			if t.hasRdDeadline {
				_ = t.conn.SetReadDeadline(time.Time{})
				t.hasRdDeadline = false
			}
			if ctx.Done() != nil {
				doneCh := make(chan struct{})
				t.watchCtx = ctx
				t.watchDone = doneCh
				t.stopWatch = context.AfterFunc(ctx, func() {
					defer close(doneCh)
					_ = t.conn.SetReadDeadline(time.Now())
				})
				if err := ctx.Err(); err != nil {
					t.stopConnWatcherLocked()
					return nil, err
				}
			}
		} else if t.hasRdDeadline {
			_ = t.conn.SetReadDeadline(time.Time{})
			t.hasRdDeadline = false
		}
	}

	// Wait for the 4-byte length header honoring ctx deadline/cancellation.
	if _, err := io.ReadFull(t.r, t.rdHdr[:]); err != nil {
		if !hasDL {
			t.stopConnWatcherLocked()
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, err
	}
	size := binary.BigEndian.Uint32(t.rdHdr[:])
	if size == 0 || size > t.maxBytes {
		return nil, fmt.Errorf("wire/uds: invalid frame size %d (max %d)", size, t.maxBytes)
	}

	// Enforce strict bounded frame-body read deadline only if body bytes aren't already buffered.
	if t.r.Buffered() < int(size) {
		bodyDeadline := time.Now().Add(t.readTimeout)
		if hasDL && dl.Before(bodyDeadline) {
			bodyDeadline = dl
		}
		_ = t.conn.SetReadDeadline(bodyDeadline)
		t.hasRdDeadline = true
		if err := ctx.Err(); err != nil {
			if !hasDL {
				t.stopConnWatcherLocked()
			}
			return nil, err
		}
	}

	if size <= udsInlineAllocThreshold {
		buf := make([]byte, size)
		if _, err := io.ReadFull(t.r, buf); err != nil {
			if !hasDL {
				t.stopConnWatcherLocked()
			}
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, err
		}
		if t.hasRdDeadline && !hasDL {
			_ = t.conn.SetReadDeadline(time.Time{})
			t.hasRdDeadline = false
		}
		return buf, nil
	}

	// Large frames: read incrementally so a forged 16 MiB header cannot pin 16 MiB before data arrives.
	// Pre-grow only to the bounded 128 KiB inline threshold to eliminate tiny doublings.
	var buf bytes.Buffer
	buf.Grow(udsInlineAllocThreshold)
	if _, err := io.CopyN(&buf, t.r, int64(size)); err != nil {
		if !hasDL {
			t.stopConnWatcherLocked()
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, err
	}
	if t.hasRdDeadline && !hasDL {
		_ = t.conn.SetReadDeadline(time.Time{})
		t.hasRdDeadline = false
	}
	return buf.Bytes(), nil
}

func (t *udsTransport) WriteFrame(ctx context.Context, payload []byte) error {
	if ctx != nil {
		if err := ctx.Err(); err != nil {
			return err
		}
	}
	var dl time.Time
	if ctx != nil {
		dl, _ = ctx.Deadline()
	}
	return t.WriteFrameDeadline(dl, payload)
}

func (t *udsTransport) WriteFrameDeadline(deadline time.Time, payload []byte) error {
	if uint32(len(payload)) > t.maxBytes {
		return fmt.Errorf("wire/uds: frame exceeds max bytes (%d > %d)", len(payload), t.maxBytes)
	}
	t.writeMu.Lock()
	defer t.writeMu.Unlock()

	if !deadline.IsZero() {
		_ = t.conn.SetWriteDeadline(deadline)
		t.hasWrDeadline = true
	} else if t.hasWrDeadline {
		_ = t.conn.SetWriteDeadline(time.Time{})
		t.hasWrDeadline = false
	}

	// Coalesce small frames into a single contiguous write syscall; use net.Buffers (writev)
	// for larger frames to avoid copying payload bytes while keeping a single syscall on UnixConn.
	if len(payload) <= len(t.smallWrBuf)-4 {
		binary.BigEndian.PutUint32(t.smallWrBuf[:4], uint32(len(payload)))
		copy(t.smallWrBuf[4:], payload)
		_, err := t.conn.Write(t.smallWrBuf[:4+len(payload)])
		return err
	}

	binary.BigEndian.PutUint32(t.hdrBuf[:], uint32(len(payload)))
	bufs := net.Buffers{t.hdrBuf[:], payload}
	_, err := bufs.WriteTo(t.conn)
	return err
}

func (t *udsTransport) Close() error {
	err := t.conn.Close()
	if t.readMu.TryLock() {
		t.stopConnWatcherLocked()
		t.readMu.Unlock()
	}
	return err
}

// UDSServer accepts co-located sidecar plugin connections over a Unix Domain Socket
// and binds each connection to the unified wire v2 Hub.
type UDSServer struct {
	socketPath      string
	listener        net.Listener
	hub             *Hub
	opts            PeerOptions
	allowedPeerUID  int
	allowedPeerUIDs map[int]struct{}
	allowPeerUID    func(int) bool
	peerUIDFn       func(net.Conn) (int, error)
	closeOnce       sync.Once
	wg              sync.WaitGroup
}

// ListenUDS starts a UDS wire v2 server at socketPath. Any stale socket file is removed first.
// The socket is created under a restricted umask (0o177 -> mode 0o600 atomically at bind time)
// and every accepted connection is authenticated against OS-level peer credentials (SO_PEERCRED / LOCAL_PEERCRED).
func ListenUDS(socketPath string, hub *Hub, opts PeerOptions) (*UDSServer, error) {
	if socketPath == "" {
		return nil, errors.New("wire/uds: socketPath is required")
	}
	if hub == nil {
		return nil, errors.New("wire/uds: hub is required")
	}
	if fi, err := os.Lstat(socketPath); err == nil {
		if fi.Mode()&os.ModeSocket == 0 {
			return nil, fmt.Errorf("wire/uds: refusing to remove non-socket path %q", socketPath)
		}
		if err := os.Remove(socketPath); err != nil {
			return nil, fmt.Errorf("wire/uds: remove stale socket %q: %w", socketPath, err)
		}
	}
	ln, err := listenUnixSocketRestricted(socketPath)
	if err != nil {
		return nil, fmt.Errorf("wire/uds: listen %q: %w", socketPath, err)
	}
	sockPerm := os.FileMode(0o600)
	if opts.SocketGID > 0 {
		sockPerm = 0o660
	}
	if err := os.Chmod(socketPath, sockPerm); err != nil {
		_ = ln.Close()
		_ = os.Remove(socketPath)
		return nil, fmt.Errorf("wire/uds: chmod %q: %w", socketPath, err)
	}
	if opts.SocketGID > 0 {
		_ = os.Chown(socketPath, -1, opts.SocketGID)
	}

	allowedPeerUID := os.Geteuid()
	if opts.AllowedPeerUID != nil {
		allowedPeerUID = *opts.AllowedPeerUID
	}
	allowedSet := make(map[int]struct{}, len(opts.AllowedPeerUIDs)+1)
	allowedSet[allowedPeerUID] = struct{}{}
	for _, u := range opts.AllowedPeerUIDs {
		if u >= 0 {
			allowedSet[u] = struct{}{}
		}
	}

	srv := &UDSServer{
		socketPath:      socketPath,
		listener:        ln,
		hub:             hub,
		opts:            opts,
		allowedPeerUID:  allowedPeerUID,
		allowedPeerUIDs: allowedSet,
		allowPeerUID:    opts.AllowPeerUID,
	}
	srv.wg.Add(1)
	go srv.acceptLoop()
	return srv, nil
}

// SocketPath returns the bound Unix socket filesystem path.
func (s *UDSServer) SocketPath() string { return s.socketPath }

func (s *UDSServer) verifyPeerCred(conn net.Conn) error {
	lookup := s.peerUIDFn
	if lookup == nil {
		lookup = getUnixPeerUID
	}
	uid, err := lookup(conn)
	if err != nil {
		return fmt.Errorf("%w: %v", ErrPeerUIDMismatch, err)
	}
	if len(s.allowedPeerUIDs) > 0 {
		if _, ok := s.allowedPeerUIDs[uid]; ok {
			return nil
		}
	} else if uid == s.allowedPeerUID {
		return nil
	}
	if s.allowPeerUID != nil && s.allowPeerUID(uid) {
		return nil
	}
	return fmt.Errorf("%w: peer uid %d not in allowed uids", ErrPeerUIDMismatch, uid)
}

func (s *UDSServer) acceptLoop() {
	defer s.wg.Done()
	for {
		conn, err := s.listener.Accept()
		if err != nil {
			return
		}
		if err := s.verifyPeerCred(conn); err != nil {
			_ = conn.Close()
			continue
		}
		s.hub.AttachTransport(newUDSTransport(conn, s.opts.MaxFrameBytes, s.opts.ReadTimeout), s.opts)
	}
}

// Close stops accepting new UDS connections and removes the socket file.
func (s *UDSServer) Close() error {
	var err error
	s.closeOnce.Do(func() {
		err = s.listener.Close()
		_ = os.Remove(s.socketPath)
	})
	s.wg.Wait()
	return err
}

// DialUDS connects a sidecar plugin client to a wire v2 UDSServer.
func DialUDS(ctx context.Context, socketPath string, opts PeerOptions) (*Peer, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	var dialer net.Dialer
	conn, err := dialer.DialContext(ctx, "unix", socketPath)
	if err != nil {
		return nil, fmt.Errorf("wire/uds: dial %q: %w", socketPath, err)
	}
	return NewPeer(newUDSTransport(conn, opts.MaxFrameBytes, opts.ReadTimeout), opts), nil
}
