package server_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
	platformcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/server"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func TestMCP_InitializeToolsListAndNotification(t *testing.T) {
	handler, _ := server.NewTestRouter(server.TestDeps{})

	// 1. initialize -> returns protocolVersion + Mcp-Session-Id
	initBody := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","clientInfo":{"name":"test"}}}`
	req := httptest.NewRequest(http.MethodPost, "/api/v1/mcp", strings.NewReader(initBody))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("initialize expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	sid := rec.Header().Get("Mcp-Session-Id")
	if !strings.HasPrefix(sid, "mcp-") {
		t.Fatalf("expected Mcp-Session-Id header, got %q", sid)
	}
	var initResp struct {
		Result struct {
			ProtocolVersion string `json:"protocolVersion"`
			ServerInfo      struct {
				Name string `json:"name"`
			} `json:"serverInfo"`
		} `json:"result"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &initResp); err != nil {
		t.Fatalf("decode initialize response: %v", err)
	}
	if initResp.Result.ProtocolVersion != "2025-03-26" || initResp.Result.ServerInfo.Name != "fdbase-mcp" {
		t.Fatalf("unexpected initialize result: %+v", initResp.Result)
	}

	// 2. notifications/initialized -> 202 Accepted
	notifReq := httptest.NewRequest(http.MethodPost, "/api/v1/mcp", strings.NewReader(`{"jsonrpc":"2.0","method":"notifications/initialized"}`))
	notifReq.Header.Set("Mcp-Session-Id", sid)
	notifRec := httptest.NewRecorder()
	handler.ServeHTTP(notifRec, notifReq)
	if notifRec.Code != http.StatusAccepted {
		t.Fatalf("notification expected 202, got %d", notifRec.Code)
	}

	// 3. tools/list -> includes query_table & propose_table_upsert
	listReq := httptest.NewRequest(http.MethodPost, "/api/v1/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":2,"method":"tools/list"}`))
	listReq.Header.Set("Mcp-Session-Id", sid)
	listRec := httptest.NewRecorder()
	handler.ServeHTTP(listRec, listReq)
	if listRec.Code != http.StatusOK {
		t.Fatalf("tools/list expected 200, got %d", listRec.Code)
	}
	raw := listRec.Body.String()
	for _, want := range []string{"fdbase_list_spaces", "fdbase_query_table", "fdbase_propose_table_upsert", "fdbase_search"} {
		if !strings.Contains(raw, want) {
			t.Fatalf("tools/list missing expected tool %q: %s", want, raw)
		}
	}

	// 4. DELETE /api/v1/mcp -> 204
	delReq := httptest.NewRequest(http.MethodDelete, "/api/v1/mcp", nil)
	delRec := httptest.NewRecorder()
	handler.ServeHTTP(delRec, delReq)
	if delRec.Code != http.StatusNoContent {
		t.Fatalf("DELETE /api/v1/mcp expected 204, got %d", delRec.Code)
	}
}

