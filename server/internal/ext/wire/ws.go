package wire

import (
	"context"
	"errors"
	"fmt"
	"net/http"

	"github.com/coder/websocket"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// wsTransport implements Framed JSON-RPC 2.0 over Reverse WebSocket (for NAT/container/remote plugins).
type wsTransport struct {
	conn *websocket.Conn
}

func newWSTransport(conn *websocket.Conn) *wsTransport {
	conn.SetReadLimit(DefaultMaxFrameBytes)
	return &wsTransport{conn: conn}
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
	return t.conn.Write(ctx, websocket.MessageText, payload)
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
		if auth != nil {
			slug, err := auth(r)
			if err != nil {
				http.Error(w, err.Error(), http.StatusUnauthorized)
				return
			}
			if slug != "" {
				peerOpts.PluginSlug = slug
			}
		}

		conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
			InsecureSkipVerify: true,
		})
		if err != nil {
			return
		}
		peer := hub.AttachTransport(newWSTransport(conn), peerOpts)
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
	return NewPeer(newWSTransport(conn), opts), nil
}
