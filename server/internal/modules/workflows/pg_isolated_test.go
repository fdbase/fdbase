package workflows

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	platformcrypto "github.com/fdbase/fdbase/server/internal/platform/crypto"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type isolatedPGFixture struct {
	pool      *pgxpool.Pool
	orgID     string
	otherOrg  string
	spaceID   string
	spaceSlug string
	userID    string
	vault     *platformcrypto.Vault
}

func openIsolatedWorkflowsPG(t *testing.T) isolatedPGFixture {
	t.Helper()

	var candidates []string
	for _, key := range []string{"TEST_DATABASE_URL", "FDBASE_DATABASE_URL", "DATABASE_URL"} {
		if v := strings.TrimSpace(os.Getenv(key)); v != "" {
			candidates = append(candidates, v)
		}
	}
	if len(candidates) == 0 {
		t.Skip("DATABASE_URL not set; skipping isolated PG17 workflow test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()

	var adminPool *pgxpool.Pool
	var baseDSN string
	for _, cand := range candidates {
		p, err := pgxpool.New(ctx, cand)
		if err != nil {
			continue
		}
		if err := p.Ping(ctx); err != nil {
			p.Close()
			continue
		}
		adminPool = p
		baseDSN = cand
		break
	}
	if adminPool == nil {
		t.Skip("PG17 unreachable; skipping isolated PG17 workflow test")
	}

	var rnd [6]byte
	_, _ = rand.Read(rnd[:])
	dbName := "fdbase_wf_iso_" + hex.EncodeToString(rnd[:])
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, dbName)); err != nil {
		adminPool.Close()
		t.Fatalf("create isolated db %s: %v", dbName, err)
	}
	t.Cleanup(func() {
		defer adminPool.Close()
		cCtx, cCancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cCancel()
		_, _ = adminPool.Exec(cCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, dbName))
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse DSN: %v", err)
	}
	u.Path = "/" + dbName
	pool, err := pgxpool.New(ctx, u.String())
	if err != nil {
		t.Fatalf("connect isolated db %s: %v", dbName, err)
	}
	t.Cleanup(pool.Close)

	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("storage.Migrate: %v", err)
	}
	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("workflows.Migrate: %v", err)
	}

	var orgID, otherOrgID, userID, spaceID string
	spaceSlug := "wf-iso-space"
	if err := pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name, mode, base_currency, default_locale, default_timezone)
		VALUES ('wf-iso-org', 'WF Iso Org', 'enterprise', 'USD', 'en', 'UTC')
		RETURNING id::text
	`).Scan(&orgID); err != nil {
		t.Fatalf("seed org: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name, mode, base_currency, default_locale, default_timezone)
		VALUES ('wf-iso-org-b', 'WF Iso Org B', 'enterprise', 'USD', 'en', 'UTC')
		RETURNING id::text
	`).Scan(&otherOrgID); err != nil {
		t.Fatalf("seed other org: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, email, display_name, role, status)
		VALUES ($1::uuid, 'wf_iso_owner', 'wf_iso_owner@test.local', 'WF Iso Owner', 'owner', 'active')
		RETURNING id::text
	`, orgID).Scan(&userID); err != nil {
		t.Fatalf("seed user: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO spaces (org_id, owner_id, kind, slug, name, mount_path)
		VALUES ($1::uuid, $2::uuid, 'team', $3, 'WF Iso Space', '/tmp/fdbase-wf-iso')
		RETURNING id::text
	`, orgID, userID, spaceSlug).Scan(&spaceID); err != nil {
		t.Fatalf("seed space: %v", err)
	}

	vault, err := platformcrypto.NewVault(platformcrypto.VaultConfig{
		DataDir:    t.TempDir(),
		DisableEnv: true,
	})
	if err != nil {
		t.Fatalf("NewVault: %v", err)
	}

	return isolatedPGFixture{
		pool:      pool,
		orgID:     orgID,
		otherOrg:  otherOrgID,
		spaceID:   spaceID,
		spaceSlug: spaceSlug,
		userID:    userID,
		vault:     vault,
	}
}

type fakeChunkIndex struct {
	contracts.ChunkIndexStore
	searchFn func(ctx context.Context, q contracts.ChunkSearchQuery) ([]contracts.ChunkSearchHit, error)
}

func (f *fakeChunkIndex) Search(ctx context.Context, q contracts.ChunkSearchQuery) ([]contracts.ChunkSearchHit, error) {
	return f.searchFn(ctx, q)
}

