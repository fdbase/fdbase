package devstudio

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgtype"
)

func TestERP_FullCRUDTestSchemaAndQueryEdges(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()

	// Seed a real temporary table in the test PG DB for schema introspection & query tests.
	tblName := "erp_test_orders_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:8]
	if _, err := fx.pool.Exec(ctx, fmt.Sprintf(`
		CREATE TABLE public.%s (
			id uuid PRIMARY KEY,
			sku text NOT NULL,
			amount numeric(10,2),
			payload bytea,
			created_at timestamptz NOT NULL DEFAULT now()
		)
	`, tblName)); err != nil {
		t.Fatalf("create test ERP table: %v", err)
	}
	t.Cleanup(func() {
		cleanCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, _ = fx.pool.Exec(cleanCtx, fmt.Sprintf(`DROP TABLE IF EXISTS public.%s`, tblName))
	})

	rowUUID := uuid.New()
	if _, err := fx.pool.Exec(ctx, fmt.Sprintf(`
		INSERT INTO public.%s (id, sku, amount, payload) VALUES ($1, 'SKU-001', 123.45, $2)
	`, tblName), rowUUID, []byte("raw-bytes")); err != nil {
		t.Fatalf("seed ERP row: %v", err)
	}

	// 1. RegisterERPConnector + ListERPConnectors (with and without orgID)
	conn, err := fx.svc.RegisterERPConnector(ctx, RegisterERPConnectorInput{
		OrgID:         fx.orgID,
		Slug:          "sap-erp-main",
		Name:          "SAP Main",
		Driver:        ERPDriverPostgres,
		DSN:           fx.dsn,
		AllowedTables: []string{"public." + tblName, tblName},
		RowLimit:      100,
		TimeoutMS:     3000,
	})
	if err != nil {
		t.Fatalf("RegisterERPConnector: %v", err)
	}
	if !conn.HasDSN || conn.Slug != "sap-erp-main" {
		t.Fatalf("unexpected registered ERP connector: %+v", conn)
	}

	listedOrg, err := fx.svc.ListERPConnectors(ctx, fx.orgID)
	if err != nil {
		t.Fatalf("ListERPConnectors(org): %v", err)
	}
	if len(listedOrg) != 1 || listedOrg[0].ID != conn.ID {
		t.Fatalf("unexpected ListERPConnectors(org): %+v", listedOrg)
	}
	listedAll, err := fx.svc.ListERPConnectors(ctx, "")
	if err != nil {
		t.Fatalf("ListERPConnectors(all): %v", err)
	}
	if len(listedAll) == 0 {
		t.Fatal("ListERPConnectors(all) should include registered connector")
	}

	// 2. TestERPConnector happy path
	testRes, err := fx.svc.TestERPConnector(ctx, fx.orgID, conn.ID)
	if err != nil {
		t.Fatalf("TestERPConnector: %v", err)
	}
	if !testRes.OK || !strings.Contains(testRes.ServerVersion, "PostgreSQL") {
		t.Fatalf("TestERPConnector expected OK with PostgreSQL version, got %+v", testRes)
	}

	// 3. InspectERPSchema happy path checks whitelisted columns
	schemaRes, err := fx.svc.InspectERPSchema(ctx, fx.orgID, conn.ID)
	if err != nil {
		t.Fatalf("InspectERPSchema: %v", err)
	}
	if len(schemaRes.Tables) != 2 {
		t.Fatalf("expected 2 whitelisted table schemas, got %d", len(schemaRes.Tables))
	}
	if len(schemaRes.Tables[0].Columns) != 5 {
		t.Fatalf("expected 5 columns in %s, got %+v", tblName, schemaRes.Tables[0].Columns)
	}

	// 4. ExecuteReadOnlyQueryForOrg exercises normalizePGValue across uuid, numeric, bytea, timestamptz, text
	qRes, err := fx.svc.ExecuteReadOnlyQueryForOrg(ctx, fx.orgID, conn.ID,
		fmt.Sprintf("SELECT id, sku, amount, payload, created_at FROM %s", tblName))
	if err != nil {
		t.Fatalf("ExecuteReadOnlyQueryForOrg: %v", err)
	}
	if qRes.RowCount != 1 || qRes.Rows[0]["sku"] != "SKU-001" || qRes.Rows[0]["id"] != rowUUID.String() || qRes.Rows[0]["payload"] != "raw-bytes" {
		t.Fatalf("unexpected ERP query row: %+v", qRes.Rows)
	}

	// Cross-org query must fail with ErrNotFound
	if _, err := fx.svc.ExecuteReadOnlyQueryForOrg(ctx, uuid.NewString(), conn.ID, "SELECT sku FROM "+tblName); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-org query expected ErrNotFound, got %v", err)
	}
	if _, err := fx.svc.ExecuteReadOnlyQueryForOrg(ctx, "not-a-uuid", conn.ID, "SELECT sku FROM "+tblName); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("invalid org_id expected ErrInvalidInput, got %v", err)
	}

	// 5. UpdateERPConnector (name, DSN, allowed_tables, clamping row_limit & timeout_ms, enabled=false)
	newName := "SAP Main Updated"
	newDSN := fx.dsn
	highLimit := 99999
	lowTimeout := 10
	disabled := false
	newTables := []string{tblName}
	updated, err := fx.svc.UpdateERPConnector(ctx, fx.orgID, conn.ID, UpdateERPConnectorInput{
		Name:          &newName,
		DSN:           &newDSN,
		AllowedTables: &newTables,
		RowLimit:      &highLimit,
		TimeoutMS:     &lowTimeout,
		Enabled:       &disabled,
	})
	if err != nil {
		t.Fatalf("UpdateERPConnector: %v", err)
	}
	if updated.Name != newName || updated.RowLimit != MaxERPRowLimit || updated.TimeoutMS != MinERPTimeout || updated.Enabled {
		t.Fatalf("UpdateERPConnector clamping/persist mismatch: %+v", updated)
	}

	// Disabled connector rejects query
	if _, err := fx.svc.ExecuteReadOnlyQueryForOrg(ctx, fx.orgID, conn.ID, "SELECT sku FROM "+tblName); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("disabled connector query expected ErrInvalidInput, got %v", err)
	}

	// UpdateERPConnector validation errors
	emptyTables := []string{}
	if _, err := fx.svc.UpdateERPConnector(ctx, fx.orgID, conn.ID, UpdateERPConnectorInput{AllowedTables: &emptyTables}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("empty allowed_tables expected ErrInvalidInput, got %v", err)
	}
	if _, err := fx.svc.UpdateERPConnector(ctx, "bad-org", conn.ID, UpdateERPConnectorInput{}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("bad org_id expected ErrInvalidInput, got %v", err)
	}
	if _, err := fx.svc.UpdateERPConnector(ctx, fx.orgID, "bad-id", UpdateERPConnectorInput{}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("bad connector_id expected ErrInvalidInput, got %v", err)
	}

	// Update with unreachable DSN -> TestERPConnector returns OK=false (not Go error)
	badPortDSN := "postgres://user:pass@127.0.0.1:1/nonexistent?sslmode=disable&connect_timeout=1"
	if _, err := fx.svc.UpdateERPConnector(ctx, fx.orgID, conn.ID, UpdateERPConnectorInput{DSN: &badPortDSN}); err != nil {
		t.Fatalf("UpdateERPConnector badPortDSN: %v", err)
	}
	failRes, err := fx.svc.TestERPConnector(ctx, fx.orgID, conn.ID)
	if err != nil {
		t.Fatalf("TestERPConnector unreachable should return result with Error, got err: %v", err)
	}
	if failRes.OK || failRes.Error == "" {
		t.Fatalf("expected failed TestERPConnector result, got %+v", failRes)
	}

	// Missing vault rejects TestERPConnector & InspectERPSchema
	noVaultSvc, _ := NewService(ServiceConfig{Pool: fx.pool, DirectPool: fx.pool, AllowSelfDBERP: true})
	if _, err := noVaultSvc.TestERPConnector(ctx, fx.orgID, conn.ID); !errors.Is(err, ErrVaultRequired) {
		t.Fatalf("TestERPConnector without vault expected ErrVaultRequired, got %v", err)
	}
	if _, err := noVaultSvc.InspectERPSchema(ctx, fx.orgID, conn.ID); !errors.Is(err, ErrVaultRequired) {
		t.Fatalf("InspectERPSchema without vault expected ErrVaultRequired, got %v", err)
	}

	// Self-DB protection when AllowSelfDBERP=false
	strictSvc, _ := NewService(ServiceConfig{Pool: fx.pool, DirectPool: fx.pool, Vault: fx.vault, AllowSelfDBERP: false})
	if err := strictSvc.validateExternalERPDSN(fx.dsn); !errors.Is(err, ErrUnsafeSQL) {
		t.Fatalf("self-DB ERP DSN expected ErrUnsafeSQL, got %v", err)
	}
	if normalizeDBHost("127.0.0.1") != "loopback" || normalizeDBHost("db.prod.local") != "db.prod.local" {
		t.Fatal("normalizeDBHost mismatch")
	}

	// normalizePGValue edge types
	if normalizePGValue(nil) != nil {
		t.Fatal("normalizePGValue(nil) must be nil")
	}
	if normalizePGValue(pgtype.Numeric{Valid: false}) != nil {
		t.Fatal("normalizePGValue(invalid Numeric) must be nil")
	}
	num := pgtype.Numeric{Int: big.NewInt(1250), Exp: -2, Valid: true}
	if got := normalizePGValue(num); got != 12.5 {
		t.Fatalf("normalizePGValue(12.50) = %v, want 12.5", got)
	}
	ts := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	if got := normalizePGValue(ts); got != "2026-01-02T03:04:05Z" {
		t.Fatalf("normalizePGValue(time) = %v", got)
	}

	// normalizeAllowedTables invalid names
	for _, bad := range [][]string{{"a.b.c"}, {".foo"}, {"1bad"}, {"bad-name"}} {
		if _, err := normalizeAllowedTables(bad); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("normalizeAllowedTables(%v) expected ErrInvalidInput, got %v", bad, err)
		}
	}

	// 6. DeleteERPConnector + ErrNotFound on second delete
	if err := fx.svc.DeleteERPConnector(ctx, fx.orgID, conn.ID); err != nil {
		t.Fatalf("DeleteERPConnector: %v", err)
	}
	if err := fx.svc.DeleteERPConnector(ctx, fx.orgID, conn.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("second DeleteERPConnector expected ErrNotFound, got %v", err)
	}
}

