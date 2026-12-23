package kb

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/xuri/excelize/v2"

	"github.com/realchendahuang/fdbase/server/internal/modules/ragpgvector"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/platform/memory"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

var testHNSWDropMu sync.Mutex

func openTestPG(t *testing.T) (*pgxpool.Pool, string, string) {
	t.Helper()
	dsn := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if dsn == "" {
		dsn = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if dsn == "" {
		t.Skip("DATABASE_URL not set; skipping PostgreSQL 17 integration test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("pgxpool.New: %v", err)
	}
	t.Cleanup(pool.Close)

	if err := pool.Ping(ctx); err != nil {
		t.Fatalf("postgres ping: %v", err)
	}
	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("storage.Migrate: %v", err)
	}

	var orgID, userID string
	if err := pool.QueryRow(ctx, `SELECT id::text FROM organizations ORDER BY created_at ASC LIMIT 1`).Scan(&orgID); err != nil {
		t.Fatalf("lookup seeded org: %v", err)
	}
	if err := pool.QueryRow(ctx, `SELECT id::text FROM users ORDER BY created_at ASC LIMIT 1`).Scan(&userID); err != nil {
		t.Fatalf("lookup seeded user: %v", err)
	}
	return pool, orgID, userID
}

func createTempSpace(t *testing.T, pool *pgxpool.Pool, orgID, ownerID, prefix string, quotaBytes *int64) (spaceID, slug string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	slug = fmt.Sprintf("%s-%s", prefix, strings.ReplaceAll(uuid.NewString()[:8], "-", ""))
	err := pool.QueryRow(ctx, `
		INSERT INTO spaces (org_id, owner_id, kind, slug, name, description, mount_path, storage_quota_bytes)
		VALUES ($1::uuid, $2::uuid, 'project', $3, $4, 'test space', $3, $5)
		RETURNING id::text
	`, orgID, ownerID, slug, "Test "+slug, quotaBytes).Scan(&spaceID)
	if err != nil {
		t.Fatalf("create temp space %s: %v", slug, err)
	}

	t.Cleanup(func() {
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanCancel()
		_, _ = pool.Exec(cleanCtx, `DELETE FROM spaces WHERE id = $1::uuid`, spaceID)
	})
	return spaceID, slug
}

func TestDiskWatermarkRealAndThresholds(t *testing.T) {
	dir := t.TempDir()
	wm, err := CheckDiskWatermark(dir)
	if err != nil {
		t.Fatalf("CheckDiskWatermark real dir: %v", err)
	}
	if wm.TotalBytes == 0 {
		t.Fatalf("expected non-zero TotalBytes, got %+v", wm)
	}
	if wm.UsedPercent < 0 || wm.UsedPercent > 100 {
		t.Fatalf("UsedPercent out of range: %+v", wm)
	}

	// Non-existent nested subdir should gracefully stat ancestor.
	nestedWM, err := CheckDiskWatermark(filepath.Join(dir, "not", "created", "yet"))
	if err != nil {
		t.Fatalf("CheckDiskWatermark nested dir: %v", err)
	}
	if nestedWM.TotalBytes == 0 {
		t.Fatalf("expected non-zero TotalBytes for nested dir, got %+v", nestedWM)
	}

	// Test 85% warning threshold (allows upload, sets DiskWarning, emits warning event).
	bus := drivers.NewMemoryEventBus()
	defer bus.Close()

	var warnEvents atomic.Int32
	sub, err := bus.Subscribe("vfs.disk.watermark_warning", func(_ context.Context, _ drivers.Event) {
		warnEvents.Add(1)
	})
	if err != nil {
		t.Fatalf("subscribe warning: %v", err)
	}
	defer sub.Unsubscribe()

	pool, orgID, userID := openTestPG(t)
	_, warnSlug := createTempSpace(t, pool, orgID, userID, "warn-space", nil)
	_, blockSlug := createTempSpace(t, pool, orgID, userID, "block-space", nil)

	warnSvc, err := NewVFSService(VFSConfig{
		DataDir:  t.TempDir(),
		Pool:     pool,
		EventBus: bus,
		DiskStatFn: func(p string) (DiskWatermark, error) {
			return DiskWatermark{Path: p, TotalBytes: 1000, UsedBytes: 880, AvailBytes: 120, UsedPercent: 88.0}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewVFSService warn: %v", err)
	}
	defer warnSvc.Close()

	sf, err := warnSvc.WriteFile(context.Background(), warnSlug, "hello.txt", []byte("ok"), "text/plain", "")
	if err != nil {
		t.Fatalf("WriteFile at 88%% should succeed with warning, got err: %v", err)
	}
	if !sf.DiskWarning {
		t.Fatalf("expected DiskWarning=true at 88%%")
	}
	if warnEvents.Load() == 0 {
		t.Fatalf("expected vfs.disk.watermark_warning event to be emitted")
	}

	// Test 95% block threshold (rejects WriteFile and InitUpload with ErrDiskFull).
	blockSvc, err := NewVFSService(VFSConfig{
		DataDir: t.TempDir(),
		Pool:    pool,
		DiskStatFn: func(p string) (DiskWatermark, error) {
			return DiskWatermark{Path: p, TotalBytes: 1000, UsedBytes: 960, AvailBytes: 40, UsedPercent: 96.0}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewVFSService block: %v", err)
	}
	defer blockSvc.Close()

	if _, err := blockSvc.WriteFile(context.Background(), blockSlug, "a.txt", []byte("x"), "", ""); !errors.Is(err, ErrDiskFull) {
		t.Fatalf("expected ErrDiskFull on WriteFile at 96%%, got %v", err)
	}
	if _, err := blockSvc.InitUpload(context.Background(), blockSlug, "big.bin", 1024, ""); !errors.Is(err, ErrDiskFull) {
		t.Fatalf("expected ErrDiskFull on InitUpload at 96%%, got %v", err)
	}
}

func TestVFSChunkedResumableUploadQuotaAndSymlinkDefense(t *testing.T) {
	pool, orgID, userID := openTestPG(t)
	ctx := context.Background()

	quota := int64(20 * 1024 * 1024) // 20 MiB
	spaceID, slug := createTempSpace(t, pool, orgID, userID, "kb-upload", &quota)

	dataDir := t.TempDir()
	bus := drivers.NewMemoryEventBus()
	defer bus.Close()

	var eventsMu sync.Mutex
	var upsertedEvents []drivers.Event
	sub, err := bus.Subscribe("vfs.file.upserted", func(_ context.Context, evt drivers.Event) {
		eventsMu.Lock()
		upsertedEvents = append(upsertedEvents, evt)
		eventsMu.Unlock()
	})
	if err != nil {
		t.Fatalf("subscribe: %v", err)
	}
	defer sub.Unsubscribe()

	svc, err := NewVFSService(VFSConfig{
		DataDir:  dataDir,
		Pool:     pool,
		EventBus: bus,
		DiskStatFn: func(p string) (DiskWatermark, error) {
			return DiskWatermark{Path: p, TotalBytes: 100 << 30, AvailBytes: 80 << 30, UsedBytes: 20 << 30, UsedPercent: 20.0}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	defer svc.Close()

	// Build an 11 MiB payload => 3 parts (5 MiB + 5 MiB + 1 MiB) using the default 5MB part size.
	const fiveMB = 5 * 1024 * 1024
	const totalSize = fiveMB*2 + 1024*1024 // 11 MiB
	payload := make([]byte, totalSize)
	for i := range payload {
		payload[i] = byte((i*31 + 17) % 251)
	}
	wantSum := sha256.Sum256(payload)
	wantSHA := hex.EncodeToString(wantSum[:])

	// Quota exceeded check: 25 MiB > 20 MiB quota.
	if _, err := svc.InitUpload(ctx, slug, "too-big.bin", 25*1024*1024, "application/octet-stream"); !errors.Is(err, ErrQuotaExceeded) {
		t.Fatalf("expected ErrQuotaExceeded for 25MB > 20MB quota, got %v", err)
	}

	// Init 11 MiB resumable upload.
	sess, err := svc.InitUpload(ctx, slug, "archives/batch-01.bin", totalSize, "application/octet-stream")
	if err != nil {
		t.Fatalf("InitUpload: %v", err)
	}
	if sess.TotalParts != 3 || sess.PartSizeBytes != DefaultPartSizeBytes {
		t.Fatalf("unexpected upload session parts: %+v", sess)
	}

	// Upload parts out of order: part 2, then part 0.
	if _, err := svc.UploadPart(ctx, sess.UploadID, 2, bytes.NewReader(payload[fiveMB*2:])); err != nil {
		t.Fatalf("UploadPart 2: %v", err)
	}
	if _, err := svc.UploadPart(ctx, sess.UploadID, 0, bytes.NewReader(payload[:fiveMB])); err != nil {
		t.Fatalf("UploadPart 0: %v", err)
	}

	// Completing with missing part 1 must return ErrUploadIncomplete.
	if _, err := svc.CompleteUpload(ctx, sess.UploadID, userID); !errors.Is(err, ErrUploadIncomplete) {
		t.Fatalf("expected ErrUploadIncomplete before part 1, got %v", err)
	}

	// Simulate service restart (fresh VFSService with empty in-memory map) to prove true resumability!
	resumedSvc, err := NewVFSService(VFSConfig{
		DataDir:  dataDir,
		Pool:     pool,
		EventBus: bus,
		DiskStatFn: func(p string) (DiskWatermark, error) {
			return DiskWatermark{Path: p, TotalBytes: 100 << 30, AvailBytes: 80 << 30, UsedBytes: 20 << 30, UsedPercent: 20.0}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewVFSService resumed: %v", err)
	}
	defer resumedSvc.Close()

	loadedSess, err := resumedSvc.GetUploadSession(ctx, sess.UploadID)
	if err != nil {
		t.Fatalf("GetUploadSession after restart: %v", err)
	}
	if len(loadedSess.Parts) != 2 {
		t.Fatalf("expected 2 persisted parts after restart, got %d", len(loadedSess.Parts))
	}

	// Upload final missing part 1 and complete.
	if _, err := resumedSvc.UploadPart(ctx, sess.UploadID, 1, bytes.NewReader(payload[fiveMB:fiveMB*2])); err != nil {
		t.Fatalf("UploadPart 1: %v", err)
	}
	sf, err := resumedSvc.CompleteUpload(ctx, sess.UploadID, userID)
	if err != nil {
		t.Fatalf("CompleteUpload: %v", err)
	}

	if sf.SHA256 != wantSHA {
		t.Fatalf("SHA256 mismatch: got %s want %s", sf.SHA256, wantSHA)
	}
	if sf.SizeBytes != totalSize || sf.VersionNo != 1 || sf.SpaceID != spaceID {
		t.Fatalf("unexpected SpaceFile metadata: %+v", sf)
	}

	// Verify file on disk matches exact bytes.
	gotBytes, _, err := resumedSvc.ReadFile(ctx, slug, "archives/batch-01.bin")
	if err != nil {
		t.Fatalf("ReadFile merged: %v", err)
	}
	if !bytes.Equal(gotBytes, payload) {
		t.Fatalf("merged file content mismatch (len=%d)", len(gotBytes))
	}

	// Verify space_file_versions persisted in PG17.
	var versionCount int
	if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM space_file_versions WHERE file_id = $1::uuid`, sf.ID).Scan(&versionCount); err != nil {
		t.Fatalf("count space_file_versions: %v", err)
	}
	if versionCount != 1 {
		t.Fatalf("expected 1 space_file_versions row, got %d", versionCount)
	}

	// Verify vfs.file.upserted CloudEvent was emitted.
	eventsMu.Lock()
	evtCount := len(upsertedEvents)
	var lastEvt drivers.Event
	if evtCount > 0 {
		lastEvt = upsertedEvents[evtCount-1]
	}
	eventsMu.Unlock()
	if evtCount == 0 {
		t.Fatalf("expected vfs.file.upserted CloudEvent")
	}
	if lastEvt.SubjectURI != BuildFileSourceURI(slug, sf.ID) {
		t.Fatalf("unexpected CloudEvent SubjectURI: %q", lastEvt.SubjectURI)
	}

	// Verify os.Root blocks symlink TOCTOU escape.
	outsideSecret := filepath.Join(t.TempDir(), "host-secret.txt")
	if err := os.WriteFile(outsideSecret, []byte("HOST-SECRET"), 0o600); err != nil {
		t.Fatalf("write outside secret: %v", err)
	}
	evilLink := filepath.Join(dataDir, "spaces", slug, "evil-link.txt")
	if err := os.Symlink(outsideSecret, evilLink); err != nil {
		t.Fatalf("create evil symlink: %v", err)
	}
	if _, _, err := resumedSvc.ReadFile(ctx, slug, "evil-link.txt"); err == nil {
		t.Fatalf("SECURITY FAILURE: ReadFile followed escaping symlink")
	}
	if _, err := resumedSvc.WriteFile(ctx, slug, "evil-link.txt", []byte("overwrite"), "", userID); err == nil {
		t.Fatalf("SECURITY FAILURE: WriteFile overwrote escaping symlink")
	}
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/download", nil)
	if err := resumedSvc.ServeDownload(rec, req, slug, "evil-link.txt"); err == nil {
		t.Fatalf("SECURITY FAILURE: ServeDownload served escaping symlink")
	}
}

func TestVFSServeDownloadXSSHeadersAndRange(t *testing.T) {
	pool, orgID, userID := openTestPG(t)
	ctx := context.Background()
	_, slug := createTempSpace(t, pool, orgID, userID, "kb-dl", nil)

	svc, err := NewVFSService(VFSConfig{
		DataDir: t.TempDir(),
		Pool:    pool,
		DiskStatFn: func(p string) (DiskWatermark, error) {
			return DiskWatermark{Path: p, TotalBytes: 100 << 30, AvailBytes: 80 << 30, UsedBytes: 20 << 30, UsedPercent: 20.0}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	defer svc.Close()

	// Test every dangerous active/scriptable file type for mandatory anti-XSS headers.
	dangerousFiles := []struct {
		relPath string
		body    string
	}{
		{"evil/xss.svg", `<svg xmlns="http://www.w3.org/2000/svg" onload="alert(document.cookie)"/>`},
		{"evil/page.html", `<html><body><script>alert(1)</script></body></html>`},
		{"evil/page.htm", `<html><body><script>alert(2)</script></body></html>`},
		{"evil/feed.xml", `<?xml version="1.0"?><root/>`},
		{"evil/doc.xhtml", `<html xmlns="http://www.w3.org/1999/xhtml"><script>alert(3)</script></html>`},
	}

	for _, tc := range dangerousFiles {
		if _, err := svc.WriteFile(ctx, slug, tc.relPath, []byte(tc.body), "", userID); err != nil {
			t.Fatalf("WriteFile %s: %v", tc.relPath, err)
		}
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/api/v1/spaces/"+slug+"/download", nil)
		if err := svc.ServeDownload(rec, req, slug, tc.relPath); err != nil {
			t.Fatalf("ServeDownload %s: %v", tc.relPath, err)
		}
		res := rec.Result()
		if res.StatusCode != http.StatusOK {
			t.Fatalf("%s status=%d want 200", tc.relPath, res.StatusCode)
		}
		cd := res.Header.Get("Content-Disposition")
		if !strings.HasPrefix(cd, "attachment;") {
			t.Fatalf("%s missing Content-Disposition: attachment, got %q", tc.relPath, cd)
		}
		if got := res.Header.Get("X-Content-Type-Options"); got != "nosniff" {
			t.Fatalf("%s X-Content-Type-Options=%q want nosniff", tc.relPath, got)
		}
		if got := res.Header.Get("Content-Security-Policy"); got != "sandbox" {
			t.Fatalf("%s Content-Security-Policy=%q want sandbox", tc.relPath, got)
		}
	}

	// Test HTTP Range request (206 Partial Content).
	rangePayload := strings.Repeat("0123456789", 20) // 200 bytes
	if _, err := svc.WriteFile(ctx, slug, "docs/range.txt", []byte(rangePayload), "text/plain; charset=utf-8", userID); err != nil {
		t.Fatalf("WriteFile range.txt: %v", err)
	}
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/spaces/"+slug+"/download", nil)
	req.Header.Set("Range", "bytes=10-29")
	if err := svc.ServeDownload(rec, req, slug, "docs/range.txt"); err != nil {
		t.Fatalf("ServeDownload range: %v", err)
	}
	res := rec.Result()
	if res.StatusCode != http.StatusPartialContent {
		t.Fatalf("Range status=%d want 206", res.StatusCode)
	}
	if rec.Body.String() != rangePayload[10:30] {
		t.Fatalf("Range body=%q want %q", rec.Body.String(), rangePayload[10:30])
	}
}

func TestVFSSoftDeleteSamePathReuploadAndRestore(t *testing.T) {
	pool, orgID, userID := openTestPG(t)
	ctx := context.Background()
	spaceID, slug := createTempSpace(t, pool, orgID, userID, "kb-trash", nil)

	dataDir := t.TempDir()
	vfs, err := NewVFSService(VFSConfig{
		DataDir: dataDir,
		Pool:    pool,
		DiskStatFn: func(p string) (DiskWatermark, error) {
			return DiskWatermark{Path: p, TotalBytes: 100 << 30, AvailBytes: 80 << 30, UsedBytes: 20 << 30, UsedPercent: 20.0}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	defer vfs.Close()
	chunkIdx := ragpgvector.NewStore(pool, nil)
	vfs.SetChunkIndex(chunkIdx)

	refinery, err := NewRefineryService(RefineryConfig{DataDir: dataDir, Pool: pool, VFS: vfs})
	if err != nil {
		t.Fatalf("NewRefineryService: %v", err)
	}
	defer refinery.Close()
	refinery.SetChunkIndex(chunkIdx)

	searchSvc := NewSearchServiceWithIndex(pool, chunkIdx)

	// 1. Write v1 and refine into document_chunks.
	f1, err := vfs.WriteFile(ctx, slug, "quotes/alpha.md", []byte("# Quote V1\nUniqueSoftDeleteTokenAlpha"), "text/markdown", userID)
	if err != nil {
		t.Fatalf("WriteFile v1: %v", err)
	}
	if _, err := refinery.RefineFile(ctx, slug, "quotes/alpha.md"); err != nil {
		t.Fatalf("RefineFile v1: %v", err)
	}
	hitsBefore, err := searchSvc.Search(ctx, SearchInput{
		AllowedSpaceIDs: []string{spaceID},
		Query:           "UniqueSoftDeleteTokenAlpha",
	})
	if err != nil || len(hitsBefore) == 0 {
		t.Fatalf("expected search hit before soft delete, got len=%d err=%v", len(hitsBefore), err)
	}

	// 2. Soft delete v1: must mark deleted_at, block download/read, purge document_chunks.
	deleted, err := vfs.SoftDeleteFile(ctx, slug, "quotes/alpha.md", userID)
	if err != nil {
		t.Fatalf("SoftDeleteFile v1: %v", err)
	}
	if deleted.DeletedAt == nil {
		t.Fatalf("expected DeletedAt set on soft delete")
	}
	if _, _, err := vfs.ReadFile(ctx, slug, "quotes/alpha.md"); !errors.Is(err, ErrFileNotFound) {
		t.Fatalf("expected ErrFileNotFound after soft delete, got %v", err)
	}
	hitsAfterDelete, err := searchSvc.Search(ctx, SearchInput{
		AllowedSpaceIDs: []string{spaceID},
		Query:           "UniqueSoftDeleteTokenAlpha",
	})
	if err != nil || len(hitsAfterDelete) != 0 {
		t.Fatalf("expected 0 search hits after soft delete, got len=%d err=%v", len(hitsAfterDelete), err)
	}

	// 3. Re-upload to the EXACT SAME rel_path (relies on partial unique index uq_space_files_path WHERE deleted_at IS NULL).
	f2, err := vfs.WriteFile(ctx, slug, "quotes/alpha.md", []byte("# Quote V2\nReplacementContentBeta"), "text/markdown", userID)
	if err != nil {
		t.Fatalf("WriteFile re-upload same path after soft delete failed: %v", err)
	}
	if f2.ID == f1.ID {
		t.Fatalf("expected new file ID after soft delete + reupload, got same ID %s", f2.ID)
	}

	// 4. Restoring f1 while f2 is active must return ErrPathConflict.
	if _, err := vfs.RestoreFile(ctx, slug, f1.ID, userID); !errors.Is(err, ErrPathConflict) {
		t.Fatalf("expected ErrPathConflict restoring f1 while f2 active, got %v", err)
	}

	// 5. Soft delete f2, then restore f1 and verify original v1 bytes are intact!
	if _, err := vfs.SoftDeleteFile(ctx, slug, "quotes/alpha.md", userID); err != nil {
		t.Fatalf("SoftDeleteFile f2: %v", err)
	}
	restored, err := vfs.RestoreFile(ctx, slug, f1.ID, userID)
	if err != nil {
		t.Fatalf("RestoreFile f1: %v", err)
	}
	if restored.DeletedAt != nil || restored.ID != f1.ID {
		t.Fatalf("unexpected restored file: %+v", restored)
	}
	restoredBytes, _, err := vfs.ReadFile(ctx, slug, "quotes/alpha.md")
	if err != nil {
		t.Fatalf("ReadFile restored f1: %v", err)
	}
	if !strings.Contains(string(restoredBytes), "UniqueSoftDeleteTokenAlpha") {
		t.Fatalf("restored bytes mismatch: %q", string(restoredBytes))
	}
}

func buildTestWorkbookBytes(t *testing.T, dataRows int) []byte {
	t.Helper()
	f := excelize.NewFile()
	defer f.Close()

	// Rename default sheet to Summary and add Quotes sheet.
	defaultSheet := f.GetSheetName(0)
	if err := f.SetSheetName(defaultSheet, "Summary"); err != nil {
		t.Fatalf("SetSheetName: %v", err)
	}
	_ = f.SetCellValue("Summary", "A1", "Metric")
	_ = f.SetCellValue("Summary", "B1", "Value")
	_ = f.SetCellValue("Summary", "A2", "TotalSKUs")
	_ = f.SetCellValue("Summary", "B2", dataRows)

	if _, err := f.NewSheet("Quotes"); err != nil {
		t.Fatalf("NewSheet Quotes: %v", err)
	}
	_ = f.SetSheetRow("Quotes", "A1", &[]any{"SKU", "Product", "UnitPriceUSD", "FactoryCostCNY"})
	for i := 1; i <= dataRows; i++ {
		cell := fmt.Sprintf("A%d", i+1)
		_ = f.SetSheetRow("Quotes", cell, &[]any{
			fmt.Sprintf("SKU-%04d", i),
			fmt.Sprintf("Widget %d 外贸灯具", i),
			fmt.Sprintf("%.2f", 10.0+float64(i)*0.5),
			fmt.Sprintf("%.2f", 40.0+float64(i)*1.5),
		})
	}

	var buf bytes.Buffer
	if err := f.Write(&buf); err != nil {
		t.Fatalf("write xlsx to buffer: %v", err)
	}
	return buf.Bytes()
}

func TestVFSExcelizeStreamingPreview(t *testing.T) {
	pool, orgID, userID := openTestPG(t)
	ctx := context.Background()
	_, excelSlug := createTempSpace(t, pool, orgID, userID, "excel-space", nil)
	adm := memory.NewAdmission(memory.Config{HostMemoryMB: 4096})

	svc, err := NewVFSService(VFSConfig{
		DataDir:   t.TempDir(),
		Pool:      pool,
		Admission: adm,
		DiskStatFn: func(p string) (DiskWatermark, error) {
			return DiskWatermark{Path: p, TotalBytes: 100 << 30, AvailBytes: 80 << 30, UsedBytes: 20 << 30, UsedPercent: 20.0}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	defer svc.Close()

	xlsxBytes := buildTestWorkbookBytes(t, 250)
	if _, err := svc.WriteFile(ctx, excelSlug, "sheets/factory-quotes.xlsx", xlsxBytes, "", ""); err != nil {
		t.Fatalf("WriteFile xlsx: %v", err)
	}

	// Page 1: offset=10, limit=25 on "Quotes" (total rows = 1 header + 250 data = 251).
	p1, err := svc.PreviewSheet(ctx, excelSlug, "sheets/factory-quotes.xlsx", "Quotes", 10, 25)
	if err != nil {
		t.Fatalf("PreviewSheet page 1: %v", err)
	}
	if p1.SheetName != "Quotes" || len(p1.Sheets) != 2 {
		t.Fatalf("unexpected sheets metadata: %+v", p1)
	}
	if p1.TotalRows != 251 || !p1.HasMore || len(p1.Rows) != 25 {
		t.Fatalf("unexpected pagination: total=%d hasMore=%v rows=%d", p1.TotalRows, p1.HasMore, len(p1.Rows))
	}
	if len(p1.Headers) != 4 || p1.Headers[0] != "SKU" {
		t.Fatalf("unexpected headers: %v", p1.Headers)
	}
	// Row index 10 (0-based) is data row #10 -> SKU-0010.
	if p1.Rows[0][0] != "SKU-0010" {
		t.Fatalf("row[0][0] = %q, want SKU-0010", p1.Rows[0][0])
	}

	// Final page: offset=240, limit=25 -> 11 remaining rows (indices 240..250).
	lastPage, err := svc.PreviewSheet(ctx, excelSlug, "sheets/factory-quotes.xlsx", "Quotes", 240, 25)
	if err != nil {
		t.Fatalf("PreviewSheet last page: %v", err)
	}
	if len(lastPage.Rows) != 11 || lastPage.HasMore {
		t.Fatalf("unexpected last page: len=%d hasMore=%v", len(lastPage.Rows), lastPage.HasMore)
	}

	// Nonexistent sheet must return ErrSheetNotFound.
	if _, err := svc.PreviewSheet(ctx, excelSlug, "sheets/factory-quotes.xlsx", "DoesNotExist", 0, 10); !errors.Is(err, ErrSheetNotFound) {
		t.Fatalf("expected ErrSheetNotFound, got %v", err)
	}

	// Verify memory admission lease was properly released.
	if snap := adm.Snapshot(); snap.UsedMB != 0 {
		t.Fatalf("expected 0 MB memory admission still held after PreviewSheet, got %d", snap.UsedMB)
	}
}

type countingPDFParser struct {
	calls atomic.Int32
}

func (p *countingPDFParser) Name() string { return "mock-vlm-pdf" }
func (p *countingPDFParser) Supports(ext, mimeType string) bool {
	return ext == ".pdf" || mimeType == "application/pdf"
}
func (p *countingPDFParser) Parse(_ context.Context, req ParseRequest) (ParseResult, error) {
	p.calls.Add(1)
	md := "# Commercial Inquiry\n<!-- anchor: page=2 bbox=[12.5,24.0,320.0,480.5] -->\n\nCustomer requests FOB Ningbo quote for 5,000 units of SolarGardenLamp.\n"
	return ParseResult{Markdown: md}, nil
}

func TestRefinerySHA256CacheDedupAndXLSXAnchors(t *testing.T) {
	pool, orgID, userID := openTestPG(t)
	ctx := context.Background()
	spaceID, slug := createTempSpace(t, pool, orgID, userID, "kb-refinery", nil)

	dataDir := t.TempDir()
	vfs, err := NewVFSService(VFSConfig{
		DataDir: dataDir,
		Pool:    pool,
		DiskStatFn: func(p string) (DiskWatermark, error) {
			return DiskWatermark{Path: p, TotalBytes: 100 << 30, AvailBytes: 80 << 30, UsedBytes: 20 << 30, UsedPercent: 20.0}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	defer vfs.Close()

	mockParser := &countingPDFParser{}
	refinery, err := NewRefineryService(RefineryConfig{
		DataDir:         dataDir,
		Pool:            pool,
		VFS:             vfs,
		ExternalParsers: []ExternalParser{mockParser},
	})
	if err != nil {
		t.Fatalf("NewRefineryService: %v", err)
	}
	defer refinery.Close()
	refinery.SetChunkIndex(ragpgvector.NewStore(pool, nil))

	// 1. First PDF refinement -> cache miss, invokes ExternalParser once.
	fakePDF := []byte("%PDF-1.7 fake binary content for dedup test 0x00\x00")
	f1, err := vfs.WriteFile(ctx, slug, "inbox/inquiry-a.pdf", fakePDF, "application/pdf", userID)
	if err != nil {
		t.Fatalf("WriteFile pdf1: %v", err)
	}
	r1, err := refinery.RefineFile(ctx, slug, "inbox/inquiry-a.pdf")
	if err != nil {
		t.Fatalf("RefineFile pdf1: %v", err)
	}
	if r1.CacheHit || r1.ParserName != "external:mock-vlm-pdf" || mockParser.calls.Load() != 1 {
		t.Fatalf("expected first refine cache miss & 1 parser call, got %+v calls=%d", r1, mockParser.calls.Load())
	}
	if r1.SourceURI != BuildFileSourceURI(slug, f1.ID) || r1.ChunksIndexed == 0 {
		t.Fatalf("unexpected RefineResult r1: %+v", r1)
	}

	// Verify .cache/<sha256>.md exists on disk.
	cacheFile := filepath.Join(dataDir, "refinery", ".cache", f1.SHA256+".md")
	if _, err := os.Stat(cacheFile); err != nil {
		t.Fatalf("expected sha256 cache file %s to exist: %v", cacheFile, err)
	}

	// Verify anchor_meta in PG17 contains file_id, rel_path, page=2, bbox.
	var anchorRaw []byte
	var provider, kind, rev string
	err = pool.QueryRow(ctx, `
		SELECT source_provider, source_kind, source_rev, anchor_meta
		FROM document_chunks
		WHERE space_id = $1::uuid AND source_uri = $2
		LIMIT 1
	`, spaceID, r1.SourceURI).Scan(&provider, &kind, &rev, &anchorRaw)
	if err != nil {
		t.Fatalf("query indexed pdf chunk: %v", err)
	}
	if provider != "vfs" || kind != "file" || rev != f1.SHA256 {
		t.Fatalf("unexpected polymorphic cols: provider=%s kind=%s rev=%s", provider, kind, rev)
	}
	var anchor map[string]any
	if err := json.Unmarshal(anchorRaw, &anchor); err != nil {
		t.Fatalf("unmarshal anchor_meta: %v", err)
	}
	if anchor["file_id"] != f1.ID || anchor["rel_path"] != "inbox/inquiry-a.pdf" || anchor["page"] != float64(2) {
		t.Fatalf("unexpected anchor_meta: %+v", anchor)
	}

	// 2. Upload IDENTICAL bytes under a different path -> MUST hit sha256 cache with 0 parser calls!
	f2, err := vfs.WriteFile(ctx, slug, "archive/inquiry-a-renamed.pdf", fakePDF, "application/pdf", userID)
	if err != nil {
		t.Fatalf("WriteFile pdf2: %v", err)
	}
	r2, err := refinery.RefineFile(ctx, slug, "archive/inquiry-a-renamed.pdf")
	if err != nil {
		t.Fatalf("RefineFile pdf2: %v", err)
	}
	if !r2.CacheHit || r2.ParserName != "cache" {
		t.Fatalf("expected sha256 cache hit on identical content, got %+v", r2)
	}
	if mockParser.calls.Load() != 1 {
		t.Fatalf("expected ExternalParser NOT called on sha256 cache hit, calls=%d", mockParser.calls.Load())
	}
	if r2.SourceURI != BuildFileSourceURI(slug, f2.ID) || r2.ChunksIndexed == 0 {
		t.Fatalf("expected renamed copy to still index under its own source_uri, got %+v", r2)
	}

	// 3. Refine .xlsx workbook -> verify sheet anchor_meta populated.
	xlsxBytes := buildTestWorkbookBytes(t, 5)
	if _, err := vfs.WriteFile(ctx, slug, "quotes/factory.xlsx", xlsxBytes, "", userID); err != nil {
		t.Fatalf("WriteFile xlsx: %v", err)
	}
	rx, err := refinery.RefineFile(ctx, slug, "quotes/factory.xlsx")
	if err != nil {
		t.Fatalf("RefineFile xlsx: %v", err)
	}
	if rx.ParserName != "builtin:xlsx" || rx.ChunksIndexed < 2 {
		t.Fatalf("unexpected xlsx RefineResult: %+v", rx)
	}
	var sheetAnchor string
	err = pool.QueryRow(ctx, `
		SELECT anchor_meta->>'sheet'
		FROM document_chunks
		WHERE space_id = $1::uuid AND source_uri = $2 AND anchor_meta->>'sheet' = 'Quotes'
		LIMIT 1
	`, spaceID, rx.SourceURI).Scan(&sheetAnchor)
	if err != nil || sheetAnchor != "Quotes" {
		t.Fatalf("expected xlsx chunk with anchor_meta.sheet='Quotes', got %q err=%v", sheetAnchor, err)
	}
}

type staticEmbedder struct {
	model string
	dim   int
	fn    func(text string) []float32
}

func (e *staticEmbedder) Model() string { return e.model }
func (e *staticEmbedder) Dim() int      { return e.dim }
func (e *staticEmbedder) Embed(_ context.Context, texts []string) ([][]float32, error) {
	out := make([][]float32, len(texts))
	for i, txt := range texts {
		out[i] = e.fn(txt)
	}
	return out, nil
}

func TestSearchPermissionFirstBilingualFTSAndHybridRRF(t *testing.T) {
	pool, orgID, userID := openTestPG(t)
	ctx := context.Background()

	spaceA, slugA := createTempSpace(t, pool, orgID, userID, "kb-trade", nil)
	spaceB, slugB := createTempSpace(t, pool, orgID, userID, "kb-secret", nil)

	dataDir := t.TempDir()
	vfs, err := NewVFSService(VFSConfig{
		DataDir: dataDir,
		Pool:    pool,
		DiskStatFn: func(p string) (DiskWatermark, error) {
			return DiskWatermark{Path: p, TotalBytes: 100 << 30, AvailBytes: 80 << 30, UsedBytes: 20 << 30, UsedPercent: 20.0}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	defer vfs.Close()

	emb := &staticEmbedder{
		model: "test-bge-m3",
		dim:   4,
		fn: func(text string) []float32 {
			switch {
			case strings.Contains(text, "SolarLamp") || strings.Contains(text, "太阳能庭院灯"):
				return []float32{0.95, 0.05, 0.0, 0.0}
			case strings.Contains(text, "HRConfidentialSalary"):
				return []float32{0.99, 0.01, 0.0, 0.0} // Deliberately very close vector in forbidden spaceB!
			default:
				return []float32{0.0, 0.0, 0.9, 0.1}
			}
		},
	}

	refinery, err := NewRefineryService(RefineryConfig{
		DataDir:  dataDir,
		Pool:     pool,
		VFS:      vfs,
		Embedder: emb,
	})
	if err != nil {
		t.Fatalf("NewRefineryService: %v", err)
	}
	defer refinery.Close()
	chunkIdx := ragpgvector.NewStore(pool, nil)
	refinery.SetChunkIndex(chunkIdx)

	// Seed Space A (Trade) with bilingual CJK + English + code identifier doc.
	docA := "# 外贸全链路报价单\n\n产品：太阳能庭院灯 SolarLamp，FOB Ningbo 报价，毛利率计算函数 getUserMargin，单据编号 invoice_total_usd。\n"
	if _, err := vfs.WriteFile(ctx, slugA, "quotes/trade-quote.md", []byte(docA), "text/markdown", userID); err != nil {
		t.Fatalf("WriteFile docA: %v", err)
	}
	resA, err := refinery.RefineFile(ctx, slugA, "quotes/trade-quote.md")
	if err != nil {
		t.Fatalf("RefineFile docA: %v", err)
	}

	// Seed Space A with an unrelated doc to test ranking.
	docAOther := "# Warehouse Logistics\n\nStandard pallet shipping schedule for European ports.\n"
	if _, err := vfs.WriteFile(ctx, slugA, "ops/logistics.md", []byte(docAOther), "text/markdown", userID); err != nil {
		t.Fatalf("WriteFile docAOther: %v", err)
	}
	if _, err := refinery.RefineFile(ctx, slugA, "ops/logistics.md"); err != nil {
		t.Fatalf("RefineFile docAOther: %v", err)
	}

	// Seed Space B (Confidential HR) with overlapping keywords & closer vector to verify 0% cross-space leakage!
	docB := "# 机密外贸报价底价与薪酬\n\nHRConfidentialSalary 太阳能庭院灯 SolarLamp 工厂绝密底价 invoice_total_usd。\n"
	if _, err := vfs.WriteFile(ctx, slugB, "secret/payroll-and-cost.md", []byte(docB), "text/markdown", userID); err != nil {
		t.Fatalf("WriteFile docB: %v", err)
	}
	if _, err := refinery.RefineFile(ctx, slugB, "secret/payroll-and-cost.md"); err != nil {
		t.Fatalf("RefineFile docB: %v", err)
	}

	// Also seed a non-VFS polymorphic chunk in Space A with a DIFFERENT embedding_model to test provider & model isolation.
	if err := refinery.IndexPolymorphicChunks(ctx, PolymorphicIndexInput{
		SpaceID:        spaceA,
		SourceProvider: "ext:git-kb",
		SourceKind:     "code",
		SourceURI:      fmt.Sprintf("fdb://%s/ext:git-kb/code/repo1@main:margin.go", slugA),
		SourceRev:      "abc1234",
		Chunks: []DocumentChunk{{
			ChunkIndex:  0,
			HeadingPath: "func getUserMargin",
			Content:     "func getUserMargin() float64 { return 0.28 } // SolarLamp",
			AnchorMeta:  AnchorMeta{RelPath: "margin.go"},
		}},
		Embeddings:     [][]float32{{1.0, 0.0, 0.0, 0.0}},
		EmbeddingModel: "different-model-v2",
		EmbeddingDim:   4,
	}); err != nil {
		t.Fatalf("IndexPolymorphicChunks git-kb: %v", err)
	}

	searchSvc := NewSearchServiceWithIndex(pool, chunkIdx)

	// Verify partial HNSW index DDL creation succeeds on PG17 + pgvector.
	idxName := "idx_test_hnsw_" + strings.ReplaceAll(uuid.NewString()[:8], "-", "")
	if err := searchSvc.EnsureHNSWIndex(ctx, idxName, "test-bge-m3", 4, nil); err != nil {
		t.Fatalf("EnsureHNSWIndex: %v", err)
	}
	t.Cleanup(func() {
		cleanCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		testHNSWDropMu.Lock()
		defer testHNSWDropMu.Unlock()
		_, _ = pool.Exec(cleanCtx, "DROP INDEX CONCURRENTLY IF EXISTS "+idxName)
	})

	// 1. Empty AllowedSpaceIDs must return non-nil empty slice [] (zero leakage).
	emptyHits, err := searchSvc.Search(ctx, SearchInput{
		AllowedSpaceIDs: nil,
		Query:           "太阳能庭院灯",
	})
	if err != nil {
		t.Fatalf("Search empty spaces: %v", err)
	}
	if emptyHits == nil || len(emptyHits) != 0 {
		t.Fatalf("expected non-nil empty slice for empty AllowedSpaceIDs, got %#v", emptyHits)
	}

	// 2. Dual-track FTS: pure Chinese query restricted to Space A -> 0 leakage from Space B.
	cjkHits, err := searchSvc.Search(ctx, SearchInput{
		AllowedSpaceIDs: []string{spaceA},
		Query:           "太阳能庭院灯",
		TopK:            10,
	})
	if err != nil {
		t.Fatalf("Search CJK FTS: %v", err)
	}
	if len(cjkHits) == 0 {
		t.Fatalf("expected CJK FTS hit in spaceA")
	}
	for _, h := range cjkHits {
		if h.SpaceID != spaceA {
			t.Fatalf("SECURITY FAILURE: cross-space leak in CJK FTS! got space=%s want %s", h.SpaceID, spaceA)
		}
	}
	if cjkHits[0].SourceURI != resA.SourceURI {
		t.Fatalf("expected top CJK hit URI %s, got %s", resA.SourceURI, cjkHits[0].SourceURI)
	}

	// 3. Dual-track FTS: mixed CJK + English + camelCase code identifier query.
	mixedHits, err := searchSvc.Search(ctx, SearchInput{
		AllowedSpaceIDs: []string{spaceA},
		Query:           "外贸报价 getUserMargin invoices",
		SourceProviders: []string{"vfs"},
		TopK:            10,
	})
	if err != nil {
		t.Fatalf("Search mixed FTS: %v", err)
	}
	if len(mixedHits) == 0 {
		t.Fatalf("expected mixed bilingual FTS hit")
	}
	for _, h := range mixedHits {
		if h.SpaceID != spaceA || h.SourceProvider != "vfs" {
			t.Fatalf("unexpected hit filter violation: %+v", h)
		}
	}

	// 4. Hybrid RRF (vector + FTS): model-isolated ('test-bge-m3') + permission-prefixed (spaceA only).
	hybridHits, err := searchSvc.Search(ctx, SearchInput{
		AllowedSpaceIDs: []string{spaceA},
		Query:           "太阳能庭院灯 SolarLamp",
		QueryEmbedding:  []float32{1.0, 0.0, 0.0, 0.0},
		EmbeddingModel:  "test-bge-m3",
		EmbeddingDim:    4,
		TopK:            10,
	})
	if err != nil {
		t.Fatalf("Search hybrid RRF: %v", err)
	}
	if len(hybridHits) == 0 {
		t.Fatalf("expected hybrid RRF hits")
	}
	for _, h := range hybridHits {
		if h.SpaceID != spaceA {
			t.Fatalf("SECURITY FAILURE: cross-space leak in hybrid RRF! got space=%s want %s", h.SpaceID, spaceA)
		}
	}
	if hybridHits[0].SourceURI != resA.SourceURI {
		t.Fatalf("expected top hybrid RRF hit %s, got %s (score=%.6f)", resA.SourceURI, hybridHits[0].SourceURI, hybridHits[0].Score)
	}

	// 5. Verify spaceB really is indexed when explicitly authorized (makes 0-leak check airtight).
	spaceBHits, err := searchSvc.Search(ctx, SearchInput{
		AllowedSpaceIDs: []string{spaceB},
		Query:           "HRConfidentialSalary",
		TopK:            5,
	})
	if err != nil || len(spaceBHits) == 0 || spaceBHits[0].SpaceID != spaceB {
		t.Fatalf("expected authorized search in spaceB to hit docB, got %+v err=%v", spaceBHits, err)
	}

	// 6. Hybrid RRF with SourceProviders filter = ["ext:git-kb"] & model="different-model-v2".
	gitHits, err := searchSvc.Search(ctx, SearchInput{
		AllowedSpaceIDs: []string{spaceA},
		Query:           "getUserMargin",
		SourceProviders: []string{"ext:git-kb"},
		QueryEmbedding:  []float32{1.0, 0.0, 0.0, 0.0},
		EmbeddingModel:  "different-model-v2",
		EmbeddingDim:    4,
		TopK:            5,
	})
	if err != nil {
		t.Fatalf("Search filtered hybrid RRF: %v", err)
	}
	if len(gitHits) != 1 || gitHits[0].SourceProvider != "ext:git-kb" || gitHits[0].SourceKind != "code" {
		t.Fatalf("expected 1 ext:git-kb code hit, got %+v", gitHits)
	}
}

func TestEnsureHNSWIndex_ConcurrentNoDeadlock(t *testing.T) {
	pool, _, _ := openTestPG(t)
	ctx := context.Background()

	const workers = 4
	suffix := strings.ReplaceAll(uuid.NewString()[:8], "-", "")
	names := make([]string, workers)
	for i := 0; i < workers; i++ {
		names[i] = fmt.Sprintf("idx_test_hnsw_conc_%s_%d", suffix, i)
	}
	t.Cleanup(func() {
		cleanCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		testHNSWDropMu.Lock()
		defer testHNSWDropMu.Unlock()
		for _, name := range names {
			_, _ = pool.Exec(cleanCtx, "DROP INDEX CONCURRENTLY IF EXISTS "+name)
		}
	})

	var wg sync.WaitGroup
	errs := make(chan error, workers)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			// Distinct SearchService instances mirror async refinery goroutines.
			svc := NewSearchServiceWithIndex(pool, ragpgvector.NewStore(pool, nil))
			if err := svc.EnsureHNSWIndex(ctx, names[i], fmt.Sprintf("conc-model-%d", i), 4, nil); err != nil {
				errs <- fmt.Errorf("worker %d (%s): %w", i, names[i], err)
			}
		}(i)
	}
	wg.Wait()
	close(errs)

	for err := range errs {
		t.Fatalf("concurrent EnsureHNSWIndex failed: %v", err)
	}
}