func TestMCP_SensitiveStripAndPendingApproval_PG17(t *testing.T) {
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 MCP integration test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect base PG17: %v", err)
	}
	defer adminPool.Close()

	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_mcp_" + hex.EncodeToString(rnd[:])
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, tempDB)); err != nil {
		t.Fatalf("create isolated db %s: %v", tempDB, err)
	}
	t.Cleanup(func() {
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
		t.Fatalf("migrate schema: %v", err)
	}
	if err := server.MigrateTestFoundationModules(ctx, pool); err != nil {
		t.Fatalf("foundation migrate: %v", err)
	}

	store := storage.NewPostgresStore(pool)
	dir := t.TempDir()
	_, err = platformcrypto.NewVault(platformcrypto.VaultConfig{DataDir: dir, DisableEnv: true})
	if err != nil {
		t.Fatalf("new vault: %v", err)
	}
	eventBus := drivers.NewMemoryEventBus()
	defer func() { _ = eventBus.Close() }()
	authSvc := auth.NewService(pool, eventBus)
	tblStore := tables.NewStoreWithPools(pool, pool, tables.WithEventBus(eventBus))
	appSvc := approvals.NewService(pool, eventBus)

	setupRes, err := authSvc.Bootstrap(ctx, auth.BootstrapInput{
		OrgName:     "MCP Org",
		Mode:        auth.ModeEnterprise,
		Username:    "owner",
		Email:       "owner@mcp.test",
		DisplayName: "MCP Owner",
		Password:    "StrongPassword!123",
	})
	if err != nil {
		t.Fatalf("bootstrap org: %v", err)
	}

	// Create a non-admin member with a PAT token so we prove sensitive=true is stripped for real RBAC.
	member, err := authSvc.CreateUser(ctx, setupRes.User, auth.CreateUserInput{
		OrgID:       setupRes.Org.ID,
		Username:    "member",
		Email:       "member@mcp.test",
		DisplayName: "MCP Member",
		Password:    "MemberPassword!123",
		Role:        auth.RoleMember,
	})
	if err != nil {
		t.Fatalf("create member: %v", err)
	}
	patRes, err := authSvc.CreateAPIToken(ctx, member, "external-mcp-cli", []string{}, nil)
	if err != nil {
		t.Fatalf("create member PAT: %v", err)
	}

	sp, err := store.CreateSpace(ctx, storage.CreateSpaceInput{
		OrgID: setupRes.Org.ID,
		Slug:  "mcp-test-space",
		Name:  "MCP Test Space",
		Kind:  "team",
	})
	if err != nil {
		t.Fatalf("create space: %v", err)
	}
	if _, err := pool.Exec(ctx, `
		INSERT INTO space_grants (space_id, subject_type, subject_id, permission)
		VALUES ($1::uuid, 'user', $2::uuid, 'write')
	`, sp.ID, member.ID); err != nil {
		t.Fatalf("grant member write on space: %v", err)
	}

	tws, err := tblStore.CreateTable(ctx, tables.CreateTableInput{
		SpaceID: sp.ID,
		Slug:    "mcp-quotes",
		Name:    "MCP Quotes",
		Fields: []tables.AddFieldInput{
			{FieldKey: "customer", Name: "Customer", Type: tables.FieldTypeText, Sensitive: false},
			{FieldKey: "factory_cost", Name: "Factory Cost", Type: tables.FieldTypeCurrency, Sensitive: true},
		},
	})
	if err != nil {
		t.Fatalf("create table: %v", err)
	}
	if _, err := tblStore.CommitBatch(ctx, tws.Table.ID, tables.Actor{Type: tables.ActorSystem, ID: "seed"}, "", []tables.BatchRowInput{
		{Data: map[string]any{"customer": "Acme Corp", "factory_cost": 9999}},
	}); err != nil {
		t.Fatalf("seed record: %v", err)
	}

	handler, _ := server.NewTestRouter(server.TestDeps{
		Auth:      authSvc,
		Store:     store,
		Tables:    tblStore,
		Approvals: appSvc,
	})

	// 1. Unauthenticated POST /api/v1/mcp -> 401.
	unauthReq := httptest.NewRequest(http.MethodPost, "/api/v1/mcp", strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`))
	unauthRec := httptest.NewRecorder()
	handler.ServeHTTP(unauthRec, unauthReq)
	if unauthRec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without token, got %d", unauthRec.Code)
	}

	// 2. Member fdbase_query_table -> sensitive=true column physically absent from JSON.
	queryBody, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      5,
		"method":  "tools/call",
		"params": map[string]any{
			"name":      "fdbase_query_table",
			"arguments": map[string]any{"table_id": tws.Table.ID, "limit": 10},
		},
	})
	qReq := httptest.NewRequest(http.MethodPost, "/api/v1/mcp", bytes.NewReader(queryBody))
	qReq.Header.Set("Authorization", "Bearer "+patRes.RawToken)
	qReq.Header.Set("Content-Type", "application/json")
	qRec := httptest.NewRecorder()
	handler.ServeHTTP(qRec, qReq)
	if qRec.Code != http.StatusOK {
		t.Fatalf("query_table expected 200, got %d: %s", qRec.Code, qRec.Body.String())
	}
	rawJSON := qRec.Body.String()
	if !strings.Contains(rawJSON, "Acme Corp") {
		t.Fatalf("expected non-sensitive customer in MCP result, got: %s", rawJSON)
	}
	if strings.Contains(rawJSON, "factory_cost") || strings.Contains(rawJSON, "9999") {
		t.Fatalf("SECURITY VIOLATION: sensitive column leaked in MCP JSON response: %s", rawJSON)
	}

	// 3. Member fdbase_propose_table_upsert -> persists pending approval, 0 live mutations.
	propBody, _ := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      7,
		"method":  "tools/call",
		"params": map[string]any{
			"name": "fdbase_propose_table_upsert",
			"arguments": map[string]any{
				"table_id": tws.Table.ID,
				"summary":  "Update quote from MCP",
				"rows": []map[string]any{
					{"data": map[string]any{"customer": "Globex"}},
				},
			},
		},
	})
	pReq := httptest.NewRequest(http.MethodPost, "/api/v1/mcp", bytes.NewReader(propBody))
	pReq.Header.Set("Authorization", "Bearer "+patRes.RawToken)
	pReq.Header.Set("Content-Type", "application/json")
	pRec := httptest.NewRecorder()
	handler.ServeHTTP(pRec, pReq)
	if pRec.Code != http.StatusOK {
		t.Fatalf("propose upsert expected 200, got %d: %s", pRec.Code, pRec.Body.String())
	}
	var rpcResp struct {
		Result struct {
			IsError           bool           `json:"isError"`
			StructuredContent map[string]any `json:"structuredContent"`
		} `json:"result"`
	}
	if err := json.Unmarshal(pRec.Body.Bytes(), &rpcResp); err != nil {
		t.Fatalf("decode rpcResp: %v", err)
	}
	if rpcResp.Result.IsError {
		t.Fatalf("propose upsert returned tool error: %s", pRec.Body.String())
	}
	if rpcResp.Result.StructuredContent["status"] != "pending_approval" || rpcResp.Result.StructuredContent["action"] != "suspend_turn" {
		t.Fatalf("expected pending_approval + suspend_turn, got %+v", rpcResp.Result.StructuredContent)
	}
	approvalID, _ := rpcResp.Result.StructuredContent["approval_id"].(string)
	if approvalID == "" {
		t.Fatalf("expected non-empty approval_id")
	}

	appRow, err := appSvc.Get(ctx, approvalID)
	if err != nil {
		t.Fatalf("fetch persisted approval: %v", err)
	}
	if appRow.Status != approvals.StatusPending {
		t.Fatalf("expected approval status pending, got %q", appRow.Status)
	}
	after, err := tblStore.QueryRecords(ctx, tws.Table.ID, tables.QueryRecordsInput{Limit: 10})
	if err != nil {
		t.Fatalf("query records after propose: %v", err)
	}
	if len(after.Items) != 1 {
		t.Fatalf("expected 0 live mutations before approval (1 row), got %d", len(after.Items))
	}
}
