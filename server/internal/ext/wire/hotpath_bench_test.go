package wire

import (
	"context"
	"encoding/json"
	"net"
	"testing"
	"time"
)

func TestHotPathOptimizations_WireMarshalParity(t *testing.T) {
	// Fast path & fallback paths (error, attachments, non-ASCII method, invalid JSON params).
	fast, err := marshalFrame(Frame{
		JSONRPC: JSONRPCVersion,
		ID:      7,
		Method:  MethodToolInvoke,
		Params:  json.RawMessage(`{"a":1}`),
	})
	if err != nil {
		t.Fatalf("fast marshalFrame: %v", err)
	}
	var decoded Frame
	if err := json.Unmarshal(fast, &decoded); err != nil || decoded.ID != 7 || decoded.Method != MethodToolInvoke || string(decoded.Params) != `{"a":1}` {
		t.Fatalf("roundtrip mismatch: %+v err=%v", decoded, err)
	}

	// Non-ASCII method triggers json.Marshal fallback cleanly.
	if _, err := marshalFrame(Frame{JSONRPC: JSONRPCVersion, Method: "tool.中文"}); err != nil {
		t.Fatalf("non-ascii method fallback failed: %v", err)
	}
	// Invalid json.RawMessage params/result must still error like json.Marshal.
	if _, err := marshalFrame(Frame{JSONRPC: JSONRPCVersion, ID: 1, Method: MethodToolInvoke, Params: json.RawMessage(`{bad`)}); err == nil {
		t.Fatal("expected invalid params JSON error")
	}
	if _, err := marshalFrame(Frame{JSONRPC: JSONRPCVersion, ID: 1, Result: json.RawMessage(`{bad`)}); err == nil {
		t.Fatal("expected invalid result JSON error")
	}
}

func BenchmarkIsSupportedMethod(b *testing.B) {
	methods := []string{MethodToolInvoke, MethodSearchQuery, MethodEventDeliver, MethodChannelInbound, "unknown.method"}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = IsSupportedMethod(methods[i%len(methods)])
	}
}

func BenchmarkPeerUDSRoundTrip(b *testing.B) {
	c1, c2 := net.Pipe()
	serverPeer := NewPeer(newUDSTransport(c1, DefaultMaxFrameBytes, 5*time.Second), PeerOptions{
		Handler: func(_ context.Context, _ string, params json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
			return params, nil, nil
		},
	})
	defer serverPeer.Close()

	clientPeer := NewPeer(newUDSTransport(c2, DefaultMaxFrameBytes, 5*time.Second), PeerOptions{})
	defer clientPeer.Close()

	params := json.RawMessage(`{"tool":"vfs.search","query":"quarterly report","limit":10}`)
	ctx := context.Background()

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		res, _, err := clientPeer.Call(ctx, MethodToolInvoke, params)
		if err != nil || len(res) == 0 {
			b.Fatalf("call failed: %v", err)
		}
	}
}
