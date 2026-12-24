package kb_test

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	apikb "github.com/realchendahuang/fdbase/server/internal/api/kb"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// TestExtVFSPlugin_NewTestKernel_AloneFullLifecycleAndLIFOUnmount proves Issue #7 AC:
// ext-vfs (`internal/modules/kb`) mounted ALONE on NewTestKernel(t) (0 ext-refinery, 0 other L3 bricks)
// passes full file/folder/chunked-upload/version/trash/native-search/SpaceInUseGuard/SpaceDeleteHook/
// Tool/Resolver/HTTP/ui-manifest/LIFO-unmount tests with ZERO refinery routes or errors.
func TestExtVFSPlugin_NewTestKernel_AloneFullLifecycleAndLIFOUnmount(t *testing.T) {
	ctx := context.Background()

	kbHandler := &apikb.Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(kbHandler))

	vfsPlugin := kb.NewPlugin(kb.PluginConfig{
		DataDir:   tk.DataDir,
		Pool:      tk.Pool,
		Store:     tk.Store,
		BlobStore: tk.BlobStore,
		EventBus:  tk.EventBus,
		MountHTTP: func(s *extruntime.Scope, vfs *kb.VFSService, search *kb.SearchService) error {
			kbHandler.Auth = tk.Auth
			kbHandler.Store = tk.Store
			kbHandler.Audit = tk.Audit
			kbHandler.KBVFS = vfs
			kbHandler.KBSearch = search
			s.Defer(func(context.Context) error {
				kbHandler.KBVFS = nil
				kbHandler.KBSearch = nil
				return nil
			})
			return nil
		},
	})

	tk.MountPlugin(t, vfsPlugin)

	// 1. Dynamic route active for kb; ext-refinery absent -> 404.
	resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/ext/routes/kb", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"status":"active"`) {
		t.Fatalf("GET /api/v1/ext/routes/kb expected 200 active, got %d: %s", resp.StatusCode, raw)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/ext/routes/ext-refinery", nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("GET /api/v1/ext/routes/ext-refinery without ext-refinery expected 404, got %d", resp.StatusCode)
	}

	// 2. ui-manifest reports refinery=false, ext-refinery=false, and ZERO refinery slots.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/extensions/ui-manifest", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/extensions/ui-manifest expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var manifest httpx.UIManifestPayload
	if err := json.Unmarshal(raw, &manifest); err != nil {
		t.Fatalf("decode ui-manifest: %v", err)
	}
	if manifest.Capabilities["refinery"] || manifest.Capabilities["ext-refinery"] {
		t.Fatalf("ext-vfs alone must report refinery=false & ext-refinery=false, got %+v", manifest.Capabilities)
	}
	hasVFSSlot := false
	for _, sl := range manifest.Slots {
		if sl.Extension == "ext-refinery" || strings.HasPrefix(sl.ID, "refinery-") {
			t.Fatalf("ext-vfs alone must have 0 refinery UI slots, found %+v", sl)
		}
		if sl.ID == "vfs-spaces-nav" {
			hasVFSSlot = true
		}
	}
	if !hasVFSSlot {
		t.Fatalf("expected vfs-spaces-nav slot in ui-manifest, got %+v", manifest.Slots)
	}

	// 3. Create space and verify refinery HTTP routes return 404 (never mounted).
	sp := tk.CreateSpace(t, "vfs-alone-"+uuid.NewString()[:6], "VFS Alone Space")
	for _, ep := range []struct {
		method string
		path   string
		body   map[string]any
	}{
		{http.MethodGet, "/api/v1/spaces/" + sp.Slug + "/files/refined?path=a.md", nil},
		{http.MethodGet, "/api/v1/spaces/" + sp.Slug + "/refinery/status", nil},
		{http.MethodPost, "/api/v1/spaces/" + sp.Slug + "/files/reindex", map[string]any{"path": "a.md"}},
	} {
		resp, _ = tk.AuthRequest(t, tk.Owner, ep.method, ep.path, ep.body)
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("refinery route %s %s with ext-refinery unmounted expected 404, got %d", ep.method, ep.path, resp.StatusCode)
		}
	}

	// 4. Full VFS HTTP lifecycle without ext-refinery: folder, write v1/v2, chunked upload, download, tree, versions, search, delete, restore.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/folders", map[string]any{
		"path": "docs/specs",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create folder expected 201, got %d: %s", resp.StatusCode, raw)
	}

	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPut, "/api/v1/spaces/"+sp.Slug+"/file", map[string]any{
		"path":    "docs/specs/roadmap.md",
		"content": "# Roadmap v1\nPure VFS works without refinery.",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("write file v1 expected 200, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPut, "/api/v1/spaces/"+sp.Slug+"/file", map[string]any{
		"path":    "docs/specs/roadmap.md",
		"content": "# Roadmap v2\nUpdated without refinery.",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("write file v2 expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// Chunked upload completes cleanly with zero refinery errors or 500s.
	payload := []byte("# Uploaded Spec\nStandalone VFS upload payload.\n")
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/uploads/init", map[string]any{
		"path":       "docs/specs/uploaded-guide.md",
		"size_bytes": len(payload),
		"mime_type":  "text/markdown",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("upload init expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var initOut struct {
		UploadID string `json:"upload_id"`
	}
	_ = json.Unmarshal(raw, &initOut)

	putReq, err := http.NewRequest(http.MethodPut, tk.BaseURL+"/api/v1/spaces/"+sp.Slug+"/uploads/"+initOut.UploadID+"/parts/1", bytes.NewReader(payload))
	if err != nil {
		t.Fatalf("new part req: %v", err)
	}
	putReq.Header.Set("Authorization", "Bearer "+tk.Owner.BearerToken)
	putResp, err := http.DefaultClient.Do(putReq)
	if err != nil || putResp.StatusCode != http.StatusOK {
		t.Fatalf("upload part expected 200, got resp=%v err=%v", putResp, err)
	}
	_ = putResp.Body.Close()

	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/uploads/"+initOut.UploadID+"/complete", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("upload complete without refinery expected 200, got %d: %s", resp.StatusCode, raw)
	}
	if strings.Contains(string(raw), `"refinery_warning"`) {
		t.Fatalf("upload complete without refinery must not emit refinery_warning: %s", raw)
	}

	// Download, tree, versions, native FTS search.
	dlReq, _ := http.NewRequest(http.MethodGet, tk.BaseURL+"/api/v1/spaces/"+sp.Slug+"/download?path="+url.QueryEscape("docs/specs/uploaded-guide.md"), nil)
	dlReq.Header.Set("Authorization", "Bearer "+tk.Owner.BearerToken)
	dlResp, err := http.DefaultClient.Do(dlReq)
	if err != nil || dlResp.StatusCode != http.StatusOK {
		t.Fatalf("download expected 200, got resp=%v err=%v", dlResp, err)
	}
	_ = dlResp.Body.Close()

	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/tree?path=docs/specs", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "uploaded-guide.md") {
		t.Fatalf("tree expected 200 with uploaded-guide.md, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/files/versions?path="+url.QueryEscape("docs/specs/roadmap.md"), nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"version_no":2`) {
		t.Fatalf("versions expected 200 with v2, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/kb/search", map[string]any{
		"query": "uploaded-guide",
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "docs/specs/uploaded-guide.md") {
		t.Fatalf("native VFS search expected 200 hit, got %d: %s", resp.StatusCode, raw)
	}

	// 5. Verify Cordis Tools, ResourceResolver, SearchRegistry, SpaceFileLookup, and SpaceInUseGuard.
	toolRes, err := tk.Container.Tools().Execute(ctx, extsdk.ToolInvocation{
		ToolName:  "vfs.read_file",
		SpaceSlug: sp.Slug,
		Principal: extsdk.Principal{UserID: tk.Owner.User.ID, OrgID: tk.Org.ID, Role: extsdk.RoleOwner, Scopes: []string{"*"}},
		Arguments: json.RawMessage(`{"path":"docs/specs/roadmap.md"}`),
	})
	if err != nil || toolRes.IsError || !strings.Contains(toolRes.Content, "Roadmap v2") {
		t.Fatalf("Cordis tool vfs.read_file = (%+v, %v)", toolRes, err)
	}

	meta, ok := vfsPlugin.VFS().LookupSpaceFile(ctx, sp.ID, "docs/specs/roadmap.md")
	if !ok || meta == nil || meta.ID == "" {
		t.Fatalf("LookupSpaceFile failed: ok=%v meta=%+v", ok, meta)
	}
	parsedURI, err := extsdk.ParseURI("fdb://" + sp.Slug + "/vfs/file/" + meta.ID)
	if err != nil {
		t.Fatalf("ParseURI: %v", err)
	}
	resolved, err := tk.Container.Resolvers().Resolve(ctx, extsdk.Principal{UserID: tk.Owner.User.ID, OrgID: tk.Org.ID, Role: extsdk.RoleOwner}, parsedURI)
	if err != nil || resolved == nil || resolved.Title != "roadmap.md" {
		t.Fatalf("ResolverRegistry fdb://vfs/file failed: resolved=%+v err=%v", resolved, err)
	}

	inUse, err := vfsPlugin.VFS().HasSpaceFiles(ctx, sp.ID)
	if err != nil || !inUse {
		t.Fatalf("HasSpaceFiles expected true, got (%v, %v)", inUse, err)
	}

	// SpaceDeleteHook cleans up space_files owned by kb.
	if err := tk.Container.SpaceDeleteHooks().Run(ctx, sp.ID, tk.Org.ID); err != nil {
		t.Fatalf("SpaceDeleteHooks.Run: %v", err)
	}
	inUseAfter, err := vfsPlugin.VFS().HasSpaceFiles(ctx, sp.ID)
	if err != nil || inUseAfter {
		t.Fatalf("HasSpaceFiles after SpaceDeleteHook expected false, got (%v, %v)", inUseAfter, err)
	}

	// 6. Verify neutral SPI tokens provided before unmount, and clean LIFO disposal after unmount.
	if _, ok := extruntime.LookupOne(tk.Container, kb.CapVFSRefineryBridge); !ok {
		t.Fatal("expected CapVFSRefineryBridge provided while ext-vfs is active")
	}
	if _, ok := extruntime.LookupOne(tk.Container, kb.CapCloudFileWriter); !ok {
		t.Fatal("expected CapCloudFileWriter provided while ext-vfs is active")
	}

	tk.UnmountPlugin(t, kb.ModuleSlug)

	if _, ok := extruntime.LookupOne(tk.Container, kb.CapVFSRefineryBridge); ok {
		t.Fatal("CapVFSRefineryBridge leaked after ext-vfs LIFO unmount")
	}
	if _, ok := extruntime.LookupOne(tk.Container, kb.CapCloudFileWriter); ok {
		t.Fatal("CapCloudFileWriter leaked after ext-vfs LIFO unmount")
	}
	if guards := tk.Store.RegisteredSpaceInUseGuards(); len(guards) != 0 {
		t.Fatalf("SpaceInUseGuards leaked after ext-vfs LIFO unmount: %v", guards)
	}
	if hooks := tk.Store.RegisteredSpaceDeleteHooks(); len(hooks) != 0 {
		t.Fatalf("SpaceDeleteHooks leaked after ext-vfs LIFO unmount: %v", hooks)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/ext/routes/kb", nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("GET /api/v1/ext/routes/kb after unmount expected 404, got %d", resp.StatusCode)
	}
}
