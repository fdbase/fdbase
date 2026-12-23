package server_test

import (
	"bufio"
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
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/brand"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	platformcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	platformjobs "github.com/realchendahuang/fdbase/server/internal/platform/jobs"
	platformmem "github.com/realchendahuang/fdbase/server/internal/platform/memory"
	"github.com/realchendahuang/fdbase/server/internal/server"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

const m9PiHelperSentinelEnv = "FDBASE_M9_PI_HELPER"

// TestHelperM9PiRPC acts as a real isolated OS child process invoked by PiRPCRunner
// during TestM9_PiRPCRunnerWiring_PG17. It verifies env secret isolation and 0600 RunToken
// materialization before streaming JSONL frames back over stdout.
func TestHelperM9PiRPC(t *testing.T) {
	if os.Getenv(m9PiHelperSentinelEnv) != "1" {
		return
	}

	// Verify zero control-plane or upstream API secrets leaked into child environment.
	for _, kv := range os.Environ() {
		upper := strings.ToUpper(kv)
		if strings.HasPrefix(upper, "DATABASE_URL=") ||
			strings.HasPrefix(upper, "FDBASE_MASTER_KEY=") ||
			strings.HasPrefix(upper, "OPENAI_API_KEY=") ||
			strings.Contains(kv, "sk-m9-sentinel-secret") ||
			strings.Contains(kv, "m9-master-secret") {
			fmt.Fprintf(os.Stderr, "secret leaked into child env: %s\n", kv)
			os.Exit(42)
		}
	}

	gwURL := strings.TrimSpace(os.Getenv("FDBASE_GATEWAY_URL"))
	if !strings.Contains(gwURL, gateway.OpenAIGatewayPrefix) {
		fmt.Fprintf(os.Stderr, "missing expected FDBASE_GATEWAY_URL, got %q\n", gwURL)
		os.Exit(43)
	}

	tokenFile := strings.TrimSpace(os.Getenv("FDBASE_TOKEN_FILE"))
	info, err := os.Stat(tokenFile)
	if err != nil {
		fmt.Fprintf(os.Stderr, "stat token file %q: %v\n", tokenFile, err)
		os.Exit(44)
	}
	if perm := info.Mode().Perm(); perm != 0o640 && perm != 0o600 {
		fmt.Fprintf(os.Stderr, "expected 0640 or 0600 token file perm (dual-UID safe, zero world access), got %04o\n", perm)
		os.Exit(45)
	}
	tokenBytes, err := os.ReadFile(tokenFile)
	if err != nil || strings.TrimSpace(string(tokenBytes)) == "" {
		fmt.Fprintf(os.Stderr, "empty or unreadable token file: %v\n", err)
		os.Exit(46)
	}

	// Read prompt JSONL frame from stdin.
	scanner := bufio.NewScanner(os.Stdin)
	var promptMsg string
	if scanner.Scan() {
		var in map[string]any
		if json.Unmarshal(scanner.Bytes(), &in) == nil {
			if m, ok := in["message"].(string); ok {
				promptMsg = m
			}
		}
	}

	writeFrame := func(frame map[string]any) {
		b, _ := json.Marshal(frame)
		_, _ = os.Stdout.Write(append(b, '\n'))
	}
	writeFrame(map[string]any{"type": "thinking_delta", "delta": "checking-gateway"})
	writeFrame(map[string]any{"type": "text_delta", "delta": fmt.Sprintf("m9-pi-ok:%s", promptMsg)})
	writeFrame(map[string]any{"type": "usage", "input_tokens": 12, "output_tokens": 8})
	writeFrame(map[string]any{"type": "done"})
	os.Exit(0)
}

type m9TestEnv struct {
	dsn         string
	pool        *pgxpool.Pool
	directPool  *pgxpool.Pool
	dataDir     string
	eventBus    *drivers.MemoryEventBus
	mem         *platformmem.Admission
	authSvc     *auth.Service
	approvals   *approvals.Service
	runTokens   *gateway.RunTokenManager
	convSvc     *conversations.Service
	jobPool     *platformjobs.WorkerPool
	srv         *httptest.Server
	ownerCookie string
	memberCook  string
	orgID       string
	spaceID     string
}

func setupM9TestEnv(t *testing.T, customRunner func(srvURL string, runTokens *gateway.RunTokenManager, mem *platformmem.Admission, dataDir string) conversations.Runner) *m9TestEnv {
	t.Helper()
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 M9 runtime wiring test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect base PG17: %v", err)
	}

	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_m9test_" + hex.EncodeToString(rnd[:])

	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, tempDB)); err != nil {
		adminPool.Close()
		t.Fatalf("create isolated test db %s: %v", tempDB, err)
	}
	// LIFO cleanup: drop isolated test DB after all pools/workers/servers close.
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

	pool, err := pgxpool.New(ctx, testDSN)
	if err != nil {
		t.Fatalf("connect pooled pool: %v", err)
	}
	t.Cleanup(pool.Close)

	directPool, err := pgxpool.New(ctx, testDSN)
	if err != nil {
		t.Fatalf("connect direct pool: %v", err)
	}
	t.Cleanup(directPool.Close)

	if err := storage.Migrate(ctx, directPool); err != nil {
		t.Fatalf("migrate temp db: %v", err)
	}
	if err := server.MigrateTestFoundationModules(ctx, directPool); err != nil {
		t.Fatalf("foundation migrate: %v", err)
	}
	if err := storage.EnsureMonthlyPartitions(ctx, directPool, time.Now().UTC()); err != nil {
		t.Fatalf("ensure monthly partitions: %v", err)
	}
	if err := platformjobs.EnsureSchema(ctx, directPool); err != nil {
		t.Fatalf("ensure jobs schema: %v", err)
	}

	dataDir := t.TempDir()
	vault, err := platformcrypto.NewVault(platformcrypto.VaultConfig{
		MasterKey: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
		DataDir:   dataDir,
	})
	if err != nil {
		t.Fatalf("init vault: %v", err)
	}

	evBus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = evBus.Close() })

	memAdmission := platformmem.NewAdmission(platformmem.Config{HostMemoryMB: 4096})
	pgStore := storage.NewPostgresStore(pool)
	authSvc := auth.NewService(pool, evBus)
	brandMgr := brand.NewManager(dataDir)
	approvalSvc := approvals.NewService(pool, evBus)
	runTokens, err := gateway.NewRunTokenManager(vault, 5*time.Minute)
	if err != nil {
		t.Fatalf("init run token manager: %v", err)
	}

	jobPool, err := platformjobs.NewWorkerPool(platformjobs.WorkerPoolConfig{
		Pool:         pool,
		DirectPool:   directPool,
		WorkerID:     "m9-test-worker",
		Channel:      platformjobs.NotifyChannel,
		PollInterval: 200 * time.Millisecond,
		Queues: map[string]platformjobs.QueueConfig{
			platformjobs.QueueRefinery:      {MaxWorkers: 1},
			platformjobs.QueueTableRecalc:   {MaxWorkers: 2},
			platformjobs.QueueHITLResume:    {MaxWorkers: 4},
			platformjobs.QueueWorkflowAsync: {MaxWorkers: 2},
		},
	})
	if err != nil {
		t.Fatalf("init jobs worker pool: %v", err)
	}
	t.Cleanup(func() {
		stopCtx, stopCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer stopCancel()
		_ = jobPool.Stop(stopCtx)
	})

	var (
		runnerMu       sync.RWMutex
		resolvedRunner conversations.Runner
	)
	lazyRunner := conversations.RunnerFunc(func(rCtx context.Context, req conversations.RunRequest, emit func(conversations.RunEvent)) (conversations.RunResult, error) {
		runnerMu.RLock()
		r := resolvedRunner
		runnerMu.RUnlock()
		if r == nil {
			emit(conversations.RunEvent{Type: conversations.RunEventTextDelta, Delta: "noop"})
			return conversations.RunResult{ContentMD: "noop"}, nil
		}
		return r.Run(rCtx, req, emit)
	})

	convStore := conversations.NewPGStore(pool)
	convHub := conversations.NewHub(0)
	convSvc := conversations.NewService(convStore, convHub, memAdmission, lazyRunner, conversations.WithOwnerNode("m9-test-node"))
	t.Cleanup(func() {
		cCtx, cCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cCancel()
		_ = convSvc.Close(cCtx)
	})

	r, _ := server.NewTestRouter(server.TestDeps{
		Config: config.Config{
			DataDir:     dataDir,
			DatabaseURL: testDSN,
			PublicURL:   "http://127.0.0.1",
			NodeID:      "m9-test-node",
		},
		Store:         pgStore,
		Auth:          authSvc,
		Brand:         brandMgr,
		RunTokens:     runTokens,
		Conversations: convSvc,
		Approvals:     approvalSvc,
		Jobs:          jobPool,
		EventBus:      evBus,
	})
	ts := httptest.NewServer(r)
	t.Cleanup(ts.Close)

	if customRunner != nil {
		runnerMu.Lock()
		resolvedRunner = customRunner(ts.URL, runTokens, memAdmission, dataDir)
		runnerMu.Unlock()
	}

	// Bootstrap owner account.
	bootBody := `{"org_name":"M9 Test Corp","mode":"enterprise","username":"owner","email":"owner@m9.test","display_name":"Owner","password":"Password123!"}`
	resp, err := http.Post(ts.URL+"/api/v1/setup/bootstrap", "application/json", strings.NewReader(bootBody))
	if err != nil {
		t.Fatalf("bootstrap request: %v", err)
	}
	rawBoot, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("bootstrap expected 201, got %d: %s", resp.StatusCode, string(rawBoot))
	}
	var bootOut struct {
		Org struct{ ID string } `json:"org"`
	}
	if err := json.Unmarshal(rawBoot, &bootOut); err != nil {
		t.Fatalf("decode bootstrap: %v", err)
	}
	var ownerCookie string
	for _, c := range resp.Cookies() {
		if c.Name == auth.SessionCookieName {
			ownerCookie = c.Name + "=" + c.Value
			break
		}
	}
	if ownerCookie == "" {
		t.Fatalf("bootstrap did not return session cookie")
	}

	// Create a non-admin member and log in to verify owner/admin RBAC guards.
	createMemberResp, createMemberRaw := doJSONRequest(t, http.MethodPost, ts.URL+"/api/v1/users", ownerCookie, map[string]any{
		"username":     "member1",
		"email":        "member1@m9.test",
		"display_name": "Member One",
		"role":         "member",
		"password":     "MemberPass123!",
	})
	if createMemberResp.StatusCode != http.StatusCreated && createMemberResp.StatusCode != http.StatusOK {
		t.Fatalf("create member expected 200/201, got %d: %s", createMemberResp.StatusCode, string(createMemberRaw))
	}
	loginResp, loginRaw := doJSONRequest(t, http.MethodPost, ts.URL+"/api/v1/auth/login", "", map[string]any{
		"username": "member1",
		"password": "MemberPass123!",
	})
	if loginResp.StatusCode != http.StatusOK {
		t.Fatalf("member login expected 200, got %d: %s", loginResp.StatusCode, string(loginRaw))
	}
	var memberCookie string
	for _, c := range loginResp.Cookies() {
		if c.Name == auth.SessionCookieName {
			memberCookie = c.Name + "=" + c.Value
			break
		}
	}
	if memberCookie == "" {
		t.Fatalf("member login did not return session cookie")
	}

	var spaceID string
	if err := pool.QueryRow(ctx, `SELECT id::text FROM spaces WHERE slug = 'org-all' LIMIT 1`).Scan(&spaceID); err != nil {
		t.Fatalf("lookup org-all space id: %v", err)
	}

	return &m9TestEnv{
		dsn:         testDSN,
		pool:        pool,
		directPool:  directPool,
		dataDir:     dataDir,
		eventBus:    evBus,
		mem:         memAdmission,
		authSvc:     authSvc,
		approvals:   approvalSvc,
		runTokens:   runTokens,
		convSvc:     convSvc,
		jobPool:     jobPool,
		srv:         ts,
		ownerCookie: ownerCookie,
		memberCook:  memberCookie,
		orgID:       bootOut.Org.ID,
		spaceID:     spaceID,
	}
}

