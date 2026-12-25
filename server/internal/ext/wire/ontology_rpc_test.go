package wire

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/wireclient"
)

func TestWireV2OntologyAndConnectorMethodsSupported(t *testing.T) {
	methods := []string{
		MethodConnectorDiscoverSchema,
		MethodConnectorSyncBatch,
		MethodConnectorWriteback,
		MethodActionExecute,
	}
	prims := make(map[string]bool)
	for _, m := range CanonicalPrimitives() {
		prims[m] = true
	}
	for _, m := range methods {
		if !prims[m] {
			t.Errorf("CanonicalPrimitives missing %q", m)
		}
		if !IsSupportedMethod(m) {
			t.Errorf("IsSupportedMethod(%q) = false, want true", m)
		}
		if internWireString([]byte(m)) != m {
			t.Errorf("internWireString(%q) mismatch", m)
		}
	}
}

func TestHubOntologyAndConnectorRPCRoundTrip(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	dir, err := os.MkdirTemp("/tmp", "fdbwo-")
	if err != nil {
		t.Fatalf("mkdirtemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	sock := filepath.Join(dir, "erp.sock")

	hub := NewHub(HubOptions{})
	defer func() { _ = hub.Close() }()

	srv, err := ListenUDS(sock, hub, PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	defer func() { _ = srv.Close() }()

	// Build a real wireclient.Client wired to handle connector.sync_batch, connector.writeback, action.execute.
	cli := wireclient.New(wireclient.Config{Slug: "ext-erp-bridge", Version: "1.0.0"})
	cli.HandleConnectorSyncBatch(func(_ context.Context, p extsdk.Principal, req extsdk.SyncBatchRequest) (*extsdk.SyncBatchResponse, error) {
		if p.UserID != "u-sync" {
			return nil, errors.New("unexpected principal")
		}
		return &extsdk.SyncBatchResponse{
			Records: []extsdk.ProjectedRecord{
				{
					SourcePK: "CUST-1",
					Data:     map[string]any{"fld_company_name": "Oceanic Trade Ltd"},
					Lineage: extsdk.RecordLineage{
						SourceSystem: req.ConnectorID,
						SourceTable:  req.SourceTable,
						SourcePK:     "CUST-1",
						SyncedAt:     time.Now().UTC(),
					},
				},
			},
			NextCursor: &extsdk.SyncCursor{Column: "updated_at", Value: "2026-12-24T00:00:00Z"},
			HasMore:    false,
			Stats:      &extsdk.SyncBatchStats{Fetched: 1},
		}, nil
	})
	cli.HandleConnectorWriteback(func(_ context.Context, _ extsdk.Principal, req extsdk.WritebackRequest) (*extsdk.WritebackResponse, error) {
		if req.ApprovalID == "" {
			return nil, &wireclient.RPCError{Code: wireclient.CodeInvalidParams, Message: "approval_id required"}
		}
		return &extsdk.WritebackResponse{
			RequestID:   req.RequestID,
			Status:      extsdk.WritebackStatusSucceeded,
			ExternalRef: "ERP-TX-889",
			CompletedAt: time.Now().UTC(),
		}, nil
	})
	cli.HandleActionExecute(func(_ context.Context, req extsdk.ActionExecuteRequest) (*extsdk.ActionExecuteResponse, error) {
		return &extsdk.ActionExecuteResponse{
			ExecutionID: req.ExecutionID,
			Status:      "succeeded",
			Output:      map[string]any{"applied": true, "role": req.Principal.Role},
		}, nil
	})

	clientPeer, err := DialUDS(ctx, sock, PeerOptions{
		PluginSlug: "ext-erp-bridge",
		Handler: func(ctx context.Context, method string, params json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
			if method == MethodConnectorDiscoverSchema {
				var p ConnectorDiscoverSchemaParams
				if err := json.Unmarshal(params, &p); err != nil {
					return nil, nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
				}
				resp := extsdk.DiscoverSchemaResponse{
					SourceSystem: "feishu_bitable",
					SourceAppID:  "bascn123",
					Tables: []extsdk.TableSchemaDescriptor{
						{
							SourceTable: "tblOrders",
							Name:        "Orders",
							Fields: []extsdk.FieldSchemaDescriptor{
								{Key: "fld_order_no", Name: "Order No", Type: "text", Primary: true},
								{Key: "fld_updated_at", Name: "Updated At", Type: "updated_time", ReadOnly: true},
							},
						},
					},
				}
				out, _ := json.Marshal(resp)
				return out, nil, nil
			}
			res, rpcErr := cli.Dispatch(ctx, method, params)
			if rpcErr != nil {
				return nil, nil, &RPCError{Code: rpcErr.Code, Message: rpcErr.Message, Data: rpcErr.Data}
			}
			return res, nil, nil
		},
	})
	if err != nil {
		t.Fatalf("DialUDS: %v", err)
	}
	defer func() { _ = clientPeer.Close() }()

	regPayload, _ := json.Marshal(RegisterParams{
		PluginSlug: "ext-erp-bridge",
		Version:    "1.0.0",
		Transport:  string(extsdk.TransportUnixSocket),
	})
	if _, _, err := clientPeer.Call(ctx, MethodPluginRegister, regPayload); err != nil {
		t.Fatalf("plugin.register failed: %v", err)
	}

	// 0. DiscoverConnectorSchema round-trip + offline/preflight checks.
	discResp, err := hub.DiscoverConnectorSchema(ctx, "ext-erp-bridge", extsdk.Principal{UserID: "u-sync"}, extsdk.DiscoverSchemaRequest{
		ConnectorID: "feishu_bitable_prod",
		SpaceSlug:   "trade",
		SourceURL:   "https://example.feishu.cn/base/bascn123",
	})
	if err != nil {
		t.Fatalf("DiscoverConnectorSchema failed: %v", err)
	}
	if err := discResp.Validate(); err != nil {
		t.Fatalf("DiscoverConnectorSchema response invalid: %v", err)
	}
	if discResp.SourceSystem != "feishu_bitable" || len(discResp.Tables) != 1 || !discResp.Tables[0].Fields[1].ReadOnly {
		t.Fatalf("unexpected discResp: %+v", discResp)
	}
	if _, err := hub.DiscoverConnectorSchema(ctx, "offline-plugin", extsdk.Principal{UserID: "u-sync"}, extsdk.DiscoverSchemaRequest{
		ConnectorID: "c1", SpaceSlug: "trade",
	}); !errors.Is(err, ErrPluginOffline) {
		t.Fatalf("expected ErrPluginOffline for DiscoverConnectorSchema, got %v", err)
	}
	if _, err := hub.DiscoverConnectorSchema(ctx, "ext-erp-bridge", extsdk.Principal{UserID: "u-sync"}, extsdk.DiscoverSchemaRequest{}); err == nil {
		t.Fatalf("expected preflight validation error for empty DiscoverSchemaRequest")
	}

	// 1. SyncConnectorBatch round-trip.
	principal := extsdk.Principal{
		UserID: "u-sync",
		OrgID:  "org-1",
		Role:   extsdk.RoleFDE,
		Attrs:  map[string]any{"regions": []string{"eu"}},
	}
	syncResp, err := hub.SyncConnectorBatch(ctx, "ext-erp-bridge", principal, extsdk.SyncBatchRequest{
		ConnectorID: "erp_mysql_prod",
		SpaceSlug:   "trade",
		SourceTable: "crm_customers",
		SyncMode:    extsdk.SyncModeIncrementalCursor,
		BatchSize:   100,
	})
	if err != nil {
		t.Fatalf("SyncConnectorBatch failed: %v", err)
	}
	if len(syncResp.Records) != 1 || syncResp.Records[0].SourcePK != "CUST-1" {
		t.Fatalf("unexpected syncResp: %+v", syncResp)
	}

	// 2. ExecuteConnectorWriteback round-trip (success + RPC error propagation).
	wbResp, err := hub.ExecuteConnectorWriteback(ctx, "ext-erp-bridge", principal, extsdk.WritebackRequest{
		RequestID:   "wb-100",
		ConnectorID: "erp_mysql_prod",
		SpaceSlug:   "trade",
		Operation:   "update_order_discount",
		ApprovalID:  "apr-900",
		Payload:     map[string]any{"orderNo": "SO-100", "discount": 0.15},
	})
	if err != nil {
		t.Fatalf("ExecuteConnectorWriteback failed: %v", err)
	}
	if wbResp.Status != extsdk.WritebackStatusSucceeded || wbResp.ExternalRef != "ERP-TX-889" {
		t.Fatalf("unexpected wbResp: %+v", wbResp)
	}

	if _, err := hub.ExecuteConnectorWriteback(ctx, "ext-erp-bridge", principal, extsdk.WritebackRequest{
		RequestID:   "wb-101",
		ConnectorID: "erp_mysql_prod",
		SpaceSlug:   "trade",
		Operation:   "update_order_discount",
	}); err == nil {
		t.Fatalf("expected RPC error when sidecar requires approval_id")
	}

	// 3. ExecuteAction round-trip.
	actResp, err := hub.ExecuteAction(ctx, "ext-erp-bridge", extsdk.ActionExecuteRequest{
		ExecutionID: "exec-42",
		Namespace:   "foreign_trade",
		ActionType:  "request_special_discount",
		SpaceSlug:   "trade",
		Principal:   principal,
		Parameters:  map[string]any{"new_discount_pct": 0.12},
	})
	if err != nil {
		t.Fatalf("ExecuteAction failed: %v", err)
	}
	if actResp.Status != "succeeded" || actResp.Output["role"] != extsdk.RoleFDE {
		t.Fatalf("unexpected actResp: %+v", actResp)
	}

	// 4. Offline peer & invalid preflight validation errors.
	if _, err := hub.SyncConnectorBatch(ctx, "offline-plugin", principal, extsdk.SyncBatchRequest{
		ConnectorID: "c1", SpaceSlug: "trade", SourceTable: "t1", SyncMode: extsdk.SyncModeFullRefresh,
	}); !errors.Is(err, ErrPluginOffline) {
		t.Fatalf("expected ErrPluginOffline for SyncConnectorBatch, got %v", err)
	}
	if _, err := hub.ExecuteConnectorWriteback(ctx, "offline-plugin", principal, extsdk.WritebackRequest{
		RequestID: "r1", ConnectorID: "c1", SpaceSlug: "trade", Operation: "op_a",
	}); !errors.Is(err, ErrPluginOffline) {
		t.Fatalf("expected ErrPluginOffline for ExecuteConnectorWriteback, got %v", err)
	}
	if _, err := hub.ExecuteAction(ctx, "offline-plugin", extsdk.ActionExecuteRequest{
		ExecutionID: "e1", Namespace: "trade", ActionType: "act_a", SpaceSlug: "trade", Principal: principal,
	}); !errors.Is(err, ErrPluginOffline) {
		t.Fatalf("expected ErrPluginOffline for ExecuteAction, got %v", err)
	}
	if _, err := hub.ExecuteAction(ctx, "ext-erp-bridge", extsdk.ActionExecuteRequest{
		ExecutionID: "e2", Namespace: "trade", ActionType: "act_a", SpaceSlug: "trade",
	}); err == nil {
		t.Fatalf("expected preflight validation error for missing Principal.UserID")
	}
	if _, err := hub.ExecuteAction(ctx, "ext-erp-bridge", extsdk.ActionExecuteRequest{}); err == nil {
		t.Fatalf("expected preflight validation error for empty ActionExecuteRequest")
	}
}
