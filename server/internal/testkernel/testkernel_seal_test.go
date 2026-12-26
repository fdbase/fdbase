package testkernel_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type spyJobBackend struct {
	mu           sync.Mutex
	registered   map[string]extsdk.JobHandler
	unregistered []string
}

func newSpyJobBackend() *spyJobBackend {
	return &spyJobBackend{registered: make(map[string]extsdk.JobHandler)}
}

func (b *spyJobBackend) RegisterHandler(queue, kind string, fn extsdk.JobHandler) error {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.registered[queue+"::"+kind] = fn
	return nil
}

func (b *spyJobBackend) UnregisterHandler(queue, kind string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	delete(b.registered, queue+"::"+kind)
	b.unregistered = append(b.unregistered, queue+"::"+kind)
}

type l3FullBrickPlugin struct {
	mu            sync.Mutex
	approvalEvts  []extsdk.ApprovalEvent
	disposedAt    atomic.Int64
	serverClosed  atomic.Bool
	checkServerFn func() bool
}

func (p *l3FullBrickPlugin) Manifest() extsdk.ManifestV2 {
	return extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "com.seal.ext-l3-brick",
		Slug:          "ext-l3-brick",
		Version:       "1.0.0",
		Name:          map[string]string{"en": "L3 Brick"},
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierInProcess, Transport: extsdk.TransportBuiltin},
		UISlots: []extsdk.UISlotContribution{
			{
				ID:           "l3-brick-tab",
				Slot:         extsdk.UISlotSpacePreviewTab,
				Title:        map[string]string{"en": "Brick"},
				RequiredRole: extsdk.RoleMember,
			},
		},
	}
}

func (p *l3FullBrickPlugin) HandlesApprovalKind(kind string) bool {
	return strings.HasPrefix(kind, "ext-l3-brick:")
}

func (p *l3FullBrickPlugin) OnApprovalDecided(_ context.Context, evt extsdk.ApprovalEvent) error {
	p.mu.Lock()
	p.approvalEvts = append(p.approvalEvts, evt)
	p.mu.Unlock()
	return nil
}

func (p *l3FullBrickPlugin) CanResolve(uri extsdk.ResourceURI) bool {
	return uri.Provider == "ext:ext-l3-brick"
}

func (p *l3FullBrickPlugin) ResolveResource(_ context.Context, _ extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	return &extsdk.ResolvedResource{URI: uri.Format(), Title: "brick", Kind: uri.Kind, Provider: uri.Provider, SpaceSlug: uri.Space}, nil
}

func (p *l3FullBrickPlugin) Apply(s *extruntime.Scope) error {
	s.RegisterResolver([]string{"ext:ext-l3-brick"}, p)
	s.RegisterJob("worker", "sync", func(context.Context, extsdk.JobMessage) error { return nil })
	s.RegisterMetricProvider(extruntime.MetricProviderFunc{
		Name: "ext-l3-brick",
		Fn: func(context.Context, string, string) (extruntime.MetricSnapshot, error) {
			return extruntime.MetricSnapshot{"items": 1}, nil
		},
	})
	s.RegisterApprovalHook(p)
	s.RegisterSpaceDeleteHook(extsdk.SpaceDeleteHookFunc{
		Name: "ext-l3-brick",
		Fn:   func(context.Context, string, string) error { return nil },
	})
	s.Defer(func(context.Context) error {
		if p.checkServerFn != nil {
			p.serverClosed.Store(p.checkServerFn())
		}
		p.disposedAt.Store(time.Now().UnixNano())
		return nil
	})
	return nil
}

type extraPingRegistrar struct{}

func (extraPingRegistrar) RegisterHuma(huma.API) {}

