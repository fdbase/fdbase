package connectors_test

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/internal/modules/connectors"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/wireclient"
)

func signTestWebhook(secret, ts string, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(ts))
	mac.Write([]byte("."))
	mac.Write(body)
	return "v1=" + hex.EncodeToString(mac.Sum(nil))
}

func startTestWireSidecar(
	t *testing.T,
	slug string,
	syncFn wireclient.ConnectorSyncBatchHandler,
	wbFn wireclient.ConnectorWritebackHandler,
	whFn wireclient.ConnectorIngestWebhookHandler,
) *extwire.Hub {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)

	dir, err := os.MkdirTemp("/tmp", "fdbconnl2-")
	if err != nil {
		t.Fatalf("mkdirtemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	sock := filepath.Join(dir, "sidecar.sock")

	hub := extwire.NewHub(extwire.HubOptions{})
	t.Cleanup(func() { _ = hub.Close() })
	srv, err := extwire.ListenUDS(sock, hub, extwire.PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })

	cli := wireclient.New(wireclient.Config{Slug: slug, Version: "1.0.0"})
	if syncFn != nil {
		cli.HandleConnectorSyncBatch(syncFn)
	}
	if wbFn != nil {
		cli.HandleConnectorWriteback(wbFn)
	}
	if whFn != nil {
		cli.HandleConnectorIngestWebhook(whFn)
	}

	peer, err := extwire.DialUDS(ctx, sock, extwire.PeerOptions{
		PluginSlug: slug,
		Handler: func(hCtx context.Context, method string, params json.RawMessage, _ []extwire.AttachmentRef) (json.RawMessage, []extwire.AttachmentRef, error) {
			res, rpcErr := cli.Dispatch(hCtx, method, params)
			if rpcErr != nil {
				return nil, nil, &extwire.RPCError{Code: rpcErr.Code, Message: rpcErr.Message, Data: rpcErr.Data}
			}
			return res, nil, nil
		},
	})
	if err != nil {
		t.Fatalf("DialUDS: %v", err)
	}
	t.Cleanup(func() { _ = peer.Close() })

	regPayload, _ := json.Marshal(extwire.RegisterParams{
		PluginSlug: slug,
		Version:    "1.0.0",
		Transport:  string(extsdk.TransportUnixSocket),
	})
	if _, _, err := peer.Call(ctx, extwire.MethodPluginRegister, regPayload); err != nil {
		t.Fatalf("plugin.register: %v", err)
	}
	return hub
}

