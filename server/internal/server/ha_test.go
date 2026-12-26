package server_test

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/core/brand"
	"github.com/fdbase/fdbase/server/internal/core/gateway"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	platformcrypto "github.com/fdbase/fdbase/server/internal/platform/crypto"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/platform/ha"
	platformmem "github.com/fdbase/fdbase/server/internal/platform/memory"
	"github.com/fdbase/fdbase/server/internal/runtime/agent"
	"github.com/fdbase/fdbase/server/internal/server"
	"github.com/fdbase/fdbase/server/internal/storage"
)

type haTestNode struct {
	id          string
	pool        *pgxpool.Pool
	directPool  *pgxpool.Pool
	bus         *ha.ControlBus
	peers       *ha.PeerRegistry
	eventBus    *drivers.MemoryEventBus
	authSvc     *auth.Service
	brandMgr    *brand.Manager
	runTokens   *gateway.RunTokenManager
	agentSvc    *agent.Service
	runStore    *agent.PGStore
	approvals   *approvals.Service
	srv         *httptest.Server
}

type haTwoNodeCluster struct {
	dsn           string
	clusterSecret string
	nodeA         *haTestNode
	nodeB         *haTestNode
	ownerCookie   string
	ownerUserID   string
	orgID         string
}

func setupHATwoNodeCluster(t *testing.T, runnerA, runnerB agent.Runner) *haTwoNodeCluster {
	t.Helper()
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 2-node HA integration test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect base PG17: %v", err)
	}

	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_hatest_" + hex.EncodeToString(rnd[:])

	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, tempDB)); err != nil {
		adminPool.Close()
		t.Fatalf("create isolated test db %s: %v", tempDB, err)
	}
	// LIFO cleanup: adminPool drops tempDB AFTER all node pools/buses/servers are closed.
	t.Cleanup(func() {
		defer adminPool.Close()
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanCancel()
		if _, dropErr := adminPool.Exec(cleanCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, tempDB)); dropErr != nil {
			t.Errorf("drop isolated test db %s: %v", tempDB, dropErr)
		}
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse DATABASE_URL: %v", err)
	}
	u.Path = "/" + tempDB
	testDSN := u.String()

	// Run schema migrations once on the temporary PG17 database.
	migPool, err := pgxpool.New(ctx, testDSN)
	if err != nil {
		t.Fatalf("connect migPool: %v", err)
	}
	if err := storage.Migrate(ctx, migPool); err != nil {
		migPool.Close()
		t.Fatalf("migrate temp db: %v", err)
	}
	if err := server.MigrateTestFoundationModules(ctx, migPool); err != nil {
		migPool.Close()
		t.Fatalf("migrate foundation modules: %v", err)
	}
	migPool.Close()

	sharedDir := t.TempDir()
	clusterSecret := "ha-cluster-test-secret-0123456789"
	masterKey := "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

	newNode := func(nodeID string, runner agent.Runner) *haTestNode {
		pool, err := pgxpool.New(ctx, testDSN)
		if err != nil {
			t.Fatalf("%s pooled pool: %v", nodeID, err)
		}
		t.Cleanup(pool.Close)

		directPool, err := pgxpool.New(ctx, testDSN)
		if err != nil {
			t.Fatalf("%s direct pool: %v", nodeID, err)
		}
		t.Cleanup(directPool.Close)

		vault, err := platformcrypto.NewVault(platformcrypto.VaultConfig{
			MasterKey: masterKey,
			DataDir:   sharedDir,
		})
		if err != nil {
			t.Fatalf("%s vault: %v", nodeID, err)
		}

		evBus := drivers.NewMemoryEventBus()
		t.Cleanup(func() { _ = evBus.Close() })

		peers := ha.NewPeerRegistry(nodeID, "", nil)
		ctrlBus, err := ha.NewControlBus(ha.BusConfig{
			DirectPool:    directPool,
			NodeID:        nodeID,
			Channel:       ha.DefaultChannel,
			Peers:         peers,
			ClusterSecret: clusterSecret,
		})
		if err != nil {
			t.Fatalf("%s control bus: %v", nodeID, err)
		}
		if err := ctrlBus.Start(context.Background()); err != nil {
			t.Fatalf("%s control bus start: %v", nodeID, err)
		}
		t.Cleanup(func() { _ = ctrlBus.Close() })
		if err := ctrlBus.WaitReady(ctx); err != nil {
			t.Fatalf("%s control bus WaitReady: %v", nodeID, err)
		}

		pgStore := storage.NewPostgresStore(pool)
		authSvc := auth.NewService(pool, evBus)
		brandMgr := brand.NewManager(sharedDir)
		runTokens, err := gateway.NewRunTokenManager(vault, 5*time.Minute)
		if err != nil {
			t.Fatalf("%s runTokens: %v", nodeID, err)
		}
		memAdmission := platformmem.NewAdmission(platformmem.Config{HostMemoryMB: 4096})
		runStore := agent.NewPGStore(pool)
		agentSvc := agent.NewService(
			runStore,
			memAdmission,
			runner,
			agent.WithOwnerNode(nodeID),
			agent.WithEventBus(evBus),
		)
		t.Cleanup(func() {
			cCtx, cCancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cCancel()
			_ = agentSvc.Close(cCtx)
		})
		approvalSvc := approvals.NewService(pool, evBus)

		r, _ := server.NewTestRouter(server.TestDeps{
			Config: config.Config{
				DataDir:        sharedDir,
				DatabaseURL:    testDSN,
				PublicURL:      "http://127.0.0.1",
				NodeID:         nodeID,
				ClusterChannel: ha.DefaultChannel,
			},
			Store:        pgStore,
			Auth:         authSvc,
			Brand:        brandMgr,
			RunTokens: runTokens,
			Agent:     agentSvc,
			Approvals: approvalSvc,
			HA:           ctrlBus,
			EventBus:     evBus,
		})

		ts := httptest.NewServer(r)
		t.Cleanup(ts.Close)

		return &haTestNode{
			id:          nodeID,
			pool:        pool,
			directPool:  directPool,
			bus:         ctrlBus,
			peers:       peers,
			eventBus:    evBus,
			authSvc:     authSvc,
			brandMgr:    brandMgr,
			runTokens: runTokens,
			agentSvc:  agentSvc,
			runStore:  runStore,
			approvals: approvalSvc,
			srv:         ts,
		}
	}

	nodeA := newNode("node-a", runnerA)
	nodeB := newNode("node-b", runnerB)

	// Wire mutual peer URLs now that both httptest.Servers have bound ephemeral ports.
	nodeA.peers.UpsertPeer("node-a", nodeA.srv.URL)
	nodeA.peers.UpsertPeer("node-b", nodeB.srv.URL)
	nodeB.peers.UpsertPeer("node-b", nodeB.srv.URL)
	nodeB.peers.UpsertPeer("node-a", nodeA.srv.URL)

	// Bootstrap initial org + owner on node-a.
	bootBody := `{"org_name":"HA Test Corp","mode":"enterprise","username":"owner","email":"owner@ha.test","display_name":"Owner","password":"Password123!"}`
	resp, err := http.Post(nodeA.srv.URL+"/api/v1/setup/bootstrap", "application/json", strings.NewReader(bootBody))
	if err != nil {
		t.Fatalf("bootstrap request: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		raw, _ := io.ReadAll(resp.Body)
		t.Fatalf("bootstrap expected 201, got %d: %s", resp.StatusCode, string(raw))
	}
	var bootOut struct {
		Org  struct{ ID string } `json:"org"`
		User struct{ ID string } `json:"user"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&bootOut); err != nil {
		t.Fatalf("decode bootstrap response: %v", err)
	}
	var ownerCookie string
	for _, c := range resp.Cookies() {
		if c.Name == auth.SessionCookieName {
			ownerCookie = c.Name + "=" + c.Value
			break
		}
	}
	if ownerCookie == "" {
		t.Fatalf("bootstrap did not set session cookie")
	}

	return &haTwoNodeCluster{
		dsn:           testDSN,
		clusterSecret: clusterSecret,
		nodeA:         nodeA,
		nodeB:         nodeB,
		ownerCookie:   ownerCookie,
		ownerUserID:   bootOut.User.ID,
		orgID:         bootOut.Org.ID,
	}
}

func doJSONRequest(t *testing.T, method, targetURL, cookie string, body any) (*http.Response, []byte) {
	t.Helper()
	var rdr io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal request body: %v", err)
		}
		rdr = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, targetURL, rdr)
	if err != nil {
		t.Fatalf("new request %s %s: %v", method, targetURL, err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if cookie != "" {
		req.Header.Set("Cookie", cookie)
	}
	if method != http.MethodGet && method != http.MethodHead && method != http.MethodOptions {
		if parsed, parseErr := url.Parse(targetURL); parseErr == nil && parsed.Host != "" {
			req.Header.Set("Origin", parsed.Scheme+"://"+parsed.Host)
		}
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do request %s %s: %v", method, targetURL, err)
	}
	raw, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	return resp, raw
}

func TestHA_CrossNodeAuthRevoked_PG17(t *testing.T) {
	cl := setupHATwoNodeCluster(t, nil, nil)

	// 1. Owner creates a member user on node-a.
	resp, raw := doJSONRequest(t, http.MethodPost, cl.nodeA.srv.URL+"/api/v1/users", cl.ownerCookie, map[string]any{
		"username":     "bob",
		"email":        "bob@ha.test",
		"display_name": "Bob",
		"role":         "member",
		"password":     "BobSecret123!",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create bob expected 201, got %d: %s", resp.StatusCode, string(raw))
	}
	var bob struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(raw, &bob); err != nil || bob.ID == "" {
		t.Fatalf("decode bob: %v (%s)", err, string(raw))
	}

	// 2. Grant bob write access on org-all space so he can create a conversation and open SSE.
	resp, raw = doJSONRequest(t, http.MethodPut, cl.nodeA.srv.URL+"/api/v1/spaces/org-all/grants", cl.ownerCookie, map[string]any{
		"subject_type": "user",
		"subject_id":   bob.ID,
		"permission":   "write",
	})
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusCreated {
		t.Fatalf("grant org-all to bob expected 200/201, got %d: %s", resp.StatusCode, string(raw))
	}

	// 3. Bob logs in on node-b and creates a conversation.
	loginResp, err := http.Post(cl.nodeB.srv.URL+"/api/v1/auth/login", "application/json",
		strings.NewReader(`{"username":"bob","password":"BobSecret123!"}`))
	if err != nil {
		t.Fatalf("bob login: %v", err)
	}
	defer loginResp.Body.Close()
	if loginResp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(loginResp.Body)
		t.Fatalf("bob login expected 200, got %d: %s", loginResp.StatusCode, string(b))
	}
	var bobCookie string
	for _, c := range loginResp.Cookies() {
		if c.Name == auth.SessionCookieName {
			bobCookie = c.Name + "=" + c.Value
			break
		}
	}
	if bobCookie == "" {
		t.Fatalf("bob login did not return session cookie")
	}

	// 4. Issue a live RunToken for bob on node-b and verify it is currently valid.
	runTok, err := cl.nodeB.runTokens.Issue(gateway.RunTokenClaims{
		RunID:       "run-bob-1",
		OrgID:       cl.orgID,
		UserID:      bob.ID,
		ModelPolicy: gateway.ModelPolicyAny,
	}, 2*time.Minute)
	if err != nil {
		t.Fatalf("issue RunToken on node-b: %v", err)
	}
	if _, err := cl.nodeB.runTokens.Verify(runTok); err != nil {
		t.Fatalf("expected freshly issued RunToken valid on node-b, got %v", err)
	}

	// 5. Open a live Layer 1 auth SSE stream (/api/v1/auth/events) for bob on node-b.
	sseCtx, sseCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer sseCancel()
	sseReq, err := http.NewRequestWithContext(sseCtx, http.MethodGet, cl.nodeB.srv.URL+"/api/v1/auth/events", nil)
	if err != nil {
		t.Fatalf("build SSE request: %v", err)
	}
	sseReq.Header.Set("Cookie", bobCookie)
	sseResp, err := http.DefaultClient.Do(sseReq)
	if err != nil {
		t.Fatalf("connect SSE on node-b: %v", err)
	}
	defer sseResp.Body.Close()
	if sseResp.StatusCode != http.StatusOK {
		t.Fatalf("SSE expected 200, got %d", sseResp.StatusCode)
	}

	readyCh := make(chan struct{}, 1)
	revokedCh := make(chan string, 1)
	go func() {
		scanner := bufio.NewScanner(sseResp.Body)
		var buf strings.Builder
		for scanner.Scan() {
			line := scanner.Text()
			buf.WriteString(line)
			buf.WriteByte('\n')
			if strings.Contains(line, "connected") || strings.HasPrefix(line, ":") {
				select {
				case readyCh <- struct{}{}:
				default:
				}
			}
			if strings.Contains(line, "event: auth_revoked") {
				revokedCh <- buf.String()
				return
			}
		}
		revokedCh <- buf.String()
	}()
	select {
	case <-readyCh:
	case <-time.After(500 * time.Millisecond):
	}

	// 6. Owner disables bob on node-a -> triggers PG17 NOTIFY auth_revoked -> node-b kicks bob <= 2s.
	disableStart := time.Now()
	resp, raw = doJSONRequest(t, http.MethodPost, cl.nodeA.srv.URL+"/api/v1/users/"+bob.ID+"/disable", cl.ownerCookie, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("disable bob on node-a expected 200, got %d: %s", resp.StatusCode, string(raw))
	}

	select {
	case ssePayload := <-revokedCh:
		if !strings.Contains(ssePayload, "event: auth_revoked") {
			t.Fatalf("expected event: auth_revoked on node-b SSE stream, got %q", ssePayload)
		}
		if elapsed := time.Since(disableStart); elapsed > 2*time.Second {
			t.Fatalf("cross-node auth_revoked took %v, exceeds <= 2s SLA", elapsed)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out (>2s) waiting for auth_revoked on node-b SSE stream")
	}

	// Verify node-b RunToken cache was invalidated immediately.
	if _, err := cl.nodeB.runTokens.Verify(runTok); err == nil {
		t.Fatalf("expected bob's RunToken on node-b to be revoked after cross-node auth_revoked")
	}

	// Verify bob's HTTP session is rejected on node-b with 401.
	meResp, _ := doJSONRequest(t, http.MethodGet, cl.nodeB.srv.URL+"/api/v1/auth/me", bobCookie, nil)
	if meResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 on node-b /api/v1/auth/me after disable on node-a, got %d", meResp.StatusCode)
	}
}

func TestHA_CrossNodeRunCancel_PG17(t *testing.T) {
	startedCh := make(chan string, 1)
	canceledCh := make(chan struct{}, 1)

	blockingRunner := agent.RunnerFunc(func(ctx context.Context, req agent.RunRequest, emit func(agent.RunEvent)) (agent.RunResult, error) {
		select {
		case startedCh <- req.Run.ID:
		default:
		}
		emit(agent.RunEvent{Type: agent.RunEventTextDelta, Delta: "working..."})
		<-ctx.Done()
		select {
		case canceledCh <- struct{}{}:
		default:
		}
		return agent.RunResult{}, ctx.Err()
	})

	cl := setupHATwoNodeCluster(t, blockingRunner, nil)

	// 1. Start a long-running headless agent_run on node-a.
	sp, err := storage.NewPostgresStore(cl.nodeA.pool).GetSpaceBySlug(context.Background(), cl.orgID, "org-all")
	if err != nil {
		t.Fatalf("GetSpaceBySlug(org-all): %v", err)
	}
	res, err := cl.nodeA.agentSvc.CreateRun(context.Background(), agent.StartRunInput{
		OrgID:             cl.orgID,
		SpaceID:           sp.ID,
		SpaceSlug:         sp.Slug,
		ConversationTitle: "Cross-node Cancel Test",
		Prompt:            "run a long task on node-a",
		Actor:             contracts.Actor{OrgID: cl.orgID, UserID: cl.ownerUserID},
		Wait:              false,
	})
	if err != nil {
		t.Fatalf("CreateRun on node-a: %v", err)
	}

	var runID string
	select {
	case runID = <-startedCh:
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for runner on node-a to start")
	}
	if runID != res.Run.ID {
		t.Fatalf("runID mismatch: started=%q returned=%q", runID, res.Run.ID)
	}

	// Wait until DB reflects status='running' and owner_node='node-a'.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		run, err := cl.nodeB.runStore.GetRun(context.Background(), runID)
		if err == nil && run.Status == agent.RunStatusRunning && run.OwnerNode == "node-a" {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	runBefore, err := cl.nodeB.runStore.GetRun(context.Background(), runID)
	if err != nil {
		t.Fatalf("GetRun before stop: %v", err)
	}
	if runBefore.OwnerNode != "node-a" || runBefore.Status != agent.RunStatusRunning {
		t.Fatalf("expected owner_node=node-a status=running, got owner=%q status=%q", runBefore.OwnerNode, runBefore.Status)
	}

	// 2. node-b publishes run_cancel over PG17 NOTIFY -> node-a cancels <= 2s.
	stopStart := time.Now()
	if err := cl.nodeB.bus.Publish(context.Background(), ha.ControlSignal{
		Type:  ha.EventRunCancel,
		OrgID: cl.orgID,
		RunID: runID,
	}); err != nil {
		t.Fatalf("publish run_cancel on node-b: %v", err)
	}

	select {
	case <-canceledCh:
		if elapsed := time.Since(stopStart); elapsed > 2*time.Second {
			t.Fatalf("cross-node run_cancel took %v, exceeds <= 2s SLA", elapsed)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out (>2s) waiting for node-a runner context cancellation via PG17 NOTIFY")
	}

	// Verify DB agent_runs status converges to aborted.
	dbDeadline := time.Now().Add(2 * time.Second)
	var finalRun agent.AgentRun
	for time.Now().Before(dbDeadline) {
		finalRun, err = cl.nodeA.runStore.GetRun(context.Background(), runID)
		if err == nil && finalRun.Status == agent.RunStatusAborted {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	if finalRun.Status != agent.RunStatusAborted {
		t.Fatalf("expected DB run status %q after cross-node stop, got %q", agent.RunStatusAborted, finalRun.Status)
	}

	// 3. Also verify HMAC authentication on direct internal peer cancel endpoint.
	unauthReq, _ := http.NewRequest(http.MethodPost, cl.nodeA.srv.URL+ha.InternalRunCancelPath,
		strings.NewReader(fmt.Sprintf(`{"run_id":%q}`, runID)))
	unauthResp, err := http.DefaultClient.Do(unauthReq)
	if err != nil {
		t.Fatalf("unauth internal cancel: %v", err)
	}
	_ = unauthResp.Body.Close()
	if unauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unsigned internal peer cancel, got %d", unauthResp.StatusCode)
	}

	if err := ha.SendInternalCancel(context.Background(), cl.nodeA.srv.URL, ha.InternalCancelRequest{
		RunID:  runID,
		Reason: "direct_hmac_test",
	}, "node-b", cl.clusterSecret, nil); err != nil {
		t.Fatalf("signed SendInternalCancel failed: %v", err)
	}
}

func TestHA_ClusterStatusAndControlBroadcasts_PG17(t *testing.T) {
	cl := setupHATwoNodeCluster(t, nil, nil)

	// 1. Admin GET /api/v1/system/cluster returns sanitized topology (never exposing cluster secret).
	resp, raw := doJSONRequest(t, http.MethodGet, cl.nodeA.srv.URL+"/api/v1/system/cluster", cl.ownerCookie, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/system/cluster expected 200, got %d: %s", resp.StatusCode, string(raw))
	}
	if strings.Contains(string(raw), cl.clusterSecret) {
		t.Fatalf("cluster endpoint leaked cluster secret in response!")
	}
	var status struct {
		HAEnabled    bool          `json:"ha_enabled"`
		NodeID       string        `json:"node_id"`
		Channel      string        `json:"channel"`
		BusConnected bool          `json:"bus_connected"`
		Nodes        []ha.PeerInfo `json:"nodes"`
	}
	if err := json.Unmarshal(raw, &status); err != nil {
		t.Fatalf("decode cluster status: %v", err)
	}
	if !status.HAEnabled || status.NodeID != "node-a" || status.Channel != ha.DefaultChannel || !status.BusConnected {
		t.Fatalf("unexpected cluster status: %+v", status)
	}
	if len(status.Nodes) != 2 {
		t.Fatalf("expected 2 cluster nodes, got %d (%+v)", len(status.Nodes), status.Nodes)
	}

	// 2. Non-admin user receives 403 Forbidden on /api/v1/system/cluster.
	resp, raw = doJSONRequest(t, http.MethodPost, cl.nodeA.srv.URL+"/api/v1/users", cl.ownerCookie, map[string]any{
		"username":     "carol",
		"email":        "carol@ha.test",
		"display_name": "Carol",
		"role":         "member",
		"password":     "CarolPass123!",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create carol expected 201, got %d: %s", resp.StatusCode, string(raw))
	}
	loginResp, err := http.Post(cl.nodeA.srv.URL+"/api/v1/auth/login", "application/json",
		strings.NewReader(`{"username":"carol","password":"CarolPass123!"}`))
	if err != nil {
		t.Fatalf("carol login: %v", err)
	}
	var carolCookie string
	for _, c := range loginResp.Cookies() {
		if c.Name == auth.SessionCookieName {
			carolCookie = c.Name + "=" + c.Value
		}
	}
	_ = loginResp.Body.Close()
	resp, _ = doJSONRequest(t, http.MethodGet, cl.nodeA.srv.URL+"/api/v1/system/cluster", carolCookie, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for non-admin on /api/v1/system/cluster, got %d", resp.StatusCode)
	}

	// 3. Cross-node approval_decided broadcast (node-a decides -> node-b receives via EventBus).
	approvalCh := make(chan drivers.Event, 1)
	sub, err := cl.nodeB.eventBus.Subscribe(approvals.EventApprovalDecided, func(_ context.Context, ev drivers.Event) {
		select {
		case approvalCh <- ev:
		default:
		}
	})
	if err != nil {
		t.Fatalf("subscribe approval.decided on node-b: %v", err)
	}
	defer sub.Unsubscribe()

	// Create a second admin user to satisfy Separation-of-Duties (SoD) on high-risk KindToolL3 approval.
	resp, raw = doJSONRequest(t, http.MethodPost, cl.nodeA.srv.URL+"/api/v1/users", cl.ownerCookie, map[string]any{
		"username":     "coadmin",
		"email":        "coadmin@ha.test",
		"display_name": "Co-Admin",
		"role":         "admin",
		"password":     "CoAdminPass123!",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create coadmin expected 201, got %d: %s", resp.StatusCode, string(raw))
	}
	coLoginResp, err := http.Post(cl.nodeA.srv.URL+"/api/v1/auth/login", "application/json",
		strings.NewReader(`{"username":"coadmin","password":"CoAdminPass123!"}`))
	if err != nil {
		t.Fatalf("coadmin login: %v", err)
	}
	var coAdminCookie string
	for _, c := range coLoginResp.Cookies() {
		if c.Name == auth.SessionCookieName {
			coAdminCookie = c.Name + "=" + c.Value
		}
	}
	_ = coLoginResp.Body.Close()
	if coAdminCookie == "" {
		t.Fatalf("coadmin login did not set session cookie")
	}

	resp, raw = doJSONRequest(t, http.MethodPost, cl.nodeA.srv.URL+"/api/v1/approvals", cl.ownerCookie, map[string]any{
		"space_slug":      "org-all",
		"kind":            approvals.KindToolL3,
		"context_summary": map[string]any{"title": "HA approval broadcast test"},
	})
	if resp.StatusCode != http.StatusCreated && resp.StatusCode != http.StatusAccepted {
		t.Fatalf("create approval expected 201/202, got %d: %s", resp.StatusCode, string(raw))
	}
	var createdApp struct {
		ApprovalID string `json:"approval_id"`
	}
	_ = json.Unmarshal(raw, &createdApp)

	resp, raw = doJSONRequest(t, http.MethodPost, cl.nodeA.srv.URL+"/api/v1/approvals/"+createdApp.ApprovalID+"/decide", coAdminCookie, map[string]any{
		"decision": "approve",
		"note":     "looks good",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("decide approval expected 200, got %d: %s", resp.StatusCode, string(raw))
	}

	select {
	case ev := <-approvalCh:
		if ev.Source != "ha:node-a" {
			t.Fatalf("expected approval.decided source ha:node-a, got %q", ev.Source)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for cross-node approval_decided on node-b")
	}

	// 4. Cross-node brand_reloaded broadcast (node-a reloads -> node-b receives signal).
	brandCh := make(chan ha.ControlSignal, 1)
	unsubBrand := cl.nodeB.bus.Subscribe(ha.EventBrandReloaded, func(_ context.Context, sig ha.ControlSignal) {
		select {
		case brandCh <- sig:
		default:
		}
	})
	defer unsubBrand()

	resp, raw = doJSONRequest(t, http.MethodPost, cl.nodeA.srv.URL+"/api/v1/brand/reload", cl.ownerCookie, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("brand reload expected 200, got %d: %s", resp.StatusCode, string(raw))
	}
	select {
	case sig := <-brandCh:
		if sig.Origin != "node-a" || sig.Type != ha.EventBrandReloaded {
			t.Fatalf("unexpected brand_reloaded signal: %+v", sig)
		}
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for cross-node brand_reloaded on node-b")
	}

	// 5. Payload > 7500B rejection guard on live ControlBus.
	bigData, _ := json.Marshal(map[string]string{"pad": strings.Repeat("Z", ha.MaxPayloadBytes+256)})
	err = cl.nodeA.bus.Publish(context.Background(), ha.ControlSignal{
		Type: ha.EventBrandReloaded,
		Data: bigData,
	})
	if !errors.Is(err, ha.ErrPayloadTooLarge) {
		t.Fatalf("expected ErrPayloadTooLarge on >7500B publish, got %v", err)
	}
}
