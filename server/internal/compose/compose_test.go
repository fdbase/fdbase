package compose

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/compose/providers"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/modules/collab"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/meetings"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func principalCtx(actor testkernel.TestActor, org auth.Organization, scopes ...string) context.Context {
	return auth.WithPrincipal(context.Background(), auth.Principal{
		User:   actor.User,
		Org:    org,
		Scopes: scopes,
	})
}

// --- 1. DashboardService Tests ---

func TestDashboardService_UnitAndPG17Integration(t *testing.T) {
	k := testkernel.NewTestKernel(t)
	ctx := context.Background()

	spA := k.CreateSpace(t, "dash-a", "Dash A")
	spB := k.CreateSpace(t, "dash-b", "Dash B")
	member := k.CreateUser(t, "dashmem", "dashmem@test.local", "DashMem!2026", auth.RoleMember)
	k.GrantSpaceAccess(t, spA.Slug, member.User.ID, auth.PermRead)

	// Record an audit event so ListAuditEvents returns live PG17 data.
	if err := k.Audit.RecordStrict(ctx, coreops.AuditWriteInput{
		OrgID:      k.Org.ID,
		SpaceID:    spA.ID,
		ActorType:  "user",
		ActorID:    k.Owner.User.ID,
		Action:     "space.updated",
		TargetType: "space",
		TargetID:   spA.ID,
	}); err != nil {
		t.Fatalf("Audit.RecordStrict: %v", err)
	}

	// Nil DualLedger fallback
	nilSvc := &DashboardService{}
	rep, err := nilSvc.LoadDualLedger(ctx, k.Org.ID, 0, "")
	if err != nil || rep.Days != 7 || rep.BaseCurrency != "USD" || rep.CostLedger.BySpace == nil {
		t.Fatalf("unexpected nil DualLedger fallback: rep=%+v err=%v", rep, err)
	}
	evts, total, err := nilSvc.ListAuditEvents(ctx, k.Org.ID, "", "", 7, 10, 0)
	if err != nil || total != 0 || len(evts) != 0 {
		t.Fatalf("expected empty audit events for nil DualLedger, got %v %d %v", evts, total, err)
	}

	// Full PG17 DashboardService with BackupManager + Metrics
	metricReg := extruntime.NewDashboardMetricRegistry()
	svc := &DashboardService{
		Auth:       k.Auth,
		Store:      k.Store,
		DualLedger: k.DualLedger,
		Backups:    k.Backups,
		Container:  k.Container,
		Metrics:    metricReg,
	}

	// ResolveOptionalSpaceID: empty / "all" / valid / unauth / forbidden / missing
	ownerCtx := principalCtx(k.Owner, k.Org, "*")
	memberCtx := principalCtx(member, k.Org, "*")

	if id, err := svc.ResolveOptionalSpaceID(ownerCtx, ""); err != nil || id != "" {
		t.Fatalf("empty slug should return empty ID, got %q %v", id, err)
	}
	if id, err := svc.ResolveOptionalSpaceID(ownerCtx, "all"); err != nil || id != "" {
		t.Fatalf("'all' slug should return empty ID, got %q %v", id, err)
	}
	if id, err := svc.ResolveOptionalSpaceID(memberCtx, spA.Slug); err != nil || id != spA.ID {
		t.Fatalf("member should resolve spA, got %q %v", id, err)
	}
	if _, err := svc.ResolveOptionalSpaceID(ctx, spA.Slug); !errors.Is(err, auth.ErrUnauthorized) {
		t.Fatalf("expected ErrUnauthorized without principal, got %v", err)
	}
	if _, err := svc.ResolveOptionalSpaceID(memberCtx, spB.Slug); !errors.Is(err, auth.ErrForbidden) {
		t.Fatalf("expected ErrForbidden for spB, got %v", err)
	}
	if _, err := svc.ResolveOptionalSpaceID(ownerCtx, "does-not-exist"); !errors.Is(err, storage.ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing space, got %v", err)
	}

	// GetOverview, GetGovernanceHealth, GetBrief
	ov, err := svc.GetOverview(ownerCtx, k.Org.ID, 0, spA.Slug)
	if err != nil {
		t.Fatalf("GetOverview: %v", err)
	}
	if ov.Ledger.Days != 7 || ov.GovernanceHealth.BackupStatus != "none" || ov.GovernanceHealth.Status != "attention" {
		t.Fatalf("unexpected overview: ledger.days=%d gov=%+v", ov.Ledger.Days, ov.GovernanceHealth)
	}
	gov, err := svc.GetGovernanceHealth(ownerCtx, k.Org.ID, 0, spA.Slug)
	if err != nil || gov.BackupStatus != "none" {
		t.Fatalf("GetGovernanceHealth: gov=%+v err=%v", gov, err)
	}
	brief, err := svc.GetBrief(ownerCtx, k.Org.ID, 7, spA.Slug)
	if err != nil || brief.HeadlineEN == "" {
		t.Fatalf("GetBrief: brief=%+v err=%v", brief, err)
	}
	if _, err := svc.GetOverview(memberCtx, k.Org.ID, 7, spB.Slug); !errors.Is(err, auth.ErrForbidden) {
		t.Fatalf("expected forbidden GetOverview for spB, got %v", err)
	}
	if _, err := svc.GetGovernanceHealth(memberCtx, k.Org.ID, 7, spB.Slug); !errors.Is(err, auth.ErrForbidden) {
		t.Fatalf("expected forbidden GetGovernanceHealth for spB, got %v", err)
	}
	if _, err := svc.GetBrief(memberCtx, k.Org.ID, 7, spB.Slug); !errors.Is(err, auth.ErrForbidden) {
		t.Fatalf("expected forbidden GetBrief for spB, got %v", err)
	}

	// Backup status: fresh vs stale (write backups/index.json manifest read by BackupManager.ListBackups)
	backupDir := filepath.Join(k.DataDir, "backups")
	if err := os.MkdirAll(backupDir, 0o755); err != nil {
		t.Fatalf("mkdir backups: %v", err)
	}
	indexPath := filepath.Join(backupDir, "backup-manifest.json")
	staleTS := time.Now().UTC().Add(-100 * time.Hour)
	staleIdx, _ := json.Marshal(map[string]any{
		"version": "1",
		"backups": []map[string]any{{
			"id":         "bk-stale",
			"filename":   "bk-stale.tar.gz",
			"created_at": staleTS,
		}},
	})
	if err := os.WriteFile(indexPath, staleIdx, 0o600); err != nil {
		t.Fatalf("write stale backup index: %v", err)
	}

	govStale := svc.CollectGovernanceHealth(ownerCtx, k.Org.ID, coreops.DualLedgerReport{})
	if govStale.BackupStatus != "stale" || govStale.Status != "attention" || govStale.LatestBackupAt == nil || govStale.BackupAgeHours == nil {
		t.Fatalf("expected stale backup status, got %+v", govStale)
	}

	freshTS := time.Now().UTC().Add(-1 * time.Hour)
	freshIdx, _ := json.Marshal(map[string]any{
		"version": "1",
		"backups": []map[string]any{
			{"id": "bk-stale", "filename": "bk-stale.tar.gz", "created_at": staleTS},
			{"id": "bk-fresh", "filename": "bk-fresh.tar.gz", "created_at": freshTS},
		},
	})
	if err := os.WriteFile(indexPath, freshIdx, 0o600); err != nil {
		t.Fatalf("write fresh backup index: %v", err)
	}
	govFresh := svc.CollectGovernanceHealth(ownerCtx, k.Org.ID, coreops.DualLedgerReport{})
	if govFresh.BackupStatus != "fresh" || govFresh.Status != "healthy" {
		t.Fatalf("expected fresh backup & healthy status, got %+v", govFresh)
	}

	// Metric provider overrides failed_workflow_runs_24h (with float64 & int & int64 types)
	if v, ok := metricInt64(int64(7)); !ok || v != 7 {
		t.Fatalf("metricInt64(int64) failed")
	}
	if v, ok := metricInt64(int(5)); !ok || v != 5 {
		t.Fatalf("metricInt64(int) failed")
	}
	if v, ok := metricInt64(float64(3)); !ok || v != 3 {
		t.Fatalf("metricInt64(float64) failed")
	}
	if _, ok := metricInt64("bad"); ok {
		t.Fatalf("metricInt64(string) should be false")
	}

	unreg, err := metricReg.Register("other-metrics", extruntime.MetricProviderFunc{
		Name: "other-metrics",
		Fn: func(_ context.Context, _, _ string) (extruntime.MetricSnapshot, error) {
			return extruntime.MetricSnapshot{"unrelated_metric": 1}, nil
		},
	})
	if err != nil {
		t.Fatalf("metricReg.Register: %v", err)
	}
	govFallback := svc.CollectGovernanceHealth(ownerCtx, k.Org.ID, coreops.DualLedgerReport{})
	if govFallback.FailedWorkflowRuns24h != 0 {
		t.Fatalf("expected 0 failed workflow runs fallback, got %+v", govFallback)
	}
	metricReg.Unregister(unreg)

	// ListAuditEvents RBAC: unauth -> 401, non-admin org-wide -> 403, owner org-wide -> OK, member spA -> OK, member spB -> 403
	if _, _, err := svc.ListAuditEvents(ctx, k.Org.ID, "", "", 7, 10, 0); !errors.Is(err, auth.ErrUnauthorized) {
		t.Fatalf("expected ErrUnauthorized for unauth org audit, got %v", err)
	}
	if _, _, err := svc.ListAuditEvents(memberCtx, k.Org.ID, "", "", 7, 10, 0); !errors.Is(err, auth.ErrForbidden) {
		t.Fatalf("expected ErrForbidden for member org-wide audit, got %v", err)
	}
	if _, _, err := svc.ListAuditEvents(memberCtx, k.Org.ID, spB.Slug, "", 7, 10, 0); !errors.Is(err, auth.ErrForbidden) {
		t.Fatalf("expected ErrForbidden for member spB audit, got %v", err)
	}
	items, total, err := svc.ListAuditEvents(memberCtx, k.Org.ID, spA.Slug, "", 7, 10, 0)
	if err != nil || total < 1 || len(items) < 1 {
		t.Fatalf("expected member to read spA audit events, got items=%d total=%d err=%v", len(items), total, err)
	}
	itemsOwner, totalOwner, err := svc.ListAuditEvents(ownerCtx, k.Org.ID, "", "", 7, 10, 0)
	if err != nil || totalOwner < 1 || len(itemsOwner) < 1 {
		t.Fatalf("expected owner to read org-wide audit events, got items=%d total=%d err=%v", len(itemsOwner), totalOwner, err)
	}
}

