package wireclient_test

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/wireclient"
)

func TestClient_HandleConnectorIngestWebhook_VerifiedAndSecretScrub(t *testing.T) {
	const secretVal = "whsec_wireclient_top_secret_987654"
	var seenSecret string

	cli := wireclient.New(wireclient.Config{Slug: "ext-test-conn", Version: "1.0.0"})
	cli.HandleConnectorIngestWebhook(func(_ context.Context, _ extsdk.Principal, req extsdk.IngestWebhookRequest) (*extsdk.IngestWebhookResponse, error) {
		seenSecret = req.Secrets["webhook_secret"]
		if req.Headers["X-Sig"] == "leak-error" {
			return nil, errors.New("hmac check failed using secret " + req.Secrets["webhook_secret"])
		}
		if req.Headers["X-Sig"] != "valid" {
			return &extsdk.IngestWebhookResponse{
				Verified: false,
				Rejected: true,
				Reason:   "bad signature against " + req.Secrets["webhook_secret"],
			}, nil
		}
		return &extsdk.IngestWebhookResponse{
			Verified:   true,
			DeliveryID: req.DeliveryID,
			EventType:  "record.updated",
			Records: []extsdk.ProjectedRecord{
				{
					SourcePK: "EXT-1",
					Data:     map[string]any{"title": "Synced item"},
					Lineage: extsdk.RecordLineage{
						SourceSystem: "test",
						SourceTable:  req.SourceTable,
						SourcePK:     "EXT-1",
						SourceETag:   "etag-10",
						SyncedAt:     time.Now().UTC(),
					},
				},
			},
		}, nil
	})

	makeParams := func(sig string) json.RawMessage {
		b, _ := json.Marshal(wireclient.ConnectorIngestWebhookParams{
			Principal: extsdk.Principal{OrgID: "org-1"},
			Request: extsdk.IngestWebhookRequest{
				ConnectorID: "conn-1",
				SpaceSlug:   "ops",
				SourceTable: "items",
				DeliveryID:  "deliv-1",
				Headers:     map[string]string{"X-Sig": sig},
				RawBody:     []byte(`{"id":"EXT-1"}`),
				Secrets:     map[string]string{"webhook_secret": secretVal},
			},
		})
		return b
	}

	// 1. Valid webhook succeeds and handler received transient secret.
	raw, rpcErr := cli.Dispatch(context.Background(), wireclient.MethodConnectorIngestWebhook, makeParams("valid"))
	if rpcErr != nil {
		t.Fatalf("expected valid webhook dispatch, got rpcErr=%v", rpcErr)
	}
	if seenSecret != secretVal {
		t.Fatalf("expected handler to receive transient secret %q, got %q", secretVal, seenSecret)
	}
	var resp extsdk.IngestWebhookResponse
	if err := json.Unmarshal(raw, &resp); err != nil || !resp.Verified || len(resp.Records) != 1 || resp.Records[0].Lineage.SourceETag != "etag-10" {
		t.Fatalf("unexpected response: %+v err=%v", resp, err)
	}

	// 2. Rejected webhook scrubs secret from Reason.
	raw, rpcErr = cli.Dispatch(context.Background(), wireclient.MethodConnectorIngestWebhook, makeParams("forged"))
	if rpcErr != nil {
		t.Fatalf("expected structured unverified response, got rpcErr=%v", rpcErr)
	}
	if strings.Contains(string(raw), secretVal) {
		t.Fatalf("rejected webhook response leaked secret: %s", string(raw))
	}

	// 3. Returned error scrubs secret from RPCError.Message.
	_, rpcErr = cli.Dispatch(context.Background(), wireclient.MethodConnectorIngestWebhook, makeParams("leak-error"))
	if rpcErr == nil {
		t.Fatalf("expected rpcErr on handler error")
	}
	if strings.Contains(rpcErr.Message, secretVal) {
		t.Fatalf("RPCError leaked secret: %s", rpcErr.Message)
	}
}
