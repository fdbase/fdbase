package kb_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/xuri/excelize/v2"

	apikb "github.com/realchendahuang/fdbase/server/internal/api/kb"
	apirefinery "github.com/realchendahuang/fdbase/server/internal/api/refinery"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	modkb "github.com/realchendahuang/fdbase/server/internal/modules/kb"
	modrefinery "github.com/realchendahuang/fdbase/server/internal/modules/refinery"
	platformjobs "github.com/realchendahuang/fdbase/server/internal/platform/jobs"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
)

type stubEmbedClient struct{}

func (stubEmbedClient) Embed(_ context.Context, req gateway.EmbedRequest) (gateway.EmbedResponse, error) {
	vecs := make([][]float32, len(req.Texts))
	for i := range req.Texts {
		vecs[i] = []float32{0.25, 0.5, 0.75, 1.0}
	}
	return gateway.EmbedResponse{Model: "stub-embed-v1", Dim: 4, Embeddings: vecs}, nil
}

func setupKBAPIKernel(t *testing.T, withJobs bool) (*testkernel.TestKernel, *apikb.Handler, *apirefinery.Handler, string) {
	t.Helper()
	h := &apikb.Handler{}
	rh := &apirefinery.Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(h, rh))
	ctx := context.Background()

	if err := modkb.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("modkb.Migrate: %v", err)
	}
	vfs, err := modkb.NewVFSService(modkb.VFSConfig{
		DataDir:       tk.DataDir,
		Pool:          tk.Pool,
		EventBus:      tk.EventBus,
		BlobStore:     tk.BlobStore,
		PartSizeBytes: 64 * 1024,
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	t.Cleanup(func() { _ = vfs.Close() })

	refinerySvc, err := modrefinery.NewRefineryService(modrefinery.RefineryConfig{
		VFS:      vfs,
		EventBus: tk.EventBus,
	})
	if err != nil {
		t.Fatalf("NewRefineryService: %v", err)
	}
	t.Cleanup(func() { _ = refinerySvc.Close() })

	searchSvc := modkb.NewSearchService(tk.Pool)
	embedder := modrefinery.NewGatewayEmbedder(modrefinery.GatewayEmbedderConfig{
		Client:       stubEmbedClient{},
		DefaultOrgID: tk.Org.ID,
	})

	h.Auth = tk.Auth
	h.Store = tk.Store
	h.Audit = tk.Audit
	h.KBVFS = vfs
	h.RefineryTrigger = refinerySvc
	h.KBSearch = searchSvc
	h.KBEmbedder = embedder

	rh.Auth = tk.Auth
	rh.Store = tk.Store
	rh.Refinery = refinerySvc

	if withJobs {
		if err := platformjobs.EnsureSchema(ctx, tk.Pool); err != nil {
			t.Fatalf("platformjobs.EnsureSchema: %v", err)
		}
		wp, wpErr := platformjobs.NewWorkerPool(platformjobs.WorkerPoolConfig{
			Pool: tk.Pool,
			Queues: map[string]platformjobs.QueueConfig{
				"refinery_fast":  {MaxWorkers: 1},
				"refinery_heavy": {MaxWorkers: 1},
			},
		})
		if wpErr != nil {
			t.Fatalf("platformjobs.NewWorkerPool: %v", wpErr)
		}
		h.Jobs = wp
		rh.Jobs = wp
	}

	sp := tk.CreateSpace(t, "api-kb-"+uuid.NewString()[:6], "API KB Space")
	return tk, h, rh, sp.Slug
}

func doRawHTTP(t *testing.T, tk *testkernel.TestKernel, actor testkernel.TestActor, method, path string, body []byte, contentType string) (*http.Response, []byte) {
	t.Helper()
	var rdr io.Reader
	if body != nil {
		rdr = bytes.NewReader(body)
	}
	req, err := http.NewRequest(method, tk.BaseURL+path, rdr)
	if err != nil {
		t.Fatalf("NewRequest %s %s: %v", method, path, err)
	}
	if actor.BearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+actor.BearerToken)
	} else if actor.Cookie != nil {
		req.AddCookie(actor.Cookie)
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("Do %s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("ReadAll %s %s: %v", method, path, err)
	}
	return resp, raw
}

