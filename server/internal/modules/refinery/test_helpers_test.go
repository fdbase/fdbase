package refinery

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/xuri/excelize/v2"

	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
)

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
	if err := kb.Migrate(ctx, pool); err != nil {
		t.Fatalf("kb.Migrate: %v", err)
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

func newIsolatedKBEnv(t *testing.T, opts ...func(*kb.VFSConfig)) (*testkernel.TestKernel, *kb.VFSService, string, string) {
	t.Helper()
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	if err := kb.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("kb.Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "ref-brick-"+uuid.NewString()[:6], "Refinery Brick Space")
	cfg := kb.VFSConfig{
		DataDir:       tk.DataDir,
		Pool:          tk.Pool,
		EventBus:      tk.EventBus,
		BlobStore:     tk.BlobStore,
		PartSizeBytes: 64 * 1024,
	}
	for _, fn := range opts {
		if fn != nil {
			fn(&cfg)
		}
	}
	vfs, err := kb.NewVFSService(cfg)
	if err != nil {
		t.Fatalf("kb.NewVFSService: %v", err)
	}
	t.Cleanup(func() { _ = vfs.Close() })
	return tk, vfs, sp.ID, sp.Slug
}

func buildTestWorkbookBytes(t *testing.T, dataRows int) []byte {
	t.Helper()
	f := excelize.NewFile()
	defer f.Close()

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

type stubChunkIndex struct {
	mu          sync.Mutex
	hasPGVector bool
	chunks      map[string][]contracts.ChunkRecord
	rewrites    []string
	deletedURIs []string
	hnswCalls   []string
	searchHits  []contracts.ChunkSearchHit
	searchErr   error
}

func newStubChunkIndex() *stubChunkIndex {
	return &stubChunkIndex{
		chunks: make(map[string][]contracts.ChunkRecord),
	}
}

var _ contracts.ChunkIndexStore = (*stubChunkIndex)(nil)

func (s *stubChunkIndex) HasPGVector(context.Context) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.hasPGVector
}

func (s *stubChunkIndex) SetPGVectorAvailable(avail bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.hasPGVector = avail
}

func (s *stubChunkIndex) ReplaceSourceChunks(_ context.Context, spaceID, provider, sourceURI string, chunks []contracts.ChunkRecord) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	key := spaceID + "|" + provider + "|" + sourceURI
	cp := make([]contracts.ChunkRecord, len(chunks))
	for i, ch := range chunks {
		if ch.ID == "" {
			ch.ID = uuid.NewString()
		}
		cp[i] = ch
	}
	s.chunks[key] = cp
	return len(cp), nil
}

func (s *stubChunkIndex) UpsertChunk(_ context.Context, chunk contracts.ChunkRecord) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if chunk.ID == "" {
		chunk.ID = uuid.NewString()
	}
	key := chunk.SpaceID + "|" + chunk.SourceProvider + "|" + chunk.SourceURI
	s.chunks[key] = append(s.chunks[key], chunk)
	return chunk.ID, nil
}

func (s *stubChunkIndex) BulkReplaceChunks(_ context.Context, spaceID, provider string, deleteURIs []string, chunks []contracts.ChunkRecord) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, u := range deleteURIs {
		delete(s.chunks, spaceID+"|"+provider+"|"+u)
	}
	for _, ch := range chunks {
		key := spaceID + "|" + provider + "|" + ch.SourceURI
		s.chunks[key] = append(s.chunks[key], ch)
	}
	return len(chunks), nil
}

func (s *stubChunkIndex) DeleteByURIs(_ context.Context, spaceID, sourceProvider string, sourceURIs []string) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for _, u := range sourceURIs {
		key := spaceID + "|" + sourceProvider + "|" + u
		if len(s.chunks[key]) > 0 {
			n++
		}
		delete(s.chunks, key)
		s.deletedURIs = append(s.deletedURIs, u)
	}
	return n, nil
}

func (s *stubChunkIndex) DeleteByURIPrefix(_ context.Context, _, _, _, _ string) error { return nil }
func (s *stubChunkIndex) DeleteByProvider(_ context.Context, _, _ string) error        { return nil }
func (s *stubChunkIndex) DeleteByMeta(_ context.Context, _, _ string, _ []string, _, _ string) error {
	return nil
}

func (s *stubChunkIndex) RewriteRelPath(_ context.Context, _, _, sourceURI, oldPath, newPath string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.rewrites = append(s.rewrites, sourceURI+":"+oldPath+"->"+newPath)
	return nil
}

func (s *stubChunkIndex) RewriteRelPathSubtree(_ context.Context, _, _, oldPrefix, newPrefix string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.rewrites = append(s.rewrites, "prefix:"+oldPrefix+"->"+newPrefix)
	return nil
}

func (s *stubChunkIndex) ListSourceChunks(_ context.Context, spaceID, sourceProvider, sourceURI string) ([]contracts.ChunkRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	key := spaceID + "|" + sourceProvider + "|" + sourceURI
	return append([]contracts.ChunkRecord(nil), s.chunks[key]...), nil
}

func (s *stubChunkIndex) LookupFirstByURIs(_ context.Context, spaceID string, uris []string) (contracts.ChunkRecord, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, u := range uris {
		for k, recs := range s.chunks {
			if strings.HasPrefix(k, spaceID+"|") && strings.HasSuffix(k, "|"+u) && len(recs) > 0 {
				return recs[0], true
			}
		}
	}
	return contracts.ChunkRecord{}, false
}

func (s *stubChunkIndex) ListByURIs(_ context.Context, _ string, _ []string, _ int) ([]contracts.ChunkRecord, error) {
	return []contracts.ChunkRecord{}, nil
}

func (s *stubChunkIndex) ListVFSFileChunks(_ context.Context, _, _, _ string, _ int) ([]contracts.ChunkRecord, error) {
	return []contracts.ChunkRecord{}, nil
}

func (s *stubChunkIndex) Search(_ context.Context, _ contracts.ChunkSearchQuery) ([]contracts.ChunkSearchHit, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.searchErr != nil {
		return nil, s.searchErr
	}
	return append([]contracts.ChunkSearchHit(nil), s.searchHits...), nil
}

func (s *stubChunkIndex) EnsureHNSWIndex(_ context.Context, indexName, _ string, _ int, _ contracts.MemoryLeaseFunc) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.hnswCalls = append(s.hnswCalls, indexName)
	return nil
}
