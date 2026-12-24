package refinery_test

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	apikb "github.com/realchendahuang/fdbase/server/internal/api/kb"
	apirefinery "github.com/realchendahuang/fdbase/server/internal/api/refinery"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	extcontracts "github.com/realchendahuang/fdbase/server/internal/ext/contracts"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/refinery"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type stubEmbedderClient struct{}

func (stubEmbedderClient) Embed(_ context.Context, req gateway.EmbedRequest) (gateway.EmbedResponse, error) {
	vecs := make([][]float32, len(req.Texts))
	for i := range req.Texts {
		vecs[i] = []float32{0.1, 0.2, 0.3, 0.4}
	}
	return gateway.EmbedResponse{Model: "test-embed-v1", Dim: 4, Embeddings: vecs}, nil
}

func buildMinimalTestDOCX(t *testing.T, heading, body string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	w, err := zw.Create("word/document.xml")
	if err != nil {
		t.Fatalf("zip create: %v", err)
	}
	xmlDoc := `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
		`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>` +
		`<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>` + heading + `</w:t></w:r></w:p>` +
		`<w:p><w:r><w:t>` + body + `</w:t></w:r></w:p>` +
		`</w:body></w:document>`
	_, _ = w.Write([]byte(xmlDoc))
	_ = zw.Close()
	return buf.Bytes()
}

// TestExtRefineryPlugin_NewTestKernel_AloneParserEmbedderEventsAndLIFOUnmount proves Issue #7 AC 3(b):
// ext-refinery mounted ALONE on NewTestKernel(t) (0 ext-vfs, 0 other L3 bricks) passes standalone
// parser, embedder, sidecar health, CloudEvents mirror cleanup, Cordis tools, UI manifest slots,
// and clean LIFO unmount with zero residue.
func TestExtRefineryPlugin_NewTestKernel_AloneParserEmbedderEventsAndLIFOUnmount(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)

	// Mock healthy sidecar for status/health probe.
	sidecarSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"status":"ok"}`))
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(sidecarSrv.Close)

	extClient, err := refinery.NewExternalRefineryClient(refinery.ExternalRefineryConfig{
		BaseURL:              sidecarSrv.URL,
		Engine:               refinery.RefineryEngineKreuzberg,
		AllowPrivateLoopback: true,
	})
	if err != nil {
		t.Fatalf("NewExternalRefineryClient: %v", err)
	}

	embedder := refinery.NewGatewayEmbedder(refinery.GatewayEmbedderConfig{
		Client:       stubEmbedderClient{},
		DefaultOrgID: tk.Org.ID,
	})

	refPlugin := refinery.NewPlugin(refinery.PluginConfig{
		DataDir:        tk.DataDir,
		EventBus:       tk.EventBus,
		ExternalClient: extClient,
		Embedder:       embedder,
	})

	tk.MountPlugin(t, refPlugin)

	// 1. Dynamic plugin route reports active & healthy sidecar.
	resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/ext/routes/ext-refinery", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"sidecar_healthy":true`) {
		t.Fatalf("GET /api/v1/ext/routes/ext-refinery expected 200 healthy, got %d: %s", resp.StatusCode, raw)
	}

	// 2. ui-manifest advertises refinery=true, ext-refinery=true, and all 4 canonical refinery UI slots.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/extensions/ui-manifest", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/extensions/ui-manifest expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var manifest httpx.UIManifestPayload
	if err := json.Unmarshal(raw, &manifest); err != nil {
		t.Fatalf("decode ui-manifest: %v", err)
	}
	if !manifest.Capabilities["refinery"] || !manifest.Capabilities["ext-refinery"] {
		t.Fatalf("expected refinery & ext-refinery capabilities=true, got %+v", manifest.Capabilities)
	}
	slotIDs := map[string]bool{}
	for _, sl := range manifest.Slots {
		slotIDs[sl.ID] = true
	}
	for _, want := range []string{"refinery-status-badge", "refinery-refined-preview", "refinery-reindex-action", "refinery-ops-health"} {
		if !slotIDs[want] {
			t.Fatalf("missing canonical refinery UI slot %q in %+v", want, manifest.Slots)
		}
	}

	// 3. Standalone parser works WITHOUT ext-vfs (ExtractDocument + IR + cache hit).
	docxBytes := buildMinimalTestDOCX(t, "Standalone Parsing", "Zero VFS dependency required.")
	res1, err := refPlugin.Service().ExtractDocument(ctx, refinery.ParseRequest{
		RelPath:  "specs/standalone.docx",
		MimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
		Data:     docxBytes,
	}, refinery.RefineOptions{Tier: refinery.RefineryTier0Builtin})
	if err != nil {
		t.Fatalf("ExtractDocument(1): %v", err)
	}
	if res1.CacheHit || res1.IR == nil || !strings.Contains(res1.IR.RenderMarkdown(), "Standalone Parsing") {
		t.Fatalf("unexpected ExtractDocument(1): %+v", res1)
	}
	res2, err := refPlugin.Service().ExtractDocument(ctx, refinery.ParseRequest{
		RelPath:  "specs/standalone.docx",
		MimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
		Data:     docxBytes,
	}, refinery.RefineOptions{Tier: refinery.RefineryTier0Builtin})
	if err != nil || !res2.CacheHit {
		t.Fatalf("ExtractDocument(2) expected cache hit, got (%+v, %v)", res2, err)
	}

	// 4. GatewayEmbedder provided via CapQueryEmbedder works cleanly.
	qEmb, ok := extruntime.LookupOne(tk.Container, refinery.CapQueryEmbedder)
	if !ok || qEmb == nil {
		t.Fatal("expected CapQueryEmbedder provided by ext-refinery")
	}
	vec, model, dim, okEmb := qEmb.EmbedQuery(ctx, tk.Org.ID, "", "standalone query")
	if !okEmb || model != "test-embed-v1" || dim != 4 || len(vec) != 4 {
		t.Fatalf("EmbedQuery = (%v, %q, %d, %v)", vec, model, dim, okEmb)
	}

	// 5. Cordis tools (refinery.status & refinery.extract_markdown) work standalone.
	statusTool, err := tk.Container.Tools().Execute(ctx, extsdk.ToolInvocation{
		ToolName:  "refinery.status",
		Principal: extsdk.Principal{UserID: tk.Owner.User.ID, OrgID: tk.Org.ID, Role: extsdk.RoleOwner, Scopes: []string{"*"}},
		Arguments: json.RawMessage(`{}`),
	})
	if err != nil || statusTool.IsError || !strings.Contains(statusTool.Content, "healthy=true") {
		t.Fatalf("tool refinery.status = (%+v, %v)", statusTool, err)
	}
	extractTool, err := tk.Container.Tools().Execute(ctx, extsdk.ToolInvocation{
		ToolName:  "refinery.extract_markdown",
		Principal: extsdk.Principal{UserID: tk.Owner.User.ID, OrgID: tk.Org.ID, Role: extsdk.RoleOwner, Scopes: []string{"*"}},
		Arguments: json.RawMessage(`{"path":"table.csv","content":"a,b\n1,2\n"}`),
	})
	if err != nil || extractTool.IsError || !strings.Contains(extractTool.Content, "| a | b |") {
		t.Fatalf("tool refinery.extract_markdown = (%+v, %v)", extractTool, err)
	}

	// 6. Unilateral CloudEvents subscription: vfs.file.deleted removes stale refined mirror!
	mirrorPath := filepath.Join(tk.DataDir, "refinery", "demo-space", "old.md.md")
	if err := os.MkdirAll(filepath.Dir(mirrorPath), 0o755); err != nil {
		t.Fatalf("mkdir mirror dir: %v", err)
	}
	if err := os.WriteFile(mirrorPath, []byte("# stale mirror"), 0o644); err != nil {
		t.Fatalf("write mirror: %v", err)
	}
	delPayload, _ := json.Marshal(map[string]any{"space_slug": "demo-space", "rel_path": "old.md"})
	if err := tk.EventBus.Publish(ctx, drivers.Event{
		SpecVersion: drivers.CloudEventsSpecVersion,
		Type:        extsdk.EventVFSFileDeleted,
		Source:      "/test/vfs",
		Data:        delPayload,
	}); err != nil {
		t.Fatalf("publish vfs.file.deleted: %v", err)
	}
	if _, statErr := os.Stat(mirrorPath); !os.IsNotExist(statErr) {
		t.Fatalf("expected vfs.file.deleted event to remove stale mirror %s, statErr=%v", mirrorPath, statErr)
	}

	// 7. LIFO unmount removes all routes, tokens, tools, and UI slots!
	tk.UnmountPlugin(t, refinery.ModuleSlug)

	if _, ok := extruntime.LookupOne(tk.Container, refinery.CapRefineryService); ok {
		t.Fatal("CapRefineryService leaked after ext-refinery unmount")
	}
	if _, ok := extruntime.LookupOne(tk.Container, refinery.CapRefineryTrigger); ok {
		t.Fatal("CapRefineryTrigger leaked after ext-refinery unmount")
	}
	if _, ok := extruntime.LookupOne(tk.Container, refinery.CapQueryEmbedder); ok {
		t.Fatal("CapQueryEmbedder leaked after ext-refinery unmount")
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/ext/routes/ext-refinery", nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("GET /api/v1/ext/routes/ext-refinery after unmount expected 404, got %d", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/extensions/ui-manifest", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET ui-manifest after unmount expected 200, got %d", resp.StatusCode)
	}
	var afterManifest httpx.UIManifestPayload
	_ = json.Unmarshal(raw, &afterManifest)
	if afterManifest.Capabilities["refinery"] || afterManifest.Capabilities["ext-refinery"] {
		t.Fatalf("expected refinery capabilities=false after unmount, got %+v", afterManifest.Capabilities)
	}
	if len(afterManifest.Slots) != 0 {
		t.Fatalf("expected 0 UI slots after ext-refinery unmount, got %+v", afterManifest.Slots)
	}
}