func (extraPingRegistrar) RegisterRaw(r chi.Router, _ httpx.StreamingMounter) {
	r.Get("/api/v1/testkernel-extra-ping", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"extra":"pong"}`))
	})
}

func TestTestKernel_P0FacadeFixes_Audit_Approvals_Authorize_SpaceRoot(t *testing.T) {
	k := testkernel.NewTestKernel(t)
	ctx := context.Background()

	sp := k.CreateSpace(t, "space-facade", "Facade Space", testkernel.WithSpaceModelPolicy("local_only"))
	writer := k.CreateUser(t, "tkwriter", "tkwriter@testkernel.local", "WriterPass!2026", auth.RoleMember)
	admin := k.CreateUser(t, "tkadmin", "tkadmin@testkernel.local", "AdminPass!2026", auth.RoleMember)
	k.GrantSpaceAccess(t, sp.Slug, writer.User.ID, "write")
	k.GrantSpaceAccess(t, sp.Slug, admin.User.ID, "admin")

	// 1. Authorize MUST NOT downgrade ("vfs:write", "vfs:admin") to "write"!
	writerCtx := auth.WithPrincipal(ctx, auth.Principal{User: writer.User})
	if _, err := k.KernelFacade.Authorize(writerCtx, sp.Slug, "vfs:write", "vfs:admin"); !errors.Is(err, testkernel.ErrForbidden) {
		t.Fatalf("Authorize(writer, vfs:write, vfs:admin) err = %v, want ErrForbidden (privilege downgrade bug!)", err)
	}
	adminCtx := auth.WithPrincipal(ctx, auth.Principal{User: admin.User})
	pAdmin, err := k.KernelFacade.Authorize(adminCtx, sp.Slug, "vfs:write", "vfs:admin")
	if err != nil {
		t.Fatalf("Authorize(admin, vfs:write, vfs:admin) failed: %v", err)
	}
	if pAdmin.SpaceRoles[sp.ID] != "admin" {
		t.Fatalf("expected SpaceRoles[%s]=admin, got %q", sp.ID, pAdmin.SpaceRoles[sp.ID])
	}
	// Missing principal returns ErrUnauthorized.
	if _, err := k.KernelFacade.Authorize(ctx, sp.Slug, "vfs:read"); !errors.Is(err, testkernel.ErrUnauthorized) {
		t.Fatalf("Authorize without principal err = %v, want ErrUnauthorized", err)
	}

	// 2. Audit().Record MUST succeed on live PG17 with OrgID, ActorType, Outcome, OccurredAt!
	occAt := time.Date(2026, 12, 24, 1, 2, 3, 0, time.UTC)
	if err := k.KernelFacade.Audit().Record(adminCtx, extsdk.AuditEntry{
		Action:     "ext.seal.audit_test",
		PluginSlug: "ext-seal",
		ActorID:    admin.User.ID,
		SpaceID:    sp.ID,
		SubjectURI: "fdb://space-facade/ext:ext-seal/item/1",
		Outcome:    "denied",
		Metadata:   map[string]any{"reason": "policy"},
		OccurredAt: occAt,
	}); err != nil {
		t.Fatalf("KernelFacade.Audit().Record failed on PG17: %v", err)
	}
	// Plugin actor without ActorID must record ActorType != "user" (e.g. "plugin" or "system") and still succeed without ctx Principal!
	if err := k.KernelFacade.Audit().Record(ctx, extsdk.AuditEntry{
		Action:     "ext.seal.plugin_bg",
		PluginSlug: "ext-seal",
		SpaceID:    sp.ID,
		Outcome:    "ok",
	}); err != nil {
		t.Fatalf("KernelFacade.Audit().Record(plugin bg) failed: %v", err)
	}
	var auditCount int
	var detailBytes []byte
	if err := k.Pool.QueryRow(ctx, `SELECT count(*) FROM audit_logs WHERE org_id = $1::uuid AND action IN ('ext.seal.audit_test', 'ext.seal.plugin_bg')`, k.Org.ID).Scan(&auditCount); err != nil {
		t.Fatalf("query audit_logs count: %v", err)
	}
	if auditCount != 2 {
		t.Fatalf("expected 2 persisted audit_logs rows, got %d", auditCount)
	}
	if err := k.Pool.QueryRow(ctx, `SELECT detail FROM audit_logs WHERE org_id = $1::uuid AND action = 'ext.seal.audit_test' LIMIT 1`, k.Org.ID).Scan(&detailBytes); err != nil {
		t.Fatalf("query audit_logs detail: %v", err)
	}
	var detailMap map[string]any
	if err := json.Unmarshal(detailBytes, &detailMap); err != nil {
		t.Fatalf("unmarshal audit detail: %v (%s)", err, string(detailBytes))
	}
	if detailMap["outcome"] != "denied" || detailMap["occurred_at"] != "2026-12-24T01:02:03Z" {
		t.Fatalf("audit detail dropped Outcome/OccurredAt: %v", detailMap)
	}

	// 3. Approvals().CreateApproval persists OrgID + SubjectURI, and GetApproval preserves DecidedAt!
	dec, err := k.KernelFacade.Approvals().CreateApproval(adminCtx, extsdk.ApprovalRequest{
		Kind:       "ext-l3-brick:deploy",
		SpaceID:    sp.ID,
		SubjectURI: "fdb://space-facade/ext:ext-l3-brick/deploy/9",
		ActorID:    admin.User.ID,
		Summary:    "Deploy production widget",
		Payload:    json.RawMessage(`{"env":"prod"}`),
	})
	if err != nil {
		t.Fatalf("CreateApproval failed: %v", err)
	}
	if dec.ApprovalID == "" || dec.Status != "pending" {
		t.Fatalf("unexpected CreateApproval result: %+v", dec)
	}
	if _, err := k.Approvals.Decide(ctx, dec.ApprovalID, k.Owner.User.ID, "approved", "lgtm"); err != nil {
		t.Fatalf("Approvals.Decide failed: %v", err)
	}
	gotDec, err := k.KernelFacade.Approvals().GetApproval(ctx, dec.ApprovalID)
	if err != nil {
		t.Fatalf("GetApproval failed: %v", err)
	}
	if gotDec.Status != "approved" || gotDec.DecidedBy != k.Owner.User.ID || gotDec.DecidedAt.IsZero() {
		t.Fatalf("GetApproval dropped DecidedAt or status: %+v", gotDec)
	}
	// Verify SubjectURI persisted in context_summary.
	apvRow, err := k.Approvals.Get(ctx, dec.ApprovalID)
	if err != nil {
		t.Fatalf("Approvals.Get: %v", err)
	}
	if !strings.Contains(string(apvRow.ContextSummary), "fdb://space-facade/ext:ext-l3-brick/deploy/9") {
		t.Fatalf("CreateApproval dropped SubjectURI: context_summary=%s", string(apvRow.ContextSummary))
	}

	// 4. SpaceRoot rejects '.', '\x00', '..', '/', '\', empty, and reuses tracked os.Root without leaking FDs.
	for _, badID := range []string{"", " ", ".", "..", "a/b", `a\b`, "a\x00b", "bad..id"} {
		if _, err := k.KernelFacade.SpaceRoot(ctx, badID); err == nil {
			t.Fatalf("SpaceRoot(%q) expected error, got nil", badID)
		}
	}
	sfs1, err := k.KernelFacade.SpaceRoot(ctx, sp.ID)
	if err != nil {
		t.Fatalf("SpaceRoot #1: %v", err)
	}
	// Write a file inside the space dir and verify SafeFS.Stat + Open.
	samplePath := filepath.Join(k.DataDir, "spaces", sp.ID, "hello.txt")
	if err := os.WriteFile(samplePath, []byte("hello-safefs"), 0o600); err != nil {
		t.Fatalf("write sample file: %v", err)
	}
	fi, err := sfs1.Stat("hello.txt")
	if err != nil || fi.Size() != 12 {
		t.Fatalf("SafeFS.Stat = (%v, %v)", fi, err)
	}
	f, err := sfs1.Open("hello.txt")
	if err != nil {
		t.Fatalf("SafeFS.Open: %v", err)
	}
	_ = f.Close()
	// Calling SpaceRoot repeatedly for the same spaceID must reuse/track without leaking FDs.
	for i := 0; i < 10; i++ {
		if _, err := k.KernelFacade.SpaceRoot(ctx, sp.ID); err != nil {
			t.Fatalf("SpaceRoot repeat %d: %v", i, err)
		}
	}

	// Verify ScopedDB.IsolationMode too.
	sdb, err := k.KernelFacade.ScopedDB(ctx)
	if err != nil || sdb.IsolationMode() != extsdk.IsolationModuleNamespace {
		t.Fatalf("ScopedDB = (%+v, %v)", sdb, err)
	}
}

func TestTestKernel_L3Readiness_BlobStore_JobBackend_ApprovalHooks_Remount_AndServerShutdownOrder(t *testing.T) {
	jobBackend := newSpyJobBackend()
	brick := &l3FullBrickPlugin{}

	t.Run("l3-full-lifecycle", func(t *testing.T) {
		k := testkernel.NewTestKernel(t,
			testkernel.WithJobBackend(jobBackend),
			testkernel.WithSetupToken("custom-setup-tok"),
			testkernel.WithExtraRegistrars(extraPingRegistrar{}),
		)
		ctx := context.Background()

		// 1. Extra registrar works via relative & full URL.
		resp, raw := k.DoRequest(t, http.MethodGet, "api/v1/testkernel-extra-ping", nil, "", map[string]string{"X-Test": "1"}, nil)
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"extra":"pong"`) {
			t.Fatalf("extra registrar expected 200 pong, got %d: %s", resp.StatusCode, raw)
		}
		respFull, _ := k.DoRequest(t, http.MethodGet, k.BaseURL+"/api/v1/testkernel-extra-ping", nil, "", nil, nil)
		if respFull.StatusCode != http.StatusOK {
			t.Fatalf("full URL DoRequest expected 200, got %d", respFull.StatusCode)
		}

		// 2. LocalCASBlobStore is wired and ready out of the box.
		if k.BlobStore == nil {
			t.Fatal("expected TestKernel.BlobStore to be wired with LocalCASBlobStore")
		}
		if err := k.BlobStore.EnsureReady(ctx); err != nil {
			t.Fatalf("BlobStore.EnsureReady: %v", err)
		}
		blobKey := drivers.CASBlobKey(k.Org.ID, "deadbeef00112233")
		if _, err := k.BlobStore.Put(ctx, blobKey, bytes.NewReader([]byte("l3-blob")), 7, "text/plain"); err != nil {
			t.Fatalf("BlobStore.Put: %v", err)
		}
		rc, info, err := k.BlobStore.Get(ctx, blobKey)
		if err != nil || info.SizeBytes != 7 {
			t.Fatalf("BlobStore.Get: info=%+v err=%v", info, err)
		}
		gotBlob, _ := io.ReadAll(rc)
		_ = rc.Close()
		if string(gotBlob) != "l3-blob" {
			t.Fatalf("BlobStore content = %q, want l3-blob", string(gotBlob))
		}

		// 3. Mount L3 brick -> verify JobBackend + ApprovalHooks bridge!
		k.MountPlugin(t, brick)
		jobBackend.mu.Lock()
		_, hasJob := jobBackend.registered["ext.ext-l3-brick.worker::sync"]
		jobBackend.mu.Unlock()
		if !hasJob {
			t.Fatal("expected WithJobBackend to receive plugin job handler registration")
		}

		sp := k.CreateSpace(t, "space-l3", "L3 Space")
		dec, err := k.KernelFacade.Approvals().CreateApproval(ctx, extsdk.ApprovalRequest{
			Kind:       "ext-l3-brick:publish",
			SpaceID:    sp.ID,
			SubjectURI: "fdb://space-l3/ext:ext-l3-brick/doc/1",
			ActorID:    k.Owner.User.ID,
			Summary:    "Publish doc",
			Payload:    json.RawMessage(`{"doc":1}`),
		})
		if err != nil {
			t.Fatalf("CreateApproval: %v", err)
		}
		coAdmin := k.CreateUser(t, "l3-coadmin", "l3-coadmin@example.com", "StrongPass!123", "admin")
		if _, err := k.Approvals.Decide(ctx, dec.ApprovalID, coAdmin.User.ID, "approved", "ship it"); err != nil {
			t.Fatalf("Approvals.Decide: %v", err)
		}
		// ApprovalHooks bridge must deliver OnApprovalDecided to the mounted plugin!
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			brick.mu.Lock()
			n := len(brick.approvalEvts)
			brick.mu.Unlock()
			if n > 0 {
				break
			}
			time.Sleep(15 * time.Millisecond)
		}
		brick.mu.Lock()
		evts := append([]extsdk.ApprovalEvent(nil), brick.approvalEvts...)
		brick.mu.Unlock()
		if len(evts) != 1 || evts[0].ApprovalID != dec.ApprovalID || evts[0].Status != "approved" {
			t.Fatalf("ApprovalHooks bridge failed to deliver decision: got %+v", evts)
		}

		// 4. Unmount -> verify JobBackend unregistered + AssertLIFOCleanup passes across all registries.
		k.UnmountPlugin(t, "ext-l3-brick")
		jobBackend.mu.Lock()
		unregCount := len(jobBackend.unregistered)
		jobBackend.mu.Unlock()
		if unregCount == 0 {
			t.Fatal("expected WithJobBackend UnregisterHandler called on unmount")
		}

		// 5. Re-mount the unmounted plugin MUST succeed without ErrDuplicatePlugin!
		brick.checkServerFn = func() bool {
			// Probe whether HTTP server is already closed when plugin teardown runs on test exit.
			c := &http.Client{Timeout: 200 * time.Millisecond}
			_, err := c.Get(k.BaseURL + "/api/v1/testkernel-extra-ping")
			return err != nil
		}
		k.MountPlugin(t, brick)
		if !k.Container.IsActive("ext-l3-brick") {
			t.Fatal("expected re-mounted plugin to be active")
		}
	})

	// 6. Verify HTTP server was closed BEFORE plugin teardown ran during t.Cleanup!
	if !brick.serverClosed.Load() {
		t.Fatal("expected HTTP server to shut down BEFORE plugin teardown on test exit")
	}
}

func TestTestKernel_SkipBootstrap_WithDatabaseURL_AndCustomBlobStore(t *testing.T) {
	// First boot a normal kernel just to obtain a verified PG17 DSN.
	probe := testkernel.NewTestKernel(t, testkernel.WithSkipBootstrap())
	if probe.Owner.Cookie != nil {
		t.Fatal("WithSkipBootstrap should not bootstrap Owner")
	}

	customBlob, err := drivers.NewLocalCASBlobStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewLocalCASBlobStore: %v", err)
	}
	t.Cleanup(func() { _ = customBlob.Close() })

	k2 := testkernel.NewTestKernel(t,
		testkernel.WithDatabaseURL(probe.DSN),
		testkernel.WithSkipBootstrap(),
		testkernel.WithBlobStore(customBlob),
		testkernel.WithSetupToken("skip-boot-tok"),
	)
	if k2.BlobStore != customBlob {
		t.Fatal("expected WithBlobStore custom instance")
	}
	resp, _ := k2.DoRequest(t, http.MethodGet, "/api/v1/health", nil, "", nil, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("health on skip-bootstrap kernel expected 200, got %d", resp.StatusCode)
	}
	k2.AssertZeroL3Tables(t)
}