func TestM9_OpsJobsAndHITLResume_PG17(t *testing.T) {
	env := setupM9TestEnv(t, nil)

	// Track HITL resume EventBus delivery.
	resumedCh := make(chan string, 4)
	sub, err := env.eventBus.Subscribe("approval.hitl.resumed", func(_ context.Context, ev drivers.Event) {
		var p struct {
			ApprovalID string `json:"approval_id"`
		}
		if json.Unmarshal(ev.Data, &p) == nil && p.ApprovalID != "" {
			resumedCh <- p.ApprovalID
		}
	})
	if err != nil {
		t.Fatalf("subscribe approval.hitl.resumed: %v", err)
	}
	defer sub.Unsubscribe()

	// Register HITL resume handler mirroring cmd/fdbased wiring.
	env.jobPool.RegisterQueue(platformjobs.QueueHITLResume, func(jCtx context.Context, job *platformjobs.Job) error {
		var payload struct {
			ApprovalID string `json:"approval_id"`
			OrgID      string `json:"org_id"`
			SpaceID    string `json:"space_id"`
			Status     string `json:"status"`
			Decision   string `json:"decision"`
		}
		if err := json.Unmarshal(job.Payload, &payload); err != nil {
			return err
		}
		if err := env.approvals.RecordAudit(jCtx, approvals.AuditEntry{
			OrgID:      payload.OrgID,
			SpaceID:    payload.SpaceID,
			ActorType:  "system",
			ActorID:    "jobs:hitl_resume",
			Action:     "approval.hitl_resumed",
			TargetType: "approval",
			TargetID:   payload.ApprovalID,
			Detail:     map[string]any{"job_id": job.ID, "decision": payload.Decision},
		}); err != nil {
			return err
		}
		return env.eventBus.Publish(jCtx, drivers.Event{
			SpecVersion: drivers.CloudEventsSpecVersion,
			Type:        "approval.hitl.resumed",
			Source:      "fdbase/jobs/hitl_resume",
			OrgID:       payload.OrgID,
			SpaceID:     payload.SpaceID,
			Time:        time.Now().UTC(),
			Data:        job.Payload,
		})
	})

	// Register a flaky workflow_async handler that fails once (to hit dead-letter discarded)
	// and succeeds upon POST /api/v1/ops/jobs/{id}/retry.
	var wfAttempts atomic.Int32
	env.jobPool.RegisterQueue(platformjobs.QueueWorkflowAsync, func(_ context.Context, _ *platformjobs.Job) error {
		if wfAttempts.Add(1) == 1 {
			return fmt.Errorf("simulated transient workflow failure")
		}
		return nil
	})
	env.jobPool.RegisterQueue(platformjobs.QueueRefinery, func(_ context.Context, _ *platformjobs.Job) error { return nil })
	env.jobPool.RegisterQueue(platformjobs.QueueTableRecalc, func(_ context.Context, _ *platformjobs.Job) error { return nil })

	if err := env.jobPool.Start(context.Background()); err != nil {
		t.Fatalf("start job pool: %v", err)
	}
	waitCtx, waitCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer waitCancel()
	if err := env.jobPool.WaitReady(waitCtx); err != nil {
		t.Fatalf("job pool WaitReady: %v", err)
	}

	// 1. RBAC checks on GET /api/v1/ops/jobs.
	unauthResp, _ := doJSONRequest(t, http.MethodGet, env.srv.URL+"/api/v1/ops/jobs", "", nil)
	if unauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated GET /api/v1/ops/jobs expected 401, got %d", unauthResp.StatusCode)
	}
	memberResp, _ := doJSONRequest(t, http.MethodGet, env.srv.URL+"/api/v1/ops/jobs", env.memberCook, nil)
	if memberResp.StatusCode != http.StatusForbidden {
		t.Fatalf("member GET /api/v1/ops/jobs expected 403, got %d", memberResp.StatusCode)
	}

	ownerResp, ownerRaw := doJSONRequest(t, http.MethodGet, env.srv.URL+"/api/v1/ops/jobs", env.ownerCookie, nil)
	if ownerResp.StatusCode != http.StatusOK {
		t.Fatalf("owner GET /api/v1/ops/jobs expected 200, got %d: %s", ownerResp.StatusCode, string(ownerRaw))
	}
	var opsSnapshot struct {
		WorkerID  string                             `json:"worker_id"`
		Channel   string                             `json:"channel"`
		Connected bool                               `json:"connected"`
		Queues    map[string]platformjobs.QueueStats `json:"queues"`
		Total     platformjobs.QueueStats            `json:"total"`
		Jobs      []platformjobs.Job                 `json:"jobs"`
	}
	if err := json.Unmarshal(ownerRaw, &opsSnapshot); err != nil {
		t.Fatalf("decode /api/v1/ops/jobs: %v", err)
	}
	if !opsSnapshot.Connected || opsSnapshot.WorkerID != "m9-test-worker" {
		t.Fatalf("unexpected ops jobs metadata: %+v", opsSnapshot)
	}
	for _, q := range []string{
		platformjobs.QueueRefinery,
		platformjobs.QueueTableRecalc,
		platformjobs.QueueHITLResume,
		platformjobs.QueueWorkflowAsync,
	} {
		if _, ok := opsSnapshot.Queues[q]; !ok {
			t.Fatalf("expected queue %q in /api/v1/ops/jobs response, got keys: %+v", q, opsSnapshot.Queues)
		}
	}

	// 2. Approval decide -> async hitl_resume persistent job enqueue & execution.
	createdApp, err := env.approvals.Create(context.Background(), approvals.CreateInput{
		OrgID:          env.orgID,
		SpaceID:        env.spaceID,
		SpaceSlug:      "org-all",
		Kind:           approvals.KindWorkflowGate,
		ContextSummary: json.RawMessage(`{"title":"M9 HITL resume wiring verification"}`),
		Payload:        json.RawMessage(`{"amount":100}`),
	})
	if err != nil {
		t.Fatalf("create approval: %v", err)
	}

	decideResp, decideRaw := doJSONRequest(t, http.MethodPost,
		fmt.Sprintf("%s/api/v1/approvals/%s/decide", env.srv.URL, createdApp.ID),
		env.ownerCookie,
		map[string]any{"decision": "approve", "note": "looks good"},
	)
	if decideResp.StatusCode != http.StatusOK {
		t.Fatalf("decide approval expected 200, got %d: %s", decideResp.StatusCode, string(decideRaw))
	}
	var decideOut struct {
		ID     string `json:"id"`
		Status string `json:"status"`
	}
	if err := json.Unmarshal(decideRaw, &decideOut); err != nil || decideOut.ID != createdApp.ID || decideOut.Status != approvals.StatusApproved {
		t.Fatalf("unexpected decide response: %s", string(decideRaw))
	}

	select {
	case gotID := <-resumedCh:
		if gotID != createdApp.ID {
			t.Fatalf("expected resumed approval %s, got %s", createdApp.ID, gotID)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for hitl_resume worker to publish approval.hitl.resumed")
	}

	// Confirm audit log entry and completed job state via GET /api/v1/ops/jobs?queue=hitl_resume.
	var auditCount int
	if err := env.pool.QueryRow(context.Background(),
		`SELECT COUNT(*) FROM audit_logs WHERE action = 'approval.hitl_resumed' AND target_id = $1`,
		createdApp.ID,
	).Scan(&auditCount); err != nil || auditCount != 1 {
		t.Fatalf("expected 1 approval.hitl_resumed audit row, got count=%d err=%v", auditCount, err)
	}

	// Wait briefly for the worker to commit the post-handler state transition to completed.
	var hitlSnap struct {
		Queues map[string]platformjobs.QueueStats `json:"queues"`
		Jobs   []platformjobs.Job                 `json:"jobs"`
	}
	hitlDeadline := time.Now().Add(3 * time.Second)
	for {
		hitlResp, hitlRaw := doJSONRequest(t, http.MethodGet, env.srv.URL+"/api/v1/ops/jobs?queue=hitl_resume", env.ownerCookie, nil)
		if hitlResp.StatusCode != http.StatusOK {
			t.Fatalf("GET /api/v1/ops/jobs?queue=hitl_resume expected 200, got %d: %s", hitlResp.StatusCode, string(hitlRaw))
		}
		hitlSnap.Queues = nil
		hitlSnap.Jobs = nil
		if err := json.Unmarshal(hitlRaw, &hitlSnap); err != nil {
			t.Fatalf("decode hitl jobs: %v", err)
		}
		if hitlSnap.Queues[platformjobs.QueueHITLResume].Completed >= 1 && len(hitlSnap.Jobs) > 0 {
			break
		}
		if time.Now().After(hitlDeadline) {
			t.Fatalf("expected completed hitl_resume job, got %+v", hitlSnap)
		}
		time.Sleep(25 * time.Millisecond)
	}

	// 3. Dead-letter discarded job -> POST /api/v1/ops/jobs/{id}/retry recovery.
	deadJob, err := env.jobPool.Enqueue(context.Background(), platformjobs.JobInput{
		Queue:       platformjobs.QueueWorkflowAsync,
		Kind:        "workflow.run",
		Payload:     json.RawMessage(`{"workflow_id":"wf-demo"}`),
		MaxAttempts: 1,
	})
	if err != nil {
		t.Fatalf("enqueue flaky workflow job: %v", err)
	}

	// Wait for job to enter discarded state.
	deadline := time.Now().Add(3 * time.Second)
	for {
		cur, gErr := env.jobPool.GetJob(context.Background(), deadJob.ID)
		if gErr == nil && cur.State == platformjobs.StateDiscarded {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for job %s to become discarded", deadJob.ID)
		}
		time.Sleep(30 * time.Millisecond)
	}

	// Member cannot retry dead-letter jobs.
	memRetryResp, _ := doJSONRequest(t, http.MethodPost,
		fmt.Sprintf("%s/api/v1/ops/jobs/%s/retry", env.srv.URL, deadJob.ID),
		env.memberCook, nil,
	)
	if memRetryResp.StatusCode != http.StatusForbidden {
		t.Fatalf("member retry expected 403, got %d", memRetryResp.StatusCode)
	}

	// Owner retries discarded job -> transitions to pending and completes on attempt 2.
	retryResp, retryRaw := doJSONRequest(t, http.MethodPost,
		fmt.Sprintf("%s/api/v1/ops/jobs/%s/retry", env.srv.URL, deadJob.ID),
		env.ownerCookie, nil,
	)
	if retryResp.StatusCode != http.StatusOK {
		t.Fatalf("owner retry expected 200, got %d: %s", retryResp.StatusCode, string(retryRaw))
	}

	deadline = time.Now().Add(3 * time.Second)
	for {
		cur, gErr := env.jobPool.GetJob(context.Background(), deadJob.ID)
		if gErr == nil && cur.State == platformjobs.StateCompleted {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for retried job %s to complete", deadJob.ID)
		}
		time.Sleep(30 * time.Millisecond)
	}

	// Retrying a completed (non-discarded) job yields 409 Conflict; unknown UUID yields 404.
	conflictResp, _ := doJSONRequest(t, http.MethodPost,
		fmt.Sprintf("%s/api/v1/ops/jobs/%s/retry", env.srv.URL, deadJob.ID),
		env.ownerCookie, nil,
	)
	if conflictResp.StatusCode != http.StatusConflict {
		t.Fatalf("retry completed job expected 409, got %d", conflictResp.StatusCode)
	}
	missingResp, _ := doJSONRequest(t, http.MethodPost,
		fmt.Sprintf("%s/api/v1/ops/jobs/%s/retry", env.srv.URL, uuid.NewString()),
		env.ownerCookie, nil,
	)
	if missingResp.StatusCode != http.StatusNotFound {
		t.Fatalf("retry unknown job expected 404, got %d", missingResp.StatusCode)
	}
}

