package gitkb

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/modules/ragpgvector"
	"github.com/fdbase/fdbase/server/internal/platform/db"
	"github.com/fdbase/fdbase/server/internal/storage"
)

func TestBatchBlobReaderStreamingOversizedDrainAndCancel(t *testing.T) {
	workDir := t.TempDir()
	mirrorDir := filepath.Join(t.TempDir(), "mirror.git")

	runGitCmd(t, workDir, "init", "-b", "main")
	writeFile := func(rel string, data []byte) {
		full := filepath.Join(workDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", rel, err)
		}
		if err := os.WriteFile(full, data, 0o644); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
	}

	small1 := []byte("package alpha\nfunc A() int { return 1 }\n")
	big := bytes.Repeat([]byte("X"), 4096)
	small2 := []byte("package beta\nfunc B() int { return 2 }\n")

	writeFile("a.go", small1)
	writeFile("big.txt", big)
	writeFile("b.go", small2)
	if err := os.Symlink("/etc/passwd", filepath.Join(workDir, "link.txt")); err != nil {
		t.Fatalf("symlink: %v", err)
	}

	runGitCmd(t, workDir, "add", ".")
	runGitCmd(t, workDir, "commit", "-m", "seed batch reader test")

	g := &GitExecutor{AllowFileProtocol: true}
	_, afterSHA, err := g.SyncBareMirror(context.Background(), mirrorDir, workDir, "main", 1, nil)
	if err != nil {
		t.Fatalf("SyncBareMirror: %v", err)
	}

	entries, err := g.ListTreeFiles(context.Background(), mirrorDir, afterSHA)
	if err != nil {
		t.Fatalf("ListTreeFiles: %v", err)
	}
	byPath := make(map[string]TreeEntry, len(entries))
	for _, e := range entries {
		byPath[e.Path] = e
	}
	if _, hasLink := byPath["link.txt"]; hasLink {
		t.Fatal("symlink must be excluded by ListTreeFiles")
	}
	if len(byPath) != 3 {
		t.Fatalf("expected 3 regular blobs, got %+v", byPath)
	}

	ctx := context.Background()
	reader, err := g.OpenBatchBlobReader(ctx, mirrorDir)
	if err != nil {
		t.Fatalf("OpenBatchBlobReader: %v", err)
	}
	defer func() { _ = reader.Close() }()

	// 1. Read first small blob.
	got1, err := reader.ReadBlob(ctx, byPath["a.go"].Hash, 1024)
	if err != nil || !bytes.Equal(got1, small1) {
		t.Fatalf("ReadBlob a.go mismatch: err=%v got=%q", err, string(got1))
	}

	// 2. Read oversized blob (4096 > 1024): must reject with ErrInvalidInput AND drain cleanly without desyncing pipe.
	if _, err := reader.ReadBlob(ctx, byPath["big.txt"].Hash, 1024); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for oversized blob, got %v", err)
	}

	// 3. Missing object returns ErrNotFound without breaking the stream.
	if _, err := reader.ReadBlob(ctx, strings.Repeat("0", 40), 1024); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing oid, got %v", err)
	}

	// 4. Subsequent small blob reads cleanly over the exact same long-lived pipe!
	got2, err := reader.ReadBlob(ctx, byPath["b.go"].Hash, 1024)
	if err != nil || !bytes.Equal(got2, small2) {
		t.Fatalf("ReadBlob b.go after drain/missing failed: err=%v got=%q", err, string(got2))
	}

	if err := reader.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}

	// 5. Context cancellation stops cleanly without hanging.
	cCtx, cancel := context.WithCancel(context.Background())
	reader2, err := g.OpenBatchBlobReader(cCtx, mirrorDir)
	if err != nil {
		t.Fatalf("OpenBatchBlobReader 2: %v", err)
	}
	cancel()
	if _, err := reader2.ReadBlob(cCtx, byPath["a.go"].Hash, 1024); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
	_ = reader2.Close()
}

