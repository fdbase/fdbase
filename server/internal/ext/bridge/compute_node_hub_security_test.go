package bridge

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
)

func TestComputeNodeWSHub_MixedCaseSlugCanonicalizationAndDisconnect(t *testing.T) {
	hub := NewComputeNodeWSHub()
	srv := startTestComputeNodeServer(t, hub, func(_ context.Context, _ string, _ *http.Request) error {
		return nil
	})

	// Dial using mixed-case slug "My-Node".
	conn := dialComputeNodeWS(t, srv, "My-Node", "fdbnode_tok")

	deadline := time.Now().Add(2 * time.Second)
	for !hub.IsNodeOnline("my-node") && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if !hub.IsNodeOnline("my-node") {
		t.Fatalf("expected mixed-case WS node 'My-Node' to be canonicalized and visible as 'my-node'")
	}

	// Disconnecting via lowercase "my-node" MUST immediately close the tunnel with 4401.
	readErrCh := make(chan error, 1)
	go func() {
		readCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_, _, err := conn.Read(readCtx)
		readErrCh <- err
	}()
	if !hub.DisconnectNode("my-node", int(StatusCodeAuthRevoked), "node_revoked") {
		t.Fatalf("DisconnectNode('my-node') missed mixed-case WS connection 'My-Node'")
	}

	readErr := <-readErrCh
	if websocket.CloseStatus(readErr) != StatusCodeAuthRevoked {
		t.Fatalf("expected close code %d, got %d (err=%v)", StatusCodeAuthRevoked, websocket.CloseStatus(readErr), readErr)
	}
}

func TestComputeNodeWSHub_AcceptPostInsertReverifyClosesDeleteRace(t *testing.T) {
	hub := NewComputeNodeWSHub()
	var calls atomic.Int32
	srv := startTestComputeNodeServer(t, hub, func(_ context.Context, _ string, _ *http.Request) error {
		// 1st call (pre-upgrade) succeeds; 2nd call (post-insert re-verify) simulates concurrent DELETE.
		if calls.Add(1) == 1 {
			return nil
		}
		return errors.New("node deleted during handshake")
	})

	conn := dialComputeNodeWS(t, srv, "race-del-node", "fdbnode_tok")

	readCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_, _, readErr := conn.Read(readCtx)
	if websocket.CloseStatus(readErr) != StatusCodeAuthRevoked {
		t.Fatalf("expected post-insert re-verify failure to close WS with %d, got %d (err=%v)",
			StatusCodeAuthRevoked, websocket.CloseStatus(readErr), readErr)
	}
	if hub.IsNodeOnline("race-del-node") {
		t.Fatalf("node deleted during WS accept race must NOT remain online in hub")
	}
}

func TestComputeNodeWSHub_OversizedRunContentIsBounded(t *testing.T) {
	hub := NewComputeNodeWSHub()
	srv := startTestComputeNodeServer(t, hub, nil)
	conn := dialComputeNodeWS(t, srv, "oom-node", "tok")

	deadline := time.Now().Add(2 * time.Second)
	for !hub.IsNodeOnline("oom-node") && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if !hub.IsNodeOnline("oom-node") {
		t.Fatal("oom-node did not come online")
	}

	// Stream 6 MiB of text_delta chunks (> 4 MiB cap), then complete without content_md.
	const chunkSize = 256 * 1024
	const totalChunks = 24 // 6 MiB total
	chunk := strings.Repeat("A", chunkSize)

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, data, err := conn.Read(ctx)
		if err != nil {
			return
		}
		var f NodeRPCFrame
		if json.Unmarshal(data, &f) != nil || f.Method != MethodRunDispatch {
			return
		}
		var p struct {
			RunID string `json:"run_id"`
		}
		_ = json.Unmarshal(f.Params, &p)
		ack, _ := json.Marshal(map[string]any{
			"jsonrpc": "2.0",
			"id":      f.ID,
			"result":  map[string]any{"run_id": p.RunID, "status": "dispatched"},
		})
		_ = conn.Write(ctx, websocket.MessageText, ack)

		for i := 0; i < totalChunks; i++ {
			ev, _ := json.Marshal(map[string]any{
				"jsonrpc": "2.0",
				"method":  MethodRunEvent,
				"params": map[string]any{
					"run_id":  p.RunID,
					"seq":     i + 1,
					"kind":    "text_delta",
					"payload": map[string]any{"delta": chunk},
				},
			})
			_ = conn.Write(ctx, websocket.MessageText, ev)
		}
		done, _ := json.Marshal(map[string]any{
			"jsonrpc": "2.0",
			"method":  MethodRunEvent,
			"params": map[string]any{
				"run_id":  p.RunID,
				"seq":     totalChunks + 1,
				"kind":    "completed",
				"payload": map[string]any{},
			},
		})
		_ = conn.Write(ctx, websocket.MessageText, done)
	}()

	res, err := hub.DispatchRun(context.Background(), drivers.RemoteDispatchRequest{
		NodeSlug: "oom-node",
		RunID:    "run-oom-1",
		Engine:   "opencode",
		Prompt:   "flood",
	}, nil, nil)
	if err != nil {
		t.Fatalf("DispatchRun failed: %v", err)
	}
	const maxAllowed = 4 << 20
	if len(res.ContentMD) > maxAllowed {
		t.Fatalf("expected rs.content bounded to <= %d bytes, got %d bytes", maxAllowed, len(res.ContentMD))
	}
	if len(res.ContentMD) == 0 {
		t.Fatalf("expected non-empty bounded content")
	}
}