func TestM9_PiRPCRunnerWiring_PG17(t *testing.T) {
	// Deliberately populate parent env with sentinel secrets to prove PiRPCRunner strips them.
	t.Setenv("OPENAI_API_KEY", "sk-m9-sentinel-secret")
	t.Setenv("FDBASE_MASTER_KEY", "m9-master-secret")

	var (
		issuedMu      sync.Mutex
		issuedTokens  []string
		revokedCount  atomic.Int32
		tokenDirSaved string
	)

	env := setupM9TestEnv(t, func(srvURL string, runTokens *gateway.RunTokenManager, mem *platformmem.Admission, dataDir string) conversations.Runner {
		tokenDir := filepath.Join(dataDir, "runtime", "tokens")
		tokenDirSaved = tokenDir
		runner, err := conversations.NewPiRPCRunner(conversations.PiRunnerConfig{
			Driver:         drivers.NewProcessRuntime(0, 0),
			Binary:         os.Args[0],
			ExtraArgs:      []string{"-test.run=^TestHelperM9PiRPC$", "--"},
			ExtraEnv:       map[string]string{m9PiHelperSentinelEnv: "1"},
			TokenDir:       tokenDir,
			GatewayURL:     srvURL + gateway.OpenAIGatewayPrefix,
			DefaultWorkDir: dataDir,
			TokenIssuer: func(_ context.Context, req conversations.RunRequest) (string, func(), error) {
				tok, err := runTokens.Issue(gateway.RunTokenClaims{
					RunID:          req.Run.ID,
					OrgID:          req.OrgID,
					UserID:         req.Actor.UserID,
					SpaceID:        req.SpaceID,
					ConversationID: req.Conversation.ID,
					ModelPolicy:    gateway.ModelPolicyAny,
				}, 0)
				if err != nil {
					return "", nil, err
				}
				issuedMu.Lock()
				issuedTokens = append(issuedTokens, tok)
				issuedMu.Unlock()
				runID := req.Run.ID
				return tok, func() {
					runTokens.RevokeRun(runID)
					revokedCount.Add(1)
				}, nil
			},
		})
		if err != nil {
			t.Fatalf("construct PiRPCRunner: %v", err)
		}
		return runner
	})

	// 1. Create a conversation via HTTP control plane.
	convResp, convRaw := doJSONRequest(t, http.MethodPost, env.srv.URL+"/api/v1/conversations", env.ownerCookie, map[string]any{
		"space_slug": "org-all",
		"title":      "M9 PiRPC Wiring Thread",
		"kind":       "dm",
		"mode":       "direct",
	})
	if convResp.StatusCode != http.StatusCreated && convResp.StatusCode != http.StatusOK {
		t.Fatalf("create conversation expected 200/201, got %d: %s", convResp.StatusCode, string(convRaw))
	}
	var convOut struct {
		ID string `json:"id"`
	}
	if err := json.Unmarshal(convRaw, &convOut); err != nil || convOut.ID == "" {
		t.Fatalf("decode conversation response: %s", string(convRaw))
	}

	// 2. Send user message -> triggers PiRPCRunner subprocess via conversations.Service.
	msgResp, msgRaw := doJSONRequest(t, http.MethodPost,
		fmt.Sprintf("%s/api/v1/conversations/%s/messages", env.srv.URL, convOut.ID),
		env.ownerCookie,
		map[string]any{
			"content": "hello-m9-wiring",
			"mode":    "execute",
		},
	)
	if msgResp.StatusCode != http.StatusAccepted && msgResp.StatusCode != http.StatusCreated && msgResp.StatusCode != http.StatusOK {
		t.Fatalf("send message expected 200/201/202, got %d: %s", msgResp.StatusCode, string(msgRaw))
	}

	// 3. Poll until the agent run completes in PG17.
	deadline := time.Now().Add(5 * time.Second)
	for {
		runs, err := env.convSvc.ListRuns(context.Background(), convOut.ID)
		if err != nil {
			t.Fatalf("list runs: %v", err)
		}
		if len(runs) > 0 && runs[0].Status == conversations.RunStatusCompleted {
			break
		}
		if len(runs) > 0 && runs[0].Status == conversations.RunStatusFailed {
			t.Fatalf("agent run failed unexpectedly: %+v", runs[0])
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for PiRPCRunner run to complete; runs=%+v", runs)
		}
		time.Sleep(40 * time.Millisecond)
	}

	// 4. Verify assistant message persisted with exact streamed content from real OS child process.
	msgs, err := env.convSvc.ListMessages(context.Background(), convOut.ID, 0, 20)
	if err != nil {
		t.Fatalf("list messages: %v", err)
	}
	foundAssistant := false
	for _, m := range msgs {
		if m.SenderType == conversations.SenderAgent && strings.Contains(m.ContentMD, "m9-pi-ok:hello-m9-wiring") {
			foundAssistant = true
			break
		}
	}
	if !foundAssistant {
		t.Fatalf("expected persisted assistant reply containing m9-pi-ok:hello-m9-wiring, got %+v", msgs)
	}

	// 5. Verify ephemeral token file scrubbed, RunToken revoked, and memory admission returned to 0.
	entries, err := os.ReadDir(tokenDirSaved)
	if err == nil && len(entries) > 0 {
		t.Fatalf("expected zero leftover token files in %s, found %d", tokenDirSaved, len(entries))
	}
	if revokedCount.Load() != 1 {
		t.Fatalf("expected TokenIssuer revoke callback invoked once, got %d", revokedCount.Load())
	}
	issuedMu.Lock()
	toks := append([]string(nil), issuedTokens...)
	issuedMu.Unlock()
	if len(toks) != 1 {
		t.Fatalf("expected 1 issued RunToken, got %d", len(toks))
	}
	if _, vErr := env.runTokens.Verify(toks[0]); vErr == nil {
		t.Fatalf("expected RunToken to be revoked after run completion")
	}

	// Wait briefly for Service.executeRun defer lease.Release() to unwind.
	memDeadline := time.Now().Add(2 * time.Second)
	for {
		if snap := env.mem.Snapshot(); snap.UsedMB == 0 {
			break
		}
		if time.Now().After(memDeadline) {
			t.Fatalf("expected memory admission UsedMB == 0 after run, got %+v", env.mem.Snapshot())
		}
		time.Sleep(20 * time.Millisecond)
	}
}
