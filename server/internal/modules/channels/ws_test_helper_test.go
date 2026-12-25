package channels

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/ext/bridge"
)

type channelTestRPCFrame struct {
	JSONRPC string                 `json:"jsonrpc"`
	ID      json.RawMessage        `json:"id,omitempty"`
	Method  string                 `json:"method,omitempty"`
	Params  json.RawMessage        `json:"params,omitempty"`
	Result  json.RawMessage        `json:"result,omitempty"`
	Error   *bridge.PluginRPCError `json:"error,omitempty"`
}

type channelTestWSClient struct {
	conn *websocket.Conn
}

func dialChannelTestWSClient(ctx context.Context, wsURL string, headers http.Header) (*channelTestWSClient, error) {
	target := strings.TrimSpace(wsURL)
	if strings.HasPrefix(target, "http://") {
		target = "ws://" + strings.TrimPrefix(target, "http://")
	} else if strings.HasPrefix(target, "https://") {
		target = "wss://" + strings.TrimPrefix(target, "https://")
	}
	conn, _, err := websocket.Dial(ctx, target, &websocket.DialOptions{HTTPHeader: headers})
	if err != nil {
		return nil, fmt.Errorf("channels test ws dial: %w", err)
	}
	conn.SetReadLimit(4 << 20)
	return &channelTestWSClient{conn: conn}, nil
}

func (c *channelTestWSClient) sendRPC(ctx context.Context, frame channelTestRPCFrame) error {
	if frame.JSONRPC == "" {
		frame.JSONRPC = bridge.JSONRPCVersion
	}
	raw, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	return c.conn.Write(ctx, websocket.MessageText, raw)
}

func (c *channelTestWSClient) SendRequest(ctx context.Context, id, method string, params any) error {
	if strings.TrimSpace(id) == "" {
		id = uuid.NewString()
	}
	idRaw, _ := json.Marshal(id)
	paramsRaw := json.RawMessage("{}")
	if params != nil {
		b, err := json.Marshal(params)
		if err != nil {
			return err
		}
		paramsRaw = b
	}
	return c.sendRPC(ctx, channelTestRPCFrame{JSONRPC: bridge.JSONRPCVersion, ID: idRaw, Method: method, Params: paramsRaw})
}

func (c *channelTestWSClient) ReadRPC(ctx context.Context) (channelTestRPCFrame, error) {
	_, raw, err := c.conn.Read(ctx)
	if err != nil {
		return channelTestRPCFrame{}, err
	}
	var frame channelTestRPCFrame
	if err := json.Unmarshal(raw, &frame); err != nil {
		return channelTestRPCFrame{}, err
	}
	return frame, nil
}

func (c *channelTestWSClient) CallRPC(ctx context.Context, id, method string, params any) (channelTestRPCFrame, error) {
	if err := c.SendRequest(ctx, id, method, params); err != nil {
		return channelTestRPCFrame{}, err
	}
	return c.ReadRPC(ctx)
}

func (c *channelTestWSClient) RespondResult(ctx context.Context, id json.RawMessage, result any) error {
	raw, err := json.Marshal(result)
	if err != nil {
		return err
	}
	return c.sendRPC(ctx, channelTestRPCFrame{JSONRPC: bridge.JSONRPCVersion, ID: id, Result: raw})
}

func (c *channelTestWSClient) Close() error {
	if c == nil || c.conn == nil {
		return nil
	}
	return c.conn.Close(websocket.StatusNormalClosure, "client closing")
}

// mockReverseWSPlugin connects a real Reverse WS test client to svc.Hub() and records
// every channel.outbound frame (both initial cards and terminal updates).
type mockReverseWSPlugin struct {
	slug    string
	client  *channelTestWSClient
	server  *httptest.Server
	cancel  context.CancelFunc
	done    chan struct{}

	mu      sync.Mutex
	sent    []bridge.ChannelOutboundParams
	sendErr string
}

func startMockReverseWSPlugin(t *testing.T, svc *Service, slug, defaultThread string, caps []string, sendErr string) *mockReverseWSPlugin {
	return startMockReverseWSPluginWithToken(t, svc, slug, defaultThread, caps, sendErr, "")
}

func startMockReverseWSPluginWithToken(t *testing.T, svc *Service, slug, defaultThread string, caps []string, sendErr, pluginToken string) *mockReverseWSPlugin {
	t.Helper()
	if len(caps) == 0 {
		caps = []string{"reverse_ws", "jsonrpc_2_0", "native_card", "buttons", "update"}
	}
	if defaultThread != "" {
		svc.SetDefaultThread(slug, defaultThread)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = svc.AcceptPluginWS(w, r, slug)
	}))
	ctx, cancel := context.WithCancel(context.Background())
	var hdr http.Header
	if pluginToken != "" {
		hdr = http.Header{bridge.HeaderPluginToken: []string{pluginToken}}
	}
	client, err := dialChannelTestWSClient(ctx, srv.URL, hdr)
	if err != nil {
		cancel()
		srv.Close()
		t.Fatalf("startMockReverseWSPlugin(%s) dial: %v", slug, err)
	}
	regResp, err := client.CallRPC(ctx, "reg-"+slug, bridge.MethodChannelRegister, bridge.ChannelRegisterParams{
		Slug:         slug,
		Version:      "1.0.0",
		Capabilities: caps,
		Adapters:     []string{slug},
	})
	if err != nil || regResp.Error != nil {
		_ = client.Close()
		cancel()
		srv.Close()
		t.Fatalf("startMockReverseWSPlugin(%s) register: resp=%+v err=%v", slug, regResp, err)
	}

	mp := &mockReverseWSPlugin{
		slug:    slug,
		client:  client,
		server:  srv,
		cancel:  cancel,
		done:    make(chan struct{}),
		sendErr: sendErr,
	}

	go func() {
		defer close(mp.done)
		seq := 0
		for {
			frame, err := client.ReadRPC(ctx)
			if err != nil {
				return
			}
			switch frame.Method {
			case bridge.MethodChannelOutbound:
				var p bridge.ChannelOutboundParams
				_ = json.Unmarshal(frame.Params, &p)
				mp.mu.Lock()
				mp.sent = append(mp.sent, p)
				errMsg := mp.sendErr
				seq++
				msgID := fmt.Sprintf("ext-%s-%d", slug, seq)
				mp.mu.Unlock()
				if errMsg != "" {
					_ = client.sendRPC(ctx, channelTestRPCFrame{
						ID:    frame.ID,
						Error: &bridge.PluginRPCError{Code: -32000, Message: errMsg},
					})
				} else {
					_ = client.RespondResult(ctx, frame.ID, bridge.ChannelOutboundResult{
						OK:                true,
						ExternalMessageID: msgID,
					})
				}
			case bridge.MethodChannelHealth:
				_ = client.RespondResult(ctx, frame.ID, bridge.ChannelHealthResult{
					OK:      true,
					Slug:    slug,
					Version: "1.0.0",
				})
			}
		}
	}()

	t.Cleanup(func() {
		cancel()
		_ = client.Close()
		select {
		case <-mp.done:
		case <-time.After(2 * time.Second):
		}
		srv.Close()
	})
	return mp
}

func (m *mockReverseWSPlugin) count() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.sent)
}

func (m *mockReverseWSPlugin) snapshot() []bridge.ChannelOutboundParams {
	m.mu.Lock()
	defer m.mu.Unlock()
	return append([]bridge.ChannelOutboundParams(nil), m.sent...)
}

func (m *mockReverseWSPlugin) reset() {
	m.mu.Lock()
	m.sent = nil
	m.mu.Unlock()
}
