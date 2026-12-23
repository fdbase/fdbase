package testkernel_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// acmeNotesPlugin is a realistic self-contained single-plugin TDD fixture mounting:
//   - HTTP routes under /api/v1/ext/routes/ext-acme-notes/{space}/notes (enforcing Space ACL)
//   - Unified Agent+MCP Tool (acme_notes_list)
//   - fdb:// ResourceResolver (ext:ext-acme-notes)
//   - Federated SearchProvider (ext-acme-notes-search)
//   - CloudEvents v1.0 subscriber (resource.upserted)
//   - ApprovalHook (ext-acme-notes:*)
//   - SpaceDeleteHook (veto when protected note exists, cleanup otherwise)
type acmeNotesPlugin struct {
	mu             sync.RWMutex
	notes          map[string]map[string]string // spaceSlug -> noteID -> title
	protectedSpace string                       // spaceID vetoed on delete
	eventsSeen     []string
	approvalsSeen  []string
	deletedSpaces  []string
	lifoEvents     []string
	disposedCount  atomic.Int32
}

func newAcmeNotesPlugin() *acmeNotesPlugin {
	return &acmeNotesPlugin{
		notes: map[string]map[string]string{
			"space-alpha": {"note-1": "Q1 Revenue Forecast"},
			"space-beta":  {"note-2": "Confidential M&A Plan"},
		},
	}
}

func (p *acmeNotesPlugin) Manifest() extsdk.ManifestV2 {
	return extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "com.acme.ext-acme-notes",
		Slug:          "ext-acme-notes",
		Version:       "1.0.0",
		Name:          map[string]string{"en": "Acme Notes", "zh-CN": "Acme 笔记"},
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin},
		Provides:      []string{"acme.notes.v1"},
		Events: &extsdk.EventHooks{
			Subscribes: []string{extsdk.EventResourceUpserted},
			Emits:      []string{"acme.note.created"},
		},
	}
}

func (p *acmeNotesPlugin) Apply(s *extruntime.Scope) error {
	s.Defer(func(context.Context) error {
		p.mu.Lock()
		p.lifoEvents = append(p.lifoEvents, "1-opened")
		p.mu.Unlock()
		p.disposedCount.Add(1)
		return nil
	})

	// 1. Dynamic HTTP route enforcing real Layer 1 Auth + Space ACL via KernelFacade.Authorize.
	s.MountRoute("/api/v1/ext/routes/ext-acme-notes", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		trimmed := strings.TrimPrefix(r.URL.Path, "/api/v1/ext/routes/ext-acme-notes/")
		parts := strings.Split(strings.Trim(trimmed, "/"), "/")
		if len(parts) < 2 || parts[1] != "notes" {
			http.NotFound(w, r)
			return
		}
		spaceSlug := parts[0]
		principal, err := s.Kernel().Authorize(r.Context(), spaceSlug, "notes:read")
		if err != nil {
			if errors.Is(err, testkernel.ErrUnauthorized) {
				http.Error(w, `{"error":"unauthorized"}`, http.StatusUnauthorized)
				return
			}
			http.Error(w, `{"error":"forbidden"}`, http.StatusForbidden)
			return
		}

		p.mu.RLock()
		spaceNotes := p.notes[spaceSlug]
		p.mu.RUnlock()

		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"space": spaceSlug,
			"actor": principal.UserID,
			"notes": spaceNotes,
		})
	}))

	// 2. Unified Agent + MCP Tool
	s.RegisterTool(extsdk.ToolSpec{
		Name:        "acme_notes_list",
		Description: "List notes in a space",
		RiskLevel:   extsdk.RiskL0,
		ReadOnly:    true,
	}, func(_ context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		p.mu.RLock()
		spaceNotes := p.notes[req.SpaceSlug]
		p.mu.RUnlock()
		raw, _ := json.Marshal(spaceNotes)
		return &extsdk.ToolResult{
			Content: "listed notes for " + req.SpaceSlug,
			Data:    raw,
		}, nil
	})

	// 3. fdb:// ResourceResolver
	s.RegisterResolver([]string{"ext:ext-acme-notes"}, p)

	// 4. Federated SearchProvider
	s.RegisterSearchProvider(p, extruntime.WithSearchKinds("note"), extruntime.WithSearchPriority(80))

	// 5. CloudEvents v1.0 Subscriber
	s.OnEvent(extsdk.EventResourceUpserted, func(_ context.Context, evt *extsdk.DomainEvent) error {
		p.mu.Lock()
		p.eventsSeen = append(p.eventsSeen, evt.Type+":"+evt.SubjectURI)
		p.mu.Unlock()
		return nil
	})

	// 6. ApprovalHook
	s.RegisterApprovalHook(p)

	// 7. SpaceDeleteHook (vetoes protected space; cleans up normal spaces)
	s.RegisterSpaceDeleteHook(extsdk.SpaceDeleteHookFunc{
		Name: "ext-acme-notes",
		Fn: func(_ context.Context, spaceID, orgID string) error {
			p.mu.Lock()
			defer p.mu.Unlock()
			if p.protectedSpace != "" && p.protectedSpace == spaceID {
				return errors.New("cannot delete space with protected acme notes")
			}
			p.deletedSpaces = append(p.deletedSpaces, spaceID)
			return nil
		},
	})

	s.Defer(func(context.Context) error {
		p.mu.Lock()
		p.lifoEvents = append(p.lifoEvents, "2-closed")
		p.mu.Unlock()
		return nil
	})
	return nil
}

