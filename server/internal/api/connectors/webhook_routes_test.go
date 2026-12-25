package connectors_test

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	apiconnectors "github.com/fdbase/fdbase/server/internal/api/connectors"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	modconnectors "github.com/fdbase/fdbase/server/internal/modules/connectors"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/wireclient"
)

func signAPIWebhook(secret, ts string, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(ts))
	mac.Write([]byte("."))
	mac.Write(body)
	return "v1=" + hex.EncodeToString(mac.Sum(nil))
}

func TestConnectorsAPI_WebhookCDC_AutoL1_AndConflicts(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	dir, err := os.MkdirTemp("/tmp", "fdbapiwh-")
	if err != nil {
		t.Fatalf("mkdirtemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	sock := filepath.Join(dir, "api-wh.sock")

	hub := extwire.NewHub(extwire.HubOptions{})
	t.Cleanup(func() { _ = hub.Close() })
	srv, err := extwire.ListenUDS(sock, hub, extwire.PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })

	cli := wireclient.New(wireclient.Config{Slug: "ext-http-cdc", Version: "1.0.0"})
	cli.HandleConnectorIngestWebhook(func(_ context.Context, _ extsdk.Principal, req extsdk.IngestWebhookRequest) (*extsdk.IngestWebhookResponse, error) {
		sig := req.Headers["X-Fdbase-Signature"]
		if sig == "" {
			sig = req.Headers["X-FDBase-Signature"]
		}
		if sig != signAPIWebhook(req.Secrets["webhook_secret"], req.Timestamp, req.RawBody) {
			return &extsdk.IngestWebhookResponse{Verified: false, Rejected: true, Reason: "signature mismatch"}, nil
		}
		return &extsdk.IngestWebhookResponse{
			Verified:   true,
			DeliveryID: req.DeliveryID,
			EventType:  "record.changed",
			Records: []extsdk.ProjectedRecord{
				{
					SourcePK: "WH-REC-1",
					Data:     map[string]any{"title": "From Webhook"},
					Lineage: extsdk.RecordLineage{
						SourceSystem: "http-cdc",
						SourceTable:  req.SourceTable,
						SourcePK:     "WH-REC-1",
						SourceETag:   "etag-wh-1",
						SyncedAt:     time.Now().UTC(),
					},
				},
			},
		}, nil
	})
	cli.HandleConnectorWriteback(func(_ context.Context, _ extsdk.Principal, req extsdk.WritebackRequest) (*extsdk.WritebackResponse, error) {
		return &extsdk.WritebackResponse{
			RequestID:   req.RequestID,
			Status:      extsdk.WritebackStatusSucceeded,
			ExternalRef: "wb-ref-1",
			NewETag:     "etag-wh-2",
			CompletedAt: time.Now().UTC(),
		}, nil
	})

	peer, err := extwire.DialUDS(ctx, sock, extwire.PeerOptions{
		PluginSlug: "ext-http-cdc",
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
	regPayload, _ := json.Marshal(extwire.RegisterParams{PluginSlug: "ext-http-cdc", Version: "1.0.0", Transport: string(extsdk.TransportUnixSocket)})
	if _, _, err := peer.Call(ctx, extwire.MethodPluginRegister, regPayload); err != nil {
		t.Fatalf("plugin.register: %v", err)
	}

	handler := &apiconnectors.Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(handler))
	if err := modconnectors.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("connectors.Migrate: %v", err)
	}
	svc := modconnectors.NewService(modconnectors.ServiceConfig{
		Pool:          tk.Pool,
		DirectPool:    tk.Pool,
		Vault:         tk.Vault,
		EventBus:      tk.EventBus,
		Approvals:     tk.Approvals,
		Wire:          hub,
		NetsecPolicy:  netsec.Policy{},
		EnableMockERP: true,
	})
	handler.Auth = tk.Auth
	handler.Store = tk.Store
	handler.Connectors = svc

	sp := tk.CreateSpace(t, "api-wh-space", "API Webhook Space")
	const whSecret = "whsec_api_route_secret_112233"

	// Space-admin-only permission check for enabling/modifying auto_approve_operations:
	// Regular space write member MUST receive 403 on CreateSource and UpdateSource with auto_approve_operations.
	writerUser := tk.CreateUser(t, "wh-writer", "wh-writer@example.com", "StrongPass!123", "member")
	adminUser := tk.CreateUser(t, "wh-sp-admin", "wh-sp-admin@example.com", "StrongPass!123", "member")
	tk.GrantSpaceAccess(t, sp.Slug, writerUser.User.ID, "write")
	tk.GrantSpaceAccess(t, sp.Slug, adminUser.User.ID, "admin")

	deniedCreateResp, _ := tk.AuthRequest(t, writerUser, http.MethodPost, "/api/v1/connectors/sources", map[string]any{
		"space_slug":              sp.Slug,
		"slug":                    "writer-auto-denied",
		"name":                    "Writer Auto Denied",
		"driver":                  "mock_erp",
		"source_table":            "sales_orders",
		"supports_writeback":      true,
		"writeback_operations":    []string{"add_comment"},
		"auto_approve_operations": []string{"add_comment"},
	})
	if deniedCreateResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for non-admin CreateSource with auto_approve_operations, got %d", deniedCreateResp.StatusCode)
	}

	writerPlainResp, writerPlainBody := tk.AuthRequest(t, writerUser, http.MethodPost, "/api/v1/connectors/sources", map[string]any{
		"space_slug":           sp.Slug,
		"slug":                 "writer-plain-conn",
		"name":                 "Writer Plain Conn",
		"driver":               "mock_erp",
		"source_table":         "sales_orders",
		"supports_writeback":   true,
		"writeback_operations": []string{"add_comment"},
	})
	if writerPlainResp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 for writer CreateSource without auto_approve_operations, got %d: %s", writerPlainResp.StatusCode, string(writerPlainBody))
	}
	var writerSrc modconnectors.ConnectorSource
	_ = json.Unmarshal(writerPlainBody, &writerSrc)

	deniedPatchResp, _ := tk.AuthRequest(t, writerUser, http.MethodPatch, "/api/v1/connectors/sources/"+writerSrc.ID, map[string]any{
		"auto_approve_operations": []string{"add_comment"},
	})
	if deniedPatchResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for non-admin UpdateSource modifying auto_approve_operations, got %d", deniedPatchResp.StatusCode)
	}
	adminPatchResp, adminPatchBody := tk.AuthRequest(t, adminUser, http.MethodPatch, "/api/v1/connectors/sources/"+writerSrc.ID, map[string]any{
		"auto_approve_operations": []string{"add_comment"},
	})
	if adminPatchResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for space admin UpdateSource enabling auto_approve_operations, got %d: %s", adminPatchResp.StatusCode, string(adminPatchBody))
	}

	// Create wire_sidecar source with auto_approve_operations=["add_comment"] as space admin.
	createResp, createBody := tk.AuthRequest(t, adminUser, http.MethodPost, "/api/v1/connectors/sources", map[string]any{
		"space_slug":              sp.Slug,
		"slug":                    "api-cdc",
		"name":                    "API CDC Connector",
		"driver":                  "wire_sidecar",
		"plugin_slug":             "ext-http-cdc",
		"source_table":            "items",
		"sync_mode":               "webhook_cdc",
		"supports_writeback":      true,
		"writeback_operations":    []string{"add_comment", "update_issue"},
		"auto_approve_operations": []string{"add_comment"},
		"secrets":                 map[string]string{"webhook_secret": whSecret},
	})
	if createResp.StatusCode != http.StatusCreated {
		t.Fatalf("create source failed: %d %s", createResp.StatusCode, string(createBody))
	}
	var src modconnectors.ConnectorSource
	_ = json.Unmarshal(createBody, &src)

	// Rotate webhook token.
	rotResp, rotBody := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/connectors/sources/"+src.ID+"/webhook/rotate", nil)
	if rotResp.StatusCode != http.StatusOK {
		t.Fatalf("rotate webhook token failed: %d %s", rotResp.StatusCode, string(rotBody))
	}
	var rot modconnectors.RotateWebhookTokenResult
	_ = json.Unmarshal(rotBody, &rot)
	if !strings.HasPrefix(rot.WebhookToken, modconnectors.WebhookTokenPrefix) {
		t.Fatalf("unexpected webhook token: %+v", rot)
	}

	postWebhook := func(token string, body []byte, hdrs map[string]string) (*http.Response, []byte) {
		req, _ := http.NewRequest(http.MethodPost, tk.BaseURL+"/api/v1/webhooks/connectors/"+token, bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		for k, v := range hdrs {
			req.Header.Set(k, v)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("postWebhook: %v", err)
		}
		defer resp.Body.Close()
		var buf bytes.Buffer
		_, _ = buf.ReadFrom(resp.Body)
		return resp, buf.Bytes()
	}

	// 1. > 1 MiB body -> 413 PAYLOAD_TOO_LARGE (no session cookie needed!).
	overResp, _ := postWebhook(rot.WebhookToken, bytes.Repeat([]byte("a"), modconnectors.MaxWebhookBodyBytes+32), nil)
	if overResp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for >1 MiB webhook, got %d", overResp.StatusCode)
	}

	// 2. Forged signature -> 401 WEBHOOK_UNAUTHORIZED (unauthenticated endpoint, verified by sidecar).
	tsNow := strconv.FormatInt(time.Now().UTC().Unix(), 10)
	whBody := []byte(`{"event":"updated"}`)
	forgedResp, _ := postWebhook(rot.WebhookToken, whBody, map[string]string{
		"X-FDBase-Timestamp":   tsNow,
		"X-FDBase-Delivery-Id": "api-deliv-forged",
		"X-FDBase-Signature":   "v1=forged",
	})
	if forgedResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for forged webhook, got %d", forgedResp.StatusCode)
	}

	// 3. Replay window skew (-600s) -> 401 WEBHOOK_REPLAY.
	tsOld := strconv.FormatInt(time.Now().UTC().Add(-600*time.Second).Unix(), 10)
	skewResp, _ := postWebhook(rot.WebhookToken, whBody, map[string]string{
		"X-FDBase-Timestamp":   tsOld,
		"X-FDBase-Delivery-Id": "api-deliv-old",
		"X-FDBase-Signature":   signAPIWebhook(whSecret, tsOld, whBody),
	})
	if skewResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for skewed webhook timestamp, got %d", skewResp.StatusCode)
	}

	// 4. Valid signed webhook -> 200 OK & materializes WH-REC-1 with source_etag = etag-wh-1.
	goodSig := signAPIWebhook(whSecret, tsNow, whBody)
	okResp, okBody := postWebhook(rot.WebhookToken, whBody, map[string]string{
		"X-FDBase-Timestamp":   tsNow,
		"X-FDBase-Delivery-Id": "api-deliv-ok-1",
		"X-FDBase-Signature":   goodSig,
	})
	if okResp.StatusCode != http.StatusOK || !strings.Contains(string(okBody), `"records_upserted":1`) {
		t.Fatalf("expected 200 OK with records_upserted=1, got %d: %s", okResp.StatusCode, string(okBody))
	}

	// 5. Duplicate delivery_id -> 200 OK with duplicate=true, records_upserted=0.
	dupResp, dupBody := postWebhook(rot.WebhookToken, whBody, map[string]string{
		"X-FDBase-Timestamp":   tsNow,
		"X-FDBase-Delivery-Id": "api-deliv-ok-1",
		"X-FDBase-Signature":   goodSig,
	})
	if dupResp.StatusCode != http.StatusOK || !strings.Contains(string(dupBody), `"duplicate":true`) {
		t.Fatalf("expected duplicate=true on replayed delivery_id, got %d: %s", dupResp.StatusCode, string(dupBody))
	}

	// 6. policy:auto_l1 over HTTP API:
	//    - add_comment -> 201 Created + dispatched
	wbOKResp, wbOKBody := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/connectors/writebacks", map[string]any{
		"space_slug":      sp.Slug,
		"connector_id":    src.ID,
		"idempotency_key": "api-auto-ok",
		"operation":       "add_comment",
		"approval_policy": "policy:auto_l1",
		"payload":         map[string]any{"source_pk": "WH-REC-1", "if_match_etag": "etag-wh-1", "body": "LGTM"},
		"dispatch_now":    true,
	})
	if wbOKResp.StatusCode != http.StatusCreated || !strings.Contains(string(wbOKBody), `"status":"succeeded"`) {
		t.Fatalf("expected 201 succeeded for policy:auto_l1 add_comment, got %d: %s", wbOKResp.StatusCode, string(wbOKBody))
	}

	//    - Stale if_match_etag (etag-wh-1 after push-forward to etag-wh-2) -> 409 CONFLICT_STALE_ETAG.
	staleResp, staleBody := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/connectors/writebacks", map[string]any{
		"space_slug":      sp.Slug,
		"connector_id":    src.ID,
		"idempotency_key": "api-auto-stale",
		"operation":       "add_comment",
		"approval_policy": "policy:auto_l1",
		"payload":         map[string]any{"source_pk": "WH-REC-1", "if_match_etag": "etag-wh-1", "body": "stale"},
	})
	if staleResp.StatusCode != http.StatusConflict || !strings.Contains(string(staleBody), "CONFLICT_STALE_ETAG") {
		t.Fatalf("expected 409 CONFLICT_STALE_ETAG, got %d: %s", staleResp.StatusCode, string(staleBody))
	}

	//    - update_issue under policy:auto_l1 -> 403 CONNECTOR_AUTO_APPROVE_DENIED.
	denyOpResp, _ := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/connectors/writebacks", map[string]any{
		"space_slug":      sp.Slug,
		"connector_id":    src.ID,
		"idempotency_key": "api-auto-deny-op",
		"operation":       "update_issue",
		"approval_policy": "policy:auto_l1",
		"payload":         map[string]any{"body": "nope"},
	})
	if denyOpResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for update_issue under policy:auto_l1, got %d", denyOpResp.StatusCode)
	}

	//    - Public #channel under policy:auto_l1 -> 403.
	denyChanResp, _ := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/connectors/writebacks", map[string]any{
		"space_slug":         sp.Slug,
		"connector_id":       src.ID,
		"idempotency_key":    "api-auto-deny-chan",
		"operation":          "add_comment",
		"approval_policy":    "policy:auto_l1",
		"channel_visibility": "space",
		"payload":            map[string]any{"body": "public channel"},
	})
	if denyChanResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for public channel under policy:auto_l1, got %d", denyChanResp.StatusCode)
	}

	// 7. Conflicts list/resolve + resume HTTP endpoints.
	conflict, err := svc.RecordSyncConflict(ctx, modconnectors.RecordSyncConflictInput{
		OrgID: tk.Org.ID, SpaceID: sp.ID, ConnectorID: src.ID,
		SourceTable: "items", SourcePK: "WH-REC-1",
		BasePayload:   map[string]any{"status": "todo"},
		LocalPayload:  map[string]any{"status": "done"},
		RemotePayload: map[string]any{"status": "blocked"},
		ConflictingFields: []modconnectors.FieldConflict{
			{Field: "status", Base: "todo", Local: "done", Remote: "blocked"},
		},
	})
	if err != nil {
		t.Fatalf("RecordSyncConflict: %v", err)
	}
	listCResp, listCBody := tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/connectors/sources/"+src.ID+"/conflicts", nil)
	if listCResp.StatusCode != http.StatusOK || !strings.Contains(string(listCBody), conflict.ID) {
		t.Fatalf("list conflicts failed: %d %s", listCResp.StatusCode, string(listCBody))
	}
	resCResp, _ := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/connectors/conflicts/"+conflict.ID+"/resolve", map[string]any{
		"resolution": "resolved_remote",
	})
	if resCResp.StatusCode != http.StatusOK {
		t.Fatalf("resolve conflict failed: %d", resCResp.StatusCode)
	}
	resumeResp, _ := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/connectors/sources/"+src.ID+"/resume", nil)
	if resumeResp.StatusCode != http.StatusOK {
		t.Fatalf("resume connector sync failed: %d", resumeResp.StatusCode)
	}
}