func TestL208_WireSidecar_VaultSecretEnvelope_AndFullScrubbing(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	sp := tk.CreateSpace(t, "l208-vault", "L2-08 Vault Envelope")

	const (
		apiSecret     = "pat_vault_live_secret_xyz987654"
		webhookSecret = "whsec_vault_hook_secret_abc123456"
	)

	var (
		mu             sync.Mutex
		syncGotSecret  string
		wbGotSecret    string
		whGotSecret    string
		failSyncWith   bool
		failWBWithLeak bool
	)

	hub := startTestWireSidecar(t, "ext-vault-sidecar",
		func(_ context.Context, _ extsdk.Principal, req extsdk.SyncBatchRequest) (*extsdk.SyncBatchResponse, error) {
			mu.Lock()
			syncGotSecret = req.Secrets["api_token"]
			shouldFail := failSyncWith
			mu.Unlock()
			if shouldFail {
				return nil, fmt.Errorf("upstream 401 rejected api_token=%s", req.Secrets["api_token"])
			}
			return &extsdk.SyncBatchResponse{
				Records: []extsdk.ProjectedRecord{
					{
						SourcePK: "REC-1",
						Data:     map[string]any{"title": "Item 1", "status": "open"},
						Lineage: extsdk.RecordLineage{
							SourceSystem: "demo-tracker",
							SourceTable:  req.SourceTable,
							SourcePK:     "REC-1",
							SourceETag:   "etag-v1",
							SyncedAt:     time.Now().UTC(),
						},
					},
				},
			}, nil
		},
		func(_ context.Context, _ extsdk.Principal, req extsdk.WritebackRequest) (*extsdk.WritebackResponse, error) {
			mu.Lock()
			wbGotSecret = req.Secrets["api_token"]
			shouldLeak := failWBWithLeak
			mu.Unlock()
			if shouldLeak {
				return &extsdk.WritebackResponse{
					RequestID: req.RequestID,
					Status:    extsdk.WritebackStatusFailed,
					Retryable: false,
					Message:   "remote rejected Bearer " + req.Secrets["api_token"],
				}, nil
			}
			return &extsdk.WritebackResponse{
				RequestID:   req.RequestID,
				Status:      extsdk.WritebackStatusSucceeded,
				ExternalRef: "ext-ref-1",
				NewETag:     "etag-v2",
				CompletedAt: time.Now().UTC(),
			}, nil
		},
		func(_ context.Context, _ extsdk.Principal, req extsdk.IngestWebhookRequest) (*extsdk.IngestWebhookResponse, error) {
			mu.Lock()
			whGotSecret = req.Secrets["webhook_secret"]
			mu.Unlock()
			return &extsdk.IngestWebhookResponse{Verified: true, Ignored: true, DeliveryID: req.DeliveryID}, nil
		},
	)

	svc := setupConnectorsService(t, tk, netsec.Policy{}, hub)
	src, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:               tk.Org.ID,
		SpaceID:             sp.ID,
		Slug:                "vault-sidecar",
		Name:                "Vault Sidecar",
		Driver:              extsdk.ConnectorDriverWireSidecar,
		PluginSlug:          "ext-vault-sidecar",
		SourceTable:         "records",
		SyncMode:            extsdk.SyncModeWebhookCDC,
		SupportsWriteback:   true,
		WritebackOperations: []string{"update_record"},
		Secrets: map[string]string{
			"api_token":      apiSecret,
			"webhook_secret": webhookSecret,
		},
	})
	if err != nil {
		t.Fatalf("CreateSource: %v", err)
	}

	// 1. SyncBatch receives decrypted Vault secret in transient RPC envelope.
	if _, err := svc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, SpaceSlug: sp.Slug, ConnectorID: src.ID,
	}); err != nil {
		t.Fatalf("TriggerSync: %v", err)
	}
	mu.Lock()
	gotSync := syncGotSecret
	mu.Unlock()
	if gotSync != apiSecret {
		t.Fatalf("expected SyncBatch to receive Vault secret %q, got %q", apiSecret, gotSync)
	}

	// 2. Writeback receives decrypted Vault secret in transient RPC envelope.
	app1 := createApprovedRequest(t, tk, sp.ID, sp.Slug, src.Slug, "update_record")
	wb1, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: src.ID,
		IdempotencyKey: "wb-vault-1", Operation: "update_record",
		ApprovalID: app1.ID, ActorID: tk.Owner.User.ID,
		Payload: map[string]any{"source_pk": "REC-1", "if_match_etag": "etag-v1"},
	})
	if err != nil {
		t.Fatalf("EnqueueWriteback: %v", err)
	}
	if _, err := svc.DispatchWriteback(ctx, tk.Org.ID, sp.ID, wb1.ID); err != nil {
		t.Fatalf("DispatchWriteback: %v", err)
	}
	mu.Lock()
	gotWB := wbGotSecret
	mu.Unlock()
	if gotWB != apiSecret {
		t.Fatalf("expected Writeback to receive Vault secret %q, got %q", apiSecret, gotWB)
	}

	// 3. IngestWebhook receives decrypted webhook_secret in transient RPC envelope.
	rot, err := svc.RotateWebhookToken(ctx, tk.Org.ID, src.ID)
	if err != nil {
		t.Fatalf("RotateWebhookToken: %v", err)
	}
	if _, err := svc.IngestWebhook(ctx, connectors.IngestWebhookInput{
		Token:           rot.WebhookToken,
		DeliveryID:      "wh-vault-1",
		TimestampHeader: strconv.FormatInt(time.Now().UTC().Unix(), 10),
		RawBody:         []byte(`{"ping":true}`),
	}); err != nil {
		t.Fatalf("IngestWebhook: %v", err)
	}
	mu.Lock()
	gotWH := whGotSecret
	mu.Unlock()
	if gotWH != webhookSecret {
		t.Fatalf("expected IngestWebhook to receive webhook_secret %q, got %q", webhookSecret, gotWH)
	}

	// 4. Negative: upstream sidecar leaks secret in sync error & writeback failure -> MUST be scrubbed everywhere!
	mu.Lock()
	failSyncWith = true
	failWBWithLeak = true
	mu.Unlock()

	runFail, err := svc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, SpaceSlug: sp.Slug, ConnectorID: src.ID,
	})
	if err == nil {
		t.Fatalf("expected sync error")
	}
	if strings.Contains(err.Error(), apiSecret) || (runFail != nil && strings.Contains(runFail.Error, apiSecret)) {
		t.Fatalf("CRITICAL: sync error leaked plaintext secret: err=%v run=%+v", err, runFail)
	}
	refreshedSrc, _ := svc.GetSource(ctx, tk.Org.ID, src.ID)
	if strings.Contains(refreshedSrc.LastError, apiSecret) {
		t.Fatalf("CRITICAL: connector_sources.last_error leaked plaintext secret: %s", refreshedSrc.LastError)
	}

	app2 := createApprovedRequest(t, tk, sp.ID, sp.Slug, src.Slug, "update_record")
	wb2, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: src.ID,
		IdempotencyKey: "wb-vault-leak", Operation: "update_record",
		ApprovalID: app2.ID, ActorID: tk.Owner.User.ID,
		Payload: map[string]any{"source_pk": "REC-1"},
	})
	if err != nil {
		t.Fatalf("EnqueueWriteback wb2: %v", err)
	}
	res2, err := svc.DispatchWriteback(ctx, tk.Org.ID, sp.ID, wb2.ID)
	if err != nil {
		t.Fatalf("DispatchWriteback wb2: %v", err)
	}
	if res2.Status != connectors.OutboxStatusDeadLetter || strings.Contains(res2.LastError, apiSecret) {
		t.Fatalf("CRITICAL: writeback dead_letter leaked secret or unexpected status: %+v", res2)
	}
}

