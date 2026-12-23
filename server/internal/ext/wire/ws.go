package wire

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"

	"github.com/coder/websocket"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

var (
	// ErrUnauthorized indicates missing or invalid Reverse WS credentials (HTTP 401).
	ErrUnauthorized = errors.New("wire: unauthorized")
	// ErrForbidden indicates authenticated Reverse WS caller lacks required role or scope (HTTP 403).
	ErrForbidden = errors.New("wire: forbidden")
)

// wsTransport implements Framed JSON-RPC 2.0 over Reverse WebSocket (for NAT/container/remote plugins).
type wsTransport struct {
	conn     *websocket.Conn
	maxBytes uint32
}

func newWSTransport(conn *websocket.Conn, maxBytes uint32) *wsTransport {
	if maxBytes == 0 {
		maxBytes = DefaultMaxFrameBytes
	}
	conn.SetReadLimit(int64(maxBytes))
	return &wsTransport{conn: conn, maxBytes: maxBytes}
}

func (t *wsTransport) Kind() extsdk.TransportType {
	return extsdk.TransportReverseWS
}

func (t *wsTransport) ReadFrame(ctx context.Context) ([]byte, error) {
	_, data, err := t.conn.Read(ctx)
	if err != nil {
		return nil, err
	}
	return data, nil
}

func (t *wsTransport) WriteFrame(ctx context.Context, payload []byte) error {
	if uint32(len(payload)) > t.maxBytes {
		return fmt.Errorf("wire/ws: frame exceeds max bytes (%d > %d)", len(payload), t.maxBytes)
	}
	return t.conn.Write(ctx, websocket.MessageText, payload)
}

func (t *wsTransport) Ping(ctx context.Context) error {
	return t.conn.Ping(ctx)
}

func (t *wsTransport) Close() error {
	return t.conn.CloseNow()
}

// WSAuthFunc authenticates an incoming Reverse WebSocket upgrade request and returns
// the authorized plugin slug (or empty string if slug will be asserted in plugin.register).
type WSAuthFunc func(r *http.Request) (pluginSlug string, err error)

// WSHandler returns an http.Handler that upgrades Reverse WS connections onto Hub.
func WSHandler(hub *Hub, auth WSAuthFunc, opts PeerOptions) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if hub == nil {
			http.Error(w, "wire hub unavailable", http.StatusServiceUnavailable)
			return
		}
		peerOpts := opts
		if peerOpts.PingInterval == 0 {
			peerOpts.PingInterval = defaultWSPingInterval
		}
		if peerOpts.StaleTimeout == 0 {
			peerOpts.StaleTimeout = defaultWSStaleTimeout
		}
		if auth != nil {
			slug, err := auth(r)
			if err != nil {
				status := http.StatusUnauthorized
				if errors.Is(err, ErrForbidden) {
					status = http.StatusForbidden
				}
				http.Error(w, err.Error(), status)
				return
			}
			if slug = strings.TrimSpace(slug); slug != "" {
				peerOpts.PinnedSlug = slug
			}
		}

		// Non-browser plugin clients omit Origin (allowed by RFC 6455); browsers with mismatched Origin are rejected to prevent CSWSH.
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		peer := hub.AttachTransport(newWSTransport(conn, peerOpts.MaxFrameBytes), peerOpts)
		<-peer.Closed()
	})
}

// DialWS dials a Reverse WebSocket wire v2 endpoint as a plugin client.
func DialWS(ctx context.Context, wsURL string, pluginToken string, opts PeerOptions) (*Peer, error) {
	if wsURL == "" {
		return nil, errors.New("wire/ws: wsURL is required")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	dialOpts := &websocket.DialOptions{}
	if pluginToken != "" {
		dialOpts.HTTPHeader = http.Header{
			HeaderPluginToken: []string{pluginToken},
		}
	}
	conn, _, err := websocket.Dial(ctx, wsURL, dialOpts)
	if err != nil {
		return nil, fmt.Errorf("wire/ws: dial %q: %w", wsURL, err)
	}
	return NewPeer(newWSTransport(conn, opts.MaxFrameBytes), opts), nil
}