// ResourceResolver implementation
func (p *acmeNotesPlugin) CanResolve(uri extsdk.ResourceURI) bool {
	return uri.Provider == "ext:ext-acme-notes" && uri.Kind == "note"
}

func (p *acmeNotesPlugin) ResolveResource(_ context.Context, _ extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	p.mu.RLock()
	title, ok := p.notes[uri.Space][uri.ResourceID]
	p.mu.RUnlock()
	if !ok {
		return nil, extruntime.ErrResolverNotFound
	}
	return &extsdk.ResolvedResource{
		URI:       uri.Format(),
		Title:     title,
		Kind:      uri.Kind,
		Provider:  uri.Provider,
		SpaceSlug: uri.Space,
	}, nil
}

// SearchProvider implementation
func (p *acmeNotesPlugin) SearchProviderName() string { return "ext-acme-notes-search" }

func (p *acmeNotesPlugin) Search(_ context.Context, _ extsdk.Principal, q extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
	p.mu.RLock()
	defer p.mu.RUnlock()
	needle := strings.ToLower(q.Query)
	var hits []extsdk.SearchHit
	for sp, notes := range p.notes {
		for id, title := range notes {
			if strings.Contains(strings.ToLower(title), needle) {
				hits = append(hits, extsdk.SearchHit{
					URI:       "fdb://" + sp + "/ext:ext-acme-notes/note/" + id,
					Title:     title,
					Kind:      "note",
					Provider:  "ext:ext-acme-notes",
					SpaceSlug: sp,
					Score:     1.0,
				})
			}
		}
	}
	return &extsdk.SearchResponse{Hits: hits, TotalHint: len(hits)}, nil
}

// ApprovalHook implementation
func (p *acmeNotesPlugin) HandlesApprovalKind(kind string) bool {
	return strings.HasPrefix(kind, "ext-acme-notes:")
}

func (p *acmeNotesPlugin) OnApprovalDecided(_ context.Context, evt extsdk.ApprovalEvent) error {
	p.mu.Lock()
	p.approvalsSeen = append(p.approvalsSeen, evt.Kind+"="+evt.Status)
	p.mu.Unlock()
	return nil
}

