package bridge

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"

	"github.com/coder/websocket"
	"github.com/google/uuid"
)

// PluginRPCFrame is the test JSON-RPC 2.0 wire envelope used by TestPluginClient.
type PluginRPCFrame struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *PluginRPCError `json:"error,omitempty"`
}

// TestPluginClient is a lightweight JSON-RPC 2.0 Reverse WebSocket client helper for tests.
type TestPluginClient struct {
	conn *websocket.Conn
}

func DialTestPluginClient(ctx context.Context, wsURL string, headers http.Header) (*TestPluginClient, error) {
	target := strings.TrimSpace(wsURL)
	if strings.HasPrefix(target, "http://") {
		target = "ws://" + strings.TrimPrefix(target, "http://")
	} else if strings.HasPrefix(target, "https://") {
		target = "wss://" + strings.TrimPrefix(target, "https://")
	}
	conn, _, err := websocket.Dial(ctx, target, &websocket.DialOptions{HTTPHeader: headers})
	if err != nil {
		return nil, fmt.Errorf("bridge: dial test plugin client: %w", err)
	}
	conn.SetReadLimit(defaultReadLimitBytes)
	return &TestPluginClient{conn: conn}, nil
}

func (c *TestPluginClient) SendRPC(ctx context.Context, frame PluginRPCFrame) error {
	if frame.JSONRPC == "" {
		frame.JSONRPC = JSONRPCVersion
	}
	raw, err := json.Marshal(frame)
	if err != nil {
		return err
	}
	return c.conn.Write(ctx, websocket.MessageText, raw)
}

func (c *TestPluginClient) SendRequest(ctx context.Context, id, method string, params any) error {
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
	return c.SendRPC(ctx, PluginRPCFrame{JSONRPC: JSONRPCVersion, ID: idRaw, Method: method, Params: paramsRaw})
}

func (c *TestPluginClient) ReadRPC(ctx context.Context) (PluginRPCFrame, error) {
	_, raw, err := c.conn.Read(ctx)
	if err != nil {
		return PluginRPCFrame{}, err
	}
	var frame PluginRPCFrame
	if err := json.Unmarshal(raw, &frame); err != nil {
		return PluginRPCFrame{}, err
	}
	return frame, nil
}

func (c *TestPluginClient) CallRPC(ctx context.Context, id, method string, params any) (PluginRPCFrame, error) {
	if err := c.SendRequest(ctx, id, method, params); err != nil {
		return PluginRPCFrame{}, err
	}
	return c.ReadRPC(ctx)
}

func (c *TestPluginClient) RespondResult(ctx context.Context, id json.RawMessage, result any) error {
	raw, err := json.Marshal(result)
	if err != nil {
		return err
	}
	return c.SendRPC(ctx, PluginRPCFrame{JSONRPC: JSONRPCVersion, ID: id, Result: raw})
}

func (c *TestPluginClient) RespondError(ctx context.Context, id json.RawMessage, code int, message string) error {
	return c.SendRPC(ctx, PluginRPCFrame{JSONRPC: JSONRPCVersion, ID: id, Error: &PluginRPCError{Code: code, Message: message}})
}

func (c *TestPluginClient) Close() error {
	if c == nil || c.conn == nil {
		return nil
	}
	return c.conn.Close(websocket.StatusNormalClosure, "client closing")
}