func TestL209_WebhookCDC_ETag_EchoSuppression_LoopCircuitBreaker_And3TierConflicts(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	sp := tk.CreateSpace(t, "l209-cdc", "L2-09 CDC & Loop Guard")

	const webhookSecret = "whsec_l209_hmac_secret_554433"
	var (
		clockMu        sync.Mutex
		nowTime        = time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
		writebackCalls atomic.Int32
		lastOriginTag  atomic.Value
		syncPausedEvts atomic.Int32
	)
	getNow := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return nowTime
	}
	advanceClock := func(d time.Duration) {
		clockMu.Lock()
		nowTime = nowTime.Add(d)
		clockMu.Unlock()
	}

	unsub, _ := tk.EventBus.Subscribe(connectors.EventSyncPaused, func(_ context.Context, _ drivers.Event) {
		syncPausedEvts.Add(1)
	})
	defer unsub.Unsubscribe()

	hub := startTestWireSidecar(t, "ext-cdc-sidecar",
		func(_ context.Context, _ extsdk.Principal, req extsdk.SyncBatchRequest) (*extsdk.SyncBatchResponse, error) {
			return &extsdk.SyncBatchResponse{
				Records: []extsdk.ProjectedRecord{
					{
						SourcePK: "OBJ-100",
						Data:     map[string]any{"title": "Initial", "status": "todo", "priority": "P2", "assignee": "u1"},
						Lineage: extsdk.RecordLineage{
							SourceSystem: "ext-tracker",
							SourceTable:  req.SourceTable,
							SourcePK:     "OBJ-100",
							SourceETag:   "etag-1",
							SyncedAt:     getNow(),
						},
					},
				},
			}, nil
		},
		func(_ context.Context, _ extsdk.Principal, req extsdk.WritebackRequest) (*extsdk.WritebackResponse, error) {
			writebackCalls.Add(1)
			lastOriginTag.Store(req.OriginTag)
			return &extsdk.WritebackResponse{
				RequestID:   req.RequestID,
				Status:      extsdk.WritebackStatusSucceeded,
				ExternalRef: "remote-100",
				NewETag:     "etag-2",
				OriginTag:   req.OriginTag,
				UpdatedData: map[string]any{"status": "in_progress"},
				CompletedAt: getNow(),
			}, nil
		},
		func(_ context.Context, _ extsdk.Principal, req extsdk.IngestWebhookRequest) (*extsdk.IngestWebhookResponse, error) {
			sig := req.Headers["X-FDBase-Signature"]
			expected := signTestWebhook(req.Secrets["webhook_secret"], req.Timestamp, req.RawBody)
			if sig != expected {
				return &extsdk.IngestWebhookResponse{Verified: false, Rejected: true, Reason: "invalid hmac signature"}, nil
			}
			var body struct {
				SourcePK  string         `json:"source_pk"`
				ETag      string         `json:"source_etag"`
				OriginTag string         `json:"origin_tag"`
				Data      map[string]any `json:"data"`
			}
			_ = json.Unmarshal(req.RawBody, &body)
			return &extsdk.IngestWebhookResponse{
				Verified:   true,
				DeliveryID: req.DeliveryID,
				EventType:  "record.updated",
				OriginTag:  body.OriginTag,
				Records: []extsdk.ProjectedRecord{
					{
						SourcePK: body.SourcePK,
						Data:     body.Data,
						Lineage: extsdk.RecordLineage{
							SourceSystem: "ext-tracker",
							SourceTable:  req.SourceTable,
							SourcePK:     body.SourcePK,
							SourceETag:   body.ETag,
							SyncedAt:     getNow(),
						},
					},
				},
			}, nil
		},
	)

	svc := setupConnectorsService(t, tk, netsec.Policy{}, hub)
	svc.SetNowFunc(getNow)

	src, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:               tk.Org.ID,
		SpaceID:             sp.ID,
		Slug:                "cdc-tracker",
		Name:                "CDC Tracker",
		Driver:              extsdk.ConnectorDriverWireSidecar,
		PluginSlug:          "ext-cdc-sidecar",
		SourceTable:         "items",
		SyncMode:            extsdk.SyncModeWebhookCDC,
		SupportsWriteback:   true,
		WritebackOperations: []string{"update_item"},
		Secrets:             map[string]string{"webhook_secret": webhookSecret},
	})
	if err != nil {
		t.Fatalf("CreateSource: %v", err)
	}
	rot, err := svc.RotateWebhookToken(ctx, tk.Org.ID, src.ID)
	if err != nil {
		t.Fatalf("RotateWebhookToken: %v", err)
	}

	// Seed OBJ-100 with source_etag = "etag-1".
	if _, err := svc.TriggerSync(ctx, connectors.TriggerSyncInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, SpaceSlug: sp.Slug, ConnectorID: src.ID,
	}); err != nil {
		t.Fatalf("TriggerSync seed: %v", err)
	}
	proj, err := svc.GetProjection(ctx, tk.Org.ID, sp.ID, src.Slug, "items", "OBJ-100")
	if err != nil || proj.SourceETag != "etag-1" {
		t.Fatalf("expected seeded projection with source_etag=etag-1, got %+v err=%v", proj, err)
	}

	// 1. Stale if_match_etag writeback MUST fail immediately with ErrStaleETag (0 remote calls).
	appStale := createApprovedRequest(t, tk, sp.ID, sp.Slug, src.Slug, "update_item")
	_, err = svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: src.ID,
		IdempotencyKey: "wb-stale", Operation: "update_item",
		ApprovalID: appStale.ID, ActorID: tk.Owner.User.ID,
		Payload: map[string]any{"source_pk": "OBJ-100", "if_match_etag": "etag-old-999"},
	})
	if !errors.Is(err, connectors.ErrStaleETag) {
		t.Fatalf("expected ErrStaleETag on mismatched if_match_etag, got %v", err)
	}
	if writebackCalls.Load() != 0 {
		t.Fatalf("expected 0 writeback calls on stale ETag, got %d", writebackCalls.Load())
	}

	// 2. Valid ETag writeback succeeds -> immediately pushes forward local projection + writes echo_cache.
	appOK := createApprovedRequest(t, tk, sp.ID, sp.Slug, src.Slug, "update_item")
	wb, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: src.ID,
		IdempotencyKey: "wb-valid-1", Operation: "update_item",
		ApprovalID: appOK.ID, ActorID: tk.Owner.User.ID,
		Payload: map[string]any{"source_pk": "OBJ-100", "if_match_etag": "etag-1"},
	})
	if err != nil {
		t.Fatalf("EnqueueWriteback valid: %v", err)
	}
	doneWB, err := svc.DispatchWriteback(ctx, tk.Org.ID, sp.ID, wb.ID)
	if err != nil || doneWB.Status != connectors.OutboxStatusSucceeded {
		t.Fatalf("DispatchWriteback failed: %+v err=%v", doneWB, err)
	}
	proj, _ = svc.GetProjection(ctx, tk.Org.ID, sp.ID, src.Slug, "items", "OBJ-100")
	if proj.SourceETag != "etag-2" || proj.Payload["status"] != "in_progress" {
		t.Fatalf("expected immediate projection push-forward to etag-2/in_progress, got %+v", proj)
	}

	// 3. Loop injection: echoing webhook arrives with origin_tag & etag-2 -> SUPPRESSED, writeback count strictly == 1!
	sendSignedWH := func(deliveryID string, ts time.Time, payload any) (*connectors.IngestWebhookResult, error) {
		raw, _ := json.Marshal(payload)
		tsStr := strconv.FormatInt(ts.Unix(), 10)
		return svc.IngestWebhook(ctx, connectors.IngestWebhookInput{
			Token:           rot.WebhookToken,
			DeliveryID:      deliveryID,
			TimestampHeader: tsStr,
			Headers:         map[string]string{"X-FDBase-Signature": signTestWebhook(webhookSecret, tsStr, raw)},
			RawBody:         raw,
		})
	}

	echoOrigin, _ := lastOriginTag.Load().(string)
	echoRes, err := sendSignedWH("deliv-echo-1", getNow(), map[string]any{
		"source_pk":   "OBJ-100",
		"source_etag": "etag-2",
		"origin_tag":  echoOrigin,
		"data":        map[string]any{"title": "Initial", "status": "in_progress", "priority": "P2", "assignee": "u1"},
	})
	if err != nil || echoRes.RecordsEchoSuppressed != 1 || echoRes.RecordsUpserted != 0 {
		t.Fatalf("expected echo suppression (suppressed=1, upserted=0), got %+v err=%v", echoRes, err)
	}
	if writebackCalls.Load() != 1 {
		t.Fatalf("loop injection invariant violated: writeback count must stay 1, got %d", writebackCalls.Load())
	}

	// 4. Forged webhook -> ErrWebhookUnauthorized (401); replay window skew >300s -> ErrWebhookReplay (401).
	rawForged := []byte(`{"source_pk":"OBJ-100"}`)
	tsNow := strconv.FormatInt(getNow().Unix(), 10)
	if _, err := svc.IngestWebhook(ctx, connectors.IngestWebhookInput{
		Token:           rot.WebhookToken,
		DeliveryID:      "deliv-forged",
		TimestampHeader: tsNow,
		Headers:         map[string]string{"X-FDBase-Signature": "v1=deadbeef"},
		RawBody:         rawForged,
	}); !errors.Is(err, connectors.ErrWebhookUnauthorized) {
		t.Fatalf("expected ErrWebhookUnauthorized for forged signature, got %v", err)
	}
	if _, err := sendSignedWH("deliv-stale-ts", getNow().Add(-301*time.Second), map[string]any{"source_pk": "OBJ-100"}); !errors.Is(err, connectors.ErrWebhookReplay) {
		t.Fatalf("expected ErrWebhookReplay for -301s timestamp skew, got %v", err)
	}

	// 5. After 10m echo TTL expires, normalized checksum short-circuits identical logical payload (different volatile synced_at).
	advanceClock(11 * time.Minute)
	shortRes, err := sendSignedWH("deliv-shortcircuit-1", getNow(), map[string]any{
		"source_pk":   "OBJ-100",
		"source_etag": "etag-2",
		"data":        map[string]any{"title": "Initial", "status": "in_progress", "priority": "P2", "assignee": "u1", "synced_at": "2099-01-01T00:00:00Z"},
	})
	if err != nil || shortRes.RecordsShortCircuited != 1 || shortRes.RecordsUpserted != 0 {
		t.Fatalf("expected checksum short-circuit (shortCircuited=1, upserted=0), got %+v err=%v", shortRes, err)
	}

	// 6. Duplicate delivery_id replay -> Duplicate=true, 0 mutations!
	dupRes, err := sendSignedWH("deliv-shortcircuit-1", getNow(), map[string]any{
		"source_pk":   "OBJ-100",
		"source_etag": "etag-99",
		"data":        map[string]any{"title": "Should Not Apply"},
	})
	if err != nil || !dupRes.Duplicate || dupRes.RecordsUpserted != 0 {
		t.Fatalf("expected duplicate delivery_id replay ignored, got %+v err=%v", dupRes, err)
	}

	// 7. 3-Tier Concurrent Conflict Resolution:
	//    Tier 2: Disjoint field edits auto-merge cleanly.
	baseSnap := map[string]any{"title": "Initial", "status": "in_progress", "priority": "P2", "assignee": "u1"}
	localDisjoint := map[string]any{"title": "Initial", "status": "in_progress", "priority": "P0", "assignee": "u1"}
	remoteDisjoint := map[string]any{"title": "Initial", "status": "in_progress", "priority": "P2", "assignee": "u2"}
	tier2, err := svc.ReconcileConcurrentUpdate(ctx, connectors.ReconcileConcurrentUpdateInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: src.ID,
		SourceTable: "items", SourcePK: "OBJ-100",
		ExpectedETag: "etag-1", RemoteETag: "etag-2",
		BasePayload: baseSnap, LocalPayload: localDisjoint, RemotePayload: remoteDisjoint,
		AttemptThreeWayMerge: true,
	})
	if err != nil || tier2.Outcome != "auto_merged" || tier2.MergedPayload["priority"] != "P0" || tier2.MergedPayload["assignee"] != "u2" {
		t.Fatalf("expected Tier-2 disjoint auto-merge, got %+v err=%v", tier2, err)
	}

	//    Tier 3: Same-field concurrent conflict enters human arbitration queue (connector_sync_conflicts).
	localConflict := map[string]any{"title": "Initial", "status": "done", "priority": "P2", "assignee": "u1"}
	remoteConflict := map[string]any{"title": "Initial", "status": "blocked", "priority": "P2", "assignee": "u1"}
	tier3, err := svc.ReconcileConcurrentUpdate(ctx, connectors.ReconcileConcurrentUpdateInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: src.ID,
		SourceTable: "items", SourcePK: "OBJ-100",
		ExpectedETag: "etag-1", RemoteETag: "etag-2",
		BasePayload: baseSnap, LocalPayload: localConflict, RemotePayload: remoteConflict,
		AttemptThreeWayMerge: true,
	})
	if err != nil || tier3.Outcome != "queued_for_arbitration" || tier3.Conflict == nil || len(tier3.ConflictingFields) != 1 || tier3.ConflictingFields[0].Field != "status" {
		t.Fatalf("expected Tier-3 queued_for_arbitration on status, got %+v err=%v", tier3, err)
	}
	resolved, err := svc.ResolveSyncConflict(ctx, tk.Org.ID, tier3.Conflict.ID, connectors.ResolveSyncConflictInput{
		Resolution:    connectors.ConflictStatusResolvedMerged,
		MergedPayload: map[string]any{"title": "Initial", "status": "in_review", "priority": "P2", "assignee": "u1"},
		ActorID:       tk.Owner.User.ID,
	})
	if err != nil || resolved.Status != connectors.ConflictStatusResolvedMerged {
		t.Fatalf("ResolveSyncConflict failed: %+v err=%v", resolved, err)
	}

	// 8. Ping-Pong Circuit Breaker: > 3 mutations on the SAME object within 60s automatically sets sync_paused = true + audit!
	for i := 1; i <= 4; i++ {
		res, wErr := sendSignedWH(fmt.Sprintf("deliv-ping-%d", i), getNow(), map[string]any{
			"source_pk":   "OBJ-PING",
			"source_etag": fmt.Sprintf("ping-etag-%d", i),
			"data":        map[string]any{"status": fmt.Sprintf("bounce-%d", i)},
		})
		if wErr != nil {
			t.Fatalf("ping #%d unexpected error: %v", i, wErr)
		}
		if i <= 3 && res.CircuitBreakerTripped {
			t.Fatalf("circuit breaker tripped too early on bounce #%d", i)
		}
		if i == 4 && (!res.CircuitBreakerTripped || !res.SyncPaused) {
			t.Fatalf("expected circuit breaker to trip on 4th bounce (>3 in 60s), got %+v", res)
		}
	}

	pausedSrc, err := svc.GetSource(ctx, tk.Org.ID, src.ID)
	if err != nil || !pausedSrc.SyncPaused || pausedSrc.Status != connectors.SourceStatusPaused {
		t.Fatalf("expected connector_sources.sync_paused=true & status=paused, got %+v err=%v", pausedSrc, err)
	}
	var auditCount int
	if err := tk.Pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM audit_logs
		WHERE org_id = $1::uuid AND action = 'connectors.sync.circuit_breaker_tripped' AND target_id = $2
	`, tk.Org.ID, src.ID).Scan(&auditCount); err != nil || auditCount < 1 {
		t.Fatalf("expected audit_logs entry for circuit_breaker_tripped, got count=%d err=%v", auditCount, err)
	}
	if syncPausedEvts.Load() < 1 {
		t.Fatalf("expected EventSyncPaused CloudEvent to be emitted")
	}

	// While paused, both TriggerSync and IngestWebhook MUST reject with ErrSyncPaused.
	if _, err := svc.TriggerSync(ctx, connectors.TriggerSyncInput{OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: src.ID}); !errors.Is(err, connectors.ErrSyncPaused) {
		t.Fatalf("expected ErrSyncPaused on TriggerSync, got %v", err)
	}
	if _, err := sendSignedWH("deliv-while-paused", getNow(), map[string]any{"source_pk": "OBJ-PING", "data": map[string]any{"status": "x"}}); !errors.Is(err, connectors.ErrSyncPaused) {
		t.Fatalf("expected ErrSyncPaused on IngestWebhook, got %v", err)
	}

	// Operator resumes sync -> clears sync_paused.
	resumed, err := svc.ResumeSync(ctx, tk.Org.ID, src.ID, tk.Owner.User.ID)
	if err != nil || resumed.SyncPaused || resumed.Status != connectors.SourceStatusReady {
		t.Fatalf("ResumeSync failed: %+v err=%v", resumed, err)
	}
}

func TestL210_PolicyAutoL1_FourHardGuardrails_AndPersistedApprovalAudit(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	sp := tk.CreateSpace(t, "l210-autol1", "L2-10 Auto L1 Policy")
	svc := setupConnectorsService(t, tk, netsec.Policy{}, nil)

	var (
		clockMu sync.Mutex
		nowTime = time.Date(2026, 6, 2, 10, 0, 0, 0, time.UTC)
	)
	svc.SetNowFunc(func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return nowTime
	})
	advanceClock := func(d time.Duration) {
		clockMu.Lock()
		nowTime = nowTime.Add(d)
		clockMu.Unlock()
	}

	// Negative config check: space admin CANNOT enable update_issue in auto_approve_operations.
	if _, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:                 tk.Org.ID,
		SpaceID:               sp.ID,
		Slug:                  "bad-auto-cfg",
		Name:                  "Bad Auto Config",
		Driver:                extsdk.ConnectorDriverMockERP,
		SourceTable:           "sales_orders",
		SupportsWriteback:     true,
		WritebackOperations:   []string{"add_comment", "update_issue"},
		AutoApproveOperations: []string{"update_issue"},
	}); !errors.Is(err, connectors.ErrAutoApproveDenied) {
		t.Fatalf("expected ErrAutoApproveDenied when enabling update_issue for auto_approve_operations, got %v", err)
	}

	const vaultSecret = "secret_l210_do_not_leak_445566"
	src, err := svc.CreateSource(ctx, connectors.CreateSourceInput{
		OrgID:                 tk.Org.ID,
		SpaceID:               sp.ID,
		Slug:                  "auto-l1-conn",
		Name:                  "Auto L1 Connector",
		Driver:                extsdk.ConnectorDriverMockERP,
		SourceTable:           "sales_orders",
		SupportsWriteback:     true,
		WritebackOperations:   []string{"add_comment", "update_issue", "transition_issue", "delete_issue", "batch_mutate"},
		AutoApproveOperations: []string{"add_comment"},
		Secrets:               map[string]string{"api_key": vaultSecret},
	})
	if err != nil {
		t.Fatalf("CreateSource auto-l1-conn: %v", err)
	}

	// Fail-closed baseline: omitting approval_id without approval_policy STILL fails with ErrApprovalRequired.
	if _, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: src.ID,
		IdempotencyKey: "no-approval", Operation: "add_comment",
		ActorID: tk.Owner.User.ID, Payload: map[string]any{"body": "hi"},
	}); !errors.Is(err, connectors.ErrApprovalRequired) {
		t.Fatalf("expected fail-closed ErrApprovalRequired without approval_id, got %v", err)
	}

	// Guardrail 1: Hard-reject update_*, transition_*, delete_*, batch_*.
	for _, forbiddenOp := range []string{"update_issue", "transition_issue", "delete_issue", "batch_mutate"} {
		if _, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
			OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: src.ID,
			IdempotencyKey: "deny-" + forbiddenOp, Operation: forbiddenOp,
			ApprovalPolicy: connectors.ApprovalPolicyAutoL1,
			ActorID:        tk.Owner.User.ID,
			Payload:        map[string]any{"body": "mutate"},
		}); !errors.Is(err, connectors.ErrAutoApproveDenied) {
			t.Fatalf("Guardrail 1 failed: expected ErrAutoApproveDenied for %q, got %v", forbiddenOp, err)
		}
	}

	// Guardrail 2: Hard-reject public #channel and unattended/scheduled triggers.
	g2Cases := []struct {
		name string
		in   extsdk.WritebackEnqueueInput
	}{
		{
			name: "public_channel_visibility",
			in: extsdk.WritebackEnqueueInput{
				OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: src.ID,
				IdempotencyKey: "g2-vis", Operation: "add_comment",
				ApprovalPolicy: connectors.ApprovalPolicyAutoL1, ActorID: tk.Owner.User.ID,
				ChannelVisibility: "space", Payload: map[string]any{"body": "comment"},
			},
		},
		{
			name: "channel_public_role",
			in: extsdk.WritebackEnqueueInput{
				OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: src.ID,
				IdempotencyKey: "g2-role", Operation: "add_comment",
				ApprovalPolicy: connectors.ApprovalPolicyAutoL1, ActorID: tk.Owner.User.ID,
				PrincipalRole: "channel_public", Payload: map[string]any{"body": "comment"},
			},
		},
		{
			name: "scheduled_trigger",
			in: extsdk.WritebackEnqueueInput{
				OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: src.ID,
				IdempotencyKey: "g2-sched", Operation: "add_comment",
				ApprovalPolicy: connectors.ApprovalPolicyAutoL1, ActorID: tk.Owner.User.ID,
				TriggerSource: "scheduled", Payload: map[string]any{"body": "comment"},
			},
		},
		{
			name: "unattended_empty_actor",
			in: extsdk.WritebackEnqueueInput{
				OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: src.ID,
				IdempotencyKey: "g2-noactor", Operation: "add_comment",
				ApprovalPolicy: connectors.ApprovalPolicyAutoL1, ActorID: "",
				Payload: map[string]any{"body": "comment"},
			},
		},
	}
	for _, tc := range g2Cases {
		if _, err := svc.EnqueueWriteback(ctx, tc.in); !errors.Is(err, connectors.ErrAutoApproveDenied) {
			t.Fatalf("Guardrail 2 (%s): expected ErrAutoApproveDenied, got %v", tc.name, err)
		}
	}

	// Guardrail 2 (defense-in-depth via extsdk.PrincipalFromContext even when input fields are omitted):
	ctxPubRole := extsdk.WithPrincipal(ctx, extsdk.Principal{
		UserID: "space:" + sp.ID,
		OrgID:  tk.Org.ID,
		Role:   "channel_public",
	})
	if _, err := svc.EnqueueWriteback(ctxPubRole, extsdk.WritebackEnqueueInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: src.ID,
		IdempotencyKey: "g2-ctx-role", Operation: "add_comment",
		ApprovalPolicy: connectors.ApprovalPolicyAutoL1, ActorID: tk.Owner.User.ID,
		Payload: map[string]any{"body": "comment from ctx channel_public"},
	}); !errors.Is(err, connectors.ErrAutoApproveDenied) {
		t.Fatalf("Guardrail 2 (ctx channel_public role): expected ErrAutoApproveDenied, got %v", err)
	}
	ctxPubAttr := extsdk.WithPrincipal(ctx, extsdk.Principal{
		UserID: tk.Owner.User.ID,
		OrgID:  tk.Org.ID,
		Role:   "member",
		Attrs:  map[string]any{"visibility": "space"},
	})
	if _, err := svc.EnqueueWriteback(ctxPubAttr, extsdk.WritebackEnqueueInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: src.ID,
		IdempotencyKey: "g2-ctx-vis", Operation: "add_comment",
		ApprovalPolicy: connectors.ApprovalPolicyAutoL1, ActorID: tk.Owner.User.ID,
		Payload: map[string]any{"body": "comment from ctx visibility=space"},
	}); !errors.Is(err, connectors.ErrAutoApproveDenied) {
		t.Fatalf("Guardrail 2 (ctx visibility=space): expected ErrAutoApproveDenied, got %v", err)
	}

	// Stale if_match_etag pre-check MUST run BEFORE policy:auto_l1 approval issuance & rate limiting
	// (0 orphan approval_requests rows and 0 rate-limit slots consumed).
	if _, err := tk.Pool.Exec(ctx, `
		INSERT INTO connector_projections (
			org_id, space_id, connector_id, source_system, source_table, source_pk,
			payload_jsonb, source_checksum, source_etag, synced_at
		) VALUES ($1::uuid, $2::uuid, $3::uuid, 'mock_erp:auto-l1-conn', 'sales_orders', 'SO-ETAG-1', '{}'::jsonb, 'csum', 'etag-live-1', now())
	`, tk.Org.ID, sp.ID, src.ID); err != nil {
		t.Fatalf("seed projection for stale ETag test: %v", err)
	}
	var approvalsBefore int
	_ = tk.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM approval_requests WHERE org_id = $1::uuid AND space_id = $2::uuid`, tk.Org.ID, sp.ID).Scan(&approvalsBefore)
	if _, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: src.ID,
		IdempotencyKey: "stale-before-auto", Operation: "add_comment",
		ApprovalPolicy: connectors.ApprovalPolicyAutoL1, ActorID: tk.Owner.User.ID,
		Payload: map[string]any{"source_pk": "SO-ETAG-1", "if_match_etag": "etag-stale-0", "body": "stale"},
	}); !errors.Is(err, connectors.ErrStaleETag) {
		t.Fatalf("expected ErrStaleETag before policy:auto_l1 issuance, got %v", err)
	}
	var approvalsAfter int
	_ = tk.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM approval_requests WHERE org_id = $1::uuid AND space_id = $2::uuid`, tk.Org.ID, sp.ID).Scan(&approvalsAfter)
	if approvalsAfter != approvalsBefore {
		t.Fatalf("stale ETag created orphan approval_requests row: before=%d after=%d", approvalsBefore, approvalsAfter)
	}

	// Guardrail 3a: Hard-reject payload > 8 KiB.
	oversizedBody := strings.Repeat("x", connectors.AutoL1MaxPayloadBytes+64)
	if _, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: src.ID,
		IdempotencyKey: "g3-big", Operation: "add_comment",
		ApprovalPolicy: connectors.ApprovalPolicyAutoL1, ActorID: tk.Owner.User.ID,
		Payload: map[string]any{"body": oversizedBody},
	}); !errors.Is(err, connectors.ErrAutoApprovePayloadTooLarge) {
		t.Fatalf("Guardrail 3a: expected ErrAutoApprovePayloadTooLarge for >8 KiB payload, got %v", err)
	}

	// Positive + Guardrail 3 (scrubSecrets) + Guardrail 4 (persisted core/approvals + audit_logs):
	item1, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, SpaceSlug: sp.Slug, ConnectorID: src.ID,
		IdempotencyKey: "auto-ok-1", Operation: "add_comment",
		ApprovalPolicy: connectors.ApprovalPolicyAutoL1, ActorID: tk.Owner.User.ID,
		Payload: map[string]any{
			"body": "Review note with leaked " + vaultSecret + " and Bearer eyJhbGciOiJIUzI1NiJ9.supersecret",
		},
	})
	if err != nil {
		t.Fatalf("policy:auto_l1 add_comment failed: %v", err)
	}
	if item1.ApprovalID == "" {
		t.Fatalf("expected persisted approval_id UUID on auto_l1 writeback")
	}
	bodyStr, _ := item1.Payload["body"].(string)
	if strings.Contains(bodyStr, vaultSecret) || strings.Contains(bodyStr, "eyJhbGciOiJIUzI1NiJ9.supersecret") {
		t.Fatalf("Guardrail 3 failed: payload was not scrubbed before persistence: %q", bodyStr)
	}

	// Verify real persisted row in approval_requests (status='approved', decision_note='policy:auto_l1') and audit_logs!
	appRec, err := tk.Approvals.Get(ctx, item1.ApprovalID)
	if err != nil || appRec.Status != approvals.StatusApproved || appRec.DecisionNote != connectors.ApprovalPolicyAutoL1 {
		t.Fatalf("Guardrail 4 failed: expected persisted approved record with policy:auto_l1, got %+v err=%v", appRec, err)
	}
	var auditAutoCount int
	if err := tk.Pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM audit_logs
		WHERE org_id = $1::uuid AND target_id = $2 AND action = 'approval.decided' AND actor_id = 'policy:auto_l1'
	`, tk.Org.ID, item1.ApprovalID).Scan(&auditAutoCount); err != nil || auditAutoCount != 1 {
		t.Fatalf("Guardrail 4 failed: expected audit_logs row with actor_id='policy:auto_l1', got count=%d err=%v", auditAutoCount, err)
	}

	// Guardrail 3b: Rate limit <= 10 req/min per (space_id, user_id, connector_id).
	// item1 already used slot 1/10; next 9 succeed, 11th MUST fail with ErrAutoApproveRateLimited!
	for i := 2; i <= 10; i++ {
		if _, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
			OrgID: tk.Org.ID, SpaceID: sp.ID, SpaceSlug: sp.Slug, ConnectorID: src.ID,
			IdempotencyKey: fmt.Sprintf("auto-ok-%d", i), Operation: "add_comment",
			ApprovalPolicy: connectors.ApprovalPolicyAutoL1, ActorID: tk.Owner.User.ID,
			Payload: map[string]any{"body": fmt.Sprintf("comment %d", i)},
		}); err != nil {
			t.Fatalf("expected auto_l1 request #%d/10 to succeed, got %v", i, err)
		}
	}
	if _, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, SpaceSlug: sp.Slug, ConnectorID: src.ID,
		IdempotencyKey: "auto-rate-11", Operation: "add_comment",
		ApprovalPolicy: connectors.ApprovalPolicyAutoL1, ActorID: tk.Owner.User.ID,
		Payload: map[string]any{"body": "comment 11"},
	}); !errors.Is(err, connectors.ErrAutoApproveRateLimited) {
		t.Fatalf("Guardrail 3b failed: expected ErrAutoApproveRateLimited on 11th req/min, got %v", err)
	}

	// Advancing clock past 60s resets the rate window cleanly.
	advanceClock(61 * time.Second)
	if _, err := svc.EnqueueWriteback(ctx, extsdk.WritebackEnqueueInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, SpaceSlug: sp.Slug, ConnectorID: src.ID,
		IdempotencyKey: "auto-after-window", Operation: "add_comment",
		ApprovalPolicy: connectors.ApprovalPolicyAutoL1, ActorID: tk.Owner.User.ID,
		Payload: map[string]any{"body": "after cooldown"},
	}); err != nil {
		t.Fatalf("expected auto_l1 request after 61s window reset to succeed, got %v", err)
	}
}
