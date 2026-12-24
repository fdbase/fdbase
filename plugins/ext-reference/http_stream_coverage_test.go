package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk/wireclient"
)

func TestReferencePlugin_HTTPStreamFullLifecycleReconnectAndWireEdges(t *testing.T) {
	pCustom := NewReferencePlugin(Config{Slug: "custom-plugin"})
	provs := pCustom.resourceProviderNames()
	if len(provs) != 1 || provs[0] != "ext:custom-plugin" {
		t.Fatalf("unexpected resourceProviderNames: %v", provs)
	}

	type mockSession struct {
		send  chan string
		close chan struct{}
	}
	var (
		mu         sync.Mutex
		sessions   = map[string]*mockSession{}
		connCount  atomic.Int32
		invVerSeen atomic.Int32
		dupIDSeen  atomic.Int32
	)
	streamSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method {
		case http.MethodGet:
			seq := connCount.Add(1)
			sid := "s-" + string(rune('0'+seq))
			ms := &mockSession{send: make(chan string, 32), close: make(chan struct{})}
			mu.Lock()
			sessions[sid] = ms
			mu.Unlock()

			w.Header().Set("Content-Type", "text/event-stream")
			w.Header().Set(wireclient.HeaderWireSession, sid)
			w.WriteHeader(http.StatusOK)
			fl := w.(http.Flusher)
			fl.Flush()
			for {
				select {
				case <-r.Context().Done():
					return
				case <-ms.close:
					return
				case block := <-ms.send:
					_, _ = io.WriteString(w, block)
					fl.Flush()
				}
			}
		case http.MethodPost:
			sid := r.Header.Get(wireclient.HeaderWireSession)
			mu.Lock()
			ms := sessions[sid]
			mu.Unlock()
			if ms == nil {
				http.Error(w, "not found", http.StatusNotFound)
				return
			}
			body, _ := io.ReadAll(r.Body)
			var f wireclient.Frame
			_ = json.Unmarshal(body, &f)
			switch {
			case f.Method == wireclient.MethodPluginRegister:
				ack, _ := json.Marshal(wireclient.Frame{JSONRPC: wireclient.JSONRPCVersion, ID: f.ID, Result: json.RawMessage(`{"accepted":true}`)})
				ms.send <- "event: frame\ndata: " + string(ack) + "\n\n"
				if sid == "s-1" {
					ms.send <- "event: frame\ndata: {\"jsonrpc\":\"2.0\"}\n\n"
					ms.send <- "event: frame\ndata: {\"jsonrpc\":\"1.0\",\"id\":55,\"method\":\"tool.list\"}\n\n"
					slowP, _ := json.Marshal(extsdk.ToolInvocation{ToolName: "ext_ref_echo", Arguments: json.RawMessage(`{"message":"s","delay_ms":400}`)})
					f1, _ := json.Marshal(wireclient.Frame{JSONRPC: wireclient.JSONRPCVersion, ID: 88, Method: wireclient.MethodToolInvoke, Params: slowP})
					ms.send <- "event: frame\ndata: " + string(f1) + "\n\n"
					ms.send <- "event: frame\ndata: " + string(f1) + "\n\n"
				}
			case f.ID == 55 && f.Error != nil && f.Error.Code == wireclient.CodeInvalidRequest:
				invVerSeen.Add(1)
			case f.ID == 88 && f.Error != nil && f.Error.Code == wireclient.CodeInvalidRequest:
				dupIDSeen.Add(1)
				close(ms.close)
			case f.Method == wireclient.MethodPluginHealth:
				ack, _ := json.Marshal(wireclient.Frame{JSONRPC: wireclient.JSONRPCVersion, ID: f.ID, Result: json.RawMessage(`{"ok":true}`)})
				ms.send <- "event: frame\ndata: " + string(ack) + "\n\n"
			}
			w.WriteHeader(http.StatusAccepted)
		case http.MethodDelete:
			w.WriteHeader(http.StatusNoContent)
		}
	}))
	defer streamSrv.Close()

	p1 := NewReferencePlugin(Config{
		Slug:              "ext-reference",
		Transport:         string(extsdk.TransportStreamableHTTP),
		Endpoint:          streamSrv.URL,
		Token:             "tok-stream",
		HeartbeatInterval: time.Hour,
	})
	if err := p1.Run(context.Background()); err != nil {
		t.Fatalf("streamable_http session 1 unexpected err: %v", err)
	}
	if invVerSeen.Load() < 1 || dupIDSeen.Load() < 1 {
		t.Fatalf("expected invalid version (%d) and dup ID (%d) error replies", invVerSeen.Load(), dupIDSeen.Load())
	}

	ctx2, cancel2 := context.WithCancel(context.Background())
	p2 := NewReferencePlugin(Config{
		Slug:              "ext-reference",
		Transport:         string(extsdk.TransportStreamableHTTP),
		Endpoint:          streamSrv.URL,
		Token:             "tok-stream",
		HeartbeatInterval: 40 * time.Millisecond,
	})
	done2 := make(chan error, 1)
	go func() { done2 <- p2.Run(ctx2) }()
	select {
	case <-p2.Ready():
	case <-time.After(2 * time.Second):
		t.Fatal("p2 did not become ready on Streamable HTTP reconnect")
	}
	time.Sleep(60 * time.Millisecond)
	cancel2()
	if err := <-done2; err != nil {
		t.Fatalf("streamable_http reconnect session 2 err: %v", err)
	}
}