// --- 2. CompositeToolRegistry Tests ---

type mockToolProvider struct {
	name    string
	tools   []conversations.ToolDef
	dynamic map[string]func(context.Context, conversations.ToolInvocation) (conversations.ToolResult, error)
}

func (m *mockToolProvider) Name() string { return m.name }
func (m *mockToolProvider) ListTools(_ context.Context, _ conversations.RunRequest) []conversations.ToolDef {
	return m.tools
}
func (m *mockToolProvider) Handles(toolName string) bool {
	if _, ok := m.dynamic[toolName]; ok {
		return true
	}
	for _, d := range m.tools {
		if d.Name == toolName {
			return true
		}
	}
	return false
}
func (m *mockToolProvider) Execute(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	if fn, ok := m.dynamic[inv.ToolName]; ok {
		return fn(ctx, inv)
	}
	return conversations.ToolResult{
		Content: m.name + ":" + inv.ToolName,
		Data:    json.RawMessage(`{"ok":true}`),
	}, nil
}

func TestCompositeToolRegistry_FullContract(t *testing.T) {
	// Nil safety
	var nilReg *CompositeToolRegistry
	nilReg.BindRuntimeTools(extruntime.NewToolRegistry())
	nilReg.Register(&mockToolProvider{name: "noop"})
	nilReg.Unregister("noop")
	nilReg.RegisterInScope(nil, nil)()
	if nilReg.RuntimeTools() != nil {
		t.Fatal("nil registry RuntimeTools should be nil")
	}
	res, err := nilReg.ExecuteTool(context.Background(), conversations.ToolInvocation{ToolName: "x"})
	if err != nil || !res.IsError {
		t.Fatalf("nil ExecuteTool should return IsError=true, got %+v %v", res, err)
	}

	c := extruntime.NewContainer()
	rt := c.Tools()

	p1 := &mockToolProvider{
		name: "alpha",
		tools: []conversations.ToolDef{
			{Name: "", Description: "ignored empty"},
			{Name: "alpha_ping", Description: "Ping alpha", Parameters: json.RawMessage(`{"type":"object","properties":{"msg":{"type":"string"}}}`)},
		},
		dynamic: map[string]func(context.Context, conversations.ToolInvocation) (conversations.ToolResult, error){
			"alpha_dyn": func(_ context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
				return conversations.ToolResult{Content: "dyn:" + string(inv.Arguments)}, nil
			},
		},
	}

	reg := NewCompositeToolRegistryWithRuntime(rt, p1)
	if reg.RuntimeTools() != rt {
		t.Fatal("expected RuntimeTools to equal attached ToolRegistry")
	}

	// Replace same provider name updates snapshot & preserves single entry.
	p1v2 := &mockToolProvider{
		name: "alpha",
		tools: []conversations.ToolDef{
			{Name: "alpha_ping", Description: "Ping alpha v2", Parameters: json.RawMessage(`{"type":"object"}`)},
		},
		dynamic: p1.dynamic,
	}
	reg.Register(p1v2)

	// Register a Cordis runtime plugin tool (non-fdbase_ should appear in ListTools, fdbase_* should be skipped).
	_, _ = rt.Register("ext-plugin", extsdk.ToolSpec{
		Name:        "plugin_echo",
		Description: "Echo plugin tool",
		RiskLevel:   extsdk.RiskL0,
		InputSchema: map[string]any{"type": "object", "properties": map[string]any{"text": map[string]any{"type": "string"}}},
	}, func(_ context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		if string(req.Arguments) == `{"fail":true}` {
			return nil, errors.New("plugin boom")
		}
		return &extsdk.ToolResult{Content: "echo:" + string(req.Arguments), Data: json.RawMessage(`{"echo":1}`)}, nil
	})
	_, _ = rt.Register("fdbase-mcp-builtin", extsdk.ToolSpec{
		Name:        "fdbase_hidden_in_agent_list",
		Description: "MCP-only",
		RiskLevel:   extsdk.RiskL0,
	}, func(_ context.Context, _ extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		return &extsdk.ToolResult{Content: "mcp"}, nil
	})

	// ListTools merges static provider + runtime non-fdbase_ plugin tool, deduplicating names.
	defs := reg.ListTools(context.Background(), conversations.RunRequest{})
	foundNames := map[string]string{}
	for _, d := range defs {
		foundNames[d.Name] = d.Description
	}
	if foundNames["alpha_ping"] != "Ping alpha v2" {
		t.Fatalf("expected updated alpha_ping description, got %+v", foundNames)
	}
	if _, ok := foundNames["plugin_echo"]; !ok {
		t.Fatalf("expected plugin_echo in ListTools, got %+v", foundNames)
	}
	if _, ok := foundNames["fdbase_hidden_in_agent_list"]; ok {
		t.Fatalf("fdbase_* tool should be excluded from ListTools")
	}

	// ExecuteTool: fast path, dynamic Handles path, runtime plugin success, runtime plugin error, unknown tool.
	rFast, err := reg.ExecuteTool(context.Background(), conversations.ToolInvocation{ToolName: "alpha_ping"})
	if err != nil || rFast.IsError || rFast.Content != "alpha:alpha_ping" {
		t.Fatalf("fast path execute failed: %+v %v", rFast, err)
	}
	rDyn, err := reg.ExecuteTool(context.Background(), conversations.ToolInvocation{ToolName: "alpha_dyn", Arguments: json.RawMessage(`{"k":1}`)})
	if err != nil || rDyn.IsError || rDyn.Content != `dyn:{"k":1}` {
		t.Fatalf("dynamic path execute failed: %+v %v", rDyn, err)
	}
	rPlug, err := reg.ExecuteTool(context.Background(), conversations.ToolInvocation{ToolName: "plugin_echo", Arguments: json.RawMessage(`{"text":"hi"}`)})
	if err != nil || rPlug.IsError || rPlug.Content != `echo:{"text":"hi"}` {
		t.Fatalf("runtime fallback execute failed: %+v %v", rPlug, err)
	}
	rPlugErr, err := reg.ExecuteTool(context.Background(), conversations.ToolInvocation{ToolName: "plugin_echo", Arguments: json.RawMessage(`{"fail":true}`)})
	if err != nil || !rPlugErr.IsError || !strings.Contains(rPlugErr.Content, "plugin boom") {
		t.Fatalf("runtime fallback error path failed: %+v %v", rPlugErr, err)
	}
	rUnknown, err := reg.ExecuteTool(context.Background(), conversations.ToolInvocation{ToolName: "no_such_tool"})
	if err != nil || !rUnknown.IsError || !strings.Contains(rUnknown.Content, "unknown tool") {
		t.Fatalf("unknown tool should return IsError, got %+v %v", rUnknown, err)
	}

	// Mirrored tool execution via runtime ToolRegistry directly.
	mirroredRes, err := rt.Execute(context.Background(), extsdk.ToolInvocation{ToolName: "alpha_ping"})
	if err != nil || mirroredRes == nil || mirroredRes.Content != "alpha:alpha_ping" {
		t.Fatalf("mirrored runtime execute failed: %+v %v", mirroredRes, err)
	}

	// RegisterInScope with nil scope returns working disposer.
	nilScopeDisp := reg.RegisterInScope(nil, &mockToolProvider{
		name:  "temp",
		tools: []conversations.ToolDef{{Name: "temp_tool", Description: "tmp"}},
	})
	if r, _ := reg.ExecuteTool(context.Background(), conversations.ToolInvocation{ToolName: "temp_tool"}); r.IsError {
		t.Fatalf("expected temp_tool active before dispose, got %+v", r)
	}
	nilScopeDisp()
	if r, _ := reg.ExecuteTool(context.Background(), conversations.ToolInvocation{ToolName: "temp_tool"}); !r.IsError {
		t.Fatalf("expected temp_tool gone after dispose, got %+v", r)
	}

	// RegisterInScope with real Cordis Scope mirrors tool & auto-disposes on Scope.Dispose.
	subScope := c.RootScope().Fork("plugin:scoped-mod", extsdk.ScopeLevelHost)
	scopedProv := &mockToolProvider{
		name: "scoped",
		tools: []conversations.ToolDef{
			{Name: "", Description: "skip empty"},
			{Name: "scoped_op", Description: "Scoped op", Parameters: json.RawMessage(`{"type":"object"}`)},
		},
		dynamic: map[string]func(context.Context, conversations.ToolInvocation) (conversations.ToolResult, error){
			"scoped_op": func(_ context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
				if string(inv.Arguments) == `{"err":1}` {
					return conversations.ToolResult{}, errors.New("scoped fail")
				}
				return conversations.ToolResult{Content: "scoped-ok:" + inv.UserID}, nil
			},
		},
	}
	reg.RegisterInScope(subScope, scopedProv)
	// Replace same provider inside scope to exercise replace branch.
	reg.RegisterInScope(subScope, scopedProv)

	sRes, err := rt.Execute(context.Background(), extsdk.ToolInvocation{
		ToolName:  "scoped_op",
		Principal: extsdk.Principal{UserID: "u-99"},
	})
	if err != nil || sRes == nil || sRes.Content != "scoped-ok:u-99" {
		t.Fatalf("scoped runtime execute failed: %+v %v", sRes, err)
	}
	if _, err := rt.Execute(context.Background(), extsdk.ToolInvocation{
		ToolName:  "scoped_op",
		Arguments: json.RawMessage(`{"err":1}`),
	}); err == nil {
		t.Fatal("expected error from scoped_op error path")
	}

	if err := subScope.Dispose(context.Background()); err != nil {
		t.Fatalf("subScope.Dispose: %v", err)
	}
	if _, exists := rt.Lookup("scoped_op"); exists {
		t.Fatal("scoped_op should be removed from ToolRegistry after Scope.Dispose")
	}
	if r, _ := reg.ExecuteTool(context.Background(), conversations.ToolInvocation{ToolName: "scoped_op"}); !r.IsError {
		t.Fatalf("scoped_op should be unregistered after Scope.Dispose, got %+v", r)
	}
}

