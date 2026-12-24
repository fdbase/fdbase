package refinery_test

import (
	"context"
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/google/uuid"

	apirefinery "github.com/realchendahuang/fdbase/server/internal/api/refinery"
	modkb "github.com/realchendahuang/fdbase/server/internal/modules/kb"
	modrefinery "github.com/realchendahuang/fdbase/server/internal/modules/refinery"
	platformjobs "github.com/realchendahuang/fdbase/server/internal/platform/jobs"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
)

func TestRefineryAPI_NewTestKernel_RoutesRBACAndUnmount404(t *testing.T) {
	ctx := context.Background()
	rh := &apirefinery.Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(rh))

	if err := modkb.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("modkb.Migrate: %v", err)
	}
	vfs, err := modkb.NewVFSService(modkb.VFSConfig{
		DataDir:   tk.DataDir,
		Pool:      tk.Pool,
		EventBus:  tk.EventBus,
		BlobStore: tk.BlobStore,
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	t.Cleanup(func() { _ = vfs.Close() })

	refSvc, err := modrefinery.NewRefineryService(modrefinery.RefineryConfig{
		VFS:      vfs,
		EventBus: tk.EventBus,
	})
	if err != nil {
		t.Fatalf("NewRefineryService: %v", err)
	}
	t.Cleanup(func() { _ = refSvc.Close() })

	rh.Auth = tk.Auth
	rh.Store = tk.Store
	rh.SetRefinery(refSvc)

	sp := tk.CreateSpace(t, "api-ref-"+uuid.NewString()[:6], "API Refinery Space")
	if _, err := vfs.WriteFile(ctx, sp.Slug, "docs/brief.md", []byte("# Brief\nRefinery API test body."), "text/markdown", tk.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	// 1. Sync reindex (Jobs == nil) -> 200 OK indexed.
	resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/files/reindex", map[string]any{
		"path":  "docs/brief.md",
		"force": true,
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"refinery_status":"indexed"`) {
		t.Fatalf("sync reindex expected 200 indexed, got %d: %s", resp.StatusCode, raw)
	}

	// 2. Refined markdown/ir/chunks + status.
	for _, fmtName := range []string{"markdown", "ir", "chunks"} {
		resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet,
			"/api/v1/spaces/"+sp.Slug+"/files/refined?path="+url.QueryEscape("docs/brief.md")+"&format="+fmtName, nil)
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "Refinery API test body") {
			t.Fatalf("get refined(%s) expected 200, got %d: %s", fmtName, resp.StatusCode, raw)
		}
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/refinery/status", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"indexed":1`) {
		t.Fatalf("get status expected 200 indexed=1, got %d: %s", resp.StatusCode, raw)
	}

	// 3. Async reindex (with PG job pool) -> 202 Accepted queued.
	if err := platformjobs.EnsureSchema(ctx, tk.Pool); err != nil {
		t.Fatalf("platformjobs.EnsureSchema: %v", err)
	}
	wp, err := platformjobs.NewWorkerPool(platformjobs.WorkerPoolConfig{
		Pool: tk.Pool,
		Queues: map[string]platformjobs.QueueConfig{
			"refinery_fast":  {MaxWorkers: 1},
			"refinery_heavy": {MaxWorkers: 1},
		},
	})
	if err != nil {
		t.Fatalf("NewWorkerPool: %v", err)
	}
	rh.Jobs = wp
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/files/reindex", map[string]any{
		"path": "docs/brief.md",
		"ocr":  true,
	})
	if resp.StatusCode != http.StatusAccepted || !strings.Contains(string(raw), `"refinery_status":"queued"`) {
		t.Fatalf("async reindex expected 202 queued, got %d: %s", resp.StatusCode, raw)
	}

	// 4. RBAC: viewer can read status/refined, forbidden on reindex; outsider forbidden on all.
	viewer := tk.CreateUser(t, "refviewer", "refviewer@test.local", "RefViewer!2026", "member")
	outsider := tk.CreateUser(t, "refoutsider", "refoutsider@test.local", "RefOutsider!2026", "member")
	tk.GrantSpaceAccess(t, sp.Slug, viewer.User.ID, "read")

	resp, _ = tk.AuthRequest(t, viewer, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/refinery/status", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("viewer status expected 200, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, viewer, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/files/reindex", map[string]any{"path": "docs/brief.md"})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("viewer reindex expected 403, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, outsider, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/refinery/status", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider status expected 403, got %d", resp.StatusCode)
	}

	// 5. Detaching refinery service immediately yields clean 404 on all 3 endpoints.
	rh.SetRefinery(nil)
	for _, ep := range []struct {
		method string
		path   string
		body   map[string]any
	}{
		{http.MethodGet, "/api/v1/spaces/" + sp.Slug + "/files/refined?path=docs/brief.md", nil},
		{http.MethodGet, "/api/v1/spaces/" + sp.Slug + "/refinery/status", nil},
		{http.MethodPost, "/api/v1/spaces/" + sp.Slug + "/files/reindex", map[string]any{"path": "docs/brief.md"}},
	} {
		resp, _ = tk.AuthRequest(t, tk.Owner, ep.method, ep.path, ep.body)
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("detached refinery %s %s expected 404, got %d", ep.method, ep.path, resp.StatusCode)
		}
	}
}