func TestKBAPI_FullFileTreeVersionsTrashRestoreAndBatchLifecycle(t *testing.T) {
	tk, _, _, slug := setupKBAPIKernel(t, false)

	// 1. Create folder.
	resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/folders", map[string]any{
		"path": "guides/onboarding",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create folder expected 201, got %d: %s", resp.StatusCode, raw)
	}

	// 2. Write file v1 & v2 (triggers refinery).
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPut, "/api/v1/spaces/"+slug+"/file", map[string]any{
		"path":    "guides/onboarding/welcome.md",
		"content": "# Welcome v1\n\nInitial onboarding steps.",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("write file v1 expected 200, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPut, "/api/v1/spaces/"+slug+"/file", map[string]any{
		"path":    "guides/onboarding/welcome.md",
		"content": "# Welcome v2\n\nUpdated onboarding steps.",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("write file v2 expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// 3. Read file by path (includes sha256 for optimistic locking).
	qPath := url.QueryEscape("guides/onboarding/welcome.md")
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/spaces/"+slug+"/file?path="+qPath, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "Welcome v2") {
		t.Fatalf("read file expected 200 with v2, got %d: %s", resp.StatusCode, raw)
	}
	var readFileOut modkb.FileContent
	if err := json.Unmarshal(raw, &readFileOut); err != nil || readFileOut.SHA256 == "" {
		t.Fatalf("read file expected non-empty sha256, got err=%v body=%s", err, raw)
	}
	// Stale expected_sha256 must return HTTP 409 with stable code CONFLICT.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPut, "/api/v1/spaces/"+slug+"/file", map[string]any{
		"path":            "guides/onboarding/welcome.md",
		"content":         "# Stale write",
		"expected_sha256": "deadbeef",
	})
	if resp.StatusCode != http.StatusConflict || !strings.Contains(string(raw), `"code":"CONFLICT"`) {
		t.Fatalf("stale expected_sha256 expected 409 CONFLICT, got %d: %s", resp.StatusCode, raw)
	}
	// Matching expected_sha256 succeeds and returns updated sha256.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPut, "/api/v1/spaces/"+slug+"/file", map[string]any{
		"path":            "guides/onboarding/welcome.md",
		"content":         "# Welcome v2\n\nUpdated onboarding steps.",
		"expected_sha256": readFileOut.SHA256,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("matching expected_sha256 expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// 4. List files, Tree (include_counts=true and false), Tree Batch.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/spaces/"+slug+"/files?path=guides/onboarding", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "welcome.md") {
		t.Fatalf("list files expected 200, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/spaces/"+slug+"/tree?path=guides&include_counts=false", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "onboarding") {
		t.Fatalf("get tree expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var treeOut modkb.TreeListing
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/spaces/"+slug+"/tree?path=guides/onboarding&include_counts=true", nil)
	if resp.StatusCode != http.StatusOK || json.Unmarshal(raw, &treeOut) != nil || len(treeOut.Entries) != 1 {
		t.Fatalf("get tree with counts expected 200 & 1 entry, got %d: %s", resp.StatusCode, raw)
	}
	fileID := treeOut.Entries[0].ID

	// Read file by UUID fallback!
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/spaces/"+slug+"/file?path="+url.QueryEscape(fileID), nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "Welcome v2") {
		t.Fatalf("read file by UUID fallback expected 200, got %d: %s", resp.StatusCode, raw)
	}

	incCounts := true
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/tree/batch", map[string]any{
		"paths":          []string{"", "guides", "guides/onboarding"},
		"include_counts": &incCounts,
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "welcome.md") {
		t.Fatalf("batch tree expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// 5. Pin & unpin entry.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPatch, "/api/v1/spaces/"+slug+"/entries/pin", map[string]any{
		"path":   "guides/onboarding/welcome.md",
		"kind":   "file",
		"pinned": true,
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"pinned":true`) {
		t.Fatalf("pin entry expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// 6. List versions & restore version v1.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/spaces/"+slug+"/files/versions?path="+qPath, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("list versions expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var verOut struct {
		Items []modkb.FileVersion `json:"items"`
	}
	if err := json.Unmarshal(raw, &verOut); err != nil || len(verOut.Items) < 2 {
		t.Fatalf("expected >=2 versions, got %d (err=%v)", len(verOut.Items), err)
	}
	v1ID := verOut.Items[len(verOut.Items)-1].ID
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/files/restore", map[string]any{
		"version_id": v1ID,
		"path":       "guides/onboarding/welcome.md",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("restore version expected 200, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/spaces/"+slug+"/file?path="+qPath, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "Welcome v1") {
		t.Fatalf("expected restored v1 content, got %d: %s", resp.StatusCode, raw)
	}

	// 7. Move file via /files/move (with alias fields path/new_path + error when missing) and /entries/move.
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/files/move", map[string]any{})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("move file empty expected 400, got %d", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/files/move", map[string]any{
		"path":     "guides/onboarding/welcome.md",
		"new_path": "guides/onboarding/start.md",
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "guides/onboarding/start.md") {
		t.Fatalf("move file expected 200, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/entries/move", map[string]any{
		"from_path": "guides/onboarding",
		"to_path":   "docs/onboarding",
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"kind":"folder"`) {
		t.Fatalf("move entry folder expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// 8. Batch entries: pin, unpin, reindex, move, trash (plus partial failure).
	for _, tc := range []struct {
		name string
		body map[string]any
	}{
		{"pin", map[string]any{"action": "pin", "paths": []string{"docs/onboarding/start.md", "docs/does-not-exist.md"}}},
		{"unpin", map[string]any{"action": "unpin", "paths": []string{"docs/onboarding/start.md"}}},
		{"reindex", map[string]any{"action": "reindex", "paths": []string{"docs/onboarding/start.md"}}},
		{"move", map[string]any{"action": "move", "paths": []string{"docs/onboarding/start.md"}, "target_dir": "moved"}},
		{"trash", map[string]any{"action": "trash", "paths": []string{"moved/start.md"}}},
	} {
		resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/entries/batch", tc.body)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("batch %s expected 200, got %d: %s", tc.name, resp.StatusCode, raw)
		}
	}

	// 9. List trash + restore by path + restore missing target 400.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/spaces/"+slug+"/files/trash", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "moved/start.md") {
		t.Fatalf("list trash expected 200 with start.md, got %d: %s", resp.StatusCode, raw)
	}
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/files/restore", map[string]any{})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("restore empty body expected 400, got %d", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/files/restore", map[string]any{
		"path": "moved/start.md",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("restore by path expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// 10. Delete folder via DELETE /file and restore via trash_batch_id!
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/spaces/"+slug+"/file?path=moved", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("delete folder expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var delOut struct {
		TrashBatchID string `json:"trash_batch_id"`
		Kind         string `json:"kind"`
	}
	if err := json.Unmarshal(raw, &delOut); err != nil || delOut.TrashBatchID == "" || delOut.Kind != "folder" {
		t.Fatalf("unexpected delete folder payload: %s", raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/files/restore", map[string]any{
		"trash_batch_id": delOut.TrashBatchID,
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "moved/start.md") {
		t.Fatalf("restore trash_batch_id expected 200, got %d: %s", resp.StatusCode, raw)
	}
}

func TestKBAPI_ChunkedUploadDownloadSheetPreviewRefineryAndSearch(t *testing.T) {
	tk, h, rh, slug := setupKBAPIKernel(t, true)
	otherSpace := tk.CreateSpace(t, "api-kb-other-"+uuid.NewString()[:6], "Other KB Space")

	// Build a real XLSX workbook for chunked upload + async refinery queue + sheet preview.
	wb := excelize.NewFile()
	wb.SetSheetName("Sheet1", "Data")
	_ = wb.SetCellValue("Data", "A1", "Item")
	_ = wb.SetCellValue("Data", "B1", "Qty")
	_ = wb.SetCellValue("Data", "A2", "Widget")
	_ = wb.SetCellValue("Data", "B2", 42)
	var xlsxBuf bytes.Buffer
	if err := wb.Write(&xlsxBuf); err != nil {
		t.Fatalf("excelize write: %v", err)
	}
	_ = wb.Close()
	xlsxBytes := xlsxBuf.Bytes()

	// 1. Init upload (using total_size fallback).
	resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/uploads/init", map[string]any{
		"path":       "reports/inventory.xlsx",
		"total_size": len(xlsxBytes),
		"mime_type":  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("init upload expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var initOut struct {
		UploadID   string `json:"upload_id"`
		TotalParts int    `json:"total_parts"`
	}
	if err := json.Unmarshal(raw, &initOut); err != nil || initOut.UploadID == "" {
		t.Fatalf("decode init upload: %v (%s)", err, raw)
	}

	// UploadPart edge cases: invalid part 0 (400), part > TotalParts (400), cross-space uploadID (403).
	rBad, _ := doRawHTTP(t, tk, tk.Owner, http.MethodPut, "/api/v1/spaces/"+slug+"/uploads/"+initOut.UploadID+"/parts/0", xlsxBytes, "application/octet-stream")
	if rBad.StatusCode != http.StatusBadRequest {
		t.Fatalf("part 0 expected 400, got %d", rBad.StatusCode)
	}
	rOver, _ := doRawHTTP(t, tk, tk.Owner, http.MethodPut, "/api/v1/spaces/"+slug+"/uploads/"+initOut.UploadID+"/parts/99", xlsxBytes, "application/octet-stream")
	if rOver.StatusCode != http.StatusBadRequest {
		t.Fatalf("part 99 expected 400, got %d", rOver.StatusCode)
	}
	rCross, _ := doRawHTTP(t, tk, tk.Owner, http.MethodPut, "/api/v1/spaces/"+otherSpace.Slug+"/uploads/"+initOut.UploadID+"/parts/1", xlsxBytes, "application/octet-stream")
	if rCross.StatusCode != http.StatusForbidden {
		t.Fatalf("cross-space upload part expected 403, got %d", rCross.StatusCode)
	}

	// Upload valid part 1.
	rPart, rawPart := doRawHTTP(t, tk, tk.Owner, http.MethodPut, "/api/v1/spaces/"+slug+"/uploads/"+initOut.UploadID+"/parts/1", xlsxBytes, "application/octet-stream")
	if rPart.StatusCode != http.StatusOK {
		t.Fatalf("upload part 1 expected 200, got %d: %s", rPart.StatusCode, rawPart)
	}

	// Cross-space complete rejected with 403.
	resp, _ = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+otherSpace.Slug+"/uploads/"+initOut.UploadID+"/complete", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("cross-space complete expected 403, got %d", resp.StatusCode)
	}

	// Complete heavy .xlsx upload -> enqueues async job & returns refinery_status="queued"!
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/uploads/"+initOut.UploadID+"/complete", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"refinery_status":"queued"`) {
		t.Fatalf("complete xlsx upload expected 200 queued, got %d: %s", resp.StatusCode, raw)
	}

	// Also upload a small .md file via chunked upload -> sync refine path!
	mdBody := []byte("# Release Notes\n\nShipped Layer 3 TDD Safety Net.")
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/uploads/init", map[string]any{
		"path":       "notes/release.md",
		"size_bytes": len(mdBody),
		"mime_type":  "text/markdown",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("init md upload expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var initMD struct {
		UploadID string `json:"upload_id"`
	}
	_ = json.Unmarshal(raw, &initMD)
	rPartMD, _ := doRawHTTP(t, tk, tk.Owner, http.MethodPut, "/api/v1/spaces/"+slug+"/uploads/"+initMD.UploadID+"/parts/1", mdBody, "application/octet-stream")
	if rPartMD.StatusCode != http.StatusOK {
		t.Fatalf("upload md part 1 expected 200, got %d", rPartMD.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/uploads/"+initMD.UploadID+"/complete", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"refinery_status":"indexed"`) {
		t.Fatalf("complete md upload expected 200 indexed, got %d: %s", resp.StatusCode, raw)
	}

	// 2. Download endpoint (missing path 400, valid 200).
	rNoPath, _ := doRawHTTP(t, tk, tk.Owner, http.MethodGet, "/api/v1/spaces/"+slug+"/download", nil, "")
	if rNoPath.StatusCode != http.StatusBadRequest {
		t.Fatalf("download missing path expected 400, got %d", rNoPath.StatusCode)
	}
	rDL, rawDL := doRawHTTP(t, tk, tk.Owner, http.MethodGet, "/api/v1/spaces/"+slug+"/download?path="+url.QueryEscape("notes/release.md"), nil, "")
	if rDL.StatusCode != http.StatusOK || string(rawDL) != string(mdBody) {
		t.Fatalf("download release.md expected 200 exact body, got %d: %q", rDL.StatusCode, string(rawDL))
	}

	// 3. Sheet preview endpoint.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/spaces/"+slug+"/preview/sheet?path="+url.QueryEscape("reports/inventory.xlsx")+"&sheet=Data&offset=0&limit=10", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "Widget") {
		t.Fatalf("preview sheet expected 200 with Widget, got %d: %s", resp.StatusCode, raw)
	}

	// 4. Refined file (markdown/ir/chunks), Refinery status, Reindex (async 202 + sync 200).
	for _, fmtName := range []string{"markdown", "ir", "chunks"} {
		resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/spaces/"+slug+"/files/refined?path="+url.QueryEscape("notes/release.md")+"&format="+fmtName, nil)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("get refined (%s) expected 200, got %d: %s", fmtName, resp.StatusCode, raw)
		}
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/spaces/"+slug+"/refinery/status", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"indexed":1`) {
		t.Fatalf("refinery status expected 200 with indexed=1, got %d: %s", resp.StatusCode, raw)
	}

	// Async reindex (with h.Jobs != nil) -> 202 Accepted.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/files/reindex", map[string]any{
		"path":  "reports/inventory.xlsx",
		"tier":  "tier1",
		"ocr":   true,
		"force": true,
	})
	if resp.StatusCode != http.StatusAccepted || !strings.Contains(string(raw), `"refinery_status":"queued"`) {
		t.Fatalf("async reindex expected 202 queued, got %d: %s", resp.StatusCode, raw)
	}
	// Batch reindex with h.Jobs != nil.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/entries/batch", map[string]any{
		"action": "reindex",
		"paths":  []string{"notes/release.md"},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("batch async reindex expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// Sync reindex (set rh.Jobs = nil) -> 200 OK.
	h.Jobs = nil
	rh.Jobs = nil
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/files/reindex", map[string]any{
		"path":  "notes/release.md",
		"force": true,
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"refinery_status":"indexed"`) {
		t.Fatalf("sync reindex expected 200 indexed, got %d: %s", resp.StatusCode, raw)
	}

	// 5. Space KB Search & Global KB Search (with KBEmbedder active).
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/kb/search", map[string]any{
		"q":     "release",
		"limit": 5,
	})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "notes/release.md") {
		t.Fatalf("space kb search expected 200 with release.md, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/kb/search?q=release&space="+slug, nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "notes/release.md") {
		t.Fatalf("global kb search (space scoped) expected 200, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/kb/search?q=release", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "notes/release.md") {
		t.Fatalf("global kb search (all accessible) expected 200, got %d: %s", resp.StatusCode, raw)
	}
}

func TestKBAPI_RBACSpaceIsolationAndServiceUnavailable(t *testing.T) {
	tk, h, rh, slug := setupKBAPIKernel(t, false)

	// Seed a file as owner.
	resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodPut, "/api/v1/spaces/"+slug+"/file", map[string]any{
		"path":    "secret.md",
		"content": "classified",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("seed file failed: %d %s", resp.StatusCode, raw)
	}

	// Create viewer (read-only) and outsider (no access).
	viewer := tk.CreateUser(t, "kbviewer", "kbviewer@test.local", "KbViewer!2026", "member")
	outsider := tk.CreateUser(t, "kboutsider", "kboutsider@test.local", "KbOutsider!2026", "member")
	tk.GrantSpaceAccess(t, slug, viewer.User.ID, "read")

	// Outsider gets 403 on read & download & search.
	resp, _ = tk.AuthRequest(t, outsider, http.MethodGet, "/api/v1/spaces/"+slug+"/tree", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider tree expected 403, got %d", resp.StatusCode)
	}
	rDLOut, _ := doRawHTTP(t, tk, outsider, http.MethodGet, "/api/v1/spaces/"+slug+"/download?path=secret.md", nil, "")
	if rDLOut.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider download expected 403, got %d", rDLOut.StatusCode)
	}
	// Outsider global search sees 0 accessible spaces -> 200 empty items!
	resp, raw = tk.AuthRequest(t, outsider, http.MethodGet, "/api/v1/kb/search?q=secret", nil)
	if resp.StatusCode != http.StatusOK || strings.Contains(string(raw), "secret.md") {
		t.Fatalf("outsider global search must NOT leak secret.md, got %d: %s", resp.StatusCode, raw)
	}

	// Viewer gets 200 on read/tree/download/search/status, 403 on write/folder/delete/upload/move/pin/reindex!
	resp, _ = tk.AuthRequest(t, viewer, http.MethodGet, "/api/v1/spaces/"+slug+"/file?path=secret.md", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("viewer read expected 200, got %d", resp.StatusCode)
	}
	for _, tc := range []struct {
		method string
		path   string
		body   map[string]any
	}{
		{http.MethodPut, "/api/v1/spaces/" + slug + "/file", map[string]any{"path": "x.md", "content": "x"}},
		{http.MethodPost, "/api/v1/spaces/" + slug + "/folders", map[string]any{"path": "f"}},
		{http.MethodDelete, "/api/v1/spaces/" + slug + "/file?path=secret.md", nil},
		{http.MethodPost, "/api/v1/spaces/" + slug + "/uploads/init", map[string]any{"path": "u.txt", "size_bytes": 5}},
		{http.MethodPatch, "/api/v1/spaces/" + slug + "/entries/pin", map[string]any{"path": "secret.md", "pinned": true}},
		{http.MethodPost, "/api/v1/spaces/" + slug + "/entries/move", map[string]any{"from_path": "secret.md", "to_path": "s2.md"}},
		{http.MethodPost, "/api/v1/spaces/" + slug + "/files/reindex", map[string]any{"path": "secret.md"}},
	} {
		resp, _ = tk.AuthRequest(t, viewer, tc.method, tc.path, tc.body)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("viewer %s %s expected 403, got %d", tc.method, tc.path, resp.StatusCode)
		}
	}

	// Service unavailable / 404 guards when KBVFS / Refinery / KBSearch are nil.
	origVFS, origRef, origTrigger, origSearch := h.KBVFS, rh.Refinery, h.RefineryTrigger, h.KBSearch
	defer func() {
		h.KBVFS, rh.Refinery, h.RefineryTrigger, h.KBSearch = origVFS, origRef, origTrigger, origSearch
	}()

	h.KBSearch = nil
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/kb/search", map[string]any{"query": "secret"})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"items":[]`) {
		t.Fatalf("nil KBSearch space search expected 200 empty, got %d: %s", resp.StatusCode, raw)
	}
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodGet, "/api/v1/kb/search?q=secret", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"items":[]`) {
		t.Fatalf("nil KBSearch global search expected 200 empty, got %d: %s", resp.StatusCode, raw)
	}

	rh.SetRefinery(nil)
	h.SetRefineryTrigger(nil)
	for _, ep := range []struct {
		method string
		path   string
		body   map[string]any
	}{
		{http.MethodGet, "/api/v1/spaces/" + slug + "/files/refined?path=secret.md", nil},
		{http.MethodGet, "/api/v1/spaces/" + slug + "/refinery/status", nil},
		{http.MethodPost, "/api/v1/spaces/" + slug + "/files/reindex", map[string]any{"path": "secret.md"}},
	} {
		resp, _ = tk.AuthRequest(t, tk.Owner, ep.method, ep.path, ep.body)
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("unmounted ext-refinery %s %s expected 404, got %d", ep.method, ep.path, resp.StatusCode)
		}
	}

	h.KBVFS = nil
	for _, ep := range []struct {
		method string
		path   string
		body   map[string]any
	}{
		{http.MethodPost, "/api/v1/spaces/" + slug + "/uploads/init", map[string]any{"path": "a.txt", "size_bytes": 1}},
		{http.MethodPost, "/api/v1/spaces/" + slug + "/uploads/u1/complete", nil},
		{http.MethodGet, "/api/v1/spaces/" + slug + "/preview/sheet?path=a.xlsx", nil},
		{http.MethodGet, "/api/v1/spaces/" + slug + "/files", nil},
		{http.MethodGet, "/api/v1/spaces/" + slug + "/tree", nil},
		{http.MethodPost, "/api/v1/spaces/" + slug + "/tree/batch", map[string]any{"paths": []string{""}}},
		{http.MethodPost, "/api/v1/spaces/" + slug + "/entries/move", map[string]any{"from_path": "a", "to_path": "b"}},
		{http.MethodPost, "/api/v1/spaces/" + slug + "/entries/batch", map[string]any{"action": "pin", "paths": []string{"a"}}},
		{http.MethodPatch, "/api/v1/spaces/" + slug + "/entries/pin", map[string]any{"path": "a", "pinned": true}},
		{http.MethodPost, "/api/v1/spaces/" + slug + "/folders", map[string]any{"path": "a"}},
		{http.MethodGet, "/api/v1/spaces/" + slug + "/file?path=a", nil},
		{http.MethodPut, "/api/v1/spaces/" + slug + "/file", map[string]any{"path": "a", "content": "x"}},
		{http.MethodDelete, "/api/v1/spaces/" + slug + "/file?path=a", nil},
		{http.MethodGet, "/api/v1/spaces/" + slug + "/files/versions?path=a", nil},
		{http.MethodGet, "/api/v1/spaces/" + slug + "/files/trash", nil},
		{http.MethodPost, "/api/v1/spaces/" + slug + "/files/restore", map[string]any{"path": "a"}},
		{http.MethodPost, "/api/v1/spaces/" + slug + "/files/move", map[string]any{"from_path": "a", "to_path": "b"}},
	} {
		resp, _ = tk.AuthRequest(t, tk.Owner, ep.method, ep.path, ep.body)
		if resp.StatusCode != http.StatusServiceUnavailable {
			t.Fatalf("nil KBVFS %s %s expected 503, got %d", ep.method, ep.path, resp.StatusCode)
		}
	}
	rUpNil, _ := doRawHTTP(t, tk, tk.Owner, http.MethodPut, "/api/v1/spaces/"+slug+"/uploads/u1/parts/1", []byte("x"), "application/octet-stream")
	if rUpNil.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("nil KBVFS upload part expected 503, got %d", rUpNil.StatusCode)
	}
	rDLNil, _ := doRawHTTP(t, tk, tk.Owner, http.MethodGet, "/api/v1/spaces/"+slug+"/download?path=a", nil, "")
	if rDLNil.StatusCode != http.StatusServiceUnavailable {
		t.Fatalf("nil KBVFS download expected 503, got %d", rDLNil.StatusCode)
	}
}
