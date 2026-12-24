package wire

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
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

func BenchmarkUnmarshalFrameFastVsStd(b *testing.B) {
	payload := json.RawMessage(`{"data":"` + strings.Repeat("x", 16*1024) + `"}`)
	raw, err := marshalFrame(Frame{
		JSONRPC: JSONRPCVersion,
		ID:      12345,
		Method:  MethodToolInvoke,
		Params:  payload,
	})
	if err != nil {
		b.Fatal(err)
	}

	b.Run("unmarshalFrame_16KB", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			var f Frame
			if err := unmarshalFrame(raw, &f); err != nil {
				b.Fatal(err)
			}
		}
	})
	b.Run("jsonUnmarshal_16KB", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			var f Frame
			if err := json.Unmarshal(raw, &f); err != nil {
				b.Fatal(err)
			}
		}
	})
}

func BenchmarkWireV2_HTTPStream_1KB(b *testing.B) {
	ctx := context.Background()
	hub := NewHub(HubOptions{})
	defer hub.Close()

	ts := httptest.NewServer(HTTPStreamHandler(hub, nil, PeerOptions{}))
	defer ts.Close()

	client, err := DialHTTPStream(ctx, ts.URL, "", PeerOptions{
		Handler: func(_ context.Context, _ string, params json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
			return params, nil, nil
		},
	})
	if err != nil {
		b.Fatalf("DialHTTPStream: %v", err)
	}
	defer client.Close()

	regPayload, _ := json.Marshal(RegisterParams{PluginSlug: "bench-http"})
	if _, _, err := client.Call(ctx, MethodPluginRegister, regPayload); err != nil {
		b.Fatalf("register: %v", err)
	}

	payload := json.RawMessage(`{"data":"` + strings.Repeat("x", 1012) + `"}`)
	if _, _, err := hub.Call(ctx, "bench-http", MethodToolCall, payload); err != nil {
		b.Fatalf("warmup: %v", err)
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, _, err := hub.Call(ctx, "bench-http", MethodToolCall, payload); err != nil {
			b.Fatalf("call: %v", err)
		}
	}
}

type discardFlushWriter struct{}

func (discardFlushWriter) Header() http.Header         { return nil }
func (discardFlushWriter) Write(p []byte) (int, error) { return len(p), nil }
func (discardFlushWriter) WriteHeader(int)             {}
func (discardFlushWriter) Flush()                      {}

func BenchmarkWriteSSEEvent_1KB(b *testing.B) {
	w := discardFlushWriter{}
	payload := []byte(`{"jsonrpc":"2.0","id":42,"method":"tool.call","params":{"data":"` + strings.Repeat("x", 960) + `"}}`)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if err := writeSSEEvent(w, w, sseEventFrame, payload); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkReadSSEFrame_1KB(b *testing.B) {
	wireBlock := []byte("event: frame\ndata: {\"jsonrpc\":\"2.0\",\"id\":42,\"method\":\"tool.call\",\"params\":{\"data\":\"" + strings.Repeat("x", 960) + "\"}}\n\n")
	var sr bytes.Reader
	br := bufio.NewReaderSize(&sr, 4096)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		sr.Reset(wireBlock)
		br.Reset(&sr)
		ev, data, err := readSSEFrame(br, DefaultMaxFrameBytes)
		if err != nil && err != io.EOF {
			b.Fatal(err)
		}
		if ev != sseEventFrame || len(data) == 0 {
			b.Fatalf("unexpected frame: %q %d", ev, len(data))
		}
	}
}

func BenchmarkExtractPluginToken(b *testing.B) {
	req := httptest.NewRequest(http.MethodPost, "/api/v1/ext/wire", nil)
	req.Header.Set(HeaderPluginToken, "fdb_plug_secret_token_0123456789abcdef")
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if tok := ExtractPluginToken(req); tok == "" {
			b.Fatal("empty token")
		}
	}
}
