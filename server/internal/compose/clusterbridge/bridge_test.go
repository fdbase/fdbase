package clusterbridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	"github.com/realchendahuang/fdbase/server/internal/ext/bridge"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/platform/compute"
	platformha "github.com/realchendahuang/fdbase/server/internal/platform/ha"
)

func newTestControlBus(t *testing.T, selfID, secret string, staticPeers map[string]string) *platformha.ControlBus {
	t.Helper()
	cfg, err := pgxpool.ParseConfig("postgres://127.0.0.1:1/unused")
	if err != nil {
		t.Fatalf("parse dummy pgx config: %v", err)
	}
	pool, err := pgxpool.NewWithConfig(context.Background(), cfg)
	if err != nil {
		t.Fatalf("new dummy pgxpool: %v", err)
	}
	t.Cleanup(pool.Close)

	peers := platformha.NewPeerRegistry(selfID, "http://127.0.0.1:8080", staticPeers)
	bus, err := platformha.NewControlBus(platformha.BusConfig{
		DirectPool:    pool,
		NodeID:        selfID,
		Channel:       "fdbase_test_ha",
		Peers:         peers,
		ClusterSecret: secret,
	})
	if err != nil {
		t.Fatalf("NewControlBus: %v", err)
	}
	return bus
}

func TestBridge_SelfLoopAndOfflineProtection(t *testing.T) {
	ctx := context.Background()
	bus := newTestControlBus(t, "ctrl-a", "cluster-secret-1234", map[string]string{
		"ctrl-a": "http://127.0.0.1:18080",
	})

	b := New(
		nil,
		func(_ context.Context, slug string) (*compute.ComputeNode, error) {
			return &compute.ComputeNode{
				Slug:   slug,
				Status: compute.NodeStatusOnline,
				Labels: map[string]any{"connected_control_node": "ctrl-a"},
			}, nil
		},
		func() *platformha.ControlBus { return bus },
		"ctrl-a",
	)

	if b.IsNodeOnline("gpu-1") {
		t.Fatalf("self-owned node not connected locally must not report online via self-loop")
	}
	if nodes := b.ListOnlineNodes(); nodes != nil {
		t.Fatalf("nil local hub: expected nil ListOnlineNodes, got %v", nodes)
	}
	if _, err := b.DispatchRun(ctx, conversations.RemoteDispatchRequest{NodeSlug: "gpu-1"}, nil, nil); !errors.Is(err, bridge.ErrComputeNodeNotConnected) {
		t.Fatalf("self-loop DispatchRun: want ErrComputeNodeNotConnected, got %v", err)
	}
	if err := b.CancelRun(ctx, "gpu-1", "run-1", "stop"); !errors.Is(err, bridge.ErrComputeNodeNotConnected) {
		t.Fatalf("self-loop CancelRun: want ErrComputeNodeNotConnected, got %v", err)
	}
	if _, err := b.ProxyLocalLLM(ctx, "gpu-1", gateway.LocalLLMProxyRequest{Method: "POST", Path: "/v1/chat/completions"}); !errors.Is(err, bridge.ErrComputeNodeNotConnected) {
		t.Fatalf("self-loop ProxyLocalLLM: want ErrComputeNodeNotConnected, got %v", err)
	}
}