func TestERPSQLGuard_LexerAndStructuralCases(t *testing.T) {
	allowed := []string{"orders", "public.customers"}

	validQueries := []struct {
		name string
		sql  string
	}{
		{
			name: "comments and escaped strings",
			sql:  "-- leading comment\nSELECT o.id, 'it''s ok', E'line\\nbreak' /* outer /* nested */ comment */ FROM orders AS o WHERE o.total > 10.5",
		},
		{
			name: "quoted and backtick identifiers",
			sql:  "SELECT \"id\", `sku` FROM \"orders\" o JOIN `public`.`customers` c ON o.cid = c.id",
		},
		{
			name: "recursive CTE with column list and materialized hint",
			sql:  "WITH RECURSIVE recent_orders (id) AS NOT MATERIALIZED (SELECT id FROM orders), custs AS MATERIALIZED (SELECT id FROM public.customers) SELECT r.id FROM recent_orders r JOIN custs c ON r.id = c.id",
		},
	}
	for _, tc := range validQueries {
		t.Run("valid/"+tc.name, func(t *testing.T) {
			wrapped, refs, err := ValidateReadOnlySQL(tc.sql, allowed, 50)
			if err != nil {
				t.Fatalf("expected valid SQL, got error: %v", err)
			}
			if !strings.Contains(wrapped, "LIMIT 50") || len(refs) == 0 {
				t.Fatalf("unexpected wrapped=%q refs=%v", wrapped, refs)
			}
		})
	}

	rejectedQueries := []struct {
		name    string
		sql     string
		wantErr error
	}{
		{"mysql executable comment", "SELECT /*!50000 1 */ FROM orders", ErrUnsafeSQL},
		{"unclosed block comment", "SELECT * /* unclosed FROM orders", ErrUnsafeSQL},
		{"dollar quote", "SELECT $$hello$$ FROM orders", ErrUnsafeSQL},
		{"positional param", "SELECT * FROM orders WHERE id = $1", ErrUnsafeSQL},
		{"unterminated single string", "SELECT 'unterminated FROM orders", ErrUnsafeSQL},
		{"unterminated double ident", `SELECT "unterminated FROM orders`, ErrUnsafeSQL},
		{"unterminated backtick ident", "SELECT `unterminated FROM orders", ErrUnsafeSQL},
		{"non-whitelisted table", "SELECT * FROM users", ErrTableNotAllowed},
		{"empty sql", "   -- only comment", ErrUnsafeSQL},
		{"multiple statements", "SELECT * FROM orders; SELECT * FROM orders", ErrUnsafeSQL},
	}
	for _, tc := range rejectedQueries {
		t.Run("reject/"+tc.name, func(t *testing.T) {
			_, _, err := ValidateReadOnlySQL(tc.sql, allowed, 50)
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("ValidateReadOnlySQL(%q) err=%v, want %v", tc.sql, err, tc.wantErr)
			}
		})
	}
}