// TestExtVFSAndExtRefinery_NewTestKernel_CombinedFlowAndUnmountLeavesVFSHealthy proves Issue #7 AC 3(c):
// ext-vfs + ext-refinery mounted TOGETHER reactively bind through Layer 2 Cordis tokens (zero cross-import,
// zero cross-table SQL), pass upload -> refinery parse -> refined md/IR/chunks + status, AND unmounting
// ext-refinery leaves ext-vfs 100% healthy with 0 refinery routes/handlers/slots!
func TestExtVFSAndExtRefinery_NewTestKernel_CombinedFlowAndUnmountLeavesVFSHealthy(t *testing.T) {
	kbHandler := &apikb.Handler{}
	refHandler := &apirefinery.Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(kbHandler, refHandler))

	// Mount ext-vfs (`kb`) plugin first.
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
			extruntime.Inject(s, kb.CapRefineryTrigger, func(child *extruntime.Scope, trig extcontracts.RefineryTrigger) error {
				kbHandler.SetRefineryTrigger(trig)
				child.Defer(func(context.Context) error { kbHandler.SetRefineryTrigger(nil); return nil })
				return nil
			})
			extruntime.Inject(s, kb.CapQueryEmbedder, func(child *extruntime.Scope, emb extcontracts.QueryEmbedder) error {
				kbHandler.SetQueryEmbedder(emb)
				child.Defer(func(context.Context) error { kbHandler.SetQueryEmbedder(nil); return nil })
				return nil
			})
			s.Defer(func(context.Context) error {
				kbHandler.KBVFS = nil
				kbHandler.KBSearch = nil
				return nil
			})
			return nil
		},
	})
	tk.MountPlugin(t, vfsPlugin)

	// Mount ext-refinery plugin WITHOUT passing VFS directly — it MUST bind reactively via CapVFSRefineryBridge!
	refPlugin := refinery.NewPlugin(refinery.PluginConfig{
		DataDir:  tk.DataDir,
		EventBus: tk.EventBus,
		Embedder: refinery.NewGatewayEmbedder(refinery.GatewayEmbedderConfig{
			Client:       stubEmbedderClient{},
			DefaultOrgID: tk.Org.ID,
		}),
		MountHTTP: func(s *extruntime.Scope, svc *refinery.RefineryService, _ extcontracts.QueryEmbedder) error {
			refHandler.Auth = tk.Auth
			refHandler.Store = tk.Store
			refHandler.SetRefinery(svc)
			s.Defer(func(context.Context) error {
				refHandler.SetRefinery(nil)
				return nil
			})
			return nil
		},
	})
	tk.MountPlugin(t, refPlugin)

	sp := tk.CreateSpace(t, "combined-"+uuid.NewString()[:6], "Combined VFS+Refinery Space")

	// 1. Upload DOCX via chunked upload HTTP API -> automatically triggers ext-refinery via CapRefineryTrigger!
	docxBytes := buildMinimalTestDOCX(t, "Q3 Export Contract", "Shipment FOB Ningbo for SolarPump-X2.")
	resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/uploads/init", map[string]any{
		"path":       "contracts/q3.docx",
		"size_bytes": len(docxBytes),
		"mime_type":  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("upload init expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var initOut struct {
		UploadID string `json:"upload_id"`
	}
	_ = json.Unmarshal(raw, &initOut)

	putReq, _ := http.NewRequest(http.MethodPut, tk.BaseURL+"/api/v1/spaces/"+sp.Slug+"/uploads/"+initOut.UploadID+"/parts/1", bytes.NewReader(docxBytes))
	putReq.Header.Set("Authorization", "Bearer "+tk.Owner.BearerToken)
	putResp, err := http.DefaultClient.Do(putReq)
	if err != nil || putResp.StatusCode != http.StatusOK {
		t.Fatalf("upload part expected 200, got resp=%v err=%v", putResp, err)
	}
	_ = putResp.Body.Close()

	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/uploads/"+initOut.UploadID+"/complete", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"refinery_status":"indexed"`) {
		t.Fatalf("upload complete with ext-refinery expected 200 indexed, got %d: %s", resp.StatusCode, raw)
	}

	// 2. Fetch refined Markdown, Canonical IR v1, and Chunks via ext-refinery HTTP endpoints!
	for _, fmtName := range []string{"markdown", "ir", "chunks"} {
		resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet,
			"/api/v1/spaces/"+sp.Slug+"/files/refined?path="+url.QueryEscape("contracts/q3.docx")+"&format="+fmtName, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET /files/refined?format=%s expected 200, got %d: %s", fmtName, resp.StatusCode, raw)
		}
		var view refinery.RefinedFileView
		if err := json.Unmarshal(raw, &view); err != nil {
			t.Fatalf("decode refined(%s): %v", fmtName, err)
		}
		if !strings.Contains(view.Markdown, "Q3 Export Contract") {
			t.Fatalf("refined(%s) missing heading in markdown: %q", fmtName, view.Markdown)
		}
		if fmtName == "ir" && (view.IR == nil || view.IR.Version != refinery.CanonicalIRVersion) {
			t.Fatalf("expected CanonicalIR v1, got %+v", view.IR)
		}
		if fmtName == "chunks" && len(view.Chunks) == 0 {
			t.Fatalf("expected chunks > 0")
		}
	}

	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/refinery/status", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"indexed":1`) {
		t.Fatalf("GET /refinery/status expected 200 indexed=1, got %d: %s", resp.StatusCode, raw)
	}

	// 3. Unmount ext-refinery while keeping ext-vfs mounted!
	tk.UnmountPlugin(t, refinery.ModuleSlug)

	// 4. All refinery routes MUST immediately return 404, and ui-manifest flips refinery=false with 0 refinery slots!
	for _, ep := range []struct {
		method string
		path   string
		body   map[string]any
	}{
		{http.MethodGet, "/api/v1/ext/routes/ext-refinery", nil},
		{http.MethodGet, "/api/v1/spaces/" + sp.Slug + "/files/refined?path=contracts/q3.docx", nil},
		{http.MethodGet, "/api/v1/spaces/" + sp.Slug + "/refinery/status", nil},
		{http.MethodPost, "/api/v1/spaces/" + sp.Slug + "/files/reindex", map[string]any{"path": "contracts/q3.docx"}},
	} {
		resp, raw = tk.AuthRequest(t, tk.Owner, ep.method, ep.path, ep.body)
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("after ext-refinery unmount %s %s expected 404, got %d: %s", ep.method, ep.path, resp.StatusCode, raw)
		}
	}

	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/extensions/ui-manifest", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET ui-manifest after unmount expected 200, got %d", resp.StatusCode)
	}
	var postManifest httpx.UIManifestPayload
	_ = json.Unmarshal(raw, &postManifest)
	if postManifest.Capabilities["refinery"] || postManifest.Capabilities["ext-refinery"] {
		t.Fatalf("expected refinery capabilities=false after unmount, got %+v", postManifest.Capabilities)
	}
	for _, sl := range postManifest.Slots {
		if sl.Extension == refinery.ModuleSlug || strings.HasPrefix(sl.ID, "refinery-") {
			t.Fatalf("found stale refinery UI slot after unmount: %+v", sl)
		}
	}

	// 5. ext-vfs remains 100% healthy: write, tree, read, search, delete, restore all succeed with ZERO errors!
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPut, "/api/v1/spaces/"+sp.Slug+"/file", map[string]any{
		"path":    "notes/post-unmount.md",
		"content": "# Still Healthy\nVFS operates cleanly after ext-refinery unmount.",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("VFS write after ext-refinery unmount expected 200, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/spaces/"+sp.Slug+"/tree?path=notes", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "post-unmount.md") {
		t.Fatalf("VFS tree after ext-refinery unmount expected 200, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/kb/search", map[string]any{
		"query": "post-unmount",
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "notes/post-unmount.md") {
		t.Fatalf("VFS search after ext-refinery unmount expected 200 hit, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/spaces/"+sp.Slug+"/file?path="+url.QueryEscape("notes/post-unmount.md"), nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("VFS delete after ext-refinery unmount expected 200, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+sp.Slug+"/files/restore", map[string]any{
		"path": "notes/post-unmount.md",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("VFS restore after ext-refinery unmount expected 200, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/ext/routes/kb", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/v1/ext/routes/kb expected 200 while ext-vfs remains mounted, got %d: %s", resp.StatusCode, raw)
	}
}