func TestPG17_CopyFromFullIncrementalAndIssuesSync(t *testing.T) {
	dsn := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if dsn == "" {
		dsn = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if dsn == "" {
		t.Skip("FDBASE_DATABASE_URL / DATABASE_URL not set")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("pgxpool.New: %v", err)
	}
	defer pool.Close()
	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("storage.Migrate: %v", err)
	}
	if err := ragpgvector.Migrate(ctx, pool); err != nil {
		t.Fatalf("ragpgvector.Migrate: %v", err)
	}
	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("gitkb.Migrate: %v", err)
	}

	dataDir := t.TempDir()
	suffix := strings.ReplaceAll(uuid.NewString(), "-", "")[:10]
	var orgID, userID, spaceID string
	spaceSlug := "gitkb-copy-" + suffix
	if err := pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name, mode, base_currency, default_locale, default_timezone)
		VALUES ($1, $2, 'enterprise', 'USD', 'en', 'UTC') RETURNING id::text
	`, "gitkb-copy-org-"+suffix, "CopyFrom Org "+suffix).Scan(&orgID); err != nil {
		t.Fatalf("seed org: %v", err)
	}
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM organizations WHERE id = $1::uuid`, orgID)
	})
	if err := pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, email, display_name, role, status)
		VALUES ($1::uuid, $2, $3, 'Tester', 'owner', 'active') RETURNING id::text
	`, orgID, "copy_"+suffix, "copy_"+suffix+"@test.local").Scan(&userID); err != nil {
		t.Fatalf("seed user: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO spaces (org_id, owner_id, kind, slug, name, mount_path)
		VALUES ($1::uuid, $2::uuid, 'team', $3, 'CopyFrom Space', $4) RETURNING id::text
	`, orgID, userID, spaceSlug, filepath.Join(dataDir, "spaces", spaceSlug)).Scan(&spaceID); err != nil {
		t.Fatalf("seed space: %v", err)
	}

	svc, err := NewService(ServiceConfig{
		Pool:              pool,
		DataDir:           dataDir,
		AllowLocalForTest: true,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	svc.SetChunkIndex(ragpgvector.NewStore(pool, nil))

	srcDir := filepath.Join(t.TempDir(), "repo")
	if err := os.MkdirAll(srcDir, 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	runGitCmd(t, srcDir, "init", "-b", "main")
	writeSrc := func(rel, body string) {
		full := filepath.Join(srcDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", rel, err)
		}
		if err := os.WriteFile(full, []byte(body), 0o644); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
	}

	writeSrc("pkg/margin.go", "package pkg\n\nfunc CalculateExportMargin(cost, rev float64) float64 { return rev - cost }\n")
	writeSrc("docs/spec.md", "# 报价毛利规则\n\n所有底价必须服务端裁剪。\n")
	writeSrc("pkg/old.go", "package pkg\n\nfunc OldDeletedFunc() string { return \"OLD_GONE_TOKEN\" }\n")
	writeSrc("pkg/ren_before.go", "package pkg\n\nfunc BeforeRenameFunc() string { return \"REN_BEFORE\" }\n")
	writeSrc(".env", "SECRET=do_not_index\n")
	runGitCmd(t, srcDir, "add", ".")
	runGitCmd(t, srcDir, "commit", "-m", "initial")

	repo, err := svc.BindRepository(ctx, BindRepositoryInput{
		OrgID:             orgID,
		SpaceID:           spaceID,
		Slug:              "copy-repo",
		Name:              "Copy Repo",
		Provider:          ProviderGeneric,
		RemoteURL:         srcDir,
		TrackedRefs:       []string{"main"},
		AllowLocalForTest: true,
	})
	if err != nil {
		t.Fatalf("BindRepository: %v", err)
	}

	// 1. Full sync via single ls-tree + cat-file --batch + pgx.CopyFrom.
	run1, err := svc.SyncRepository(ctx, repo.ID, SyncRepositoryInput{Trigger: TriggerInitial})
	if err != nil {
		t.Fatalf("initial SyncRepository: %v", err)
	}
	if run1.Stats.Mode != "full" || run1.Stats.FilesIndexed != 4 || run1.Stats.ChunksWritten < 4 {
		t.Fatalf("unexpected run1 stats: %+v", run1.Stats)
	}
	if run1.Stats.SkippedReasons["secret_env_file"] != 1 {
		t.Fatalf("expected .env skipped, got %+v", run1.Stats.SkippedReasons)
	}

	// Verify dual-track FTS (`simple` CJK 2-grams + `english` stems) populated by CopyFrom -> INSERT SELECT.
	engParts := db.SplitSearchQuery("export margin")
	var engCount int
	if err := pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM document_chunks
		WHERE space_id = $1::uuid AND source_provider = $2
		  AND search_tokens @@ (plainto_tsquery('simple', $3) || plainto_tsquery('english', $4))
	`, spaceID, SourceProvider, engParts.SimpleTerms, engParts.EnglishTerms).Scan(&engCount); err != nil || engCount == 0 {
		t.Fatalf("expected english FTS match via CopyFrom, count=%d err=%v", engCount, err)
	}

	cjkParts := db.SplitSearchQuery("报价毛利")
	var cjkCount int
	if err := pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM document_chunks
		WHERE space_id = $1::uuid AND source_provider = $2
		  AND search_tokens @@ plainto_tsquery('simple', $3)
	`, spaceID, SourceProvider, cjkParts.SimpleTerms).Scan(&cjkCount); err != nil || cjkCount == 0 {
		t.Fatalf("expected CJK FTS match via CopyFrom, count=%d err=%v", cjkCount, err)
	}

	// Verify anchor_meta JSONB integrity.
	var anchorRaw []byte
	if err := pool.QueryRow(ctx, `
		SELECT anchor_meta FROM document_chunks
		WHERE space_id = $1::uuid AND source_uri LIKE '%:pkg/margin.go' AND content LIKE '%CalculateExportMargin%'
		LIMIT 1
	`, spaceID).Scan(&anchorRaw); err != nil {
		t.Fatalf("query anchor_meta: %v", err)
	}
	var anchor map[string]any
	if err := json.Unmarshal(anchorRaw, &anchor); err != nil || anchor["git_lang"] != "go" {
		t.Fatalf("unexpected anchor_meta: %s (err=%v)", string(anchorRaw), err)
	}

	// 2. Incremental sync: delete old.go, rename ren_before.go -> ren_after.go, modify margin.go.
	_ = os.Remove(filepath.Join(srcDir, "pkg", "old.go"))
	_ = os.Rename(filepath.Join(srcDir, "pkg", "ren_before.go"), filepath.Join(srcDir, "pkg", "ren_after.go"))
	writeSrc("pkg/margin.go", "package pkg\n\nfunc CalculateExportMargin(cost, rev float64) float64 { return rev - cost }\nfunc NewTariffHelper() int { return 42 }\n")
	runGitCmd(t, srcDir, "add", "-A")
	runGitCmd(t, srcDir, "commit", "-m", "incremental update")

	run2, err := svc.SyncRepository(ctx, repo.ID, SyncRepositoryInput{Trigger: TriggerWebhook})
	if err != nil {
		t.Fatalf("incremental SyncRepository: %v", err)
	}
	if run2.Stats.Mode != "incremental" || run2.Stats.FilesDeleted < 2 || run2.Stats.FilesIndexed < 2 {
		t.Fatalf("unexpected incremental stats: %+v", run2.Stats)
	}

	var residue int
	if err := pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM document_chunks
		WHERE space_id = $1::uuid AND (source_uri LIKE '%:pkg/old.go' OR source_uri LIKE '%:pkg/ren_before.go')
	`, spaceID).Scan(&residue); err != nil || residue != 0 {
		t.Fatalf("expected 0 residual chunks for deleted/renamed files, got %d (err=%v)", residue, err)
	}

	// 3. Batch UpsertIssues via CopyFrom.
	issues, err := svc.UpsertIssues(ctx, repo.ID, []IssueInput{
		{Number: 101, Title: "Fix FX rounding", BodyMD: "Check USD to CNY lock rate", State: IssueStateOpen, Labels: []string{"bug"}},
		{Number: 102, Title: "Support batch CopyFrom", BodyMD: "PG17 bulk copy indexing", State: IssueStateOpen, Labels: []string{"perf"}},
	})
	if err != nil || len(issues) != 2 {
		t.Fatalf("UpsertIssues failed: len=%d err=%v", len(issues), err)
	}
	var issueChunks int
	if err := pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM document_chunks
		WHERE space_id = $1::uuid AND source_provider = $2 AND source_kind = $3
	`, spaceID, SourceProvider, SourceKindIssue).Scan(&issueChunks); err != nil || issueChunks != 2 {
		t.Fatalf("expected 2 issue chunks via CopyFrom, got %d (err=%v)", issueChunks, err)
	}
	_ = fmt.Sprint(repo.ID)
}