func TestPG17Isolated_WebhookRotateVerifyReplayAndDryRunRetry(t *testing.T) {
	fx := openIsolatedWorkflowsPG(t)
	ctx := context.Background()

	var notifyCalls atomic.Int32
	var failSecondStep atomic.Bool
	exec := ActionExecutorFuncs{
		NotifyFunc: func(_ context.Context, sc StepContext, cfg json.RawMessage) (json.RawMessage, error) {
			notifyCalls.Add(1)
			return json.RawMessage(`{"sent":true,"step":"` + sc.StepID + `"}`), nil
		},
		HTTPWebhookFunc: func(_ context.Context, sc StepContext, cfg json.RawMessage) (json.RawMessage, error) {
			if failSecondStep.Load() {
				return nil, errors.New("downstream 503")
			}
			return json.RawMessage(`{"status":200,"ok":true}`), nil
		},
		AgentPromptFunc: func(_ context.Context, sc StepContext, cfg json.RawMessage) (json.RawMessage, error) {
			return json.RawMessage(`{"assistant_output":"done"}`), nil
		},
	}

	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()

	svc := NewService(fx.pool, exec, bus)
	baseNow := time.Date(2026, 7, 1, 12, 0, 0, 0, time.UTC)
	svc.nowFn = func() time.Time { return baseNow }

	wf, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
		OrgID:         fx.orgID,
		SpaceSlug:     fx.spaceSlug,
		Name:          "Webhook Intake",
		TriggerType:   TriggerWebhook,
		TriggerConfig: json.RawMessage(`{"require_signature":true,"replay_window_sec":120,"dedupe_window_seconds":300}`),
		Steps: []WorkflowStep{
			{ID: "s_notify", Type: StepTypeNotify, Config: json.RawMessage(`{"title":"Got {{trigger.id}}"}`)},
			{ID: "s_hook", Type: StepTypeHTTPWebhook, Config: json.RawMessage(`{"url":"https://ops.example/cb","prev":"{{steps.s_notify.step}}"}`)},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkflow: %v", err)
	}

	// RotateWebhook validation & vault requirement.
	if _, err := svc.RotateWebhook(ctx, "not-a-uuid"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on bad UUID, got %v", err)
	}
	if _, err := svc.RotateWebhook(ctx, uuid.NewString()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound on unknown workflow, got %v", err)
	}
	if _, err := svc.RotateWebhook(ctx, wf.ID); !errors.Is(err, ErrVaultRequired) {
		t.Fatalf("expected ErrVaultRequired before SetVault, got %v", err)
	}

	svc.SetVault(fx.vault)
	rot, err := svc.RotateWebhook(ctx, wf.ID)
	if err != nil {
		t.Fatalf("RotateWebhook: %v", err)
	}
	if !strings.HasPrefix(rot.WebhookToken, WebhookTokenPrefix) || !strings.HasPrefix(rot.WebhookSecret, WebhookSecretPrefix) {
		t.Fatalf("unexpected rotated credentials: %+v", rot)
	}

	// Verify DB never stores plaintext webhook secret.
	var storedEnc string
	if err := fx.pool.QueryRow(ctx, `SELECT webhook_secret_enc FROM workflows WHERE id = $1::uuid`, wf.ID).Scan(&storedEnc); err != nil {
		t.Fatalf("query stored secret: %v", err)
	}
	if storedEnc == "" || strings.Contains(storedEnc, rot.WebhookSecret) {
		t.Fatalf("webhook secret must be encrypted at rest")
	}

	// TriggerByWebhook error paths.
	if _, _, err := svc.TriggerByWebhook(ctx, WebhookTriggerInput{Token: "  "}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on empty token, got %v", err)
	}
	if _, _, err := svc.TriggerByWebhook(ctx, WebhookTriggerInput{Token: "whk_unknown"}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound on unknown token, got %v", err)
	}

	ts := strconv.FormatInt(baseNow.Unix(), 10)
	payload := []byte(`{"id":"inc-42"}`)
	sig := ComputeWebhookSignature(rot.WebhookSecret, ts, payload)

	// Bad signature -> ErrWebhookUnauthorized.
	if _, _, err := svc.TriggerByWebhook(ctx, WebhookTriggerInput{
		Token: rot.WebhookToken, TimestampHeader: ts, SignatureHeader: "v1=deadbeef", RawBody: payload,
	}); !errors.Is(err, ErrWebhookUnauthorized) {
		t.Fatalf("expected ErrWebhookUnauthorized on bad sig, got %v", err)
	}

	// Timestamp outside replay_window_sec (120s) -> ErrWebhookReplay.
	staleTS := strconv.FormatInt(baseNow.Add(-5*time.Minute).Unix(), 10)
	staleSig := ComputeWebhookSignature(rot.WebhookSecret, staleTS, payload)
	if _, _, err := svc.TriggerByWebhook(ctx, WebhookTriggerInput{
		Token: rot.WebhookToken, TimestampHeader: staleTS, SignatureHeader: staleSig, RawBody: payload,
	}); !errors.Is(err, ErrWebhookReplay) {
		t.Fatalf("expected ErrWebhookReplay on stale timestamp, got %v", err)
	}

	// Valid signed trigger succeeds; same DeliveryID within dedupe window is deduped.
	gotWF, run1, err := svc.TriggerByWebhook(ctx, WebhookTriggerInput{
		Token: rot.WebhookToken, TimestampHeader: ts, SignatureHeader: sig, DeliveryID: "deliv-1", RawBody: payload,
	})
	if err != nil || gotWF.ID != wf.ID || run1.Status != RunStatusSucceeded {
		t.Fatalf("valid TriggerByWebhook failed: status=%s err=%v", run1.Status, err)
	}
	_, runDup, err := svc.TriggerByWebhook(ctx, WebhookTriggerInput{
		Token: rot.WebhookToken, TimestampHeader: ts, SignatureHeader: sig, DeliveryID: "deliv-1", RawBody: payload,
	})
	if err != nil || runDup.Status != RunStatusDeduped {
		t.Fatalf("expected deduped on duplicate DeliveryID, got status=%s err=%v", runDup.Status, err)
	}

	// Non-JSON raw body gets wrapped as {"raw_body": ...} and empty body becomes {}.
	rawPlain := []byte("plain text ping")
	plainSig := ComputeWebhookSignature(rot.WebhookSecret, ts, rawPlain)
	_, runPlain, err := svc.TriggerByWebhook(ctx, WebhookTriggerInput{
		Token: rot.WebhookToken, TimestampHeader: ts, SignatureHeader: plainSig, DeliveryID: "deliv-plain", RawBody: rawPlain,
	})
	var plainEvt map[string]any
	if err != nil || runPlain.Status != RunStatusSucceeded || json.Unmarshal(runPlain.TriggerEvent, &plainEvt) != nil || plainEvt["raw_body"] != "plain text ping" {
		t.Fatalf("non-JSON webhook body failed: event=%s err=%v", runPlain.TriggerEvent, err)
	}
	emptySig := ComputeWebhookSignature(rot.WebhookSecret, ts, nil)
	_, runEmpty, err := svc.TriggerByWebhook(ctx, WebhookTriggerInput{
		Token: rot.WebhookToken, TimestampHeader: ts, SignatureHeader: emptySig, DeliveryID: "deliv-empty", RawBody: nil,
	})
	if err != nil || runEmpty.Status != RunStatusSucceeded || string(runEmpty.TriggerEvent) != "{}" {
		t.Fatalf("empty webhook body failed: event=%s err=%v", runEmpty.TriggerEvent, err)
	}

	// Disabled workflow rejects inbound webhook.
	if _, err := svc.ToggleWorkflow(ctx, wf.ID, false); err != nil {
		t.Fatalf("ToggleWorkflow(false): %v", err)
	}
	if _, _, err := svc.TriggerByWebhook(ctx, WebhookTriggerInput{
		Token: rot.WebhookToken, TimestampHeader: ts, SignatureHeader: sig, RawBody: payload,
	}); !errors.Is(err, ErrWorkflowDisabled) {
		t.Fatalf("expected ErrWorkflowDisabled, got %v", err)
	}
	if _, err := svc.ToggleWorkflow(ctx, wf.ID, true); err != nil {
		t.Fatalf("ToggleWorkflow(true): %v", err)
	}

	// Missing vault on decrypt returns ErrWebhookUnauthorized.
	svc.SetVault(nil)
	if _, _, err := svc.TriggerByWebhook(ctx, WebhookTriggerInput{
		Token: rot.WebhookToken, TimestampHeader: ts, SignatureHeader: sig, RawBody: payload,
	}); !errors.Is(err, ErrWebhookUnauthorized) {
		t.Fatalf("expected ErrWebhookUnauthorized when vault missing, got %v", err)
	}
	svc.SetVault(fx.vault)

	// DryRunWorkflow on saved workflow with live ChunkIndexStore for kb_search, without invoking real Notify!
	beforeNotify := notifyCalls.Load()
	svc.SetChunkIndex(&fakeChunkIndex{
		searchFn: func(_ context.Context, q contracts.ChunkSearchQuery) ([]contracts.ChunkSearchHit, error) {
			return []contracts.ChunkSearchHit{{
				ID: "c1", SourceProvider: "vfs", SourceKind: "doc",
				SourceURI: "fdb://wf-iso-space/doc/runbook.md", Content: strings.Repeat("Z", 350), Score: 0.91,
			}}, nil
		},
	})
	svc.SetKBHitACLFilter(func(_ context.Context, _ string, _ []string, hits []contracts.ChunkSearchHit) ([]contracts.ChunkSearchHit, error) {
		return hits, nil
	})
	dryRun, err := svc.DryRunWorkflow(ctx, wf.ID, DryRunInput{
		TriggerEvent: json.RawMessage(`{"id":"dry-1"}`),
		Steps: []WorkflowStep{
			{ID: "s_kb", Type: StepTypeKBSearch, Config: json.RawMessage(`{"query":"runbook","top_k":50}`)},
			{ID: "s_notify", Type: StepTypeNotify, Config: json.RawMessage(`{"title":"{{steps.s_kb.count}}"}`)},
		},
	})
	if err != nil || !dryRun.IsDryRun || dryRun.Status != RunStatusSucceeded || len(dryRun.Nodes) != 2 {
		t.Fatalf("DryRunWorkflow failed: status=%s dry=%v nodes=%d err=%v", dryRun.Status, dryRun.IsDryRun, len(dryRun.Nodes), err)
	}
	if notifyCalls.Load() != beforeNotify {
		t.Fatalf("DryRunWorkflow must not invoke side-effect Notify executor")
	}
	var kbDryOut map[string]any
	if err := json.Unmarshal(dryRun.Nodes[0].OutputJSON, &kbDryOut); err != nil || kbDryOut["dry_run"] != true || !strings.Contains(fmt.Sprint(kbDryOut["summary"]), "...") {
		t.Fatalf("expected live kb_search dry_run output with truncated snippet, got %s", dryRun.Nodes[0].OutputJSON)
	}

	// DryRunWorkflow error cases.
	if _, err := svc.DryRunWorkflow(ctx, wf.ID, DryRunInput{Steps: []WorkflowStep{{Type: "invalid"}}}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on invalid dry-run steps, got %v", err)
	}
	if _, err := svc.DryRunWorkflow(ctx, wf.ID, DryRunInput{TriggerEvent: json.RawMessage("{bad")}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on invalid dry-run trigger_event, got %v", err)
	}

	// RetryRun: fail step 1, verify retry reuses step 0 output and succeeds once downstream recovers.
	if _, err := svc.RetryRun(ctx, fx.orgID, run1.ID, RetryRunInput{}); !errors.Is(err, ErrRunNotRetryable) {
		t.Fatalf("expected ErrRunNotRetryable on succeeded run, got %v", err)
	}
	failSecondStep.Store(true)
	failedRun, err := svc.TriggerRun(ctx, wf.ID, TriggerRunInput{TriggerEvent: json.RawMessage(`{"id":"retry-case"}`)})
	if err != nil || failedRun.Status != RunStatusFailed || failedRun.CurrentStepIndex != 1 {
		t.Fatalf("expected failed run at step 1, got status=%s step=%d err=%v", failedRun.Status, failedRun.CurrentStepIndex, err)
	}
	if _, err := svc.RetryRun(ctx, fx.otherOrg, failedRun.ID, RetryRunInput{}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound on cross-org RetryRun, got %v", err)
	}

	failSecondStep.Store(false)
	notifyBeforeRetry := notifyCalls.Load()
	retried, err := svc.RetryRun(ctx, fx.orgID, failedRun.ID, RetryRunInput{
		TriggerEvent: json.RawMessage(`{"id":"retry-override"}`),
	})
	if err != nil || retried.Status != RunStatusSucceeded || retried.ParentRunID != failedRun.ID {
		t.Fatalf("RetryRun failed: status=%s parent=%s err=%v", retried.Status, retried.ParentRunID, err)
	}
	if notifyCalls.Load() != notifyBeforeRetry {
		t.Fatalf("expected RetryRun to reuse step 0 without re-executing Notify")
	}
	var reusedOut map[string]any
	if len(retried.Nodes) != 2 || retried.Nodes[0].Status != NodeStatusSkipped || json.Unmarshal(retried.Nodes[0].OutputJSON, &reusedOut) != nil || reusedOut["reused"] != true || retried.Nodes[1].Status != NodeStatusSucceeded {
		t.Fatalf("unexpected retried nodes: %+v", retried.Nodes)
	}
}

