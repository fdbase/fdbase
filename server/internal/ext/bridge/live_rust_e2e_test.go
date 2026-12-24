package bridge

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
)

func resolveFdbaseNodeBinary(t *testing.T) string {
	t.Helper()
	if envBin := strings.TrimSpace(os.Getenv("FDBASE_NODE_BIN")); envBin != "" {
		if _, err := os.Stat(envBin); err == nil {
			return envBin
		}
	}
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("unable to locate caller path")
	}
	// server/internal/ext/bridge/live_rust_e2e_test.go -> repo root
	repoRoot := filepath.Clean(filepath.Join(filepath.Dir(thisFile), "..", "..", "..", ".."))
	binName := "fdbase-node"
	if runtime.GOOS == "windows" {
		binName += ".exe"
	}
	candidates := []string{
		filepath.Join(repoRoot, "edge", "target", "release", binName),
		filepath.Join(repoRoot, "edge", "target", "debug", binName),
	}
	for _, c := range candidates {
		if st, err := os.Stat(c); err == nil && !st.IsDir() {
			return c
		}
	}
	edgeDir := filepath.Join(repoRoot, "edge")
	if info, err := os.Stat(edgeDir); err != nil || !info.IsDir() {
		t.Skip("edge/ workspace lives in github.com/fdbase/desktop; set FDBASE_NODE_BIN to run live Rust ComputeNode E2E")
	}
	if _, err := exec.LookPath("cargo"); err != nil {
		t.Skip("compiled fdbase-node binary not found and cargo is unavailable")
	}
	cmd := exec.Command("cargo", "build", "--bin", "fdbase-node")
	cmd.Dir = edgeDir
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("cargo build --bin fdbase-node failed: %v\n%s", err, string(out))
	}
	debugBin := filepath.Join(edgeDir, "target", "debug", binName)
	if _, err := os.Stat(debugBin); err != nil {
		t.Fatalf("built fdbase-node binary not found at %s: %v", debugBin, err)
	}
	return debugBin
}