// --- 3. MCPService Streamable HTTP + PG17 + Scope Filtering Tests ---

type errBodyReader struct{}

func (errBodyReader) Read([]byte) (int, error) { return 0, errors.New("read failed") }
func (errBodyReader) Close() error             { return nil }

type nonFlusherWriter struct {
	header http.Header
	code   int
	buf    bytes.Buffer
}

func (w *nonFlusherWriter) Header() http.Header         { return w.header }
func (w *nonFlusherWriter) Write(p []byte) (int, error) { return w.buf.Write(p) }
func (w *nonFlusherWriter) WriteHeader(code int)        { w.code = code }

func TestMCPService_StreamableHTTP_Resources_And_RBACScopes(t *testing.T) {
	k := testkernel.NewTestKernel(t)
	ctx := context.Background()

	if err := tables.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}
	tblStore := tables.NewStore(k.Pool)

	spA := k.CreateSpace(t, "mcp-a", "MCP Space A")
	spB := k.CreateSpace(t, "mcp-b", "MCP Space B")
	member := k.CreateUser(t, "mcpmem", "mcpmem@test.local", "McpMem!2026", auth.RoleMember)
	k.GrantSpaceAccess(t, spA.Slug, member.User.ID, auth.PermRead)

	// Create one table in spA and one in spB.
	twsA, err := tblStore.CreateTable(ctx, tables.CreateTableInput{
		OrgID:   k.Org.ID,
		SpaceID: spA.ID,
		Slug:    "customers",
		Name:    "Customers",
	})
	if err != nil {
		t.Fatalf("CreateTable spA: %v", err)
	}
	if _, err := tblStore.CreateTable(ctx, tables.CreateTableInput{
		OrgID:   k.Org.ID,
		SpaceID: spB.ID,
		Slug:    "secrets",
		Name:    "Secrets",
	}); err != nil {
		t.Fatalf("CreateTable spB: %v", err)
	}

	c := extruntime.NewContainer()
	c.RootScope().RegisterResolver([]string{"custom-ext"}, mockResourceResolver{title: "Custom Item"})

	// Register a scope-gated tool to test RBAC scope filtering in both BuildCatalog and tools/list.
	c.RootScope().RegisterTool(extsdk.ToolSpec{
		Name:           "admin_only_tool",
		Description:    "Requires admin:write scope",
		RiskLevel:      extsdk.RiskL2,
		RequiredScopes: []string{"admin:write"},
	}, func(_ context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		switch string(req.Arguments) {
		case `{"mode":"nil"}`:
			return nil, nil
		case `{"mode":"err"}`:
			return nil, errors.New("tool exec error")
		case `{"mode":"iserr"}`:
			return &extsdk.ToolResult{Content: "soft failure", IsError: true}, nil
		case `{"mode":"text"}`:
			return &extsdk.ToolResult{Content: "plain text only"}, nil
		default:
			return &extsdk.ToolResult{Data: json.RawMessage(`{"status":"ok"}`)}, nil
		}
	})

	svc := NewMCPService(MCPService{
		Auth:      k.Auth,
		Store:     k.Store,
		Tables:    tblStore,
		Container: c,
	})
	defer svc.Close()

	// Verify MCPToolDefinitions returns 8 canonical tools.
	if defs := MCPToolDefinitions(); len(defs) != 8 {
		t.Fatalf("expected 8 MCPToolDefinitions, got %d", len(defs))
	}

	// BuildCatalog for member without admin:write scope excludes admin_only_tool and spB resources.
	memCtx := principalCtx(member, k.Org, "read")
	catMem := svc.BuildCatalog(memCtx, "")
	if catMem.EndpointURL != "http://localhost:8080/api/v1/mcp" {
		t.Fatalf("unexpected default endpoint URL: %s", catMem.EndpointURL)
	}
	for _, td := range catMem.Tools {
		if td.Name == "admin_only_tool" {
			t.Fatal("member without admin:write scope should not see admin_only_tool in catalog")
		}
	}
	foundTableA := false
	for _, r := range catMem.Resources {
		if strings.Contains(r.URI, spB.Slug) {
			t.Fatalf("ACL leak: member saw resource in forbidden space %s: %+v", spB.Slug, r)
		}
		if r.URI == "fdb://mcp-a/table/"+twsA.Table.Slug {
			foundTableA = true
		}
	}
	if !foundTableA {
		t.Fatalf("expected member to see spA table resource, got %+v", catMem.Resources)
	}

	// Owner with "*" scope sees admin_only_tool and both spaces.
	ownerCtx := principalCtx(k.Owner, k.Org, "*")
	catOwner := svc.BuildCatalog(ownerCtx, "https://fdb.example.com/")
	if catOwner.EndpointURL != "https://fdb.example.com/api/v1/mcp" {
		t.Fatalf("unexpected custom endpoint URL: %s", catOwner.EndpointURL)
	}
	hasAdminTool := false
	for _, td := range catOwner.Tools {
		if td.Name == "admin_only_tool" {
			hasAdminTool = true
		}
	}
	if !hasAdminTool {
		t.Fatal("owner with * scope should see admin_only_tool")
	}

	// Streamable HTTP protocol:
	// 1. POST initialize -> creates session ID header
	initBody := `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"test","version":"1.0"}}}`
	req := httptest.NewRequest(http.MethodPost, "/api/v1/mcp", strings.NewReader(initBody)).WithContext(ownerCtx)
	rec := httptest.NewRecorder()
	svc.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("initialize status=%d body=%s", rec.Code, rec.Body.String())
	}
	sessID := rec.Header().Get(MCPSessionHeader)
	if !strings.HasPrefix(sessID, "mcp-") {
		t.Fatalf("expected mcp-* session header, got %q", sessID)
	}

	// 2. Stateful POST tools/list with memberCtx (no admin:write) filters out admin_only_tool
	postRPC := func(ctx context.Context, sessionID, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPost, "/api/v1/mcp", strings.NewReader(body)).WithContext(ctx)
		if sessionID != "" {
			r.Header.Set(MCPSessionHeader, sessionID)
		}
		w := httptest.NewRecorder()
		svc.ServeHTTP(w, r)
		return w
	}

	// Send initialized notification for stateful session
	_ = postRPC(ownerCtx, sessID, `{"jsonrpc":"2.0","method":"notifications/initialized"}`)

	// Security regression test: member MUST NOT hijack owner's Mcp-Session-Id (POST/GET/DELETE -> 403).
	hijackPost := postRPC(memCtx, sessID, `{"jsonrpc":"2.0","id":30,"method":"resources/read","params":{"uri":"fdb://mcp-b/tables/table/secrets"}}`)
	if hijackPost.Code != http.StatusForbidden {
		t.Fatalf("expected 403 when member hijacks owner session on POST, got %d body=%s", hijackPost.Code, hijackPost.Body.String())
	}
	hijackGetReq := httptest.NewRequest(http.MethodGet, "/api/v1/mcp", nil).WithContext(memCtx)
	hijackGetReq.Header.Set(MCPSessionHeader, sessID)
	hijackGetRec := httptest.NewRecorder()
	svc.ServeHTTP(hijackGetRec, hijackGetReq)
	if hijackGetRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 when member hijacks owner session on GET, got %d", hijackGetRec.Code)
	}
	hijackDelReq := httptest.NewRequest(http.MethodDelete, "/api/v1/mcp", nil).WithContext(memCtx)
	hijackDelReq.Header.Set(MCPSessionHeader, sessID)
	hijackDelRec := httptest.NewRecorder()
	svc.ServeHTTP(hijackDelRec, hijackDelReq)
	if hijackDelRec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 when member hijacks owner session on DELETE, got %d", hijackDelRec.Code)
	}

	// Member initializes their own stateful MCP session.
	memInitRec := postRPC(memCtx, "", initBody)
	if memInitRec.Code != http.StatusOK {
		t.Fatalf("member initialize status=%d body=%s", memInitRec.Code, memInitRec.Body.String())
	}
	memSessID := memInitRec.Header().Get(MCPSessionHeader)
	if !strings.HasPrefix(memSessID, "mcp-") {
		t.Fatalf("expected member mcp-* session header, got %q", memSessID)
	}
	_ = postRPC(memCtx, memSessID, `{"jsonrpc":"2.0","method":"notifications/initialized"}`)

	// Stateless POST tools/list for member without admin:write
	recTools := postRPC(memCtx, "", `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`)
	if recTools.Code != http.StatusOK {
		t.Fatalf("stateless tools/list status=%d body=%s", recTools.Code, recTools.Body.String())
	}
	if strings.Contains(recTools.Body.String(), "admin_only_tool") {
		t.Fatalf("tools/list middleware failed to filter admin_only_tool: %s", recTools.Body.String())
	}

	// Stateful POST resources/list on member's own session
	recResList := postRPC(memCtx, memSessID, `{"jsonrpc":"2.0","id":3,"method":"resources/list","params":{}}`)
	if recResList.Code != http.StatusOK || !strings.Contains(recResList.Body.String(), "fdb://mcp-a/table/customers") {
		t.Fatalf("resources/list unexpected: status=%d body=%s", recResList.Code, recResList.Body.String())
	}

	// Stateful POST resources/read for table resource + custom resolver resource + forbidden space on member's session
	recReadTbl := postRPC(memCtx, memSessID, `{"jsonrpc":"2.0","id":4,"method":"resources/read","params":{"uri":"fdb://mcp-a/tables/table/customers"}}`)
	if recReadTbl.Code != http.StatusOK || !strings.Contains(recReadTbl.Body.String(), "Customers") {
		t.Fatalf("resources/read table failed: status=%d body=%s", recReadTbl.Code, recReadTbl.Body.String())
	}
	recReadCustom := postRPC(memCtx, memSessID, `{"jsonrpc":"2.0","id":5,"method":"resources/read","params":{"uri":"fdb://mcp-a/custom-ext/item/1"}}`)
	if recReadCustom.Code != http.StatusOK || !strings.Contains(recReadCustom.Body.String(), "Custom Item") {
		t.Fatalf("resources/read custom resolver failed: status=%d body=%s", recReadCustom.Code, recReadCustom.Body.String())
	}
	recReadForbid := postRPC(memCtx, memSessID, `{"jsonrpc":"2.0","id":6,"method":"resources/read","params":{"uri":"fdb://mcp-b/tables/table/secrets"}}`)
	if recReadForbid.Code == http.StatusOK && strings.Contains(recReadForbid.Body.String(), "Secrets") {
		t.Fatalf("ACL leak on resources/read for forbidden space: %s", recReadForbid.Body.String())
	}

	// Stateless POST tools/call exercising all dispatchRegisteredTool branches
	for _, tc := range []struct {
		args    string
		wantSub string
	}{
		{`{"mode":"json"}`, `"status":"ok"`},
		{`{"mode":"nil"}`, `"ok":true`},
		{`{"mode":"err"}`, `tool exec error`},
		{`{"mode":"iserr"}`, `soft failure`},
		{`{"mode":"text"}`, `plain text only`},
	} {
		rpc := `{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"admin_only_tool","arguments":` + tc.args + `}}`
		w := postRPC(ownerCtx, "", rpc)
		if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), tc.wantSub) {
			t.Fatalf("tools/call(%s) status=%d body=%s want=%s", tc.args, w.Code, w.Body.String(), tc.wantSub)
		}
	}

	// POST error edges: broken body reader -> 400; oversized body -> 413
	badReq := httptest.NewRequest(http.MethodPost, "/api/v1/mcp", errBodyReader{}).WithContext(ownerCtx)
	badRec := httptest.NewRecorder()
	svc.ServeHTTP(badRec, badReq)
	if badRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on unreadable body, got %d", badRec.Code)
	}

	hugeBody := bytes.NewReader(make([]byte, maxMCPRequestBytes+10))
	hugeReq := httptest.NewRequest(http.MethodPost, "/api/v1/mcp", hugeBody).WithContext(ownerCtx)
	hugeRec := httptest.NewRecorder()
	svc.ServeHTTP(hugeRec, hugeReq)
	if hugeRec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 on >4MiB body, got %d", hugeRec.Code)
	}

	// GET without session -> SSE keepalive stream; cancel ctx immediately so it returns cleanly.
	sseCtx, sseCancel := context.WithCancel(ownerCtx)
	sseCancel()
	sseReq := httptest.NewRequest(http.MethodGet, "/api/v1/mcp", nil).WithContext(sseCtx)
	sseRec := httptest.NewRecorder()
	svc.ServeHTTP(sseRec, sseReq)
	if sseRec.Code != http.StatusOK || !strings.Contains(sseRec.Body.String(), ": mcp stream ready") {
		t.Fatalf("expected SSE ready banner, got %d %q", sseRec.Code, sseRec.Body.String())
	}

	// Non-flusher writer on serveMCPKeepaliveSSE -> 500
	nfw := &nonFlusherWriter{header: make(http.Header)}
	serveMCPKeepaliveSSE(nfw, sseReq)
	if nfw.code != http.StatusInternalServerError {
		t.Fatalf("expected 500 for non-flusher writer, got %d", nfw.code)
	}

	// DELETE without session -> 204; DELETE with valid session -> 204 (via statusOverrideWriter); DELETE with unknown session -> 204
	delNoSess := httptest.NewRecorder()
	svc.ServeHTTP(delNoSess, httptest.NewRequest(http.MethodDelete, "/api/v1/mcp", nil))
	if delNoSess.Code != http.StatusNoContent {
		t.Fatalf("DELETE without session expected 204, got %d", delNoSess.Code)
	}
	delWithSess := httptest.NewRecorder()
	delReq := httptest.NewRequest(http.MethodDelete, "/api/v1/mcp", nil).WithContext(ownerCtx)
	delReq.Header.Set(MCPSessionHeader, sessID)
	svc.ServeHTTP(delWithSess, delReq)
	if delWithSess.Code != http.StatusNoContent {
		t.Fatalf("DELETE with session expected 204, got %d", delWithSess.Code)
	}
	delMemSess := httptest.NewRecorder()
	delMemReq := httptest.NewRequest(http.MethodDelete, "/api/v1/mcp", nil).WithContext(memCtx)
	delMemReq.Header.Set(MCPSessionHeader, memSessID)
	svc.ServeHTTP(delMemSess, delMemReq)
	if delMemSess.Code != http.StatusNoContent {
		t.Fatalf("DELETE member session expected 204, got %d", delMemSess.Code)
	}
	delUnknown := httptest.NewRecorder()
	delUnknownReq := httptest.NewRequest(http.MethodDelete, "/api/v1/mcp", nil)
	delUnknownReq.Header.Set(MCPSessionHeader, "mcp-nonexistent")
	svc.ServeHTTP(delUnknown, delUnknownReq)
	if delUnknown.Code != http.StatusNoContent {
		t.Fatalf("DELETE unknown session expected 204, got %d", delUnknown.Code)
	}

	// Unsupported HTTP method -> 405
	putRec := httptest.NewRecorder()
	svc.ServeHTTP(putRec, httptest.NewRequest(http.MethodPut, "/api/v1/mcp", nil))
	if putRec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("PUT expected 405, got %d", putRec.Code)
	}

	// Helper edge checks: mcpSDKJSONResult marshal error, mcpSDKErrorResult nil, statusOverrideWriter idempotent & passthrough, dispatchRegisteredTool nil registry
	if r := mcpSDKJSONResult(make(chan int)); !r.IsError {
		t.Fatal("expected IsError for unmarshalable channel")
	}
	if r := mcpSDKErrorResult(nil); !r.IsError || len(r.Content) == 0 {
		t.Fatal("expected IsError for nil error")
	}
	if r := (&MCPService{}).dispatchRegisteredTool(ctx, "x", nil); !r.IsError {
		t.Fatal("expected IsError for nil ToolRegistry")
	}
	recPass := httptest.NewRecorder()
	sow := &statusOverrideWriter{ResponseWriter: recPass}
	sow.WriteHeader(http.StatusBadRequest)
	sow.WriteHeader(http.StatusOK) // second call must be ignored
	if recPass.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 passthrough, got %d", recPass.Code)
	}
	if isMCPInitializePayload(nil) || isMCPInitializePayload([]byte(`{bad`)) {
		t.Fatal("empty/bad JSON should not be initialize payload")
	}

	// listAccessibleSpacesCompose with basic (non-extended) store + inactive user + unauth
	basicStore := &stubMemStore{spaces: []storage.Space{spA, spB}}
	if _, err := listAccessibleSpacesCompose(ctx, k.Auth, basicStore, auth.PermRead); !errors.Is(err, auth.ErrUnauthorized) {
		t.Fatalf("expected ErrUnauthorized, got %v", err)
	}
	inactivePrincipal := auth.Principal{
		User: auth.User{ID: member.User.ID, Status: "disabled", Role: auth.RoleMember},
		Org:  k.Org,
	}
	inactiveSpaces, err := listAccessibleSpacesCompose(auth.WithPrincipal(ctx, inactivePrincipal), k.Auth, basicStore, auth.PermRead)
	if err != nil || len(inactiveSpaces) != 0 {
		t.Fatalf("inactive user should get 0 spaces, got %v %v", inactiveSpaces, err)
	}
	basicList, err := listAccessibleSpacesCompose(memCtx, k.Auth, basicStore, "")
	if err != nil || len(basicList) != 1 || basicList[0].ID != spA.ID {
		t.Fatalf("basic store ACL filter expected only spA, got %+v %v", basicList, err)
	}
	if _, err := svc.readResource(ctx, "not-a-uri"); err == nil {
		t.Fatal("expected error for invalid URI")
	}
	if _, err := (&MCPService{}).readResource(ctx, "fdb://mcp-a/tables/table/customers"); err == nil {
		t.Fatal("expected error for nil Store in readResource")
	}
	// Close idempotency + nil receiver
	svc.Close()
	svc.Close()
	(*MCPService)(nil).Close()
}

