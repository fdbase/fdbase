package server_test

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/collab"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/server"
	"github.com/realchendahuang/fdbase/server/internal/spaces"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func buildKBTestDOCX(t *testing.T, heading, body string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	w, err := zw.Create("word/document.xml")
	if err != nil {
		t.Fatalf("create word/document.xml: %v", err)
	}
	xmlDoc := `<?xml version="1.0" encoding="UTF-8"?>` +
		`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>` +
		`<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>` + heading + `</w:t></w:r></w:p>` +
		`<w:p><w:r><w:t>` + body + `</w:t></w:r></w:p>` +
		`</w:body></w:document>`
	_, _ = w.Write([]byte(xmlDoc))
	_ = zw.Close()
	return buf.Bytes()
}

func doJSONReq(t *testing.T, h http.Handler, method, url string, body any) *httptest.ResponseRecorder {
	t.Helper()
	var rBody *bytes.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal request body: %v", err)
		}
		rBody = bytes.NewReader(raw)
	} else {
		rBody = bytes.NewReader(nil)
	}
	req := httptest.NewRequest(method, url, rBody)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func TestKBUpgradeHTTPContractsLocalMode(t *testing.T) {
	dataDir := t.TempDir()
	store, err := storage.NewLocalStore(dataDir)
	if err != nil {
		t.Fatalf("NewLocalStore: %v", err)
	}

	vfsLegacy := spaces.NewVFS(dataDir)
	bus := drivers.NewMemoryEventBus()
	defer bus.Close()

	kbVFS, err := kb.NewVFSService(kb.VFSConfig{
		DataDir:  dataDir,
		EventBus: bus,
		DiskStatFn: func(p string) (kb.DiskWatermark, error) {
			return kb.DiskWatermark{Path: p, TotalBytes: 100 << 30, AvailBytes: 80 << 30, UsedBytes: 20 << 30, UsedPercent: 20}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	defer kbVFS.Close()

	kbRefinery, err := kb.NewRefineryService(kb.RefineryConfig{
		DataDir:  dataDir,
		VFS:      kbVFS,
		EventBus: bus,
	})
	if err != nil {
		t.Fatalf("NewRefineryService: %v", err)
	}
	defer kbRefinery.Close()

	router, _ := server.NewRouter(server.Dependencies{
		Config:     config.Config{DataDir: dataDir},
		Store:      store,
		VFS:        vfsLegacy,
		KBVFS:      kbVFS,
		KBRefinery: kbRefinery,
		EventBus:   bus,
	})

	// Create space
	spRec := doJSONReq(t, router, http.MethodPost, "/api/v1/spaces", map[string]any{
		"slug": "kb-upgrade",
		"name": "KB Upgrade Space",
	})
	if spRec.Code != http.StatusCreated {
		t.Fatalf("create space: expected 201, got %d: %s", spRec.Code, spRec.Body.String())
	}

	// 1. Create real folder
	fRec := doJSONReq(t, router, http.MethodPost, "/api/v1/spaces/kb-upgrade/folders", map[string]any{
		"path": "contracts/2026",
	})
	if fRec.Code != http.StatusCreated {
		t.Fatalf("create folder: expected 201, got %d: %s", fRec.Code, fRec.Body.String())
	}

	// 2. Write markdown & DOCX files
	wRec := doJSONReq(t, router, http.MethodPut, "/api/v1/spaces/kb-upgrade/file", map[string]any{
		"path":    "MEMORY.md",
		"content": "# Space Memory\n\nKey operating principles.",
	})
	if wRec.Code != http.StatusOK {
		t.Fatalf("write MEMORY.md: expected 200, got %d: %s", wRec.Code, wRec.Body.String())
	}

	docxBytes := buildKBTestDOCX(t, "Master Service Agreement", "Payment due within net 30 days.")
	if _, err := kbVFS.WriteFile(context.Background(), "kb-upgrade", "contracts/2026/msa.docx", docxBytes, "", ""); err != nil {
		t.Fatalf("WriteFile docx: %v", err)
	}

	// 3. Reindex DOCX via POST /files/reindex
	riRec := doJSONReq(t, router, http.MethodPost, "/api/v1/spaces/kb-upgrade/files/reindex", map[string]any{
		"path":  "contracts/2026/msa.docx",
		"tier":  "tier0_builtin",
		"force": true,
		"ocr":   false,
	})
	if riRec.Code != http.StatusOK && riRec.Code != http.StatusAccepted {
		t.Fatalf("reindex docx: expected 200/202, got %d: %s", riRec.Code, riRec.Body.String())
	}
	var riOut struct {
		Accepted       bool   `json:"accepted"`
		RelPath        string `json:"rel_path"`
		RefineryStatus string `json:"refinery_status"`
	}
	if err := json.Unmarshal(riRec.Body.Bytes(), &riOut); err != nil || !riOut.Accepted || riOut.RelPath != "contracts/2026/msa.docx" {
		t.Fatalf("unexpected reindex response: %s", riRec.Body.String())
	}

	// 4. Read refined markdown + IR + chunks via GET /files/refined
	for _, format := range []string{"markdown", "ir", "chunks"} {
		refRec := doJSONReq(t, router, http.MethodGet, "/api/v1/spaces/kb-upgrade/files/refined?path=contracts/2026/msa.docx&format="+format, nil)
		if refRec.Code != http.StatusOK {
			t.Fatalf("GET /files/refined?format=%s: expected 200, got %d: %s", format, refRec.Code, refRec.Body.String())
		}
		var view kb.RefinedFileView
		if err := json.Unmarshal(refRec.Body.Bytes(), &view); err != nil {
			t.Fatalf("decode refined view: %v", err)
		}
		if !strings.Contains(view.Markdown, "Master Service Agreement") {
			t.Fatalf("expected DOCX heading in refined markdown, got %q", view.Markdown)
		}
		if format == "ir" && (view.IR == nil || view.IR.Version != kb.CanonicalIRVersion) {
			t.Fatalf("expected CanonicalIR v1 in format=ir response, got %+v", view.IR)
		}
		if format == "chunks" && len(view.Chunks) == 0 {
			t.Fatalf("expected chunks in format=chunks response")
		}
	}

	// 5. GET /refinery/status
	stRec := doJSONReq(t, router, http.MethodGet, "/api/v1/spaces/kb-upgrade/refinery/status", nil)
	if stRec.Code != http.StatusOK {
		t.Fatalf("GET /refinery/status: expected 200, got %d: %s", stRec.Code, stRec.Body.String())
	}
	var stOut kb.RefinerySpaceStatus
	if err := json.Unmarshal(stRec.Body.Bytes(), &stOut); err != nil || stOut.SpaceSlug != "kb-upgrade" || stOut.SidecarConfigured {
		t.Fatalf("unexpected refinery status: %s", stRec.Body.String())
	}

	// 6. GET /tree & POST /tree/batch
	treeRec := doJSONReq(t, router, http.MethodGet, "/api/v1/spaces/kb-upgrade/tree?path=&include_counts=true", nil)
	if treeRec.Code != http.StatusOK {
		t.Fatalf("GET /tree: expected 200, got %d: %s", treeRec.Code, treeRec.Body.String())
	}
	var treeOut kb.TreeListing
	if err := json.Unmarshal(treeRec.Body.Bytes(), &treeOut); err != nil {
		t.Fatalf("decode /tree: %v", err)
	}
	if treeOut.SpaceSlug != "kb-upgrade" || len(treeOut.Pinned) == 0 {
		t.Fatalf("expected space_slug=kb-upgrade and pinned MEMORY.md, got %+v", treeOut)
	}

	batchRec := doJSONReq(t, router, http.MethodPost, "/api/v1/spaces/kb-upgrade/tree/batch", map[string]any{
		"paths": []string{"", "contracts/2026"},
	})
	if batchRec.Code != http.StatusOK {
		t.Fatalf("POST /tree/batch: expected 200, got %d: %s", batchRec.Code, batchRec.Body.String())
	}
	var batchOut kb.TreeBatchResult
	if err := json.Unmarshal(batchRec.Body.Bytes(), &batchOut); err != nil {
		t.Fatalf("decode /tree/batch: %v", err)
	}
	if len(batchOut.ChildrenByPath["contracts/2026"]) != 1 || batchOut.ChildrenByPath["contracts/2026"][0].Name != "msa.docx" {
		t.Fatalf("unexpected children_by_path: %+v", batchOut.ChildrenByPath)
	}

	// 7. POST /entries/move cycle rejection (400) + valid move (200)
	cycRec := doJSONReq(t, router, http.MethodPost, "/api/v1/spaces/kb-upgrade/entries/move", map[string]any{
		"from_path": "contracts",
		"to_path":   "contracts/2026/loop",
	})
	if cycRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 on cycle move, got %d: %s", cycRec.Code, cycRec.Body.String())
	}

	mvRec := doJSONReq(t, router, http.MethodPost, "/api/v1/spaces/kb-upgrade/entries/move", map[string]any{
		"from_path": "contracts/2026",
		"to_path":   "contracts/2027",
	})
	if mvRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on valid folder move, got %d: %s", mvRec.Code, mvRec.Body.String())
	}
	var mvOut kb.MoveEntryResult
	if err := json.Unmarshal(mvRec.Body.Bytes(), &mvOut); err != nil || !mvOut.Moved || mvOut.Kind != "folder" {
		t.Fatalf("unexpected move output: %s", mvRec.Body.String())
	}

	// 8. PATCH /entries/pin & POST /entries/batch
	pinRec := doJSONReq(t, router, http.MethodPatch, "/api/v1/spaces/kb-upgrade/entries/pin", map[string]any{
		"path":   "contracts/2027",
		"kind":   "folder",
		"pinned": true,
	})
	if pinRec.Code != http.StatusOK {
		t.Fatalf("PATCH /entries/pin: expected 200, got %d: %s", pinRec.Code, pinRec.Body.String())
	}

	bOpRec := doJSONReq(t, router, http.MethodPost, "/api/v1/spaces/kb-upgrade/entries/batch", map[string]any{
		"action": "trash",
		"paths":  []string{"contracts/2027", "does-not-exist.md"},
	})
	if bOpRec.Code != http.StatusOK {
		t.Fatalf("POST /entries/batch: expected 200, got %d: %s", bOpRec.Code, bOpRec.Body.String())
	}
	var bOpOut struct {
		Action    string   `json:"action"`
		Succeeded []string `json:"succeeded"`
		Failed    []struct {
			Path  string `json:"path"`
			Error string `json:"error"`
		} `json:"failed"`
	}
	if err := json.Unmarshal(bOpRec.Body.Bytes(), &bOpOut); err != nil {
		t.Fatalf("decode batch op: %v", err)
	}
	if bOpOut.Action != "trash" || len(bOpOut.Succeeded) != 1 || len(bOpOut.Failed) != 1 {
		t.Fatalf("expected 1 succeeded + 1 failed in batch trash, got %+v", bOpOut)
	}
}

func TestKBUpgradePG17EndToEnd(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("DATABASE_URL"))
	if dsn == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 KB upgrade E2E test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("pgxpool.New: %v", err)
	}
	defer pool.Close()

	// Run core migrations TWICE to prove 0009 and 0010 are 100% idempotent.
	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("storage.Migrate #1: %v", err)
	}
	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("storage.Migrate #2 (idempotency): %v", err)
	}
	if err := collab.Migrate(ctx, pool); err != nil {
		t.Fatalf("collab.Migrate: %v", err)
	}

	var orgID, userID string
	if err := pool.QueryRow(ctx, `SELECT id::text FROM organizations ORDER BY created_at ASC LIMIT 1`).Scan(&orgID); err != nil {
		t.Fatalf("lookup org: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT id::text FROM users ORDER BY created_at ASC LIMIT 1`).Scan(&userID); err != nil {
		t.Fatalf("lookup user: %v", err)
	}

	slug := "kb-pg-e2e-" + strings.ReplaceAll(uuid.NewString()[:8], "-", "")
	var spaceID string
	if err := pool.QueryRow(ctx, `
		INSERT INTO spaces (org_id, owner_id, kind, slug, name, description, mount_path)
		VALUES ($1::uuid, $2::uuid, 'project', $3, 'KB PG E2E', 'test', $3)
		RETURNING id::text
	`, orgID, userID, slug).Scan(&spaceID); err != nil {
		t.Fatalf("insert temp space: %v", err)
	}
	t.Cleanup(func() {
		cCtx, cCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cCancel()
		_, _ = pool.Exec(cCtx, `DELETE FROM spaces WHERE id = $1::uuid`, spaceID)
	})

	dataDir := t.TempDir()
	bus := drivers.NewMemoryEventBus()
	defer bus.Close()

	collabMod := collab.NewModule(pool, bus)
	if err := collabMod.Start(ctx); err != nil {
		t.Fatalf("collabMod.Start: %v", err)
	}
	defer func() { _ = collabMod.Stop(context.Background()) }()

	kbVFS, err := kb.NewVFSService(kb.VFSConfig{
		DataDir:  dataDir,
		Pool:     pool,
		EventBus: bus,
		DiskStatFn: func(p string) (kb.DiskWatermark, error) {
			return kb.DiskWatermark{Path: p, TotalBytes: 100 << 30, AvailBytes: 80 << 30, UsedBytes: 20 << 30, UsedPercent: 20}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	defer kbVFS.Close()

	kbRefinery, err := kb.NewRefineryService(kb.RefineryConfig{
		DataDir:  dataDir,
		Pool:     pool,
		VFS:      kbVFS,
		EventBus: bus,
	})
	if err != nil {
		t.Fatalf("NewRefineryService: %v", err)
	}
	defer kbRefinery.Close()

	// Create folder + DOCX + backlink + comment, then move folder and verify atomic rewrite across all tables!
	if _, err := kbVFS.CreateFolder(ctx, slug, "legal/2025"); err != nil {
		t.Fatalf("CreateFolder: %v", err)
	}
	docxBytes := buildKBTestDOCX(t, "NDA Agreement", "Confidential terms apply.")
	if _, err := kbVFS.WriteFile(ctx, slug, "legal/2025/nda.docx", docxBytes, "", userID); err != nil {
		t.Fatalf("WriteFile nda.docx: %v", err)
	}
	if _, err := kbRefinery.RefineFileDetailed(ctx, slug, "legal/2025/nda.docx"); err != nil {
		t.Fatalf("RefineFileDetailed: %v", err)
	}

	oldURI := "fdb://" + slug + "/vfs/file/legal/2025/nda.docx"
	otherURI := "fdb://" + slug + "/vfs/file/README.md"
	if _, err := collabMod.Service().AddBacklink(ctx, collab.AddBacklinkInput{
		SpaceID: spaceID,
		FromURI: otherURI,
		ToURI:   oldURI,
	}); err != nil {
		t.Fatalf("AddBacklink: %v", err)
	}
	if _, err := collabMod.Service().CreateComment(ctx, collab.CreateCommentInput{
		OrgID:     orgID,
		SpaceID:   spaceID,
		TargetURI: oldURI + "#page=1",
		AuthorID:  userID,
		Body:      "Reviewed NDA clause.",
	}); err != nil {
		t.Fatalf("CreateComment: %v", err)
	}

	// Atomic folder move -> triggers vfs.entry.moved -> mod-collab rewrites backlink & comment!
	mvRes, err := kbVFS.MoveEntry(ctx, slug, "legal/2025", "legal/2026", userID)
	if err != nil || !mvRes.Moved {
		t.Fatalf("MoveEntry folder: res=%+v err=%v", mvRes, err)
	}

	newURI := "fdb://" + slug + "/vfs/file/legal/2026/nda.docx"
	graph, err := collabMod.Service().ListBacklinks(ctx, spaceID, newURI)
	if err != nil || len(graph.Inbound) != 1 {
		t.Fatalf("expected rewritten inbound backlink on %s, got %+v err=%v", newURI, graph, err)
	}
	comments, err := collabMod.Service().ListComments(ctx, spaceID, newURI)
	if err != nil || len(comments) != 1 || comments[0].TargetURI != newURI+"#page=1" {
		t.Fatalf("expected rewritten comment target_uri %s#page=1, got %+v err=%v", newURI, comments, err)
	}

	// Whole-folder soft-delete + batch restore!
	delRes, err := kbVFS.SoftDeleteEntry(ctx, slug, "legal/2026", userID)
	if err != nil || delRes.TrashBatchID == "" {
		t.Fatalf("SoftDeleteEntry folder: res=%+v err=%v", delRes, err)
	}
	restoreRes, err := kbVFS.RestoreTrashBatch(ctx, slug, delRes.TrashBatchID, userID)
	if err != nil || restoreRes.RestoredCount < 2 || len(restoreRes.Files) != 1 {
		t.Fatalf("RestoreTrashBatch: res=%+v err=%v", restoreRes, err)
	}
}
