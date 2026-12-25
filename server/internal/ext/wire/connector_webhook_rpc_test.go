package wire

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/wireclient"
)

func TestHub_IngestConnectorWebhook_RoundTripAndSecretScrub(t *testing.T) {
	if !IsSupportedMethod(MethodConnectorIngestWebhook) {
		t.Fatalf("IsSupportedMethod(%q) = false, want true", MethodConnectorIngestWebhook)
	}
	if !slices.Contains(CanonicalPrimitives(), MethodConnectorIngestWebhook) {
		t.Fatalf("CanonicalPrimitives() missing %q", MethodConnectorIngestWebhook)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	dir, err := os.MkdirTemp("/tmp", "fdbwirewh-")
	if err != nil {
		t.Fatalf("mkdirtemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	sock := filepath.Join(dir, "wh.sock")

	hub := NewHub(HubOptions{})
	defer func() { _ = hub.Close() }()
	srv, err := ListenUDS(sock, hub, PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	defer func() { _ = srv.Close() }()

	const secretVal = "whsec_hub_uds_secret_123456"
	cli := wireclient.New(wireclient.Config{Slug: "ext-wh-sidecar", Version: "1.0.0"})
	cli.HandleConnectorIngestWebhook(func(_ context.Context, _ extsdk.Principal, req extsdk.IngestWebhookRequest) (*extsdk.IngestWebhookResponse, error) {
		if req.Headers["X-Sig"] == "boom" {
			return nil, errors.New("verify error with " + req.Secrets["webhook_secret"])
		}
		if req.Headers["X-Sig"] != "ok:"+req.Secrets["webhook_secret"] {
			return &extsdk.IngestWebhookResponse{Verified: false, Rejected: true, Reason: "bad sig"}, nil
		}
		return &extsdk.IngestWebhookResponse{
			Verified:   true,
			DeliveryID: req.DeliveryID,
			EventType:  "entity.updated",
			Records: []extsdk.ProjectedRecord{
				{
					SourcePK: "OBJ-9",
					Data:     map[string]any{"status": "active"},
					Lineage: extsdk.RecordLineage{
						SourceSystem: "external:demo",
						SourceTable:  req.SourceTable,
						SourcePK:     "OBJ-9",
						SourceETag:   "etag-9",
						SyncedAt:     time.Now().UTC(),
					},
				},
			},
		}, nil
	})

	peer, err := DialUDS(ctx, sock, PeerOptions{
		PluginSlug: "ext-wh-sidecar",
		Handler: func(hCtx context.Context, method string, params json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
			res, rpcErr := cli.Dispatch(hCtx, method, params)
			if rpcErr != nil {
				return nil, nil, &RPCError{Code: rpcErr.Code, Message: rpcErr.Message, Data: rpcErr.Data}
			}
			return res, nil, nil
		},
	})
	if err != nil {
		t.Fatalf("DialUDS: %v", err)
	}
	defer func() { _ = peer.Close() }()

	regPayload, _ := json.Marshal(RegisterParams{
		PluginSlug: "ext-wh-sidecar",
		Version:    "1.0.0",
		Transport:  string(extsdk.TransportUnixSocket),
	})
	if _, _, err := peer.Call(ctx, MethodPluginRegister, regPayload); err != nil {
		t.Fatalf("plugin.register: %v", err)
	}

	// 1. Valid signed webhook round-trips over UDS with transient secrets.
	resp, err := hub.IngestConnectorWebhook(ctx, "ext-wh-sidecar", extsdk.Principal{OrgID: "org-1"}, extsdk.IngestWebhookRequest{
		ConnectorID: "conn-1",
		SpaceSlug:   "ops",
		SourceTable: "items",
		DeliveryID:  "d-1",
		Headers:     map[string]string{"X-Sig": "ok:" + secretVal},
		RawBody:     []byte(`{"pk":"OBJ-9"}`),
		Secrets:     map[string]string{"webhook_secret": secretVal},
	})
	if err != nil || !resp.Verified || len(resp.Records) != 1 || resp.Records[0].Lineage.SourceETag != "etag-9" {
		t.Fatalf("expected verified webhook over UDS, got resp=%+v err=%v", resp, err)
	}

	// 2. Forged signature returns Verified=false, Rejected=true.
	forged, err := hub.IngestConnectorWebhook(ctx, "ext-wh-sidecar", extsdk.Principal{OrgID: "org-1"}, extsdk.IngestWebhookRequest{
		ConnectorID: "conn-1",
		SpaceSlug:   "ops",
		SourceTable: "items",
		Headers:     map[string]string{"X-Sig": "forged"},
		RawBody:     []byte(`{"pk":"OBJ-9"}`),
		Secrets:     map[string]string{"webhook_secret": secretVal},
	})
	if err != nil || forged.Verified || !forged.Rejected {
		t.Fatalf("expected forged webhook rejected, got resp=%+v err=%v", forged, err)
	}

	// 3. Error path scrubs secret.
	_, err = hub.IngestConnectorWebhook(ctx, "ext-wh-sidecar", extsdk.Principal{OrgID: "org-1"}, extsdk.IngestWebhookRequest{
		ConnectorID: "conn-1",
		SpaceSlug:   "ops",
		SourceTable: "items",
		Headers:     map[string]string{"X-Sig": "boom"},
		RawBody:     []byte(`{"pk":"OBJ-9"}`),
		Secrets:     map[string]string{"webhook_secret": secretVal},
	})
	if err == nil || strings.Contains(err.Error(), secretVal) {
		t.Fatalf("expected scrubbed error without secret, got err=%v", err)
	}

	// 4. Offline plugin returns ErrPluginOffline.
	_, err = hub.IngestConnectorWebhook(ctx, "ext-missing", extsdk.Principal{OrgID: "org-1"}, extsdk.IngestWebhookRequest{
		ConnectorID: "conn-1",
		SpaceSlug:   "ops",
		SourceTable: "items",
		RawBody:     []byte(`{}`),
	})
	if !errors.Is(err, ErrPluginOffline) {
		t.Fatalf("expected ErrPluginOffline, got %v", err)
	}
}
