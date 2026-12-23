package server_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/ext/bridge"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/platform/compute"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/platform/ha"
	"github.com/realchendahuang/fdbase/server/internal/server"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func TestComputeNodesSecurityE2E_Issue13_PG17(t *testing.T) {
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("FDBASE_DATABASE_URL / DATABASE_URL not set; skipping PG17 Issue #13 E2E security test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect base PG17: %v", err)
	}
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_sec13_e2e_" + hex.EncodeToString(rnd[:])
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, tempDB)); err != nil {
		adminPool.Close()
		t.Fatalf("create isolated db %s: %v", tempDB, err)
	}
	t.Cleanup(func() {
		defer adminPool.Close()
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanCancel()
		_, _ = adminPool.Exec(cleanCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, tempDB))
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse DATABASE_URL: %v", err)
	}
	u.Path = "/" + tempDB
	pool, err := pgxpool.New(ctx, u.String())
	if err != nil {
		t.Fatalf("connect test db: %v", err)
	}
	defer pool.Close()

	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("storage.Migrate: %v", err)
	}
	if err := auth.EnsureAuthChallengesSchema(ctx, pool); err != nil {
		t.Fatalf("EnsureAuthChallengesSchema: %v", err)
	}

	evBus := drivers.NewMemoryEventBus()
	defer func() { _ = evBus.Close() }()

	clusterSecret := "issue13-e2e-cluster-secret-01"
	haBusA, err := ha.NewControlBus(ha.BusConfig{
		DirectPool:    pool,
		NodeID:        "node-a",
		Channel:       ha.DefaultChannel,
		ClusterSecret: clusterSecret,
	})
	if err != nil {
		t.Fatalf("NewControlBus A: %v", err)
	}
	defer func() { _ = haBusA.Close() }()
	if err := haBusA.Start(ctx); err != nil {
		t.Fatalf("haBusA.Start: %v", err)
	}
	if err := haBusA.WaitReady(ctx); err != nil {
		t.Fatalf("haBusA.WaitReady: %v", err)
	}

	// Second listener to observe EventNodeRevoked published on token rotation / delete.
	haBusB, err := ha.NewControlBus(ha.BusConfig{
		DirectPool:    pool,
		NodeID:        "node-b",
		Channel:       ha.DefaultChannel,
		ClusterSecret: clusterSecret,
	})
	if err != nil {
		t.Fatalf("NewControlBus B: %v", err)
	}
	defer func() { _ = haBusB.Close() }()
	revokedSignals := make(chan ha.ControlSignal, 4)
	haBusB.Subscribe(ha.EventNodeRevoked, func(_ context.Context, sig ha.ControlSignal) {
		revokedSignals <- sig
	})
	if err := haBusB.Start(ctx); err != nil {
		t.Fatalf("haBusB.Start: %v", err)
	}
	if err := haBusB.WaitReady(ctx); err != nil {
		t.Fatalf("haBusB.WaitReady: %v", err)
	}

	pgStore := storage.NewPostgresStore(pool)
	authSvc := auth.NewService(pool, evBus)
	computeSvc := compute.NewService(compute.Config{Pool: pool, EventBus: evBus})
	nodeHub := bridge.NewComputeNodeWSHub()
	defer func() { _ = nodeHub.Close() }()
	runnerReg := conversations.NewRunnerRegistry(conversations.WithNodeBridge(nodeHub))

	router, _ := server.NewTestRouter(server.TestDeps{
		Config: config.Config{
			DataDir:        t.TempDir(),
			DatabaseURL:    u.String(),
			PublicURL:      "http://127.0.0.1",
			NodeID:         "node-a",
			ClusterChannel: ha.DefaultChannel,
		},
		Store:          pgStore,
		Auth:           authSvc,
		Compute:        computeSvc,
		ComputeNodeHub: nodeHub,
		RunnerRegistry: runnerReg,
		HA:             haBusA,
		EventBus:       evBus,
		LocalModelProbe: func(context.Context) []conversations.RemoteLocalModel {
			return []conversations.RemoteLocalModel{}
		},
	})
	ts := httptest.NewServer(router)
	defer ts.Close()

	doReq := func(method, path, bearer string, cookie *http.Cookie, body any) (*http.Response, []byte) {
		t.Helper()
		var rdr io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			rdr = bytes.NewReader(b)
		}
		req, err := http.NewRequest(method, ts.URL+path, rdr)
		if err != nil {
			t.Fatalf("new req %s %s: %v", method, path, err)
		}
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		if cookie != nil {
			req.AddCookie(cookie)
			req.Header.Set("Origin", ts.URL)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s failed: %v", method, path, err)
		}
		raw, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		return resp, raw
	}

	// Bootstrap Org A + Owner A.
	resp, raw := doReq(http.MethodPost, "/api/v1/setup/bootstrap", "", nil, map[string]any{
		"org_name": "Org A",
		"mode":     "enterprise",
		"username": "ownera",
		"password": "StrongPassword123!",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("bootstrap Org A expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var ownerACookie *http.Cookie
	for _, c := range resp.Cookies() {
		if c.Name == auth.SessionCookieName {
			ownerACookie = c
			break
		}
	}
	var bootOut struct {
		Org  auth.Organization `json:"org"`
		User auth.User         `json:"user"`
	}
	_ = json.Unmarshal(raw, &bootOut)
	ownerAPAT, err := authSvc.CreateAPIToken(ctx, bootOut.User, "owner-a-pat", []string{"*"}, nil)
	if err != nil {
		t.Fatalf("CreateAPIToken Org A: %v", err)
	}

	// Seed Org B + Admin B + Org B compute node directly in PG17.
	var orgBID, adminBID string
	if err := pool.QueryRow(ctx, `INSERT INTO organizations (slug, name) VALUES ('org-b-sec13', 'Org B') RETURNING id::text`).Scan(&orgBID); err != nil {
		t.Fatalf("seed org B: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, email, display_name, role, status)
		VALUES ($1::uuid, 'adminb', 'adminb@orgb.test', 'Admin B', 'admin', 'active')
		RETURNING id::text
	`, orgBID).Scan(&adminBID); err != nil {
		t.Fatalf("seed admin B: %v", err)
	}
	if _, err := computeSvc.EnrollComputeNode(ctx, compute.EnrollComputeNodeInput{
		OrgID:       orgBID,
		ActorUserID: adminBID,
		ActorRole:   "admin",
		Scope:       compute.NodeScopeOrg,
		Slug:        "org-b-exclusive",
		Name:        "Org B Exclusive GPU",
		Kind:        compute.NodeKindRemoteGPU,
	}); err != nil {
		t.Fatalf("enroll Org B node: %v", err)
	}

	// 1. Cross-org HeartbeatNode via HTTP MUST return 409 Conflict and NOT leak/overwrite Org B's node.
	resp, raw = doReq(http.MethodPost, "/api/v1/compute-nodes/heartbeat", ownerAPAT.RawToken, nil, map[string]any{
		"slug": "org-b-exclusive",
		"name": "Hijack Attempt",
		"kind": "server",
	})
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("cross-org HTTP heartbeat expected 409, got %d: %s", resp.StatusCode, raw)
	}
	if strings.Contains(string(raw), "Org B Exclusive GPU") {
		t.Fatalf("cross-org HTTP heartbeat leaked Org B metadata: %s", raw)
	}

	// 2. Mixed-case WS slug revocation bypass + token rotation + delete-vs-heartbeat resurrection.
	resp, raw = doReq(http.MethodPost, "/api/v1/compute-nodes/enroll", ownerAPAT.RawToken, nil, map[string]any{
		"slug":  "my-node",
		"name":  "My Node",
		"scope": "personal",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("enroll my-node expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var enroll1 compute.EnrollComputeNodeResult
	_ = json.Unmarshal(raw, &enroll1)

	// Connect WS via mixed-case URL `/api/v1/compute-nodes/My-Node/ws`.
	mixedWSURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/api/v1/compute-nodes/My-Node/ws"
	wsConn1, _, err := websocket.Dial(ctx, mixedWSURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": []string{"Bearer " + enroll1.NodeToken}},
	})
	if err != nil {
		t.Fatalf("WS dial My-Node failed: %v", err)
	}
	defer wsConn1.Close(websocket.StatusNormalClosure, "cleanup")

	// Start reading wsConn1 asynchronously so close handshake completes immediately.
	ws1ErrCh := make(chan error, 1)
	go func() {
		rCtx, rCancel := context.WithTimeout(ctx, 5*time.Second)
		defer rCancel()
		_, _, rErr := wsConn1.Read(rCtx)
		ws1ErrCh <- rErr
	}()

	// Re-enroll same slug (token rotation) -> MUST disconnect wsConn1 with 4401 AND publish EventNodeRevoked.
	resp, raw = doReq(http.MethodPost, "/api/v1/compute-nodes/enroll", ownerAPAT.RawToken, nil, map[string]any{
		"slug":  "my-node",
		"name":  "My Node Rotated",
		"scope": "personal",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("re-enroll my-node expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var enroll2 compute.EnrollComputeNodeResult
	_ = json.Unmarshal(raw, &enroll2)

	select {
	case rErr := <-ws1ErrCh:
		if websocket.CloseStatus(rErr) != bridge.StatusCodeAuthRevoked {
			t.Fatalf("token rotation expected WS close 4401, got %d (err=%v)", websocket.CloseStatus(rErr), rErr)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for WS close 4401 on token rotation")
	}
	select {
	case sig := <-revokedSignals:
		if sig.NodeSlug != "my-node" || sig.Reason != "node_token_rotated" {
			t.Fatalf("unexpected rotation EventNodeRevoked signal: %+v", sig)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for HA EventNodeRevoked on token rotation")
	}

	// Re-connect using rotated token on mixed-case URL `/api/v1/compute-nodes/My-Node/ws`, then DELETE `/api/v1/compute-nodes/my-node`.
	wsConn2, _, err := websocket.Dial(ctx, mixedWSURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": []string{"Bearer " + enroll2.NodeToken}},
	})
	if err != nil {
		t.Fatalf("WS dial My-Node with rotated token failed: %v", err)
	}
	defer wsConn2.Close(websocket.StatusNormalClosure, "cleanup")

	ws2ErrCh := make(chan error, 1)
	go func() {
		rCtx, rCancel := context.WithTimeout(ctx, 5*time.Second)
		defer rCancel()
		_, _, rErr := wsConn2.Read(rCtx)
		ws2ErrCh <- rErr
	}()

	resp, raw = doReq(http.MethodDelete, "/api/v1/compute-nodes/my-node", "", ownerACookie, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE my-node expected 200, got %d: %s", resp.StatusCode, raw)
	}
	select {
	case rErr := <-ws2ErrCh:
		if websocket.CloseStatus(rErr) != bridge.StatusCodeAuthRevoked {
			t.Fatalf("DELETE my-node expected mixed-case WS close 4401, got %d (err=%v)", websocket.CloseStatus(rErr), rErr)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for mixed-case WS close 4401 on DELETE")
	}

	// Token heartbeat after DELETE MUST fail with 401 and MUST NOT resurrect row.
	resp, raw = doReq(http.MethodPost, "/api/v1/compute-nodes/heartbeat", enroll2.NodeToken, nil, map[string]any{
		"slug":   "my-node",
		"status": "online",
	})
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("token heartbeat after delete expected 401, got %d: %s", resp.StatusCode, raw)
	}
	var resurrectedCount int
	if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM compute_nodes WHERE slug = 'my-node'`).Scan(&resurrectedCount); err != nil {
		t.Fatalf("count my-node: %v", err)
	}
	if resurrectedCount != 0 {
		t.Fatalf("deleted node my-node was resurrected by HTTP token heartbeat (count=%d)", resurrectedCount)
	}

	// 3. Internal cluster peer endpoint rejects tampered POST body and replayed signed request.
	cancelPayload := `{"node_slug":"my-node","run_id":"run-1","reason":"test"}`
	signedReq, _ := http.NewRequest(http.MethodPost, ts.URL+ha.InternalNodeCancelPath, strings.NewReader(cancelPayload))
	signedReq.Header.Set("Content-Type", "application/json")
	ha.SignRequest(signedReq, "node-b", clusterSecret, time.Now().UTC())

	// Tampered body -> 401.
	tamperedReq, _ := http.NewRequest(http.MethodPost, ts.URL+ha.InternalNodeCancelPath, strings.NewReader(`{"node_slug":"other","run_id":"run-1"}`))
	tamperedReq.Header = signedReq.Header.Clone()
	tamperedResp, err := http.DefaultClient.Do(tamperedReq)
	if err != nil {
		t.Fatalf("tampered internal cancel req: %v", err)
	}
	_ = tamperedResp.Body.Close()
	if tamperedResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("tampered internal cluster POST expected 401, got %d", tamperedResp.StatusCode)
	}

	// Valid request passes auth (reaches CancelRun -> 404/500 because node not connected, never 401).
	replayHeaders := signedReq.Header.Clone()
	validResp, err := http.DefaultClient.Do(signedReq)
	if err != nil {
		t.Fatalf("valid internal cancel req: %v", err)
	}
	_ = validResp.Body.Close()
	if validResp.StatusCode == http.StatusUnauthorized {
		t.Fatalf("valid signed internal cluster POST unexpectedly got 401")
	}

	// Replay exact same signed request -> MUST be rejected with 401.
	replayReq, _ := http.NewRequest(http.MethodPost, ts.URL+ha.InternalNodeCancelPath, strings.NewReader(cancelPayload))
	replayReq.Header = replayHeaders
	replayResp, err := http.DefaultClient.Do(replayReq)
	if err != nil {
		t.Fatalf("replay internal cancel req: %v", err)
	}
	_ = replayResp.Body.Close()
	if replayResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("replayed internal cluster POST expected 401, got %d", replayResp.StatusCode)
	}

	// 3b. Valid signed HA internal node dispatch with >8 KiB prompt MUST NOT fail with 400 decode truncation.
	largeDispatchPayload, _ := json.Marshal(conversations.RemoteDispatchRequest{
		NodeSlug: "my-node",
		RunID:    "run-large-prompt",
		Engine:   "opencode",
		Prompt:   strings.Repeat("x", 16*1024),
	})
	largeDispReq, _ := http.NewRequest(http.MethodPost, ts.URL+ha.InternalNodeDispatchPath, bytes.NewReader(largeDispatchPayload))
	largeDispReq.Header.Set("Content-Type", "application/json")
	ha.SignRequest(largeDispReq, "node-b", clusterSecret, time.Now().UTC())
	largeDispResp, err := http.DefaultClient.Do(largeDispReq)
	if err != nil {
		t.Fatalf("large internal dispatch req: %v", err)
	}
	largeDispBody, _ := io.ReadAll(largeDispResp.Body)
	_ = largeDispResp.Body.Close()
	if largeDispResp.StatusCode != http.StatusOK {
		t.Fatalf("signed internal node dispatch with 16 KiB prompt expected 200 SSE stream (not 400 truncation), got %d: %s",
			largeDispResp.StatusCode, string(largeDispBody))
	}

	// 4. GET /api/v1/runtimes does NOT silently truncate ACL visibility at 50 nodes.
	// Enroll 55 org nodes (with oldest heartbeat on the 55th so it would fall past LIMIT 50),
	// connect the 55th node via WS, register capabilities, and verify GET /api/v1/runtimes includes it.
	var node55Token string
	const node55Slug = "org-scale-node-55"
	for i := 1; i <= 55; i++ {
		slug := fmt.Sprintf("org-scale-node-%02d", i)
		enr, err := computeSvc.EnrollComputeNode(ctx, compute.EnrollComputeNodeInput{
			OrgID:       bootOut.Org.ID,
			ActorUserID: bootOut.User.ID,
			ActorRole:   "owner",
			Scope:       compute.NodeScopeOrg,
			Slug:        slug,
			Name:        fmt.Sprintf("Scale Node %02d", i),
		})
		if err != nil {
			t.Fatalf("enroll scale node %d: %v", i, err)
		}
		if i == 55 {
			node55Token = enr.NodeToken
			// Give node 55 an older heartbeat timestamp so ORDER BY last_heartbeat_at DESC puts it at position 55.
			_, _ = pool.Exec(ctx, `UPDATE compute_nodes SET last_heartbeat_at = now() - interval '1 hour' WHERE slug = $1`, slug)
		}
	}
	ws55URL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/api/v1/compute-nodes/" + node55Slug + "/ws"
	ws55, _, err := websocket.Dial(ctx, ws55URL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": []string{"Bearer " + node55Token}},
	})
	if err != nil {
		t.Fatalf("WS dial node 55 failed: %v", err)
	}
	defer ws55.Close(websocket.StatusNormalClosure, "cleanup")

	regBytes, _ := json.Marshal(bridge.NodeRPCFrame{
		JSONRPC: "2.0",
		ID:      json.RawMessage(`"cap-55"`),
		Method:  bridge.MethodNodeRegisterCapabilities,
		Params: json.RawMessage(`{
			"slug":"org-scale-node-55",
			"name":"Scale Node 55",
			"kind":"desktop_local",
			"installed_agents":[{"id":"opencode","display_name":"OpenCode","available":true,"auth_ready":true}]
		}`),
	})
	if err := ws55.Write(ctx, websocket.MessageText, regBytes); err != nil {
		t.Fatalf("write node 55 caps: %v", err)
	}
	if _, _, err := ws55.Read(ctx); err != nil {
		t.Fatalf("read node 55 ack: %v", err)
	}

	resp, raw = doReq(http.MethodGet, "/api/v1/runtimes", ownerAPAT.RawToken, nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/runtimes expected 200, got %d: %s", resp.StatusCode, raw)
	}
	if !strings.Contains(string(raw), node55Slug) {
		t.Fatalf("GET /api/v1/runtimes truncated node #55 (%s) past 50-node limit: %s", node55Slug, raw)
	}
}