func TestNewTestKernel_SinglePluginTDD_FullLifecycleAndSpaceACL(t *testing.T) {
	bootStart := time.Now()
	k := testkernel.NewTestKernel(t)
	bootElapsed := time.Since(bootStart)
	t.Logf("TestKernel booted isolated PG17 + L1/L2 kernel in %v", bootElapsed)

	// 1. Assert ZERO Layer 3 tables & zero pgvector extension in isolated PG17 DB.
	k.AssertZeroL3Tables(t)

	// 2. Create two isolated spaces and a regular member 'alice' granted ONLY space-alpha.
	spaceAlpha := k.CreateSpace(t, "space-alpha", "Space Alpha")
	spaceBeta := k.CreateSpace(t, "space-beta", "Space Beta", testkernel.WithSpaceModelPolicy("local_only"))
	spaceEphemeral := k.CreateSpace(t, "space-ephemeral", "Space Ephemeral")
	alice := k.CreateUser(t, "alice", "alice@testkernel.local", "AliceStrongPass!2026", "member")
	k.GrantSpaceAccess(t, spaceAlpha.Slug, alice.User.ID, "write")

	// 3. Observe MCP tools/list_changed notifications and mount the self-contained test plugin.
	var mcpChanges atomic.Int32
	unsubMCP := k.Container.Tools().OnToolsChanged(func(_ uint64, _ []extsdk.ToolSpec) {
		mcpChanges.Add(1)
	})
	defer unsubMCP()

	plugin := newAcmeNotesPlugin()
	k.MountPlugin(t, plugin)

	// 4. HTTP Route + Space ACL 403 isolation:
	//    - Unauthenticated -> 401
	//    - Alice on space-alpha (granted) -> 200 with note data
	//    - Alice on space-beta (NOT granted) -> 403 Forbidden!
	//    - Owner on space-beta -> 200
	respUnauth, _ := k.DoRequest(t, http.MethodGet, "/api/v1/ext/routes/ext-acme-notes/space-alpha/notes", nil, "", nil, nil)
	if respUnauth.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated plugin route expected 401, got %d", respUnauth.StatusCode)
	}

	respAlpha, rawAlpha := k.AuthRequest(t, alice, http.MethodGet, "/api/v1/ext/routes/ext-acme-notes/space-alpha/notes", nil)
	if respAlpha.StatusCode != http.StatusOK || !strings.Contains(string(rawAlpha), "Q1 Revenue Forecast") {
		t.Fatalf("alice GET space-alpha notes expected 200 with forecast, got %d: %s", respAlpha.StatusCode, rawAlpha)
	}

	respBetaAlice, rawBetaAlice := k.AuthRequest(t, alice, http.MethodGet, "/api/v1/ext/routes/ext-acme-notes/space-beta/notes", nil)
	if respBetaAlice.StatusCode != http.StatusForbidden {
		t.Fatalf("Space ACL violation: alice GET space-beta notes expected 403, got %d: %s", respBetaAlice.StatusCode, rawBetaAlice)
	}

	respBetaOwner, rawBetaOwner := k.AuthRequest(t, k.Owner, http.MethodGet, "/api/v1/ext/routes/ext-acme-notes/space-beta/notes", nil)
	if respBetaOwner.StatusCode != http.StatusOK {
		t.Fatalf("owner GET space-beta notes expected 200, got %d: %s", respBetaOwner.StatusCode, rawBetaOwner)
	}
	var betaPayload struct {
		Space string            `json:"space"`
		Notes map[string]string `json:"notes"`
	}
	if err := json.Unmarshal(rawBetaOwner, &betaPayload); err != nil || betaPayload.Notes["note-2"] != "Confidential M&A Plan" {
		t.Fatalf("unexpected owner space-beta payload: %s (err=%v)", rawBetaOwner, err)
	}

	// 5. Unified ToolProvider + MCP list_changed verification.
	if mcpChanges.Load() != 1 {
		t.Fatalf("expected 1 MCP OnToolsChanged notification on MountPlugin, got %d", mcpChanges.Load())
	}
	toolRes, err := k.Container.Tools().Execute(context.Background(), extsdk.ToolInvocation{
		ToolName:  "acme_notes_list",
		Principal: k.PrincipalOf(alice),
		SpaceSlug: spaceAlpha.Slug,
	})
	if err != nil || !strings.Contains(string(toolRes.Data), "Q1 Revenue Forecast") {
		t.Fatalf("Tool execute failed: res=%+v err=%v", toolRes, err)
	}

	// 6. ResourceResolver verification.
	noteURI, err := extsdk.ParseURI("fdb://space-alpha/ext:ext-acme-notes/note/note-1#heading=summary")
	if err != nil {
		t.Fatalf("ParseURI: %v", err)
	}
	resolved, err := k.Container.Resolvers().Resolve(context.Background(), k.PrincipalOf(alice), noteURI)
	if err != nil || resolved.Title != "Q1 Revenue Forecast" {
		t.Fatalf("Resolve failed: res=%+v err=%v", resolved, err)
	}

	// 7. Federated SearchProvider verification.
	searchRes, err := k.Container.Search().Search(context.Background(), k.PrincipalOf(k.Owner), extsdk.SearchQuery{
		Query: "forecast",
		Kinds: []string{"note"},
	})
	if err != nil || len(searchRes.Hits) != 1 || searchRes.Hits[0].Title != "Q1 Revenue Forecast" {
		t.Fatalf("Search failed: res=%+v err=%v", searchRes, err)
	}

	// 8. CloudEvents v1.0 subscriber verification.
	evt, err := extsdk.NewDomainEvent("evt-tk-1", extsdk.EventResourceUpserted, "testkernel", k.Org.ID, spaceAlpha.ID, noteURI.Format(), map[string]any{"rev": "v1"})
	if err != nil {
		t.Fatal(err)
	}
	if err := k.Container.Events().Publish(context.Background(), evt); err != nil {
		t.Fatalf("Publish CloudEvent: %v", err)
	}
	plugin.mu.RLock()
	if len(plugin.eventsSeen) != 1 || !strings.Contains(plugin.eventsSeen[0], "note-1") {
		plugin.mu.RUnlock()
		t.Fatalf("expected CloudEvent delivered to plugin, got %v", plugin.eventsSeen)
	}
	plugin.mu.RUnlock()

	// 9. ApprovalHook verification.
	if err := k.Container.ApprovalHooks().Dispatch(context.Background(), extsdk.ApprovalEvent{
		ApprovalID: "apv-tk-1",
		Kind:       "ext-acme-notes:publish",
		SpaceID:    spaceAlpha.ID,
		Status:     "approved",
		DecidedAt:  time.Now().UTC(),
	}); err != nil {
		t.Fatalf("ApprovalHooks.Dispatch: %v", err)
	}
	plugin.mu.RLock()
	if len(plugin.approvalsSeen) != 1 || plugin.approvalsSeen[0] != "ext-acme-notes:publish=approved" {
		plugin.mu.RUnlock()
		t.Fatalf("expected ApprovalHook delivery, got %v", plugin.approvalsSeen)
	}
	plugin.mu.RUnlock()

	// 10. SpaceDeleteHook end-to-end through real HTTP DELETE /api/v1/spaces/{slug}:
	//     a) Protected space is VETOED (HTTP error, space remains intact in PG17).
	//     b) Unprotected space runs plugin cleanup hook and deletes cleanly (HTTP 200 -> 404).
	plugin.mu.Lock()
	plugin.protectedSpace = spaceBeta.ID
	plugin.mu.Unlock()

	respVeto, _ := k.AuthRequest(t, k.Owner, http.MethodDelete, "/api/v1/spaces/"+spaceBeta.Slug, nil)
	if respVeto.StatusCode == http.StatusOK {
		t.Fatalf("expected SpaceDeleteHook veto to block DELETE %s, got 200", spaceBeta.Slug)
	}
	respStillThere, _ := k.AuthRequest(t, k.Owner, http.MethodGet, "/api/v1/spaces/"+spaceBeta.Slug, nil)
	if respStillThere.StatusCode != http.StatusOK {
		t.Fatalf("expected vetoed space %s to still exist (200), got %d", spaceBeta.Slug, respStillThere.StatusCode)
	}

	respDel, rawDel := k.AuthRequest(t, k.Owner, http.MethodDelete, "/api/v1/spaces/"+spaceEphemeral.Slug, nil)
	if respDel.StatusCode != http.StatusOK {
		t.Fatalf("DELETE unprotected space %s expected 200, got %d: %s", spaceEphemeral.Slug, respDel.StatusCode, rawDel)
	}
	plugin.mu.RLock()
	if len(plugin.deletedSpaces) != 1 || plugin.deletedSpaces[0] != spaceEphemeral.ID {
		plugin.mu.RUnlock()
		t.Fatalf("expected SpaceDeleteHook to record %s, got %v", spaceEphemeral.ID, plugin.deletedSpaces)
	}
	plugin.mu.RUnlock()

	// 11. Unmount plugin -> assert 100% LIFO zero-residue teardown across ALL contracts & HTTP routes!
	k.UnmountPlugin(t, "ext-acme-notes")

	plugin.mu.RLock()
	if got := strings.Join(plugin.lifoEvents, ","); got != "2-closed,1-opened" {
		plugin.mu.RUnlock()
		t.Fatalf("expected strict LIFO teardown order [2-closed,1-opened], got %q", got)
	}
	plugin.mu.RUnlock()

	if mcpChanges.Load() != 2 {
		t.Fatalf("expected 2nd MCP OnToolsChanged notification on UnmountPlugin, got %d", mcpChanges.Load())
	}
	respAfter, _ := k.AuthRequest(t, k.Owner, http.MethodGet, "/api/v1/ext/routes/ext-acme-notes/space-alpha/notes", nil)
	if respAfter.StatusCode != http.StatusNotFound {
		t.Fatalf("expected 404 on unmounted plugin route, got %d", respAfter.StatusCode)
	}
	if _, err := k.Container.Resolvers().Resolve(context.Background(), k.PrincipalOf(k.Owner), noteURI); !errors.Is(err, extruntime.ErrResolverNotFound) {
		t.Fatalf("expected ErrResolverNotFound after unmount, got %v", err)
	}
	// After unmount, deleting space-beta succeeds with zero residual SpaceDeleteHook!
	respBetaDel, rawBetaDel := k.AuthRequest(t, k.Owner, http.MethodDelete, "/api/v1/spaces/"+spaceBeta.Slug, nil)
	if respBetaDel.StatusCode != http.StatusOK {
		t.Fatalf("DELETE %s after plugin unmount expected 200, got %d: %s", spaceBeta.Slug, respBetaDel.StatusCode, rawBetaDel)
	}

	// Re-verify zero Layer 3 tables at end of test.
	k.AssertZeroL3Tables(t)
}