func TestComputeNodeWSHub_PermissionRequestConcurrencyBounded(t *testing.T) {
	hub := NewComputeNodeWSHub()
	srv := startTestComputeNodeServer(t, hub, nil)
	conn := dialComputeNodeWS(t, srv, "flood-node", "tok")

	deadline := time.Now().Add(2 * time.Second)
	for !hub.IsNodeOnline("flood-node") && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if !hub.IsNodeOnline("flood-node") {
		t.Fatal("flood-node did not come online")
	}

	var (
		inFlight    atomic.Int32
		maxInFlight atomic.Int32
		release     = make(chan struct{})
	)
	const floodCount = 40

	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_, data, err := conn.Read(ctx)
		if err != nil {
			return
		}
		var f NodeRPCFrame
		if json.Unmarshal(data, &f) != nil || f.Method != MethodRunDispatch {
			return
		}
		var p struct {
			RunID string `json:"run_id"`
		}
		_ = json.Unmarshal(f.Params, &p)
		ack, _ := json.Marshal(map[string]any{
			"jsonrpc": "2.0",
			"id":      f.ID,
			"result":  map[string]any{"run_id": p.RunID, "status": "dispatched"},
		})
		_ = conn.Write(ctx, websocket.MessageText, ack)

		// Flood 40 concurrent permission requests before releasing any.
		for i := 0; i < floodCount; i++ {
			reqFrame, _ := json.Marshal(map[string]any{
				"jsonrpc": "2.0",
				"id":      i + 1,
				"method":  MethodRunPermissionRequest,
				"params": map[string]any{
					"run_id":    p.RunID,
					"tool_name": "bash",
					"summary":   "flood",
				},
			})
			_ = conn.Write(ctx, websocket.MessageText, reqFrame)
		}
		time.Sleep(150 * time.Millisecond)
		close(release)
		time.Sleep(100 * time.Millisecond)
		done, _ := json.Marshal(map[string]any{
			"jsonrpc": "2.0",
			"method":  MethodRunEvent,
			"params": map[string]any{
				"run_id":  p.RunID,
				"seq":     1,
				"kind":    "completed",
				"payload": map[string]any{"content_md": "ok"},
			},
		})
		_ = conn.Write(ctx, websocket.MessageText, done)
	}()

	_, err := hub.DispatchRun(context.Background(), drivers.RemoteDispatchRequest{
		NodeSlug: "flood-node",
		RunID:    "run-flood-1",
		Engine:   "opencode",
		Prompt:   "hi",
	}, nil, func(ctx context.Context, _ drivers.HITLPermissionRequest) (drivers.HITLPermissionDecision, error) {
		cur := inFlight.Add(1)
		defer inFlight.Add(-1)
		for {
			prev := maxInFlight.Load()
			if cur <= prev || maxInFlight.CompareAndSwap(prev, cur) {
				break
			}
		}
		select {
		case <-release:
		case <-ctx.Done():
		}
		return drivers.HITLPermissionDecision{Approved: true}, nil
	})
	if err != nil {
		t.Fatalf("DispatchRun failed: %v", err)
	}
	if got := maxInFlight.Load(); got > 16 {
		t.Fatalf("expected concurrent permission request handlers bounded (<=16), got %d in-flight simultaneously", got)
	}
}

func TestComputeNodeWSHub_CapabilitiesCallbackCoalescedAndBounded(t *testing.T) {
	var (
		inFlight    atomic.Int32
		maxInFlight atomic.Int32
		lastName    atomic.Value
		doneCh      = make(chan struct{})
		release     = make(chan struct{})
		firstOnce   atomic.Bool
	)
	hub := NewComputeNodeWSHub(
		WithOnNodeCapabilities(func(_ context.Context, node drivers.OnlineComputeNode) {
			cur := inFlight.Add(1)
			defer inFlight.Add(-1)
			for {
				prev := maxInFlight.Load()
				if cur <= prev || maxInFlight.CompareAndSwap(prev, cur) {
					break
				}
			}
			if firstOnce.CompareAndSwap(false, true) {
				<-release
			}
			lastName.Store(node.Name)
			if node.Name == "cap-final-30" {
				select {
				case <-doneCh:
				default:
					close(doneCh)
				}
			}
		}),
	)
	srv := startTestComputeNodeServer(t, hub, nil)
	conn := dialComputeNodeWS(t, srv, "cap-flood-node", "tok")

	for i := 1; i <= 30; i++ {
		name := "cap-mid"
		if i == 30 {
			name = "cap-final-30"
		}
		writeNodeJSON(t, conn, map[string]any{
			"jsonrpc": "2.0",
			"method":  MethodNodeRegisterCapabilities,
			"params": NodeCapabilitiesPayload{
				Slug: "cap-flood-node",
				Name: name,
			},
		})
	}
	time.Sleep(50 * time.Millisecond)
	close(release)

	select {
	case <-doneCh:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for coalesced final capability update (last=%v)", lastName.Load())
	}
	if got := maxInFlight.Load(); got > 1 {
		t.Fatalf("expected onCapabilities callbacks coalesced to max 1 concurrent goroutine, got %d", got)
	}
}