func TestBridge_RemoteHAPeerForwarding(t *testing.T) {
	ctx := context.Background()
	const secret = "test-cluster-hmac-secret-999"

	var dispatchMode string
	var cancelStatus int
	var llmStatus int

	peerSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case platformha.InternalNodeDispatchPath:
			if dispatchMode == "http500" {
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte("peer overloaded"))
				return
			}
			w.Header().Set("Content-Type", "text/event-stream")
			w.WriteHeader(http.StatusOK)
			if dispatchMode == "sse_error" {
				fmt.Fprintf(w, "data: %s\n\n", `{"type":"error","error":"remote worker crashed"}`)
				return
			}
			fmt.Fprintf(w, "data: %s\n\n", `{"type":"event","event":{"type":"delta","delta":"hello"}}`)
			fmt.Fprintf(w, "data: %s\n\n", `{"type":"result","result":{"content_md":"hello world"}}`)
			fmt.Fprintf(w, "data: [DONE]\n\n")

		case platformha.InternalNodeCancelPath:
			w.WriteHeader(cancelStatus)
			if cancelStatus != http.StatusOK {
				_, _ = w.Write([]byte("cancel failed"))
			}

		case platformha.InternalNodeLocalLLMPath:
			w.WriteHeader(llmStatus)
			if llmStatus != http.StatusOK {
				_, _ = w.Write([]byte("llm unavailable"))
				return
			}
			_ = json.NewEncoder(w).Encode(gateway.LocalLLMProxyResponse{
				Status:      http.StatusOK,
				ContentType: "application/json",
				Body:        []byte(`{"choices":[]}`),
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer peerSrv.Close()

	bus := newTestControlBus(t, "ctrl-a", secret, map[string]string{
		"ctrl-b": peerSrv.URL,
	})

	b := New(
		bridge.NewComputeNodeWSHub(),
		func(_ context.Context, slug string) (*compute.ComputeNode, error) {
			if slug == "offline-node" {
				return &compute.ComputeNode{Slug: slug, Status: compute.NodeStatusOffline}, nil
			}
			return &compute.ComputeNode{
				Slug:   slug,
				Status: compute.NodeStatusOnline,
				Labels: map[string]any{"connected_control_node": "ctrl-b"},
			}, nil
		},
		func() *platformha.ControlBus { return bus },
		"ctrl-a",
	)

	if !b.IsNodeOnline("remote-gpu") {
		t.Fatalf("expected remote-gpu on ctrl-b to report online")
	}
	if b.IsNodeOnline("offline-node") {
		t.Fatalf("offline-node must not report online")
	}

	dispatchMode = "ok"
	var gotEvents []conversations.RunEvent
	res, err := b.DispatchRun(ctx, conversations.RemoteDispatchRequest{NodeSlug: "remote-gpu", RunID: "r1"}, func(ev conversations.RunEvent) {
		gotEvents = append(gotEvents, ev)
	}, nil)
	if err != nil {
		t.Fatalf("DispatchRun ok failed: %v", err)
	}
	if len(gotEvents) != 1 || res.ContentMD != "hello world" {
		t.Fatalf("unexpected DispatchRun output: events=%v res=%+v", gotEvents, res)
	}

	dispatchMode = "sse_error"
	if _, err := b.DispatchRun(ctx, conversations.RemoteDispatchRequest{NodeSlug: "remote-gpu", RunID: "r2"}, nil, nil); err == nil {
		t.Fatalf("expected error on SSE error frame")
	}

	dispatchMode = "http500"
	if _, err := b.DispatchRun(ctx, conversations.RemoteDispatchRequest{NodeSlug: "remote-gpu", RunID: "r3"}, nil, nil); err == nil {
		t.Fatalf("expected error on HTTP 500 from peer")
	}

	cancelStatus = http.StatusOK
	if err := b.CancelRun(ctx, "remote-gpu", "r1", "user_cancel"); err != nil {
		t.Fatalf("CancelRun ok failed: %v", err)
	}
	cancelStatus = http.StatusBadGateway
	if err := b.CancelRun(ctx, "remote-gpu", "r1", "user_cancel"); err == nil {
		t.Fatalf("expected CancelRun error on 502")
	}

	llmStatus = http.StatusOK
	llmResp, err := b.ProxyLocalLLM(ctx, "remote-gpu", gateway.LocalLLMProxyRequest{
		RequestID: "req-1",
		Engine:    "ollama",
		Method:    "POST",
		Path:      "/v1/chat/completions",
	})
	if err != nil || llmResp.Status != http.StatusOK {
		t.Fatalf("ProxyLocalLLM ok failed: resp=%+v err=%v", llmResp, err)
	}
	llmStatus = http.StatusServiceUnavailable
	if _, err := b.ProxyLocalLLM(ctx, "remote-gpu", gateway.LocalLLMProxyRequest{RequestID: "req-2"}); err == nil {
		t.Fatalf("expected ProxyLocalLLM error on 503")
	}
}