func TestNewTestKernel_AutoCleanupOnSubtestExit(t *testing.T) {
	p := newAcmeNotesPlugin()

	t.Run("mount-and-exit", func(t *testing.T) {
		k := testkernel.NewTestKernel(t)
		k.MountPlugin(t, p)
		if !k.Container.IsActive("ext-acme-notes") {
			t.Fatal("expected plugin active inside subtest")
		}
	})

	if p.disposedCount.Load() != 1 {
		t.Fatalf("expected MountPlugin t.Cleanup to dispose plugin scope once on subtest exit, got %d", p.disposedCount.Load())
	}
}

type sdkOnlyTestPlugin struct{}

func (sdkOnlyTestPlugin) ManifestV2() extsdk.ManifestV2 {
	return extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "com.acme.ext-sdk-only",
		Slug:          "ext-sdk-only",
		Version:       "1.0.0",
		Name:          map[string]string{"en": "SDK Only"},
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin},
	}
}

func (sdkOnlyTestPlugin) Apply(host extsdk.PluginHost) error {
	host.MountRoute("/api/v1/ext/routes/ext-sdk-only", http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"sdk":true}`))
	}))
	return nil
}

func TestNewTestKernel_KernelFacadeAndSDKPlugin(t *testing.T) {
	k := testkernel.NewTestKernel(t, testkernel.WithPGCapabilities("pg.extension:pg_trgm"))
	if !k.Container.HasPGCapability("pg.extension:pg_trgm") {
		t.Fatal("expected PG capability pg.extension:pg_trgm advertised")
	}

	ctx := context.Background()
	// Secrets Vault envelope encryption roundtrip via KernelFacade.
	if err := k.KernelFacade.Secrets().SetSecret(ctx, "acme.token", "super-secret-token"); err != nil {
		t.Fatalf("SetSecret: %v", err)
	}
	got, err := k.KernelFacade.Secrets().GetSecret(ctx, "acme.token")
	if err != nil || got != "super-secret-token" {
		t.Fatalf("GetSecret = (%q, %v), want super-secret-token", got, err)
	}
	if err := k.KernelFacade.Secrets().DeleteSecret(ctx, "acme.token"); err != nil {
		t.Fatalf("DeleteSecret: %v", err)
	}
	if _, err := k.KernelFacade.Secrets().GetSecret(ctx, "acme.token"); err == nil {
		t.Fatal("expected error reading deleted secret")
	}

	// SafeFS (os.Root) blocks path traversal.
	sp := k.CreateSpace(t, "space-fs", "FS Space", testkernel.WithSpaceKind("project"))
	sfs, err := k.KernelFacade.SpaceRoot(ctx, sp.ID)
	if err != nil {
		t.Fatalf("SpaceRoot: %v", err)
	}
	if _, err := sfs.Open("../escape.txt"); err == nil {
		t.Fatal("expected os.Root to reject path traversal")
	}
	if _, err := k.KernelFacade.SpaceRoot(ctx, "../evil"); err == nil {
		t.Fatal("expected invalid spaceID to be rejected")
	}

	// ScopedDB metadata handle (never leaks *pgxpool.Pool).
	sdb, err := k.KernelFacade.ScopedDB(ctx)
	if err != nil || sdb.SchemaName() != "public" {
		t.Fatalf("ScopedDB = (%+v, %v)", sdb, err)
	}

	// Mount public extsdk.Plugin via MountSDKPlugin and verify HTTP route + bearer auth.
	k.MountSDKPlugin(t, sdkOnlyTestPlugin{})
	resp, raw := k.DoRequest(t, http.MethodGet, "/api/v1/ext/routes/ext-sdk-only/ping", nil, k.Owner.BearerToken, nil, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"sdk":true`) {
		t.Fatalf("GET sdk-only route expected 200, got %d: %s", resp.StatusCode, raw)
	}
	k.UnmountPlugin(t, "ext-sdk-only")
}