// --- 4. SearchService Deep Edge Cases & Dedupe Tests ---

type errResolver struct {
	err error
}

func (e errResolver) CanResolve(uri extsdk.ResourceURI) bool { return uri.Provider == "broken-ext" }
func (e errResolver) ResolveResource(_ context.Context, _ extsdk.Principal, _ extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	return nil, e.err
}

type stubASRClient struct{}

func (stubASRClient) Transcribe(_ context.Context, _ meetings.TranscribeRequest) (*meetings.TranscribeResult, error) {
	return &meetings.TranscribeResult{
		Language:    "en",
		DurationSec: 60,
		Text:        "Discussed Q4 architecture milestones.",
		Segments: []meetings.TranscriptSegment{{
			StartMS:     0,
			EndMS:       5000,
			SpeakerID:   "spk_1",
			SpeakerName: "Alice",
			Text:        "Discussed Q4 architecture milestones.",
		}},
	}, nil
}

func TestSearchService_KBChunkDedupe_CapProviders_And_Helpers(t *testing.T) {
	k := testkernel.NewTestKernel(t)
	ctx := context.Background()

	if err := kb.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("kb.Migrate: %v", err)
	}
	if err := tables.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}
	if err := meetings.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("meetings.Migrate: %v", err)
	}
	if err := conversations.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("conversations.Migrate: %v", err)
	}
	if err := collab.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("collab.Migrate: %v", err)
	}

	meetSvc := meetings.NewService(k.Pool, k.EventBus)
	meetSvc.SetASRClient(stubASRClient{})
	convStore := conversations.NewPGStore(k.Pool)
	convSvc := conversations.NewService(convStore, nil, nil, nil)
	collabSvc := collab.NewService(k.Pool, k.EventBus)

	sp := k.CreateSpace(t, "dedupe-sp", "Dedupe Space")
	m1, err := meetSvc.TranscribeAndIngest(ctx, meetings.TranscribeInput{
		OrgID:       k.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		Title:       "Q4 Architecture Review",
		Source:      "upload",
		Filename:    "review.wav",
		MimeType:    "audio/wav",
		Audio:       []byte("RIFF0000WAVE"),
		ConsentMode: meetings.ConsentLocalPrivate,
		ConsentAck:  true,
		UserNotesMD: "Discussed Q4 architecture milestones.",
	})
	if err != nil {
		t.Fatalf("TranscribeAndIngest: %v", err)
	}
	c1, err := convSvc.CreateConversation(ctx, conversations.CreateConversationInput{
		OrgID:   k.Org.ID,
		SpaceID: sp.ID,
		Title:   "Release Planning Thread",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}

	c := extruntime.NewContainer()
	// Provide a CapSearchProvider and CapResourceResolver via generic Provide() (not SearchRegistry).
	capScope := c.RootScope().Fork("plugin:cap-only", extsdk.ScopeLevelHost)
	extruntime.Provide[extsdk.SearchProvider](capScope, extruntime.CapSearchProvider, mockSearchProvider{
		name: "cap-only-prov",
		hits: []extsdk.SearchHit{{
			URI:       "fdb://dedupe-sp/cap-only/item/99",
			Title:     "Cap Search Hit",
			Snippet:   "from generic capability",
			Provider:  "cap-only-prov",
			SpaceSlug: sp.Slug,
			Score:     0.8,
		}, {
			// Hit in an unpermitted space must be stripped by projectAndDedupeHits.
			URI:       "fdb://other-sp/cap-only/item/100",
			Title:     "Other Space Hit",
			Provider:  "cap-only-prov",
			SpaceSlug: "other-sp",
		}},
	})
	extruntime.Provide[extsdk.ResourceResolver](capScope, extruntime.CapResourceResolver, mockResourceResolver{title: "Cap Resolved Widget"})

	// Register a KB chunk provider + direct meeting & conversation hits to exercise mergeKBChunkHits dedupe!
	m2ID := uuid.NewString()
	c.RootScope().RegisterSearchProvider(mockSearchProvider{
		name: "synthetic-mix",
		hits: []extsdk.SearchHit{
			// Direct meeting hit (will cause duplicate KB meeting chunk for m1 to be skipped)
			{
				URI:       "fdb://dedupe-sp/meetings/meeting/" + m1.ID,
				Title:     m1.Title,
				Kind:      "meeting",
				Provider:  "meetings",
				SpaceSlug: sp.Slug,
				UpdatedAt: time.Now().UTC(),
				Metadata:  providers.SetHitHints(nil, "meetings", m1.ID, sp.ID, "/meetings/"+m1.ID),
			},
			// Direct conversation hit (will cause duplicate KB conv chunk for c1 to be skipped)
			{
				URI:       "fdb://dedupe-sp/conversations/conversation/" + c1.ID,
				Title:     c1.Title,
				Kind:      "conversation",
				Provider:  "conversations",
				SpaceSlug: sp.Slug,
				Metadata:  providers.SetHitHints(nil, "conversations", c1.ID, sp.ID, "/chat/"+c1.ID),
			},
			// KB chunk duplicating m1 -> must be deduplicated
			{
				URI:       "fdb://dedupe-sp/meetings/meeting/" + m1.ID,
				Snippet:   "duplicate meeting chunk",
				SpaceSlug: sp.Slug,
				Metadata: map[string]any{
					providers.MetaKeyKBChunk: true,
					providers.MetaKeySpaceID: sp.ID,
					providers.MetaKeyItemID:  "chunk-m1-dup",
					providers.MetaKeySrcProv: "meetings",
					providers.MetaKeySrcKind: "meeting",
				},
			},
			// KB chunk for a second meeting (m2ID) via internal .meetings/<uuid>.md with start_ms anchor -> promoted into meetings group!
			{
				URI:       "fdb://dedupe-sp/vfs/file/.meetings/" + m2ID + ".md",
				Snippet:   "discussed roadmap milestones",
				SpaceSlug: sp.Slug,
				Score:     0.88,
				Metadata: map[string]any{
					providers.MetaKeyKBChunk: true,
					providers.MetaKeySpaceID: sp.ID,
					providers.MetaKeyItemID:  "chunk-m2",
					providers.MetaKeySrcProv: "vfs",
					providers.MetaKeySrcKind: "file",
					providers.MetaKeyRelPath: ".meetings/" + m2ID + ".md",
					providers.MetaKeyAnchor:  map[string]any{"meeting_title": "Roadmap Sync", "start_ms": float64(45000)},
				},
			},
			// KB chunk duplicating c1 -> deduplicated
			{
				URI:       "fdb://dedupe-sp/conversations/conversation/" + c1.ID + "/msg-1",
				Snippet:   "dup conv chunk",
				SpaceSlug: sp.Slug,
				Metadata: map[string]any{
					providers.MetaKeyKBChunk: true,
					providers.MetaKeySpaceID: sp.ID,
					providers.MetaKeyItemID:  "chunk-c1-dup",
				},
			},
			// Two KB chunks from the same document path -> deduplicated to 1 document hit
			{
				URI:       "fdb://dedupe-sp/vfs/file/docs/spec.md#sec1",
				Snippet:   "**First** section snippet",
				SpaceSlug: sp.Slug,
				Metadata: map[string]any{
					providers.MetaKeyKBChunk: true,
					providers.MetaKeySpaceID: sp.ID,
					providers.MetaKeyItemID:  "chunk-doc-1",
					providers.MetaKeyRelPath: "docs/spec.md",
					providers.MetaKeyHeading: "# Spec Heading",
				},
			},
			{
				URI:       "fdb://dedupe-sp/vfs/file/docs/spec.md#sec2",
				Snippet:   "Second section snippet (same doc)",
				SpaceSlug: sp.Slug,
				Metadata: map[string]any{
					providers.MetaKeyKBChunk: true,
					providers.MetaKeySpaceID: sp.ID,
					providers.MetaKeyItemID:  "chunk-doc-2",
					providers.MetaKeyRelPath: "docs/spec.md",
				},
			},
		},
	})

	svc := &SearchService{
		Auth:          k.Auth,
		Store:         k.Store,
		Container:     c,
		Meetings:      meetSvc,
		Conversations: convSvc,
		Collab:        collabSvc,
	}

	ownerCtx := principalCtx(k.Owner, k.Org, "*")
	res, err := svc.Search(ownerCtx, "roadmap", "", sp.Slug, 100) // >50 clamps to 50
	if err != nil {
		t.Fatalf("Search: %v", err)
	}
	if res.Counts["meetings"] != 2 {
		t.Fatalf("expected 2 meetings (1 direct m1 + 1 promoted m2, m1 chunk deduped), got %d: %+v", res.Counts["meetings"], res.Groups["meetings"])
	}
	// Verify promoted m2 has #t=45000 anchor and ?t=45000 routeHint
	foundM2 := false
	for _, m := range res.Groups["meetings"] {
		if m.ID == m2ID {
			foundM2 = true
			if !strings.HasSuffix(m.URI, "#t=45000") || !strings.HasSuffix(m.RouteHint, "?t=45000") {
				t.Fatalf("expected start_ms anchor on promoted meeting, got URI=%s route=%s", m.URI, m.RouteHint)
			}
		}
	}
	if !foundM2 {
		t.Fatalf("promoted meeting %s not found in %+v", m2ID, res.Groups["meetings"])
	}
	if res.Counts["documents"] != 1 {
		t.Fatalf("expected 1 deduplicated document hit, got %d: %+v", res.Counts["documents"], res.Groups["documents"])
	}
	if res.Counts["extensions"] != 1 || res.Groups["extensions"][0].Title != "Cap Search Hit" {
		t.Fatalf("expected 1 cap-only extension hit (other-sp filtered), got %+v", res.Groups["extensions"])
	}

	// Resolve via CapResourceResolver fallback (when ResolverRegistry has no match).
	capResolved, err := svc.Resolve(ownerCtx, "fdb://dedupe-sp/custom-ext/widget/55#frag")
	if err != nil || !capResolved.Found || capResolved.Title != "Cap Resolved Widget" {
		t.Fatalf("CapResourceResolver fallback failed: %+v %v", capResolved, err)
	}

	// Resolver error propagation
	c.RootScope().RegisterResolver([]string{"broken-ext"}, errResolver{err: errors.New("resolver exploded")})
	if _, err := svc.Resolve(ownerCtx, "fdb://dedupe-sp/broken-ext/thing/1"); err == nil || !strings.Contains(err.Error(), "resolver exploded") {
		t.Fatalf("expected resolver error to propagate, got %v", err)
	}

	// resolveChunkTitleAndRoute fallback branches
	mCache := map[string]string{}
	cCache := map[string]string{}
	t1, r1 := svc.resolveChunkTitleAndRoute(ctx, sp.Slug, "fdb://dedupe-sp/meetings/meeting/"+m1.ID, "", "", "", mCache, cCache)
	if t1 != "Q4 Architecture Review" || r1 != "/meetings/"+m1.ID {
		t.Fatalf("meeting title lookup failed: %q %q", t1, r1)
	}
	// Cached hit
	t1Cached, _ := svc.resolveChunkTitleAndRoute(ctx, sp.Slug, "fdb://dedupe-sp/meetings/meeting/"+m1.ID, "", "", "", mCache, cCache)
	if t1Cached != "Q4 Architecture Review" {
		t.Fatalf("meeting cache hit failed: %q", t1Cached)
	}
	// Conversation title lookup + cache
	tc1, rc1 := svc.resolveChunkTitleAndRoute(ctx, sp.Slug, "fdb://dedupe-sp/conversations/conversation/"+c1.ID, "", "", "", mCache, cCache)
	if tc1 != "Release Planning Thread" || rc1 != "/chat/"+c1.ID {
		t.Fatalf("conv title lookup failed: %q %q", tc1, rc1)
	}
	tc1Cached, _ := svc.resolveChunkTitleAndRoute(ctx, sp.Slug, "fdb://dedupe-sp/conversations/conversation/"+c1.ID, "", "", "", mCache, cCache)
	if tc1Cached != "Release Planning Thread" {
		t.Fatalf("conv cache hit failed: %q", tc1Cached)
	}
	// Missing meeting fallbacks: metaTitle -> headingPath -> short token
	if title, _ := svc.resolveChunkTitleAndRoute(ctx, sp.Slug, "fdb://dedupe-sp/meetings/meeting/1234567890", "", "", "Meta Meet", mCache, cCache); title != "Meta Meet" {
		t.Fatalf("expected metaTitle, got %q", title)
	}
	if title, _ := svc.resolveChunkTitleAndRoute(ctx, sp.Slug, "fdb://dedupe-sp/meetings/meeting/1234567890", "## Heading Meet", "", "", mCache, cCache); title != "Heading Meet" {
		t.Fatalf("expected headingPath, got %q", title)
	}
	if title, _ := svc.resolveChunkTitleAndRoute(ctx, sp.Slug, "fdb://dedupe-sp/meetings/meeting/1234567890", "", "", "", mCache, cCache); title != "Meeting 12345678" {
		t.Fatalf("expected short token fallback, got %q", title)
	}
	// Document fallbacks: metaTitle, headingPath, non-UUID resourceID, UUID resourceID, "Document"
	if title, _ := svc.resolveChunkTitleAndRoute(ctx, sp.Slug, "fdb://dedupe-sp/vfs/file/readme.md", "", "", "**Bold** Title", mCache, cCache); title != "Bold Title" {
		t.Fatalf("expected stripped metaTitle, got %q", title)
	}
	if title, _ := svc.resolveChunkTitleAndRoute(ctx, sp.Slug, "fdb://dedupe-sp/vfs/file/readme.md", "# Section", "", "", mCache, cCache); title != "Section" {
		t.Fatalf("expected headingPath, got %q", title)
	}
	if title, _ := svc.resolveChunkTitleAndRoute(ctx, sp.Slug, "fdb://dedupe-sp/vfs/file/guide.md", "", "", "", mCache, cCache); title != "guide.md" {
		t.Fatalf("expected resourceID basename, got %q", title)
	}
	uid := uuid.NewString()
	if title, _ := svc.resolveChunkTitleAndRoute(ctx, sp.Slug, "fdb://dedupe-sp/vfs/note/"+uid, "", "", "", mCache, cCache); title != "Note "+uid[:8] {
		t.Fatalf("expected Kind+ShortToken for UUID, got %q", title)
	}
	if title, _ := svc.resolveChunkTitleAndRoute(ctx, sp.Slug, "not-a-uri", "", "", "", mCache, cCache); title != "Document" {
		t.Fatalf("expected Document fallback, got %q", title)
	}

	// extractAnchorStartMS branches
	if ms := extractAnchorStartMS(map[string]any{"start_ms": int64(12000)}); ms != 12000 {
		t.Fatalf("expected 12000, got %d", ms)
	}
	if ms := extractAnchorStartMS(map[string]any{"t": "t=30000"}); ms != 30000 {
		t.Fatalf("expected 30000 from t anchor, got %d", ms)
	}
	if ms := extractAnchorStartMS(nil); ms != 0 {
		t.Fatalf("expected 0 for nil anchorMeta, got %d", ms)
	}

	// ParseSearchTypes & exported wrappers
	allTypes := ParseSearchTypes("")
	if len(allTypes) != 12 {
		t.Fatalf("expected 12 default search types, got %d", len(allTypes))
	}
	customTypes := ParseSearchTypes("kb,table,records,project,meeting,chat,approval,workflow,app,skill,mcp,comment")
	if len(customTypes) != 12 {
		t.Fatalf("expected all 12 alias types parsed, got %d: %+v", len(customTypes), customTypes)
	}
	unknownTypes := ParseSearchTypes("nonexistent-only")
	if len(unknownTypes) != 12 {
		t.Fatalf("unknown-only filter should fall back to all 12 types, got %d", len(unknownTypes))
	}
	if !IsInternalMeetingPath(".meetings/abc.md") || IsInternalMeetingPath("docs/abc.md") {
		t.Fatal("IsInternalMeetingPath mismatch")
	}
	if DocumentDedupeKey("sp1", "docs/a.md", "") == "" || StripMarkdown("**hello**") != "hello" {
		t.Fatal("DocumentDedupeKey/StripMarkdown mismatch")
	}

	// Nil-store Search & Resolve guards
	nilStoreSvc := &SearchService{}
	emptyRes, err := nilStoreSvc.Search(ctx, "q", "", "any-space", 0)
	if err != nil || emptyRes.Total != 0 {
		t.Fatalf("nil store search should return empty result, got %+v %v", emptyRes, err)
	}
	if _, err := nilStoreSvc.Resolve(ctx, "fdb://sp/vfs/file/a.md"); err == nil {
		t.Fatal("nil store resolve should return error")
	}
	// Ensure io import stays used cleanly via errBodyReader
	var _ io.ReadCloser = errBodyReader{}
}