func TestPG17Isolated_ExecutionEngineBranchesKBSearchDigestEventsMetricsAndHooks(t *testing.T) {
	fx := openIsolatedWorkflowsPG(t)
	ctx := context.Background()

	// 1. SpaceInUseGuard (HasSpaceWorkflows) before and after creating/deleting workflow.
	svc := NewService(fx.pool, nil, nil)
	has, err := svc.HasSpaceWorkflows(ctx, fx.spaceID)
	if err != nil || has {
		t.Fatalf("expected HasSpaceWorkflows=false initially, got %v %v", has, err)
	}

	// 2. CreateWorkflow validation & resolveOrgAndSpace edge cases.
	if _, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{SpaceID: fx.spaceID, Name: "  "}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty name, got %v", err)
	}
	if _, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{SpaceID: fx.spaceID, Name: "BadTrig", TriggerType: "nope"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad trigger_type, got %v", err)
	}
	if _, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{OrgID: "bad-uuid", SpaceID: fx.spaceID, Name: "X"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad org_id, got %v", err)
	}
	if _, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{SpaceID: "bad-uuid", Name: "X"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad space_id, got %v", err)
	}
	if _, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{SpaceID: uuid.NewString(), Name: "X"}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for unknown space_id, got %v", err)
	}
	if _, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{OrgID: fx.otherOrg, SpaceID: fx.spaceID, Name: "X"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput when space doesn't belong to org, got %v", err)
	}
	if _, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{SpaceSlug: "no-such-slug", Name: "X"}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for unknown space_slug, got %v", err)
	}
	if _, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{Name: "NoSpace"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput when neither space_id nor space_slug provided, got %v", err)
	}

	// Create by spaceSlug without orgID + RunAsServicePrincipal=false + Enabled=false.
	boolFalse := false
	wfTmp, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
		SpaceSlug:             fx.spaceSlug,
		Name:                  "Temp Guard Check",
		RunAsServicePrincipal: &boolFalse,
		Enabled:               &boolFalse,
	})
	if err != nil || wfTmp.RunAsServicePrincipal || wfTmp.Enabled {
		t.Fatalf("CreateWorkflow by slug failed: %+v err=%v", wfTmp, err)
	}

	has, err = svc.HasSpaceWorkflows(ctx, fx.spaceID)
	if err != nil || !has {
		t.Fatalf("expected HasSpaceWorkflows=true after create, got %v %v", has, err)
	}

	// ListWorkflows invalid filters & slug filter.
	if _, err := svc.ListWorkflows(ctx, ListWorkflowsFilter{OrgID: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on bad org_id filter")
	}
	if _, err := svc.ListWorkflows(ctx, ListWorkflowsFilter{SpaceID: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on bad space_id filter")
	}
	if _, err := svc.ListWorkflows(ctx, ListWorkflowsFilter{TriggerType: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on bad trigger_type filter")
	}
	listed, err := svc.ListWorkflows(ctx, ListWorkflowsFilter{SpaceSlug: fx.spaceSlug})
	if err != nil || len(listed) != 1 {
		t.Fatalf("ListWorkflows by SpaceSlug expected 1, got %d err=%v", len(listed), err)
	}

	// DeleteWorkflow edge cases + cleanup restores HasSpaceWorkflows=false.
	if err := svc.DeleteWorkflow(ctx, "bad-uuid"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on DeleteWorkflow bad uuid")
	}
	if err := svc.DeleteWorkflow(ctx, uuid.NewString()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound on DeleteWorkflow unknown uuid")
	}
	if err := svc.DeleteWorkflow(ctx, wfTmp.ID); err != nil {
		t.Fatalf("DeleteWorkflow failed: %v", err)
	}
	has, err = svc.HasSpaceWorkflows(ctx, fx.spaceID)
	if err != nil || has {
		t.Fatalf("expected HasSpaceWorkflows=false after delete, got %v %v", has, err)
	}

	// 3. Execution engine: condition jump/skip_next/fail, approval_gate error/empty ID, KBSearch edge cases, AgentPrompt, Digest flush.
	var notifyFlushErr atomic.Bool
	var agentCalls atomic.Int32
	exec := ActionExecutorFuncs{
		AgentPromptFunc: func(_ context.Context, sc StepContext, cfg json.RawMessage) (json.RawMessage, error) {
			agentCalls.Add(1)
			return json.RawMessage(`{"assistant_output":"agent-ok"}`), nil
		},
		NotifyFunc: func(_ context.Context, sc StepContext, cfg json.RawMessage) (json.RawMessage, error) {
			if notifyFlushErr.Load() {
				return nil, errors.New("notify transport down")
			}
			return json.RawMessage(`{"delivered":true}`), nil
		},
		CreateApprovalFunc: func(_ context.Context, sc StepContext, req ApprovalCreateRequest) (string, json.RawMessage, error) {
			if strings.Contains(req.Title, "EMPTY_ID") {
				return "", nil, nil
			}
			if strings.Contains(req.Title, "ERR_APV") {
				return "", nil, errors.New("approval backend down")
			}
			return "apv-" + uuid.NewString()[:8], json.RawMessage(`{"queued":true}`), nil
		},
	}
	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()
	svc = NewService(fx.pool, exec, bus)

	// Condition jump (found), skip_next, AgentPrompt, Digest notify (using user_id + digest_window string + message).
	wfJump, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
		OrgID: fx.orgID, SpaceID: fx.spaceID, Name: "Jump And Digest",
		Steps: []WorkflowStep{
			{ID: "c_jump", Type: StepTypeCondition, Config: json.RawMessage(`{"expression":"1 == 2","on_false":"jump","jump_to_step_id":"s_agent"}`)},
			{ID: "s_skipped", Type: StepTypeNotify, Config: json.RawMessage(`{"title":"never"}`)},
			{ID: "s_agent", Type: StepTypeAgentPrompt, Config: json.RawMessage(`{"prompt":"summarize"}`)},
			{ID: "c_skip", Type: StepTypeCondition, Config: json.RawMessage(`{"expression":"1 == 2","on_false":"skip_next"}`)},
			{ID: "s_skip2", Type: StepTypeNotify, Config: json.RawMessage(`{"title":"also skipped"}`)},
			{ID: "s_dig", Type: StepTypeNotify, Config: json.RawMessage(`{"digest_by_user":true,"user_id":"u-9","digest_window":"1m","message":"hello digest"}`)},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkflow Jump: %v", err)
	}
	rJump, err := svc.TriggerRun(ctx, wfJump.ID, TriggerRunInput{})
	if err != nil || rJump.Status != RunStatusSucceeded || agentCalls.Load() != 1 || len(rJump.Nodes) != 6 {
		t.Fatalf("Jump+Digest run failed: status=%s agentCalls=%d nodes=%d err=%v", rJump.Status, agentCalls.Load(), len(rJump.Nodes), err)
	}
	if rJump.Nodes[1].Status != NodeStatusSkipped || rJump.Nodes[4].Status != NodeStatusSkipped {
		t.Fatalf("expected nodes 1 and 4 skipped")
	}

	// FlushDigests(onlyExpired=true) before expiry -> 0 cards; FlushDigests(onlyExpired=false) with notify error propagates error.
	if cards, err := svc.FlushDigests(ctx, true); err != nil || len(cards) != 0 {
		t.Fatalf("expected 0 expired cards, got %d err=%v", len(cards), err)
	}
	notifyFlushErr.Store(true)
	cards, flushErr := svc.FlushDigests(ctx, false)
	if len(cards) != 1 || flushErr == nil {
		t.Fatalf("expected 1 flushed card with propagated error, got cards=%d err=%v", len(cards), flushErr)
	}
	notifyFlushErr.Store(false)

	// Condition jump missing target skips rest; condition fail fails run; approval_gate empty ID / error fails run.
	wfJumpMiss, _ := svc.CreateWorkflow(ctx, CreateWorkflowInput{
		OrgID: fx.orgID, SpaceID: fx.spaceID, Name: "Jump Missing",
		Steps: []WorkflowStep{
			{ID: "c1", Type: StepTypeCondition, Config: json.RawMessage(`{"expression":"1 == 2","on_false":"jump","jump_to_step_id":"missing_id"}`)},
			{ID: "s1", Type: StepTypeNotify, Config: json.RawMessage(`{"title":"x"}`)},
		},
	})
	if r, err := svc.TriggerRun(ctx, wfJumpMiss.ID, TriggerRunInput{}); err != nil || r.Status != RunStatusSucceeded || r.Nodes[1].Status != NodeStatusSkipped {
		t.Fatalf("jump missing target failed: %+v err=%v", r, err)
	}

	wfCondFail, _ := svc.CreateWorkflow(ctx, CreateWorkflowInput{
		OrgID: fx.orgID, SpaceID: fx.spaceID, Name: "Cond Fail",
		Steps: []WorkflowStep{
			{ID: "c1", Type: StepTypeCondition, Config: json.RawMessage(`{"expression":"1 == 2","on_false":"fail"}`)},
		},
	})
	if r, err := svc.TriggerRun(ctx, wfCondFail.ID, TriggerRunInput{}); err != nil || r.Status != RunStatusFailed {
		t.Fatalf("condition fail expected RunStatusFailed, got %+v err=%v", r, err)
	}

	wfApvEmpty, _ := svc.CreateWorkflow(ctx, CreateWorkflowInput{
		OrgID: fx.orgID, SpaceID: fx.spaceID, Name: "Apv Empty",
		Steps: []WorkflowStep{{ID: "g", Type: StepTypeApprovalGate, Config: json.RawMessage(`{"title":"EMPTY_ID"}`)}},
	})
	if r, err := svc.TriggerRun(ctx, wfApvEmpty.ID, TriggerRunInput{}); err != nil || r.Status != RunStatusFailed {
		t.Fatalf("approval empty ID expected RunStatusFailed, got %+v err=%v", r, err)
	}

	wfApvErr, _ := svc.CreateWorkflow(ctx, CreateWorkflowInput{
		OrgID: fx.orgID, SpaceID: fx.spaceID, Name: "Apv Err",
		Steps: []WorkflowStep{{ID: "g", Type: StepTypeApprovalGate, Config: json.RawMessage(`{"title":"ERR_APV"}`)}},
	})
	if r, err := svc.TriggerRun(ctx, wfApvErr.ID, TriggerRunInput{}); err != nil || r.Status != RunStatusFailed {
		t.Fatalf("approval error expected RunStatusFailed, got %+v err=%v", r, err)
	}

	// KBSearch step paths: rag_disabled (nil chunk index), empty query error, punctuation-only query, chunk index error, chunk index hits.
	wfKB, _ := svc.CreateWorkflow(ctx, CreateWorkflowInput{
		OrgID: fx.orgID, SpaceID: fx.spaceID, Name: "KB Paths",
		Steps: []WorkflowStep{{ID: "k", Type: StepTypeKBSearch, Config: json.RawMessage(`{"query":"{{trigger.q}}"}`)}},
	})
	if r, err := svc.TriggerRun(ctx, wfKB.ID, TriggerRunInput{TriggerEvent: json.RawMessage(`{"q":""}`)}); err != nil || r.Status != RunStatusFailed {
		t.Fatalf("empty kb query expected failed run, got %s err=%v", r.Status, err)
	}
	if r, err := svc.TriggerRun(ctx, wfKB.ID, TriggerRunInput{TriggerEvent: json.RawMessage(`{"q":"---"}`)}); err != nil || r.Status != RunStatusSucceeded || !strings.Contains(string(r.Nodes[0].OutputJSON), `"fts_fallback"`) {
		t.Fatalf("empty token kb query failed: %+v err=%v", r, err)
	}
	if r, err := svc.TriggerRun(ctx, wfKB.ID, TriggerRunInput{TriggerEvent: json.RawMessage(`{"q":"invoice"}`)}); err != nil || r.Status != RunStatusSucceeded || !strings.Contains(string(r.Nodes[0].OutputJSON), `"rag_disabled"`) {
		t.Fatalf("nil chunk index expected rag_disabled, got %+v err=%v", r, err)
	}
	svc.SetChunkIndex(&fakeChunkIndex{
		searchFn: func(context.Context, contracts.ChunkSearchQuery) ([]contracts.ChunkSearchHit, error) {
			return nil, errors.New("index offline")
		},
	})
	if r, err := svc.TriggerRun(ctx, wfKB.ID, TriggerRunInput{TriggerEvent: json.RawMessage(`{"q":"invoice"}`)}); err != nil || r.Status != RunStatusFailed {
		t.Fatalf("chunk index error expected failed run, got %s err=%v", r.Status, err)
	}

	// 4. HandleDomainEvent: event matching, filter mismatch, depth cutoff, approval.decided unknown/empty.
	wfEvt, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
		OrgID: fx.orgID, SpaceID: fx.spaceID, Name: "Table Event Listener",
		TriggerType:   TriggerEvent,
		TriggerConfig: json.RawMessage(`{"event_type":"base.record.upserted","match":{"table_slug":"orders"}}`),
		Steps:         []WorkflowStep{{ID: "n", Type: StepTypeNotify, Config: json.RawMessage(`{"title":"order"}`)}},
	})
	if err != nil {
		t.Fatalf("CreateWorkflow Event: %v", err)
	}
	// Empty space_id ignored; unmatched event_type ignored; unmatched filter ignored; depth=3 -> depth+1=4 cutoff skipped; matching event triggers!
	if err := svc.HandleDomainEvent(ctx, &extsdk.DomainEvent{Type: extsdk.EventBaseRecordUpserted}); err != nil {
		t.Fatalf("empty space_id event: %v", err)
	}
	if err := svc.HandleDomainEvent(ctx, &extsdk.DomainEvent{Type: extsdk.EventVFSFileUpserted, SpaceID: fx.spaceID, Data: json.RawMessage(`{"path":"a.md"}`)}); err != nil {
		t.Fatalf("wrong event_type: %v", err)
	}
	if err := svc.HandleDomainEvent(ctx, &extsdk.DomainEvent{Type: extsdk.EventBaseRecordUpserted, SpaceID: fx.spaceID, Data: json.RawMessage(`{"table_slug":"other"}`)}); err != nil {
		t.Fatalf("filter mismatch: %v", err)
	}
	if err := svc.HandleDomainEvent(ctx, &extsdk.DomainEvent{Type: extsdk.EventBaseRecordUpserted, SpaceID: fx.spaceID, Data: json.RawMessage(`{"table_slug":"orders","depth":3}`)}); err != nil {
		t.Fatalf("max depth event should be skipped cleanly, got: %v", err)
	}
	if err := svc.HandleDomainEvent(ctx, &extsdk.DomainEvent{ID: "evt-100", Type: extsdk.EventBaseRecordUpserted, SpaceID: fx.spaceID, Data: json.RawMessage(`{"table_slug":"orders","depth":1}`)}); err != nil {
		t.Fatalf("matching event failed: %v", err)
	}
	evtRuns, err := svc.ListRuns(ctx, wfEvt.ID, 0) // also tests limit <= 0 default
	if err != nil || len(evtRuns) != 1 || evtRuns[0].Depth != 2 || evtRuns[0].DedupeKey != "evt-100" {
		t.Fatalf("expected 1 run at depth 2 with dedupe_key evt-100, got %+v err=%v", evtRuns, err)
	}
	// ListRuns invalid UUID & >max limit clamping.
	if _, err := svc.ListRuns(ctx, "bad", 10); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on ListRuns bad uuid")
	}
	if _, err := svc.ListRuns(ctx, wfEvt.ID, 999); err != nil {
		t.Fatalf("ListRuns clamped limit failed: %v", err)
	}
	if _, err := svc.GetRunWithNodesForOrg(ctx, "bad", evtRuns[0].ID); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on bad orgID")
	}
	if _, err := svc.GetRunWithNodesForOrg(ctx, fx.otherOrg, evtRuns[0].ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound on org mismatch")
	}
	// approval.decided with missing fields and unknown approval_id safely ignored.
	if err := svc.HandleDomainEvent(ctx, &extsdk.DomainEvent{Type: extsdk.EventApprovalDecided, Data: json.RawMessage(`{}`)}); err != nil {
		t.Fatalf("empty approval.decided should be ignored: %v", err)
	}
	if err := svc.HandleDomainEvent(ctx, &extsdk.DomainEvent{Type: extsdk.EventApprovalDecided, Data: json.RawMessage(`{"approval_id":"unknown","status":"approved"}`)}); err != nil {
		t.Fatalf("unknown approval.decided should be ignored: %v", err)
	}

	// 5. Dashboard Metrics Collector (metrics.go).
	if svc.CollectorName() != "workflows" {
		t.Fatalf("unexpected CollectorName: %s", svc.CollectorName())
	}
	if snap, err := svc.CollectDashboardMetrics(ctx, contracts.MetricScope{}); err != nil || snap.WorkflowsSucceeded != 0 {
		t.Fatalf("empty org metric scope should return zero snapshot, got %+v err=%v", snap, err)
	}
	since := time.Now().UTC().Add(-1 * time.Hour)
	until := time.Now().UTC().Add(1 * time.Hour)
	snapBounded, err := svc.CollectDashboardMetrics(ctx, contracts.MetricScope{OrgID: fx.orgID, SpaceID: fx.spaceID, Since: since, Until: until})
	if err != nil || snapBounded.WorkflowsSucceeded < 3 || snapBounded.FailedWorkflowRuns24h < 4 {
		t.Fatalf("unexpected bounded metrics snapshot: %+v err=%v", snapBounded, err)
	}
	snapOpen, err := svc.CollectDashboardMetrics(ctx, contracts.MetricScope{OrgID: fx.orgID, Since: since})
	if err != nil || snapOpen.WorkflowsSucceeded < 3 {
		t.Fatalf("unexpected open-ended metrics snapshot: %+v err=%v", snapOpen, err)
	}

	// 6. Schedule update, orphan disabling, toggle next_run_at recompute, misfire_policy=skip vs fire_once.
	wfSched, err := svc.CreateWorkflow(ctx, CreateWorkflowInput{
		OrgID: fx.orgID, SpaceID: fx.spaceID, Name: "Scheduled Job",
		TriggerType: TriggerSchedule,
		Steps:       []WorkflowStep{{ID: "s", Type: StepTypeNotify, Config: json.RawMessage(`{"title":"tick"}`)}},
		Schedule: &UpsertScheduleInput{
			CronExpr:       "0 9 * * *",
			Timezone:       "UTC",
			HolidayCountry: "CN",
			WorkdaysOnly:   false,
			MisfirePolicy:  MisfirePolicySkip,
		},
	})
	if err != nil || wfSched.Schedule == nil {
		t.Fatalf("CreateWorkflow with schedule failed: %v", err)
	}

	// UpsertSchedule validation errors.
	for _, badIn := range []UpsertScheduleInput{
		{WorkflowID: "bad", CronExpr: "0 9 * * *"},
		{WorkflowID: wfSched.ID, CronExpr: ""},
		{WorkflowID: wfSched.ID, CronExpr: "0 9 * * *", Timezone: "Mars/Base"},
		{WorkflowID: wfSched.ID, CronExpr: "0 9 * * *", MisfirePolicy: "bad"},
		{WorkflowID: uuid.NewString(), CronExpr: "0 9 * * *"},
	} {
		if _, err := svc.UpsertSchedule(ctx, badIn); err == nil {
			t.Fatalf("expected error on bad UpsertSchedule %+v", badIn)
		}
	}

	// Force next_run_at to 1 hour ago -> ClaimDueSchedules skips due to misfire_policy='skip' (>5m grace).
	now := time.Now().UTC()
	stalePast := now.Add(-1 * time.Hour)
	if _, err := fx.pool.Exec(ctx, `UPDATE workflow_schedules SET next_run_at = $2 WHERE workflow_id = $1::uuid`, wfSched.ID, stalePast); err != nil {
		t.Fatalf("set stale next_run_at: %v", err)
	}
	claims, err := svc.ClaimDueSchedules(ctx, now, 10)
	if err != nil || len(claims) != 0 {
		t.Fatalf("expected misfire_policy=skip to skip overdue schedule without firing, got claims=%d err=%v", len(claims), err)
	}

	// ToggleWorkflow re-enable recomputes stale next_run_at.
	if _, err := fx.pool.Exec(ctx, `UPDATE workflow_schedules SET next_run_at = $2 WHERE workflow_id = $1::uuid`, wfSched.ID, stalePast); err != nil {
		t.Fatalf("set stale next_run_at for toggle: %v", err)
	}
	toggled, err := svc.ToggleWorkflow(ctx, wfSched.ID, true)
	if err != nil || toggled.Schedule == nil || toggled.Schedule.NextRunAt == nil || !toggled.Schedule.NextRunAt.After(now) {
		t.Fatalf("expected ToggleWorkflow(true) to recompute future next_run_at, got %+v err=%v", toggled.Schedule, err)
	}

	// UpdateWorkflow switching away from schedule disables orphan schedule.
	manualType := TriggerManual
	updated, err := svc.UpdateWorkflow(ctx, wfSched.ID, UpdateWorkflowInput{TriggerType: &manualType})
	if err != nil || updated.Schedule == nil || updated.Schedule.Enabled || updated.Schedule.NextRunAt != nil {
		t.Fatalf("expected switching away from schedule to disable orphan schedule, got %+v err=%v", updated.Schedule, err)
	}

	// UpdateWorkflow validation errors.
	emptyName := "   "
	badTrig := "nope"
	badSteps := []WorkflowStep{{Type: "nope"}}
	if _, err := svc.UpdateWorkflow(ctx, "bad", UpdateWorkflowInput{}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on bad id")
	}
	if _, err := svc.UpdateWorkflow(ctx, wfSched.ID, UpdateWorkflowInput{Name: &emptyName}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on empty name")
	}
	if _, err := svc.UpdateWorkflow(ctx, wfSched.ID, UpdateWorkflowInput{TriggerType: &badTrig}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on bad trigger_type")
	}
	if _, err := svc.UpdateWorkflow(ctx, wfSched.ID, UpdateWorkflowInput{Steps: &badSteps}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on bad steps")
	}

	// 7. Holidays ImportHolidays/ImportICS validation & PreviewSchedule with skipped named holidays.
	if _, err := svc.ImportHolidays(ctx, fx.orgID, "", nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on empty country_code")
	}
	if _, err := svc.ImportHolidays(ctx, "bad-org", "CN", nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on bad org_id")
	}
	if n, err := svc.ImportHolidays(ctx, fx.orgID, "CN", nil); err != nil || n != 0 {
		t.Fatalf("empty entries expected (0, nil), got (%d, %v)", n, err)
	}
	if _, err := svc.ImportHolidays(ctx, fx.orgID, "CN", []HolidayEntry{{Date: "bad"}}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on bad date")
	}
	if _, err := svc.CheckHoliday(ctx, "bad-org", "CN", time.Now()); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on CheckHoliday bad orgID")
	}
	// PreviewSchedule across CN 2026-10-01..2026-10-07 National Day holiday records SkippedHolidays!
	svc.nowFn = func() time.Time { return time.Date(2026, 9, 30, 8, 0, 0, 0, time.UTC) }
	preview, err := svc.PreviewSchedule(ctx, fx.orgID, SchedulePreviewInput{
		CronExpr:       "0 9 * * 1-5",
		Timezone:       "Asia/Shanghai",
		HolidayCountry: "CN",
		WorkdaysOnly:   true,
		Count:          3,
	})
	if err != nil || !preview.Valid || len(preview.SkippedHolidays) == 0 {
		t.Fatalf("expected National Day skipped holidays in PreviewSchedule, got %+v err=%v", preview, err)
	}

	// 8. Module.SetMigrationPool + Init with direct_pool + Health.
	mod := NewModule(fx.pool, exec, bus)
	mod.SetMigrationPool(fx.pool)
	if err := mod.Init(ctx, nil); err != nil {
		t.Fatalf("mod.Init with migrationPool failed: %v", err)
	}
	mod.SetMigrationPool(nil)
	if err := mod.Init(ctx, map[string]any{"direct_pool": fx.pool}); err != nil {
		t.Fatalf("mod.Init with cfg direct_pool failed: %v", err)
	}
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("mod.Start: %v", err)
	}
	if h := mod.Health(ctx); !h.Healthy || h.State != "ready" {
		t.Fatalf("mod.Health expected ready, got %+v", h)
	}
	if err := mod.Stop(ctx); err != nil {
		t.Fatalf("mod.Stop: %v", err)
	}
}
