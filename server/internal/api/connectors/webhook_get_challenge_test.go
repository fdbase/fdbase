package connectors_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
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

func TestConnectorsAPI_WebhookGETChallenge_AndPOSTPreserved(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	dir, err := os.MkdirTemp("/tmp", "fdbwhget-")
	if err != nil {
		t.Fatalf("mkdirtemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	sock := filepath.Join(dir, "wh-get.sock")

	hub := extwire.NewHub(extwire.HubOptions{})
	t.Cleanup(func() { _ = hub.Close() })
	srv, err := extwire.ListenUDS(sock, hub, extwire.PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	t.Cleanup(func() { _ = srv.Close() })

	const whSecret = "whsec_get_challenge_test_998877"
	var lastReq extsdk.IngestWebhookRequest

	cli := wireclient.New(wireclient.Config{Slug: "ext-wemeet-hook", Version: "1.0.0"})
	cli.HandleConnectorIngestWebhook(func(_ context.Context, _ extsdk.Principal, req extsdk.IngestWebhookRequest) (*extsdk.IngestWebhookResponse, error) {
		lastReq = req.Sanitized()
		if req.Method == http.MethodGet {
			if req.Query["signature"] != "valid-sig-"+req.Query["nonce"] {
				return &extsdk.IngestWebhookResponse{
					Verified: false,
					Rejected: true,
					Reason:   "invalid challenge signature",
				}, nil
			}
			if req.Query["mode"] == "raw_html_attempt" {
				return &extsdk.IngestWebhookResponse{
					Verified:            true,
					ResponseContentType: "text/html",
					ResponseBody:        "<script>alert(1)</script>",
				}, nil
			}
			if req.Query["mode"] == "raw_body_text" {
				return &extsdk.IngestWebhookResponse{
					Verified:            true,
					ResponseContentType: "text/plain; charset=utf-8",
					ResponseBody:        "plain-ack-no-newline",
				}, nil
			}
			decoded, dErr := base64.StdEncoding.DecodeString(req.Query["check_str"])
			if dErr != nil {
				return &extsdk.IngestWebhookResponse{Verified: false, Rejected: true, Reason: "bad check_str"}, nil
			}
			// Intentionally return a dummy record to assert GET never mutates projections.
			return &extsdk.IngestWebhookResponse{
				Verified:           true,
				EventType:          "webhook.challenge",
				ChallengePlaintext: string(decoded),
				Records: []extsdk.ProjectedRecord{
					{
						SourcePK: "SHOULD-NOT-WRITE-ON-GET",
						Data:     map[string]any{"title": "Nope"},
						Lineage: extsdk.RecordLineage{
							SourceSystem: "wemeet",
							SourceTable:  req.SourceTable,
							SourcePK:     "SHOULD-NOT-WRITE-ON-GET",
							SyncedAt:     time.Now().UTC(),
						},
					},
				},
			}, nil
		}

		// Standard POST CDC behavior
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
			EventType:  "meeting.end",
			Records: []extsdk.ProjectedRecord{
				{
					SourcePK: "POST-REC-1",
					Data:     map[string]any{"title": "Post Webhook OK"},
					Lineage: extsdk.RecordLineage{
						SourceSystem: "wemeet",
						SourceTable:  req.SourceTable,
						SourcePK:     "POST-REC-1",
						SyncedAt:     time.Now().UTC(),
					},
				},
			},
		}, nil
	})

	peer, err := extwire.DialUDS(ctx, sock, extwire.PeerOptions{
		PluginSlug: "ext-wemeet-hook",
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
	regPayload, _ := json.Marshal(extwire.RegisterParams{PluginSlug: "ext-wemeet-hook", Version: "1.0.0", Transport: string(extsdk.TransportUnixSocket)})
	if _, _, err := peer.Call(ctx, extwire.MethodPluginRegister, regPayload); err != nil {
		t.Fatalf("plugin.register: %v", err)
	}

	handler := &apiconnectors.Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(handler))
	if err := modconnectors.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("connectors.Migrate: %v", err)
	}
	svc := modconnectors.NewService(modconnectors.ServiceConfig{
		Pool:         tk.Pool,
		DirectPool:   tk.Pool,
		Vault:        tk.Vault,
		EventBus:     tk.EventBus,
		Approvals:    tk.Approvals,
		Wire:         hub,
		NetsecPolicy: netsec.Policy{},
	})
	handler.Auth = tk.Auth
	handler.Store = tk.Store
	handler.Connectors = svc

	sp := tk.CreateSpace(t, "wh-get-space", "Webhook GET Space")
	src, err := svc.CreateSource(ctx, modconnectors.CreateSourceInput{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		Slug:        "wemeet-src",
		Name:        "Tencent Meeting Hook",
		Driver:      extsdk.ConnectorDriverKind("wire_sidecar"),
		PluginSlug:  "ext-wemeet-hook",
		SourceTable: "meetings",
		Secrets:     map[string]string{"webhook_secret": whSecret},
	})
	if err != nil {
		t.Fatalf("CreateSource: %v", err)
	}
	rot, err := svc.RotateWebhookToken(ctx, tk.Org.ID, src.ID)
	if err != nil {
		t.Fatalf("RotateWebhookToken: %v", err)
	}

	// 1. Valid GET challenge returns exact HTTP 200 text/plain with NO JSON wrapping and NO trailing newline.
	wantPlain := "wemeet-echo-token-2026"
	checkStr := base64.StdEncoding.EncodeToString([]byte(wantPlain))
	q := url.Values{
		"check_str": {checkStr},
		"timestamp": {"1766654400"},
		"nonce":     {"n42"},
		"signature": {"valid-sig-n42"},
	}
	getReq, _ := http.NewRequest(http.MethodGet, tk.BaseURL+"/api/v1/webhooks/connectors/"+rot.WebhookToken+"?"+q.Encode(), nil)
	getReq.Header.Set("X-Custom-Hook", "tencent-meeting")
	getResp, err := http.DefaultClient.Do(getReq)
	if err != nil {
		t.Fatalf("GET challenge request: %v", err)
	}
	getBody, _ := io.ReadAll(getResp.Body)
	getResp.Body.Close()
	if getResp.StatusCode != http.StatusOK {
		t.Fatalf("GET challenge status = %d, want 200 (body=%q)", getResp.StatusCode, string(getBody))
	}
	if ct := getResp.Header.Get("Content-Type"); ct != "text/plain" {
		t.Fatalf("GET challenge Content-Type = %q, want text/plain", ct)
	}
	if nosniff := getResp.Header.Get("X-Content-Type-Options"); nosniff != "nosniff" {
		t.Fatalf("GET challenge X-Content-Type-Options = %q, want nosniff", nosniff)
	}
	if string(getBody) != wantPlain {
		t.Fatalf("GET challenge body = %q, want exact %q (no quotes/newline)", string(getBody), wantPlain)
	}
	if lastReq.Method != http.MethodGet || lastReq.Query["check_str"] != checkStr || lastReq.Query["nonce"] != "n42" || lastReq.Headers["X-Custom-Hook"] != "tencent-meeting" {
		t.Fatalf("forwarded GET request mismatch: %+v", lastReq)
	}

	// Verify GET did NOT mutate projections.
	rows, total, err := svc.QueryProjections(ctx, extsdk.ProjectionQueryFilter{
		OrgID:       tk.Org.ID,
		SpaceID:     sp.ID,
		ConnectorID: src.ID,
	})
	if err != nil || total != 0 || len(rows) != 0 {
		t.Fatalf("expected 0 projections mutated on GET challenge, got total=%d rows=%d err=%v", total, len(rows), err)
	}

	// 2. Alternative ResponseBody + text/plain works; text/html XSS attempt is rejected from raw passthrough.
	qRaw := url.Values{"nonce": {"n99"}, "signature": {"valid-sig-n99"}, "mode": {"raw_body_text"}}
	rawResp, err := http.Get(tk.BaseURL + "/api/v1/webhooks/connectors/" + rot.WebhookToken + "?" + qRaw.Encode())
	if err != nil {
		t.Fatalf("GET raw_body_text: %v", err)
	}
	rawBodyBytes, _ := io.ReadAll(rawResp.Body)
	rawResp.Body.Close()
	if rawResp.StatusCode != http.StatusOK || string(rawBodyBytes) != "plain-ack-no-newline" {
		t.Fatalf("raw_body_text got status=%d body=%q", rawResp.StatusCode, string(rawBodyBytes))
	}

	qHTML := url.Values{"nonce": {"n98"}, "signature": {"valid-sig-n98"}, "mode": {"raw_html_attempt"}}
	htmlResp, err := http.Get(tk.BaseURL + "/api/v1/webhooks/connectors/" + rot.WebhookToken + "?" + qHTML.Encode())
	if err != nil {
		t.Fatalf("GET raw_html_attempt: %v", err)
	}
	htmlResp.Body.Close()
	if ct := htmlResp.Header.Get("Content-Type"); ct != "application/json" {
		t.Fatalf("expected text/html passthrough to be blocked and fall back to application/json, got Content-Type=%q", ct)
	}

	// 3. Invalid signature on GET -> fail-closed 401.
	qBadSig := url.Values{"check_str": {checkStr}, "nonce": {"n42"}, "signature": {"forged"}}
	badSigResp, err := http.Get(tk.BaseURL + "/api/v1/webhooks/connectors/" + rot.WebhookToken + "?" + qBadSig.Encode())
	if err != nil {
		t.Fatalf("GET bad sig: %v", err)
	}
	badSigResp.Body.Close()
	if badSigResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("forged GET challenge status = %d, want 401", badSigResp.StatusCode)
	}

	// 4. Unknown token on GET -> 401.
	unknownResp, err := http.Get(tk.BaseURL + "/api/v1/webhooks/connectors/cwhk_does_not_exist?" + q.Encode())
	if err != nil {
		t.Fatalf("GET unknown token: %v", err)
	}
	unknownResp.Body.Close()
	if unknownResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unknown token GET status = %d, want 401", unknownResp.StatusCode)
	}

	// 5. Expired timestamp header on GET -> 401 replay protection preserved.
	staleReq, _ := http.NewRequest(http.MethodGet, tk.BaseURL+"/api/v1/webhooks/connectors/"+rot.WebhookToken+"?"+q.Encode(), nil)
	staleReq.Header.Set("X-FDBase-Timestamp", strconv.FormatInt(time.Now().Add(-10*time.Minute).Unix(), 10))
	staleResp, err := http.DefaultClient.Do(staleReq)
	if err != nil {
		t.Fatalf("GET stale timestamp: %v", err)
	}
	staleResp.Body.Close()
	if staleResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("stale timestamp GET status = %d, want 401", staleResp.StatusCode)
	}

	// 6. Standard POST CDC webhook behavior remains 100% intact (JSON response + projection upsert).
	postBody := []byte(`{"event":"meeting.end","id":"m-1"}`)
	ts := strconv.FormatInt(time.Now().Unix(), 10)
	postReq, _ := http.NewRequest(http.MethodPost, tk.BaseURL+"/api/v1/webhooks/connectors/"+rot.WebhookToken, bytes.NewReader(postBody))
	postReq.Header.Set("Content-Type", "application/json")
	postReq.Header.Set("X-FDBase-Timestamp", ts)
	postReq.Header.Set("X-FDBase-Delivery-Id", "deliv-post-1")
	postReq.Header.Set("X-FDBase-Signature", signAPIWebhook(whSecret, ts, postBody))
	postResp, err := http.DefaultClient.Do(postReq)
	if err != nil {
		t.Fatalf("POST webhook: %v", err)
	}
	var postResult modconnectors.IngestWebhookResult
	_ = json.NewDecoder(postResp.Body).Decode(&postResult)
	postResp.Body.Close()
	if postResp.StatusCode != http.StatusOK || !postResult.Accepted || postResult.RecordsUpserted != 1 {
		t.Fatalf("POST webhook regression: status=%d res=%+v", postResp.StatusCode, postResult)
	}
	if ct := postResp.Header.Get("Content-Type"); ct != "application/json" {
		t.Fatalf("POST webhook Content-Type = %q, want application/json", ct)
	}
}
