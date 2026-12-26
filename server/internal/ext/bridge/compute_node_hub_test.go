package bridge

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
)

func startTestComputeNodeServer(t *testing.T, hub *ComputeNodeWSHub, auth ComputeNodeAuthVerifier) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Path format: /api/v1/compute-nodes/{slug}/ws
		parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
		slug := ""
		if len(parts) >= 4 {
			slug = parts[3]
		}
		_ = hub.AcceptNode(w, r, slug, auth)
	}))
	t.Cleanup(func() {
		_ = hub.Close()
		srv.Close()
	})
	return srv
}

func dialComputeNodeWS(t *testing.T, srv *httptest.Server, slug, token string) *websocket.Conn {
	t.Helper()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/v1/compute-nodes/" + slug + "/ws"
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	headers := http.Header{}
	if token != "" {
		headers.Set("Authorization", "Bearer "+token)
	}
	conn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{HTTPHeader: headers})
	if err != nil {
		t.Fatalf("dial compute node ws: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close(websocket.StatusNormalClosure, "test done") })
	return conn
}

func writeNodeJSON(t *testing.T, conn *websocket.Conn, v any) {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal node frame: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := conn.Write(ctx, websocket.MessageText, raw); err != nil {
		t.Fatalf("write node frame: %v", err)
	}
}

func readNodeFrame(t *testing.T, conn *websocket.Conn) NodeRPCFrame {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_, data, err := conn.Read(ctx)
	if err != nil {
		t.Fatalf("read node frame: %v", err)
	}
	var f NodeRPCFrame
	if err := json.Unmarshal(data, &f); err != nil {
		t.Fatalf("unmarshal node frame: %v", err)
	}
	return f
}

func TestComputeNodeWSHub_AuthAndRegisterCapabilities(t *testing.T) {
	capSeen := make(chan drivers.OnlineComputeNode, 1)
	hub := NewComputeNodeWSHub(
		WithOnNodeCapabilities(func(_ context.Context, node drivers.OnlineComputeNode) {
			capSeen <- node
		}),
	)
	auth := func(_ context.Context, slug string, r *http.Request) error {
		if r.Header.Get("Authorization") != "Bearer fdbnode_valid" {
			return errors.New("invalid token")
		}
		return nil
	}
	srv := startTestComputeNodeServer(t, hub, auth)

	// Invalid token must be rejected before WS upgrade.
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/api/v1/compute-nodes/mac-1/ws"
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if _, resp, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": []string{"Bearer wrong"}},
	}); err == nil || (resp != nil && resp.StatusCode != http.StatusUnauthorized) {
		t.Fatalf("expected 401 unauthorized, got err=%v resp=%v", err, resp)
	}

	// Valid token connects and registers capabilities.
	conn := dialComputeNodeWS(t, srv, "mac-1", "fdbnode_valid")
	writeNodeJSON(t, conn, map[string]any{
		"jsonrpc": "2.0",
		"id":      "cap-1",
		"method":  MethodNodeRegisterCapabilities,
		"params": NodeCapabilitiesPayload{
			Slug:            "mac-1",
			Name:            "Mac Studio",
			Kind:            "desktop_local",
			ProtocolVersion: "1.0",
			MaxSlots:        4,
			InstalledAgents: []drivers.RemoteInstalledAgent{
				{ID: "opencode", DisplayName: "OpenCode", Available: true, AuthReady: true, Version: "1.2.0"},
			},
			LocalModels: []drivers.RemoteLocalModel{
				{Engine: "ollama", Status: "online", Models: []string{"qwen2.5:14b"}},
			},
		},
	})

	ack := readNodeFrame(t, conn)
	if ack.Error != nil {
		t.Fatalf("unexpected register_capabilities error: %v", ack.Error)
	}

	select {
	case snap := <-capSeen:
		if snap.Slug != "mac-1" || len(snap.InstalledAgents) != 1 || len(snap.LocalModels) != 1 {
			t.Fatalf("unexpected capability snapshot: %+v", snap)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for OnNodeCapabilities callback")
	}

	nodes := hub.ListOnlineNodes()
	if len(nodes) != 1 || nodes[0].Slug != "mac-1" || !hub.IsNodeOnline("mac-1") {
		t.Fatalf("expected mac-1 online, got %+v", nodes)
	}
}

