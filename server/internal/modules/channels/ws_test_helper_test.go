package channels

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"

	"github.com/coder/websocket"
	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/ext/bridge"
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
