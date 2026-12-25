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

	readMu  sync.Mutex
	r       *bufio.Reader
	writeMu sync.Mutex
	w       *bufio.Writer
	hdrBuf  [4]byte
	rdHdr   [4]byte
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
		w:           bufio.NewWriterSize(conn, 64*1024),
	}
}

func (t *udsTransport) Kind() extsdk.TransportType {
	return extsdk.TransportUnixSocket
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

	// Clear read deadline on return (LIFO: runs AFTER stopCancel so no stale deadline leaks).
	defer func() { _ = t.conn.SetReadDeadline(time.Time{}) }()

	// Set initial read deadline BEFORE registering AfterFunc so a concurrent ctx cancellation
	// can never be overwritten by SetReadDeadline(time.Time{}).
	if dl, ok := ctx.Deadline(); ok {
		_ = t.conn.SetReadDeadline(dl)
	} else {
		_ = t.conn.SetReadDeadline(time.Time{})
	}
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

	// Wait for the 4-byte length header honoring ctx deadline/cancellation.
	if _, err := io.ReadFull(t.r, t.rdHdr[:]); err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, err
	}
	size := binary.BigEndian.Uint32(t.rdHdr[:])
	if size == 0 || size > t.maxBytes {
		return nil, fmt.Errorf("wire/uds: invalid frame size %d (max %d)", size, t.maxBytes)
	}

	// Enforce strict bounded frame-body read deadline to prevent slowloris pinning.
	bodyDeadline := time.Now().Add(t.readTimeout)
	if dl, ok := ctx.Deadline(); ok && dl.Before(bodyDeadline) {
		bodyDeadline = dl
	}
	_ = t.conn.SetReadDeadline(bodyDeadline)
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	if size <= udsInlineAllocThreshold {
		buf := make([]byte, size)
		if _, err := io.ReadFull(t.r, buf); err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, err
		}
		return buf, nil
	}

	// Large frames: read incrementally so a forged 16 MiB header cannot pin 16 MiB before data arrives.
	// Pre-grow only to the bounded 128 KiB inline threshold to eliminate tiny doublings.
	var buf bytes.Buffer
	buf.Grow(udsInlineAllocThreshold)
	if _, err := io.CopyN(&buf, t.r, int64(size)); err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, err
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

	_ = t.conn.SetWriteDeadline(deadline)
	binary.BigEndian.PutUint32(t.hdrBuf[:], uint32(len(payload)))
	if _, err := t.w.Write(t.hdrBuf[:]); err != nil {
		return err
	}
	if _, err := t.w.Write(payload); err != nil {
		return err
	}
	return t.w.Flush()
}

func (t *udsTransport) Close() error {
	return t.conn.Close()
}

// UDSServer accepts co-located sidecar plugin connections over a Unix Domain Socket
// and binds each connection to the unified wire v2 Hub.
type UDSServer struct {
	socketPath     string
	listener       net.Listener
	hub            *Hub
	opts           PeerOptions
	allowedPeerUID int
	peerUIDFn      func(net.Conn) (int, error)
	closeOnce      sync.Once
	wg             sync.WaitGroup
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
	if err := os.Chmod(socketPath, 0o600); err != nil {
		_ = ln.Close()
		_ = os.Remove(socketPath)
		return nil, fmt.Errorf("wire/uds: chmod %q: %w", socketPath, err)
	}

	allowedPeerUID := os.Geteuid()
	if opts.AllowedPeerUID != nil {
		allowedPeerUID = *opts.AllowedPeerUID
	}

	srv := &UDSServer{
		socketPath:     socketPath,
		listener:       ln,
		hub:            hub,
		opts:           opts,
		allowedPeerUID: allowedPeerUID,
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
	if uid != s.allowedPeerUID {
		return fmt.Errorf("%w: peer uid %d != allowed uid %d", ErrPeerUIDMismatch, uid, s.allowedPeerUID)
	}
	return nil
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