func TestComputeNodeWSHub_DispatchStreamPermissionAndLocalLLMProxy(t *testing.T) {
	hub := NewComputeNodeWSHub()
	srv := startTestComputeNodeServer(t, hub, nil)
	conn := dialComputeNodeWS(t, srv, "gpu-box", "tok")

	// Wait until hub registers the node.
	deadline := time.Now().Add(2 * time.Second)
	for !hub.IsNodeOnline("gpu-box") && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if !hub.IsNodeOnline("gpu-box") {
		t.Fatal("gpu-box did not come online")
	}

	// Simulate remote node handling run.dispatch, permission request, streaming events, and local_llm.proxy.
	go func() {
		for {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			_, data, err := conn.Read(ctx)
			cancel()
			if err != nil {
				return
			}
			var f NodeRPCFrame
			if json.Unmarshal(data, &f) != nil {
				continue
			}
			switch f.Method {
			case MethodRunDispatch:
				var p struct {
					RunID string `json:"run_id"`
				}
				_ = json.Unmarshal(f.Params, &p)
				// Ack as dispatched (async streaming mode).
				b, _ := json.Marshal(map[string]any{
					"jsonrpc": "2.0",
					"id":      f.ID,
					"result":  map[string]any{"run_id": p.RunID, "status": "dispatched"},
				})
				_ = conn.Write(context.Background(), websocket.MessageText, b)

				// Ask server for permission.
				permReq, _ := json.Marshal(map[string]any{
					"jsonrpc": "2.0",
					"id":      "perm-node-1",
					"method":  MethodRunPermissionRequest,
					"params": map[string]any{
						"run_id":    p.RunID,
						"tool_name": "write_file",
						"summary":   "Write output.md",
					},
				})
				_ = conn.Write(context.Background(), websocket.MessageText, permReq)

				// Read permission response from server.
				_, respBytes, rErr := conn.Read(context.Background())
				if rErr != nil {
					return
				}
				var permResp NodeRPCFrame
				_ = json.Unmarshal(respBytes, &permResp)
				var dec struct {
					Approved bool `json:"approved"`
				}
				_ = json.Unmarshal(permResp.Result, &dec)

				text := "DENIED"
				if dec.Approved {
					text = "Hello from remote GPU node!"
				}
				ev1, _ := json.Marshal(map[string]any{
					"jsonrpc": "2.0",
					"method":  MethodRunEvent,
					"params": map[string]any{
						"run_id":  p.RunID,
						"seq":     1,
						"kind":    "text_delta",
						"payload": map[string]any{"delta": text},
					},
				})
				_ = conn.Write(context.Background(), websocket.MessageText, ev1)

				ev2, _ := json.Marshal(map[string]any{
					"jsonrpc": "2.0",
					"method":  MethodRunEvent,
					"params": map[string]any{
						"run_id":  p.RunID,
						"seq":     2,
						"kind":    "completed",
						"payload": map[string]any{"content_md": text},
					},
				})
				_ = conn.Write(context.Background(), websocket.MessageText, ev2)

			case MethodLocalLLMProxy:
				resp, _ := json.Marshal(map[string]any{
					"jsonrpc": "2.0",
					"id":      f.ID,
					"result": map[string]any{
						"status":       200,
						"content_type": "application/json",
						"body":         map[string]any{"models": []string{"llama3.3:70b"}},
					},
				})
				_ = conn.Write(context.Background(), websocket.MessageText, resp)

			case MethodLocalASRTranscribe:
				resp, _ := json.Marshal(map[string]any{
					"jsonrpc": "2.0",
					"id":      f.ID,
					"result": map[string]any{
						"status":       200,
						"content_type": "application/json",
						"body":         map[string]any{"ok": true, "text": "hello world"},
					},
				})
				_ = conn.Write(context.Background(), websocket.MessageText, resp)
			}
		}
	}()

	var (
		mu     sync.Mutex
		deltas []string
	)
	res, err := hub.DispatchRun(
		context.Background(),
		drivers.RemoteDispatchRequest{
			NodeSlug: "gpu-box",
			RunID:    "run-ws-1",
			Engine:   "opencode",
			WorkDir:  "/workspace",
			Prompt:   "hi",
		},
		func(ev drivers.RunEvent) {
			if ev.Type == drivers.RunEventTextDelta {
				mu.Lock()
				deltas = append(deltas, ev.Delta)
				mu.Unlock()
			}
		},
		func(_ context.Context, req drivers.HITLPermissionRequest) (drivers.HITLPermissionDecision, error) {
			if req.ToolName != "write_file" {
				return drivers.HITLPermissionDecision{Approved: false}, nil
			}
			return drivers.HITLPermissionDecision{ApprovalID: "appr-ws-1", Approved: true}, nil
		},
	)
	if err != nil {
		t.Fatalf("DispatchRun failed: %v", err)
	}
	if res.ContentMD != "Hello from remote GPU node!" {
		t.Fatalf("unexpected DispatchRun content: %q", res.ContentMD)
	}

	// Verify local_llm.proxy round-trip.
	proxyResp, err := hub.ProxyLocalLLM(context.Background(), "gpu-box", LocalLLMProxyRequest{
		Engine: "ollama",
		Method: "GET",
		Path:   "/api/tags",
	})
	if err != nil {
		t.Fatalf("ProxyLocalLLM failed: %v", err)
	}
	if proxyResp.Status != 200 || !strings.Contains(string(proxyResp.Body), "llama3.3:70b") {
		t.Fatalf("unexpected ProxyLocalLLM response: %+v", proxyResp)
	}

	// Verify local_asr.transcribe PIPL guardrail rejects cross-meeting voiceprint extraction.
	if _, err := hub.TranscribeLocalASR(context.Background(), "gpu-box", LocalASRTranscribeRequest{
		Action:         "extract_voiceprint",
		AudioTicketURL: "https://fdbase.example.com/api/v1/ext/vfs-stream/tkt-1",
	}); !errors.Is(err, ErrLocalASRVoiceprintForbidden) {
		t.Fatalf("expected ErrLocalASRVoiceprintForbidden for extract_voiceprint, got %v", err)
	}
	enableVP := true
	if _, err := hub.TranscribeLocalASR(context.Background(), "gpu-box", LocalASRTranscribeRequest{
		Action:                       "transcribe",
		AudioTicketURL:               "https://fdbase.example.com/api/v1/ext/vfs-stream/tkt-1",
		EnableCrossMeetingVoiceprint: &enableVP,
	}); !errors.Is(err, ErrLocalASRVoiceprintForbidden) {
		t.Fatalf("expected ErrLocalASRVoiceprintForbidden for enable_cross_meeting_voiceprint=true, got %v", err)
	}

	// Verify local_asr.transcribe round-trip succeeds for scoped ticket transcription.
	asrResp, err := hub.TranscribeLocalASR(context.Background(), "gpu-box", LocalASRTranscribeRequest{
		Action:         "transcribe",
		AudioTicketURL: "https://fdbase.example.com/api/v1/ext/vfs-stream/tkt-1",
		ChannelLayout:  "dual_track_lr",
		Language:       "en",
	})
	if err != nil {
		t.Fatalf("TranscribeLocalASR failed: %v", err)
	}
	if asrResp.Status != 200 || !strings.Contains(string(asrResp.Body), "hello world") {
		t.Fatalf("unexpected TranscribeLocalASR response: %+v", asrResp)
	}
}