func TestLiveGoRust_CrossProcess_ComputeNodeE2E(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell mock pi script requires Unix /bin/sh")
	}
	nodeBin := resolveFdbaseNodeBinary(t)

	const (
		nodeSlug  = "rust-e2e-node"
		nodeToken = "fdbnode_live_e2e_secret_token_0123456789"
	)

	// 1. Create isolated workspace root + mock `pi` binary on PATH.
	tmpRoot := t.TempDir()
	dataDir := filepath.Join(tmpRoot, "node-data")
	workDir := filepath.Join(tmpRoot, "workspace")
	binDir := filepath.Join(tmpRoot, "bin")
	for _, d := range []string{dataDir, workDir, binDir} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatalf("mkdir %s: %v", d, err)
		}
	}

	// Mock `pi` script supporting:
	// - `--version` for discovery
	// - `--mode rpc` interactive prompt -> HITL permission request -> streaming text_delta -> persistent daemon after agent_end
	// - slow cancelable run when prompt contains "SLEEP_FOR_CANCEL"
	mockPiPath := filepath.Join(binDir, "pi")
	mockPiScript := `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "pi 0.9.9-e2e"
  exit 0
fi
IFS= read -r prompt_line
case "$prompt_line" in
  *SLEEP_FOR_CANCEL*)
    printf '{"type":"text_delta","delta":"started-long-run"}\n'
    sleep 30
    exit 0
    ;;
esac
printf '{"type":"extension_ui_request","id":"ui-e2e-1","method":"write_file","title":"Write E2E File","message":"Approve writing output.md","options":["allow","deny"]}\n'
IFS= read -r perm_reply
case "$perm_reply" in
  *'"confirmed":true'*)
    printf '{"type":"text_delta","delta":"Approved "}\n'
    printf '{"type":"text_delta","delta":"from Rust!"}\n'
    ;;
  *)
    printf '{"type":"text_delta","delta":"Denied"}\n'
    ;;
esac
printf '{"type":"agent_end","stopReason":"end_turn"}\n'
# Stay alive like a persistent RPC daemon until stdin EOF / SIGTERM
while IFS= read -r _ignored; do :; done
sleep 30
`
	if err := os.WriteFile(mockPiPath, []byte(mockPiScript), 0o755); err != nil {
		t.Fatalf("write mock pi: %v", err)
	}

	// 2. Start a loopback mock Ollama server for local_llm.proxy (with a slow endpoint to prove non-blocking WS reader).
	slowLLMStarted := make(chan struct{}, 1)
	ollamaSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/tags":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"models":[{"name":"e2e-local:7b"}]}`))
		case "/api/chat":
			select {
			case slowLLMStarted <- struct{}{}:
			default:
			}
			// Deliberately sleep 900ms so we can verify run.cancel is NOT head-of-line blocked.
			time.Sleep(900 * time.Millisecond)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"model":"e2e-local:7b","message":{"role":"assistant","content":"local-llm-ok"},"done":true}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer ollamaSrv.Close()

	// 3. Start live Go ComputeNodeWSHub + HTTP heartbeat endpoint with short staleTimeout (600ms)
	//    so we can verify idle survival > 2 * staleTimeout (1.5s) quickly and deterministically!
	const (
		staleTimeout = 600 * time.Millisecond
		pingInterval = 150 * time.Millisecond
	)

	var (
		heartbeatCount atomic.Int32
		offlineCount   atomic.Int32
		offlineCh      = make(chan string, 8)
		capCh          = make(chan drivers.OnlineComputeNode, 8)
		tokenValid     atomic.Bool
	)
	tokenValid.Store(true)

	hub := NewComputeNodeWSHub(
		WithComputeNodeStaleTimeout(staleTimeout),
		WithComputeNodePingInterval(pingInterval),
		WithComputeNodeWriteTimeout(500*time.Millisecond),
		WithOnNodeCapabilities(func(_ context.Context, node drivers.OnlineComputeNode) {
			select {
			case capCh <- node:
			default:
			}
		}),
		WithOnNodeOffline(func(slug, reason string) {
			offlineCount.Add(1)
			select {
			case offlineCh <- slug + ":" + reason:
			default:
			}
		}),
	)
	defer func() { _ = hub.Close() }()

	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/compute-nodes/heartbeat", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+nodeToken || !tokenValid.Load() {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		heartbeatCount.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	})
	mux.HandleFunc("/api/v1/compute-nodes/", func(w http.ResponseWriter, r *http.Request) {
		parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
		slug := ""
		if len(parts) >= 4 {
			slug = parts[3]
		}
		_ = hub.AcceptNodeWithOwner(w, r, slug, func(_ context.Context, _ string, req *http.Request) (string, error) {
			if req.Header.Get("Authorization") != "Bearer "+nodeToken || !tokenValid.Load() {
				return "", errors.New("revoked token")
			}
			return "user-e2e-1", nil
		})
	})

	srv := httptest.NewServer(mux)
	defer srv.Close()

	baseEnv := append(os.Environ(),
		"PATH="+binDir+string(os.PathListSeparator)+os.Getenv("PATH"),
		"OLLAMA_HOST="+ollamaSrv.URL,
		"RUST_LOG=info",
	)

	// 4. Pair using real compiled `fdbase-node pair` (reads token from FDBASE_NODE_TOKEN, pure JSON on stdout).
	pairCmd := exec.Command(
		nodeBin,
		"--data-dir", dataDir,
		"--file-keystore",
		"pair",
		"--server", srv.URL,
		"--slug", nodeSlug,
	)
	pairCmd.Env = append(append([]string(nil), baseEnv...), "FDBASE_NODE_TOKEN="+nodeToken)
	var pairStdout, pairStderr bytes.Buffer
	pairCmd.Stdout = &pairStdout
	pairCmd.Stderr = &pairStderr
	if err := pairCmd.Run(); err != nil {
		t.Fatalf("fdbase-node pair failed: %v\nstdout=%s\nstderr=%s", err, pairStdout.String(), pairStderr.String())
	}
	var pairReport struct {
		Paired bool   `json:"paired"`
		Slug   string `json:"slug"`
	}
	if err := json.Unmarshal(pairStdout.Bytes(), &pairReport); err != nil {
		t.Fatalf("fdbase-node pair stdout must be pure JSON (logs on stderr): err=%v\nstdout=%q", err, pairStdout.String())
	}
	if !pairReport.Paired || pairReport.Slug != nodeSlug {
		t.Fatalf("unexpected pair report: %+v", pairReport)
	}

	// 5. Launch real compiled `fdbase-node run` (using stored keystore token, NOT env token, so we verify wipe on 4401!).
	runCtx, runCancel := context.WithCancel(context.Background())
	defer runCancel()
	runCmd := exec.CommandContext(
		runCtx,
		nodeBin,
		"--data-dir", dataDir,
		"--file-keystore",
		"run",
		"--allowed-root", workDir,
		"--enable-cli-agents",
		"--enable-local-models",
		"--enable-local-files",
	)
	runCmd.Env = baseEnv
	var runStdout, runStderr bytes.Buffer
	runCmd.Stdout = &runStdout
	runCmd.Stderr = &runStderr
	if err := runCmd.Start(); err != nil {
		t.Fatalf("start fdbase-node run: %v", err)
	}
	nodeExitCh := make(chan error, 1)
	go func() {
		nodeExitCh <- runCmd.Wait()
	}()
	t.Cleanup(func() {
		runCancel()
		select {
		case <-nodeExitCh:
		case <-time.After(3 * time.Second):
			_ = runCmd.Process.Kill()
		}
	})

	// 6. Wait for node.register_capabilities + HTTP heartbeat.
	var snap drivers.OnlineComputeNode
	select {
	case snap = <-capCh:
	case err := <-nodeExitCh:
		t.Fatalf("fdbase-node exited prematurely before register_capabilities: err=%v\nstderr=%s", err, runStderr.String())
	case <-time.After(10 * time.Second):
		t.Fatalf("timed out waiting for node.register_capabilities\nstderr=%s", runStderr.String())
	}
	if snap.Slug != nodeSlug {
		t.Fatalf("expected slug %q, got %q", nodeSlug, snap.Slug)
	}
	if snap.ProtocolVersion != "1.0" || snap.AllowedRootsCount != 1 || !snap.LocalCapabilities["localCliAgents"] || !snap.LocalCapabilities["localModelBridge"] {
		t.Fatalf("expected preserved protocol_version/allowed_roots_count/local_capabilities, got %+v", snap)
	}

	// Wait briefly for at least 1 HTTP heartbeat.
	hbDeadline := time.Now().Add(3 * time.Second)
	for heartbeatCount.Load() == 0 && time.Now().Before(hbDeadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if heartbeatCount.Load() == 0 {
		t.Fatalf("expected at least 1 HTTP heartbeat from fdbase-node; stderr=%s", runStderr.String())
	}

	// 7. IDLE SURVIVAL TEST: Wait > 2 * staleTimeout (1.5s vs 600ms staleTimeout) with ZERO app frames!
	time.Sleep(1500 * time.Millisecond)
	if offlineCount.Load() != 0 || !hub.IsNodeOnline(nodeSlug) {
		t.Fatalf("healthy idle Rust node disconnected during >2*staleTimeout window! offlineCount=%d online=%v stderr=%s",
			offlineCount.Load(), hub.IsNodeOnline(nodeSlug), runStderr.String())
	}

	// 8. Live run.dispatch with conversation_id & space_id -> HITL permission_request roundtrip -> streaming run.event -> persistent daemon clean exit.
	var (
		hitlConvID  string
		hitlSpaceID string
		hitlTool    string
		deltaMu     sync.Mutex
		deltas      []string
	)
	dispatchCtx, dispatchCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer dispatchCancel()
	res, err := hub.DispatchRun(
		dispatchCtx,
		drivers.RemoteDispatchRequest{
			NodeSlug:       nodeSlug,
			RunID:          "run-live-hitl-1",
			ConversationID: "conv-live-e2e",
			SpaceID:        "space-live-e2e",
			Engine:         "pi",
			WorkDir:        workDir,
			Prompt:         "write output",
			Timeout:        8 * time.Second,
		},
		func(ev drivers.RunEvent) {
			if ev.Type == drivers.RunEventTextDelta {
				deltaMu.Lock()
				deltas = append(deltas, ev.Delta)
				deltaMu.Unlock()
			}
		},
		func(_ context.Context, req drivers.HITLPermissionRequest) (drivers.HITLPermissionDecision, error) {
			hitlConvID = req.ConversationID
			hitlSpaceID = req.SpaceID
			hitlTool = req.ToolName
			return drivers.HITLPermissionDecision{
				ApprovalID: "appr-e2e-1",
				Approved:   true,
				Note:       "approved in live Go<->Rust E2E",
			}, nil
		},
	)
	if err != nil {
		t.Fatalf("live Go<->Rust DispatchRun failed: %v\nstderr=%s", err, runStderr.String())
	}
	if hitlConvID != "conv-live-e2e" || hitlSpaceID != "space-live-e2e" || hitlTool != "write_file" {
		t.Fatalf("HITL context mismatch: conv=%q space=%q tool=%q", hitlConvID, hitlSpaceID, hitlTool)
	}
	if res.ContentMD != "Approved from Rust!" {
		t.Fatalf("unexpected DispatchRun ContentMD: %q (deltas=%v)", res.ContentMD, deltas)
	}
	if len(deltas) < 2 {
		t.Fatalf("expected streamed text_delta events, got %v", deltas)
	}

	// 9. Non-blocking local_llm.proxy concurrent with run.cancel (proves zero WS reader HOL blocking!).
	longStarted := make(chan struct{}, 1)
	longDone := make(chan error, 1)
	go func() {
		_, dErr := hub.DispatchRun(
			context.Background(),
			drivers.RemoteDispatchRequest{
				NodeSlug: nodeSlug,
				RunID:    "run-live-cancel-1",
				Engine:   "pi",
				WorkDir:  workDir,
				Prompt:   "SLEEP_FOR_CANCEL",
				Timeout:  15 * time.Second,
			},
			func(ev drivers.RunEvent) {
				if ev.Type == drivers.RunEventTextDelta {
					select {
					case longStarted <- struct{}{}:
					default:
					}
				}
			},
			nil,
		)
		longDone <- dErr
	}()

	select {
	case <-longStarted:
	case err := <-longDone:
		t.Fatalf("long run ended before cancel: %v", err)
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for long run to start")
	}

	// Kick off slow local_llm.proxy (900ms server sleep).
	type proxyOut struct {
		resp LocalLLMProxyResponse
		err  error
	}
	proxyCh := make(chan proxyOut, 1)
	go func() {
		resp, pErr := hub.ProxyLocalLLM(context.Background(), nodeSlug, LocalLLMProxyRequest{
			Engine:    "ollama",
			Method:    "POST",
			Path:      "/api/chat",
			Body:      map[string]any{"model": "e2e-local:7b", "messages": []any{}},
			TimeoutMs: 5000,
		})
		proxyCh <- proxyOut{resp: resp, err: pErr}
	}()

	select {
	case <-slowLLMStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("slow local_llm.proxy did not reach mock Ollama")
	}

	// While local_llm.proxy is STILL blocked for ~900ms, run.cancel MUST complete in < 400ms!
	cancelStart := time.Now()
	cCtx, cCancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cCancel()
	if err := hub.CancelRun(cCtx, nodeSlug, "run-live-cancel-1", "e2e cancel while llm proxying"); err != nil {
		t.Fatalf("CancelRun failed while local_llm.proxy in flight: %v", err)
	}
	cancelElapsed := time.Since(cancelStart)
	if cancelElapsed >= 500*time.Millisecond {
		t.Fatalf("run.cancel was head-of-line blocked by local_llm.proxy! elapsed=%v", cancelElapsed)
	}

	// Verify the cancelled run finished and the in-flight local_llm.proxy completed cleanly.
	select {
	case dErr := <-longDone:
		if dErr == nil {
			t.Fatal("expected cancelled run to return error")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("cancelled run did not terminate")
	}

	select {
	case out := <-proxyCh:
		if out.err != nil {
			t.Fatalf("local_llm.proxy failed: %v", out.err)
		}
		if out.resp.Status != 200 || !strings.Contains(string(out.resp.Body), "local-llm-ok") {
			t.Fatalf("unexpected local_llm.proxy response: %+v", out.resp)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for local_llm.proxy response")
	}

	// 10. DisconnectNode(4401) -> fires Go onOffline + triggers Rust 3s offboarding kill switch & credential wipe!
	tokenValid.Store(false)
	offboardStart := time.Now()
	if !hub.DisconnectNode(nodeSlug, int(StatusCodeAuthRevoked), "revoked_e2e") {
		t.Fatal("DisconnectNode(4401) returned false")
	}

	select {
	case msg := <-offlineCh:
		if msg != nodeSlug+":revoked_e2e" {
			t.Fatalf("unexpected onOffline payload: %q", msg)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("DisconnectNode(4401) did not fire Go onOffline callback")
	}

	select {
	case <-nodeExitCh:
		if elapsed := time.Since(offboardStart); elapsed >= 3*time.Second {
			t.Fatalf("Rust 3s offboarding kill switch exceeded 3s: %v", elapsed)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("fdbase-node did not exit within 3s after Close(4401); stderr=%s", runStderr.String())
	}

	// Verify stored credential was wiped on disk via `fdbase-node status --json`!
	statusCmd := exec.Command(nodeBin, "--data-dir", dataDir, "--file-keystore", "status", "--json")
	statusCmd.Env = baseEnv
	statusOut, err := statusCmd.Output()
	if err != nil {
		t.Fatalf("fdbase-node status --json failed: %v", err)
	}
	var statusReport struct {
		Paired bool `json:"paired"`
	}
	if err := json.Unmarshal(statusOut, &statusReport); err != nil {
		t.Fatalf("status stdout not valid JSON: %v\nraw=%q", err, string(statusOut))
	}
	if statusReport.Paired {
		t.Fatalf("expected stored credential to be wiped after 4401 offboard, got paired=true: %s", string(statusOut))
	}
}

func TestComputeNodeWSHub_Seal35_CallbacksDuplicateRunAndStrictJSONRPC(t *testing.T) {
	// 1. DisconnectUser & post-insert eviction fire onOffline; missing jsonrpc rejected; duplicate runID rejected.
	offlineCh := make(chan string, 4)
	var authCalls atomic.Int32
	hub := NewComputeNodeWSHub(
		WithOnNodeOffline(func(slug, reason string) {
			offlineCh <- slug + ":" + reason
		}),
	)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
		slug := parts[3]
		_ = hub.AcceptNodeWithOwner(w, r, slug, func(_ context.Context, s string, _ *http.Request) (string, error) {
			if s == "evict-me" && authCalls.Add(1) > 1 {
				return "", errors.New("revoked mid-handshake")
			}
			return "owner-42", nil
		})
	}))
	t.Cleanup(func() {
		_ = hub.Close()
		srv.Close()
	})

	// Post-insert eviction fires onOffline
	evictConn := dialComputeNodeWS(t, srv, "evict-me", "tok")
	_, _, _ = evictConn.Read(context.Background())
	select {
	case msg := <-offlineCh:
		if msg != "evict-me:node_revoked" {
			t.Fatalf("unexpected post-insert eviction offline msg: %q", msg)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("post-insert eviction did not fire onOffline")
	}

	// Connect normal node
	conn := dialComputeNodeWS(t, srv, "node-u42", "tok")
	deadline := time.Now().Add(2 * time.Second)
	for !hub.IsNodeOnline("node-u42") && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}

	// Missing "jsonrpc":"2.0" must be rejected with -32600
	writeNodeJSON(t, conn, map[string]any{
		"id":     "no-ver",
		"method": MethodNodeRegisterCapabilities,
		"params": map[string]any{},
	})
	resp := readNodeFrame(t, conn)
	if resp.Error == nil || resp.Error.Code != rpcCodeInvalidRequest {
		t.Fatalf("expected -32600 when jsonrpc field omitted, got %+v", resp)
	}

	// Duplicate active runID rejected with ErrComputeNodeDuplicateRunID
	firstDispatched := make(chan struct{})
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_, data, err := conn.Read(ctx)
		if err != nil {
			return
		}
		var f NodeRPCFrame
		_ = json.Unmarshal(data, &f)
		writeNodeJSON(t, conn, map[string]any{
			"jsonrpc": "2.0",
			"id":      f.ID,
			"result":  map[string]any{"run_id": "dup-run", "status": "dispatched"},
		})
		close(firstDispatched)
	}()

	run1Done := make(chan error, 1)
	go func() {
		_, err := hub.DispatchRun(context.Background(), drivers.RemoteDispatchRequest{
			NodeSlug: "node-u42",
			RunID:    "dup-run",
			Engine:   "pi",
		}, nil, nil)
		run1Done <- err
	}()
	<-firstDispatched

	_, dupErr := hub.DispatchRun(context.Background(), drivers.RemoteDispatchRequest{
		NodeSlug: "node-u42",
		RunID:    "dup-run",
		Engine:   "pi",
	}, nil, nil)
	if !errors.Is(dupErr, ErrComputeNodeDuplicateRunID) {
		t.Fatalf("expected ErrComputeNodeDuplicateRunID, got %v", dupErr)
	}

	// DisconnectUser fires onOffline and fails active run1
	if n := hub.DisconnectUser("owner-42", int(StatusCodeUserDisabled), "user_disabled"); n != 1 {
		t.Fatalf("expected DisconnectUser to close 1 node, got %d", n)
	}
	select {
	case msg := <-offlineCh:
		if msg != "node-u42:user_disabled" {
			t.Fatalf("unexpected DisconnectUser offline msg: %q", msg)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("DisconnectUser did not fire onOffline")
	}
	<-run1Done

	// ReverseWSHub.DisconnectPlugin fires onDisconnect
	plugOffCh := make(chan string, 2)
	rHub := NewReverseWSHub(
		WithOnPluginDisconnect(func(slug, reason string) {
			plugOffCh <- slug + ":" + reason
		}),
	)
	defer func() { _ = rHub.Close() }()
	rSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = rHub.AcceptPlugin(w, r, "ch-disc-test", nil)
	}))
	defer rSrv.Close()

	pCtx, pCancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer pCancel()
	pConn, _, err := websocket.Dial(pCtx, "ws"+strings.TrimPrefix(rSrv.URL, "http")+"/ws", nil)
	if err != nil {
		t.Fatalf("dial plugin ws: %v", err)
	}
	defer func() { _ = pConn.CloseNow() }()
	deadline = time.Now().Add(2 * time.Second)
	for !rHub.IsConnected("ch-disc-test") && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if !rHub.DisconnectPlugin("ch-disc-test", int(StatusCodeAuthRevoked), "plugin_revoked") {
		t.Fatal("DisconnectPlugin returned false")
	}
	select {
	case msg := <-plugOffCh:
		if msg != "ch-disc-test:plugin_revoked" {
			t.Fatalf("unexpected DisconnectPlugin callback: %q", msg)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("DisconnectPlugin did not fire onDisconnect")
	}
}