func TestMCP_ProbeListToolsCacheCallAndUpdateEdges(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()

	var (
		initCount       atomic.Int32
		toolsListCount  atomic.Int32
		failToolsList   atomic.Bool
		useSSEResponse  atomic.Bool
		returnToolError atomic.Bool
		returnNoText    atomic.Bool
		lastAuthHeader  atomic.Value
		lastCustomHdr   atomic.Value
		lastSessionSeen atomic.Value
	)

	mcpMock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lastAuthHeader.Store(r.Header.Get("Authorization"))
		lastCustomHdr.Store(r.Header.Get("X-Tenant-Key"))
		if sid := r.Header.Get("Mcp-Session-Id"); sid != "" {
			lastSessionSeen.Store(sid)
		}

		var req struct {
			Method string         `json:"method"`
			Params map[string]any `json:"params"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}

		writeRPC := func(payload map[string]any) {
			raw, _ := json.Marshal(payload)
			w.Header().Set("Mcp-Session-Id", "sess-mcp-42")
			if useSSEResponse.Load() {
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = fmt.Fprintf(w, "event: message\ndata: %s\n\n", raw)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write(raw)
		}

		switch req.Method {
		case "initialize":
			initCount.Add(1)
			writeRPC(map[string]any{
				"jsonrpc": "2.0",
				"id":      1,
				"result": map[string]any{
					"protocolVersion": "2024-11-05",
					"serverInfo": map[string]any{
						"name":    "mock-mcp",
						"version": "2.1.0",
					},
				},
			})
		case "tools/list":
			toolsListCount.Add(1)
			if failToolsList.Load() {
				writeRPC(map[string]any{
					"jsonrpc": "2.0",
					"id":      2,
					"error": map[string]any{
						"code":    -32601,
						"message": "tools/list disabled",
					},
				})
				return
			}
			writeRPC(map[string]any{
				"jsonrpc": "2.0",
				"id":      2,
				"result": map[string]any{
					"tools": []map[string]any{
						{
							"name":        "lookup_order",
							"description": "Find order by ID",
							"inputSchema": map[string]any{"type": "object"},
						},
					},
				},
			})
		case "tools/call":
			if returnToolError.Load() {
				writeRPC(map[string]any{
					"jsonrpc": "2.0",
					"id":      2,
					"result": map[string]any{
						"isError": true,
						"content": []map[string]any{{"type": "text", "text": "order not found"}},
					},
				})
				return
			}
			if returnNoText.Load() {
				writeRPC(map[string]any{
					"jsonrpc": "2.0",
					"id":      2,
					"result": map[string]any{
						"status": "ok",
						"count":  3,
					},
				})
				return
			}
			writeRPC(map[string]any{
				"jsonrpc": "2.0",
				"id":      2,
				"result": map[string]any{
					"content": []map[string]any{
						{"type": "text", "text": "Order #100 confirmed"},
					},
				},
			})
		default:
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte("unexpected method"))
		}
	}))
	defer mcpMock.Close()

	// 1. Register HTTP MCP server with Vault-encrypted bearer_token + custom headers
	srv, err := fx.svc.RegisterMCPServer(ctx, RegisterMCPServerInput{
		OrgID:       fx.orgID,
		SpaceID:     fx.spaceID,
		Slug:        "orders-mcp",
		Name:        "Orders MCP",
		Transport:   MCPTransportStreamableHTTP,
		EndpointURL: mcpMock.URL,
		AuthConfig: map[string]any{
			"bearer_token": "sec-bearer-1",
			"headers":      map[string]any{"X-Tenant-Key": "tenant-abc"},
		},
		Exposure: MCPExposureDeferred,
	})
	if err != nil {
		t.Fatalf("RegisterMCPServer: %v", err)
	}
	if !srv.HasAuthConfig {
		t.Fatal("expected HasAuthConfig=true")
	}

	// 2. ListMCPServerTools -> cache miss probes live server -> second call hits cache
	useSSEResponse.Store(true)
	tools, err := fx.svc.ListMCPServerTools(ctx, fx.orgID, srv.ID)
	if err != nil {
		t.Fatalf("ListMCPServerTools: %v", err)
	}
	if len(tools) != 1 || tools[0].Name != "lookup_order" {
		t.Fatalf("unexpected tools: %+v", tools)
	}
	if lastAuthHeader.Load() != "Bearer sec-bearer-1" || lastCustomHdr.Load() != "tenant-abc" || lastSessionSeen.Load() != "sess-mcp-42" {
		t.Fatalf("auth/session headers not propagated: auth=%v custom=%v sess=%v", lastAuthHeader.Load(), lastCustomHdr.Load(), lastSessionSeen.Load())
	}
	beforeCalls := toolsListCount.Load()
	cachedTools, err := fx.svc.ListMCPServerTools(ctx, fx.orgID, srv.ID)
	if err != nil || len(cachedTools) != 1 || toolsListCount.Load() != beforeCalls {
		t.Fatalf("expected cache hit without re-probing: tools=%+v calls=%d/%d err=%v", cachedTools, toolsListCount.Load(), beforeCalls, err)
	}

	// 3. CallMCPTool: text response, fallback raw JSON response, and isError response
	useSSEResponse.Store(false)
	callRes, err := fx.svc.CallMCPTool(ctx, fx.orgID, srv.ID, "lookup_order", map[string]any{"id": "100"})
	if err != nil {
		t.Fatalf("CallMCPTool: %v", err)
	}
	if callRes.IsError || callRes.Content != "Order #100 confirmed" {
		t.Fatalf("unexpected CallMCPTool result: %+v", callRes)
	}

	returnNoText.Store(true)
	rawRes, err := fx.svc.CallMCPTool(ctx, fx.orgID, srv.ID, "lookup_order", nil)
	if err != nil {
		t.Fatalf("CallMCPTool(no text): %v", err)
	}
	if !strings.Contains(rawRes.Content, `"count":3`) {
		t.Fatalf("expected raw JSON fallback content, got %q", rawRes.Content)
	}
	returnNoText.Store(false)

	returnToolError.Store(true)
	errRes, err := fx.svc.CallMCPTool(ctx, fx.orgID, srv.ID, "lookup_order", nil)
	if err != nil {
		t.Fatalf("CallMCPTool(isError): %v", err)
	}
	if !errRes.IsError || errRes.Content != "order not found" {
		t.Fatalf("expected isError result, got %+v", errRes)
	}
	returnToolError.Store(false)

	// 4. ProbeMCPServer when tools/list fails still returns OK=true with warning
	failToolsList.Store(true)
	warnProbe, err := fx.svc.ProbeMCPServer(ctx, fx.orgID, srv.ID)
	if err != nil {
		t.Fatalf("ProbeMCPServer(tools/list fail): %v", err)
	}
	if !warnProbe.OK || !strings.Contains(warnProbe.Message, "tools/list warning") {
		t.Fatalf("expected OK=true warning probe, got %+v", warnProbe)
	}
	failToolsList.Store(false)

	// 5. UpdateMCPServer patches auth_token while preserving existing custom headers, invalidates cache
	newToken := "sec-token-2"
	newExposure := MCPExposureEager
	updated, err := fx.svc.UpdateMCPServer(ctx, fx.orgID, srv.ID, UpdateMCPServerInput{
		AuthToken: &newToken,
		Exposure:  &newExposure,
	})
	if err != nil {
		t.Fatalf("UpdateMCPServer(token): %v", err)
	}
	if updated.Exposure != MCPExposureEager || !updated.HasAuthConfig {
		t.Fatalf("unexpected UpdateMCPServer result: %+v", updated)
	}

	// Clearing auth config via empty AuthConfig + empty AuthToken
	emptyTok := ""
	cleared, err := fx.svc.UpdateMCPServer(ctx, fx.orgID, srv.ID, UpdateMCPServerInput{
		AuthConfig: map[string]any{},
		AuthToken:  &emptyTok,
	})
	if err != nil {
		t.Fatalf("UpdateMCPServer(clear auth): %v", err)
	}
	if cleared.HasAuthConfig {
		t.Fatal("expected HasAuthConfig=false after clearing auth")
	}

	// Disabled server rejects CallMCPTool
	disabled := false
	if _, err := fx.svc.UpdateMCPServer(ctx, fx.orgID, srv.ID, UpdateMCPServerInput{Enabled: &disabled}); err != nil {
		t.Fatalf("UpdateMCPServer(disable): %v", err)
	}
	if _, err := fx.svc.CallMCPTool(ctx, fx.orgID, srv.ID, "lookup_order", nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("disabled MCP CallMCPTool expected ErrInvalidInput, got %v", err)
	}

	// Validation error paths on UpdateMCPServer & CallMCPTool & ListMCPServerTools
	emptyName := "  "
	badTransport := "grpc"
	badURL := "ftp://invalid"
	badExposure := "always"
	if _, err := fx.svc.UpdateMCPServer(ctx, fx.orgID, srv.ID, UpdateMCPServerInput{Name: &emptyName}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("empty name expected ErrInvalidInput, got %v", err)
	}
	if _, err := fx.svc.UpdateMCPServer(ctx, fx.orgID, srv.ID, UpdateMCPServerInput{Transport: &badTransport}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("bad transport expected ErrInvalidInput, got %v", err)
	}
	if _, err := fx.svc.UpdateMCPServer(ctx, fx.orgID, srv.ID, UpdateMCPServerInput{EndpointURL: &badURL}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("bad url expected ErrInvalidInput, got %v", err)
	}
	if _, err := fx.svc.UpdateMCPServer(ctx, fx.orgID, srv.ID, UpdateMCPServerInput{Exposure: &badExposure}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("bad exposure expected ErrInvalidInput, got %v", err)
	}
	if _, err := fx.svc.CallMCPTool(ctx, fx.orgID, srv.ID, "", nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("empty toolName expected ErrInvalidInput, got %v", err)
	}
	if _, err := fx.svc.ListMCPServerTools(ctx, fx.orgID, ""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("empty serverID expected ErrInvalidInput, got %v", err)
	}

	// 6. Stdio MCP server: ProbeMCPServer succeeds gracefully, CallMCPTool rejects stdio
	stdioSrv, err := fx.svc.RegisterMCPServer(ctx, RegisterMCPServerInput{
		OrgID:       fx.orgID,
		Slug:        "local-stdio-mcp",
		Transport:   MCPTransportStdio,
		EndpointURL: "npx -y @modelcontextprotocol/server-memory",
	})
	if err != nil {
		t.Fatalf("RegisterMCPServer(stdio): %v", err)
	}
	stdioProbe, err := fx.svc.ProbeMCPServer(ctx, fx.orgID, stdioSrv.ID)
	if err != nil || !stdioProbe.OK || stdioProbe.Transport != MCPTransportStdio {
		t.Fatalf("unexpected stdio probe: %+v err=%v", stdioProbe, err)
	}
	if _, err := fx.svc.CallMCPTool(ctx, fx.orgID, stdioSrv.ID, "ping", nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("CallMCPTool on stdio expected ErrInvalidInput, got %v", err)
	}

	// 7. Unreachable MCP server -> ListMCPServerTools returns error & negative-caches
	deadSrv, err := fx.svc.RegisterMCPServer(ctx, RegisterMCPServerInput{
		OrgID:       fx.orgID,
		Slug:        "dead-mcp",
		Transport:   MCPTransportStreamableHTTP,
		EndpointURL: "http://127.0.0.1:1/mcp",
	})
	if err != nil {
		t.Fatalf("RegisterMCPServer(dead): %v", err)
	}
	if _, err := fx.svc.ListMCPServerTools(ctx, fx.orgID, deadSrv.ID); err == nil {
		t.Fatal("expected error for unreachable MCP server")
	}

	// extractJSONFromMCPReply unit cases
	if extractJSONFromMCPReply("application/json", nil) != nil {
		t.Fatal("empty reply must return nil")
	}
	sse := []byte("event: message\ndata: {\"result\":{\"ok\":true}}\n\n")
	if got := string(extractJSONFromMCPReply("text/event-stream", sse)); got != `{"result":{"ok":true}}` {
		t.Fatalf("SSE extract mismatch: %q", got)
	}
}