func TestComputeNodeWSHub_CancelAndStaleDraining(t *testing.T) {
	offlineCh := make(chan string, 2)
	hub := NewComputeNodeWSHub(
		WithComputeNodeStaleTimeout(180*time.Millisecond),
		WithComputeNodePingInterval(60*time.Millisecond),
		WithComputeNodeWriteTimeout(60*time.Millisecond),
		WithOnNodeOffline(func(slug, reason string) {
			offlineCh <- slug + ":" + reason
		}),
	)
	srv := startTestComputeNodeServer(t, hub, nil)
	conn := dialComputeNodeWS(t, srv, "sleepy-laptop", "tok")

	deadline := time.Now().Add(2 * time.Second)
	for !hub.IsNodeOnline("sleepy-laptop") && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if !hub.IsNodeOnline("sleepy-laptop") {
		t.Fatal("sleepy-laptop failed to come online")
	}

	// Simulate lid-close: do not read from conn (so WS Pong is never sent back).
	// Wait for stale/ping timeout to drain the node automatically.
	select {
	case msg := <-offlineCh:
		if !strings.HasPrefix(msg, "sleepy-laptop:") {
			t.Fatalf("unexpected offline notification: %s", msg)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("expected sleepy-laptop to be drained automatically after stale timeout")
	}

	if hub.IsNodeOnline("sleepy-laptop") {
		t.Fatal("expected sleepy-laptop to be offline after drain")
	}
	_ = conn.Close(websocket.StatusNormalClosure, "cleanup")
}

func TestComputeNodeWSHub_ExternalRunEventObserver(t *testing.T) {
	seen := make(chan ExternalRunEvent, 4)
	mirrored := make(chan ExternalRunEvent, 4)

	hub := NewComputeNodeWSHub(
		WithOnExternalRunEvent(func(ev ExternalRunEvent) {
			seen <- ev
			if ev.ConversationID != "" {
				mirrored <- ev
			}
		}),
	)
	srv := startTestComputeNodeServer(t, hub, nil)
	conn := dialComputeNodeWS(t, srv, "desk-m4-pro", "tok")

	deadline := time.Now().Add(2 * time.Second)
	for !hub.IsNodeOnline("desk-m4-pro") && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if !hub.IsNodeOnline("desk-m4-pro") {
		t.Fatal("desk-m4-pro failed to come online")
	}

	// Emit run.event for an desktop_local run NOT present in nc.runs (not server-dispatched).
	writeNodeJSON(t, conn, map[string]any{
		"jsonrpc": "2.0",
		"method":  MethodRunEvent,
		"params": map[string]any{
			"run_id":          "ext-run-77",
			"conversation_id": "conv-live-watch",
			"seq":             1,
			"kind":            "text_delta",
			"payload":         map[string]any{"delta": "Streaming from MacBook"},
		},
	})
	writeNodeJSON(t, conn, map[string]any{
		"jsonrpc": "2.0",
		"method":  MethodRunEvent,
		"params": map[string]any{
			"run_id": "ext-run-77",
			"seq":    2,
			"kind":   "tool_start",
			"payload": map[string]any{
				"conversation_id": "conv-live-watch",
				"tool_call_id":    "tc-9",
				"tool_name":       "edit_file",
			},
		},
	})
	writeNodeJSON(t, conn, map[string]any{
		"jsonrpc": "2.0",
		"method":  MethodRunEvent,
		"params": map[string]any{
			"run_id":          "ext-run-77",
			"conversation_id": "conv-live-watch",
			"seq":             3,
			"kind":            "tool_result",
			"payload": map[string]any{
				"toolCallId": "tc-10",
				"toolName":   "bash_exec",
			},
		},
	})

	select {
	case ev := <-seen:
		if ev.NodeSlug != "desk-m4-pro" || ev.RunID != "ext-run-77" || ev.ConversationID != "conv-live-watch" {
			t.Fatalf("unexpected first external run event: %+v", ev)
		}
		if ev.Event.Type != drivers.RunEventTextDelta || ev.Event.Delta != "Streaming from MacBook" {
			t.Fatalf("unexpected parsed text_delta event: %+v", ev.Event)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for first external run event")
	}

	select {
	case ev := <-seen:
		if ev.ConversationID != "conv-live-watch" || ev.Event.Type != drivers.RunEventToolStart || ev.Event.ToolName != "edit_file" {
			t.Fatalf("unexpected second external run event: %+v", ev)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for second external run event")
	}

	select {
	case ev := <-seen:
		if ev.ConversationID != "conv-live-watch" || ev.Event.Type != drivers.RunEventToolEnd || ev.Event.ToolCallID != "tc-10" || ev.Event.ToolName != "bash_exec" {
			t.Fatalf("unexpected camelCase tool_result external run event: %+v", ev)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for third external run event")
	}

	// Verify observer mirrored the external run stream events for downstream SSE fan-out.
	select {
	case mEv := <-mirrored:
		if mEv.Event.Type != drivers.RunEventTextDelta || mEv.Event.Delta != "Streaming from MacBook" {
			t.Fatalf("unexpected mirrored event 1: %+v", mEv)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for mirrored event 1")
	}
}
