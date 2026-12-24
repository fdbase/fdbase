package kb

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/xuri/excelize/v2"

	coreauth "github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
)

// newIsolatedKBEnv boots an isolated Layer 1/2 TestKernel PG17 database, applies ONLY mod-kb
// migrations, and returns a fresh VFSService + Space ready for zero-cross-contamination TDD.
func newIsolatedKBEnv(t *testing.T, opts ...func(*VFSConfig)) (*testkernel.TestKernel, *VFSService, string, string) {
	t.Helper()
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("kb.Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "kb-brick-"+uuid.NewString()[:6], "KB Brick Space")
	cfg := VFSConfig{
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
	vfs, err := NewVFSService(cfg)
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	t.Cleanup(func() { _ = vfs.Close() })
	return tk, vfs, sp.ID, sp.Slug
}

type stubChunkIndex struct {
	mu          sync.Mutex
	hasPGVector bool
	chunks      map[string][]contracts.ChunkRecord // key: spaceID|provider|uri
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

func (s *stubChunkIndex) ListByURIs(_ context.Context, spaceID string, uris []string, limit int) ([]contracts.ChunkRecord, error) {
	return []contracts.ChunkRecord{}, nil
}

func (s *stubChunkIndex) ListVFSFileChunks(_ context.Context, _, _, _ string, _ int) ([]contracts.ChunkRecord, error) {
	return []contracts.ChunkRecord{}, nil
}

func (s *stubChunkIndex) Search(_ context.Context, q contracts.ChunkSearchQuery) ([]contracts.ChunkSearchHit, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.searchErr != nil {
		return nil, s.searchErr
	}
	if s.searchHits != nil {
		return append([]contracts.ChunkSearchHit(nil), s.searchHits...), nil
	}
	return []contracts.ChunkSearchHit{}, nil
}

func (s *stubChunkIndex) EnsureHNSWIndex(ctx context.Context, indexName, embeddingModel string, embeddingDim int, lease contracts.MemoryLeaseFunc) error {
	if lease != nil {
		release, err := lease(ctx, 0)
		if err != nil {
			return err
		}
		defer release()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.hnswCalls = append(s.hnswCalls, indexName+"|"+embeddingModel)
	return nil
}

type testCloudAssetFetcher struct {
	mu      sync.Mutex
	blobs   map[string][]byte
	calls   int
	lastErr error
}

func (f *testCloudAssetFetcher) FetchAsset(_ context.Context, storageID, externalID string) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	if f.lastErr != nil {
		return nil, f.lastErr
	}
	data, ok := f.blobs[storageID+"/"+externalID]
	if !ok {
		return nil, ErrFileNotFound
	}
	return append([]byte(nil), data...), nil
}

func TestMigrateAndEmbeddedMigrations(t *testing.T) {
	files := EmbeddedMigrations()
	if len(files) == 0 {
		t.Fatal("expected at least one embedded SQL migration in mod-kb")
	}
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("first kb.Migrate: %v", err)
	}
	// Idempotency check.
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("second kb.Migrate: %v", err)
	}
}

func TestSpaceHooksAndStorageLifecycle(t *testing.T) {
	tk, vfs, spaceID, slug := newIsolatedKBEnv(t)
	ctx := context.Background()

	// Nil receiver / nil pool safety.
	var nilVFS *VFSService
	if _, ok := nilVFS.ResolveSpaceFilePathByID(ctx, spaceID, uuid.NewString()); ok {
		t.Fatal("nil VFS ResolveSpaceFilePathByID should return false")
	}
	if _, ok := nilVFS.LookupRelPathByID(ctx, uuid.NewString()); ok {
		t.Fatal("nil VFS LookupRelPathByID should return false")
	}
	if err := nilVFS.SoftDeleteFileByID(ctx, spaceID, uuid.NewString(), "u"); err != nil {
		t.Fatalf("nil VFS SoftDeleteFileByID: %v", err)
	}
	if _, ok := nilVFS.LookupSpaceFile(ctx, spaceID, "a.md"); ok {
		t.Fatal("nil VFS LookupSpaceFile should return false")
	}
	if has, err := nilVFS.HasSpaceFiles(ctx, spaceID); err != nil || has {
		t.Fatalf("nil VFS HasSpaceFiles = (%v, %v), want (false, nil)", has, err)
	}

	// Register SpaceInUseGuard on TestKernel PostgresStore & test SpaceDeleteHook veto + cleanup lifecycle.
	unregGuard := tk.Store.RegisterSpaceInUseGuard("kb.space_files", vfs.HasSpaceFiles)
	defer unregGuard()
	if guards := tk.Store.RegisteredSpaceInUseGuards(); len(guards) != 1 || guards[0] != "kb.space_files" {
		t.Fatalf("expected RegisteredSpaceInUseGuards=[kb.space_files], got %v", guards)
	}

	if has, err := vfs.HasSpaceFiles(ctx, spaceID); err != nil || has {
		t.Fatalf("empty space HasSpaceFiles = (%v, %v), want (false, nil)", has, err)
	}

	// Write a file with spaces in its path to test URL-unescaped LookupSpaceFile too.
	sf, err := vfs.WriteFile(ctx, slug, "docs/hello world.md", []byte("# Hello\n"), "text/markdown", tk.Owner.User.ID)
	if err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	// SpaceInUseGuard reports true while files exist, and a SpaceDeleteHook veto blocks DeleteSpace.
	if has, err := vfs.HasSpaceFiles(ctx, spaceID); err != nil || !has {
		t.Fatalf("HasSpaceFiles after WriteFile = (%v, %v), want (true, nil)", has, err)
	}
	unregVeto := tk.Store.RegisterSpaceDeleteHook("kb.veto_if_files", func(hCtx context.Context, delSpaceID, _ string) error {
		inUse, gErr := vfs.HasSpaceFiles(hCtx, delSpaceID)
		if gErr != nil {
			return gErr
		}
		if inUse {
			return errors.New("space still has kb files")
		}
		return nil
	})
	delResp, _ := tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/spaces/"+slug, nil)
	if delResp.StatusCode == http.StatusOK || delResp.StatusCode == http.StatusNoContent {
		t.Fatalf("expected SpaceDeleteHook veto to block space deletion while files exist, got HTTP %d", delResp.StatusCode)
	}
	unregVeto()

	// ResolveSpaceFilePathByID (valid, invalid UUID, unknown UUID).
	if gotPath, ok := vfs.ResolveSpaceFilePathByID(ctx, spaceID, sf.ID); !ok || gotPath != sf.RelPath {
		t.Fatalf("ResolveSpaceFilePathByID = (%q, %v), want (%q, true)", gotPath, ok, sf.RelPath)
	}
	if _, ok := vfs.ResolveSpaceFilePathByID(ctx, spaceID, "not-a-uuid"); ok {
		t.Fatal("expected false for non-UUID")
	}
	if _, ok := vfs.ResolveSpaceFilePathByID(ctx, spaceID, uuid.NewString()); ok {
		t.Fatal("expected false for unknown UUID")
	}

	// LookupRelPathByID (valid, invalid, unknown).
	if gotPath, ok := vfs.LookupRelPathByID(ctx, sf.ID); !ok || gotPath != sf.RelPath {
		t.Fatalf("LookupRelPathByID = (%q, %v), want (%q, true)", gotPath, ok, sf.RelPath)
	}
	if _, ok := vfs.LookupRelPathByID(ctx, "bad"); ok {
		t.Fatal("expected false for invalid UUID")
	}
	if _, ok := vfs.LookupRelPathByID(ctx, uuid.NewString()); ok {
		t.Fatal("expected false for unknown UUID")
	}

	// LookupSpaceFile by UUID, exact relPath, URL-escaped relPath, and missing.
	metaByID, ok := vfs.LookupSpaceFile(ctx, spaceID, sf.ID)
	if !ok || metaByID.RelPath != sf.RelPath || metaByID.SHA256 != sf.SHA256 {
		t.Fatalf("LookupSpaceFile(by ID) = (%+v, %v)", metaByID, ok)
	}
	if _, ok := vfs.LookupSpaceFile(ctx, spaceID, uuid.NewString()); ok {
		t.Fatal("LookupSpaceFile(missing UUID) should return false")
	}
	metaByPath, ok := vfs.LookupSpaceFile(ctx, spaceID, sf.RelPath)
	if !ok || metaByPath.ID != sf.ID {
		t.Fatalf("LookupSpaceFile(by path) = (%+v, %v)", metaByPath, ok)
	}
	escaped := url.PathEscape("docs") + "/" + url.PathEscape("hello world.md")
	metaByEsc, ok := vfs.LookupSpaceFile(ctx, spaceID, escaped)
	if !ok || metaByEsc.ID != sf.ID {
		t.Fatalf("LookupSpaceFile(by escaped path %q) = (%+v, %v)", escaped, metaByEsc, ok)
	}
	if _, ok := vfs.LookupSpaceFile(ctx, spaceID, "docs/nope.md"); ok {
		t.Fatal("LookupSpaceFile(missing path) should return false")
	}

	// SoftDeleteFileByID (active -> soft deleted; second call idempotent nil).
	if err := vfs.SoftDeleteFileByID(ctx, spaceID, sf.ID, tk.Owner.User.ID); err != nil {
		t.Fatalf("SoftDeleteFileByID: %v", err)
	}
	if err := vfs.SoftDeleteFileByID(ctx, spaceID, sf.ID, tk.Owner.User.ID); err != nil {
		t.Fatalf("second SoftDeleteFileByID should be idempotent nil, got: %v", err)
	}
	if _, ok := vfs.ResolveSpaceFilePathByID(ctx, spaceID, sf.ID); ok {
		t.Fatal("soft-deleted file must not resolve as active")
	}

	// Register a SpaceDeleteHook to purge space_files rows on space deletion, unregister in-use guard,
	// and verify space deletion completes cleanly with zero residue!
	unregGuard()
	unregHook := tk.Store.RegisterSpaceDeleteHook("kb.cleanup", func(hCtx context.Context, delSpaceID, _ string) error {
		_, err := tk.Pool.Exec(hCtx, `DELETE FROM space_files WHERE space_id = $1::uuid`, delSpaceID)
		return err
	})
	defer unregHook()

	delResp2, raw2 := tk.AuthRequest(t, tk.Owner, http.MethodDelete, "/api/v1/spaces/"+slug, nil)
	if delResp2.StatusCode != http.StatusOK && delResp2.StatusCode != http.StatusNoContent {
		t.Fatalf("expected space deletion with SpaceDeleteHook to succeed, got %d: %s", delResp2.StatusCode, raw2)
	}
	if has, err := vfs.HasSpaceFiles(ctx, spaceID); err != nil || has {
		t.Fatalf("expected 0 space_files rows after SpaceDeleteHook, got (%v, %v)", has, err)
	}
}

func TestSpaceHelpersAndReadTextFile(t *testing.T) {
	tk, vfs, _, slug := newIsolatedKBEnv(t)
	ctx := context.Background()

	// Context helpers.
	if got := orgIDFromContext(nil); got != "" {
		t.Fatalf("orgIDFromContext(nil) = %q", got)
	}
	if got := orgIDFromContext(WithSpaceOrgID(ctx, "  ")); got != "" {
		t.Fatalf("orgIDFromContext(blank) = %q", got)
	}
	ctxOrg := WithSpaceOrgID(ctx, tk.Org.ID)
	if got := orgIDFromContext(ctxOrg); got != tk.Org.ID {
		t.Fatalf("orgIDFromContext = %q, want %q", got, tk.Org.ID)
	}
	principalCtx := coreauth.WithPrincipal(ctx, coreauth.Principal{
		Org: coreauth.Organization{ID: tk.Org.ID},
	})
	if got := orgIDFromContext(principalCtx); got != tk.Org.ID {
		t.Fatalf("orgIDFromContext(principal) = %q, want %q", got, tk.Org.ID)
	}

	// isSafeSpacePathSegment & SpaceDir & SpaceDirForMount.
	for _, bad := range []string{"", ".", "..", "a/b", "a\\b", "a..b", "a\x00b"} {
		if isSafeSpacePathSegment(bad) {
			t.Errorf("isSafeSpacePathSegment(%q) = true, want false", bad)
		}
	}
	if !isSafeSpacePathSegment("org-123_abc") {
		t.Error("expected valid segment to return true")
	}

	if _, err := SpaceDir(tk.DataDir, "../escape"); !errors.Is(err, ErrPathEscape) {
		t.Fatalf("SpaceDir escape err = %v", err)
	}
	partDir, err := SpaceDirForMount(tk.DataDir, "spaces/org1/sp1", "org1", "sp1", "slug1")
	if err != nil || !strings.HasSuffix(filepath.ToSlash(partDir), "/spaces/org1/sp1") {
		t.Fatalf("SpaceDirForMount partitioned = (%q, %v)", partDir, err)
	}
	nonDefaultDir, err := SpaceDirForMount(tk.DataDir, "", "org-custom", "sp-custom", "slug2")
	if err != nil || !strings.HasSuffix(filepath.ToSlash(nonDefaultDir), "/spaces/org-custom/sp-custom") {
		t.Fatalf("SpaceDirForMount non-default org = (%q, %v)", nonDefaultDir, err)
	}
	legacyDir, err := SpaceDirForMount(tk.DataDir, "spaces/legacy-slug", defaultOrgUUID, "sp-1", "legacy-slug")
	if err != nil || !strings.HasSuffix(filepath.ToSlash(legacyDir), "/spaces/legacy-slug") {
		t.Fatalf("SpaceDirForMount legacy = (%q, %v)", legacyDir, err)
	}
	if _, err := SpaceDirForMount(tk.DataDir, "", "bad..org", "sp-1", "slug"); !errors.Is(err, ErrPathEscape) {
		t.Fatalf("SpaceDirForMount invalid org err = %v", err)
	}

	// EnsureSpaceRoot / EnsureSpaceRootForMount + VFSService wrappers.
	rootDir, err := vfs.EnsureSpaceRoot("seeded-space", "Seeded", "Hello description")
	if err != nil {
		t.Fatalf("EnsureSpaceRoot: %v", err)
	}
	if gotDir, err := vfs.SpaceDir("seeded-space"); err != nil || gotDir != rootDir {
		t.Fatalf("VFS.SpaceDir = (%q, %v), want %q", gotDir, err, rootDir)
	}
	readmeBytes, err := os.ReadFile(filepath.Join(rootDir, "README.md"))
	if err != nil || !strings.Contains(string(readmeBytes), "# Seeded") {
		t.Fatalf("expected seeded README.md, got (%q, %v)", string(readmeBytes), err)
	}
	mountRoot, err := vfs.EnsureSpaceRootForMount("spaces/orgA/spA", "orgA", "spA", "slugA", "Mount Space", "Desc")
	if err != nil || !strings.HasSuffix(filepath.ToSlash(mountRoot), "/spaces/orgA/spA") {
		t.Fatalf("EnsureSpaceRootForMount = (%q, %v)", mountRoot, err)
	}

	// ReadTextFile happy path + error cases (escape, missing, isDir, tooLarge).
	if _, err := vfs.CreateFolder(ctx, slug, "sub"); err != nil {
		t.Fatalf("CreateFolder: %v", err)
	}
	if _, err := vfs.WriteFile(ctx, slug, "sub/note.md", []byte("hello text"), "text/markdown", tk.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	fc, err := vfs.ReadTextFile(ctx, slug, "sub/note.md")
	if err != nil || fc.Content != "hello text" || fc.Name != "note.md" || fc.SizeBytes != 10 {
		t.Fatalf("ReadTextFile = (%+v, %v)", fc, err)
	}
	if _, err := vfs.ReadTextFile(ctx, slug, "../etc/passwd"); !errors.Is(err, ErrPathEscape) {
		t.Fatalf("ReadTextFile escape err = %v", err)
	}
	if _, err := vfs.ReadTextFile(ctx, slug, "sub/missing.md"); !errors.Is(err, ErrFileNotFound) {
		t.Fatalf("ReadTextFile missing err = %v", err)
	}
	if _, err := vfs.ReadTextFile(ctx, slug, "sub"); !errors.Is(err, ErrIsDir) {
		t.Fatalf("ReadTextFile dir err = %v", err)
	}
	big := bytes.Repeat([]byte("a"), MaxTextPreviewBytes+16)
	if _, err := vfs.WriteFile(ctx, slug, "sub/big.txt", big, "text/plain", tk.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile big: %v", err)
	}
	if _, err := vfs.ReadTextFile(ctx, slug, "sub/big.txt"); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("ReadTextFile tooLarge err = %v", err)
	}
}

func TestVFSServiceAccessorsUploadMoveVersionsPreviewAndCloudDownload(t *testing.T) {
	tk, vfs, spaceID, slug := newIsolatedKBEnv(t, func(c *VFSConfig) {
		c.AssetCacheMaxBytes = 1024 * 1024
	})
	ensureCloudColumnsForKBTest(t, tk)
	ctx := context.Background()

	// Accessors.
	if vfs.DataDir() != tk.DataDir {
		t.Fatalf("DataDir = %q, want %q", vfs.DataDir(), tk.DataDir)
	}
	if vfs.PartSizeBytes() != 64*1024 {
		t.Fatalf("PartSizeBytes = %d", vfs.PartSizeBytes())
	}
	if vfs.Pool() != tk.Pool {
		t.Fatal("Pool mismatch")
	}
	cache := vfs.AssetCache()
	if cache == nil {
		t.Fatal("AssetCache should not be nil")
	}
	if vfs.BlobStore() != tk.BlobStore {
		t.Fatal("BlobStore mismatch")
	}

	// AssetCache Delete + Open + Put + Stats (keys must be 64-char lowercase hex).
	cacheKey := strings.Repeat("a", 64)
	if stored, _, err := cache.Put(cacheKey, []byte("cached-payload")); err != nil || !stored {
		t.Fatalf("cache.Put = (%v, %v)", stored, err)
	}
	rc, info, ok, err := cache.Open(cacheKey)
	if err != nil || !ok || info.Size() != 14 {
		t.Fatalf("cache.Open = (%v, %v, %v, %v)", rc != nil, info, ok, err)
	}
	_ = rc.Close()
	if err := cache.Delete(cacheKey); err != nil {
		t.Fatalf("cache.Delete: %v", err)
	}
	if err := cache.Delete(cacheKey); err != nil {
		t.Fatalf("cache.Delete idempotent: %v", err)
	}
	if _, ok, err := cache.Get(cacheKey); err != nil || ok {
		t.Fatalf("cache.Get after Delete = (%v, %v)", ok, err)
	}
	if _, _, ok, err := cache.Open("bad/key"); err != nil || ok {
		t.Fatalf("cache.Open invalid key = (%v, %v)", ok, err)
	}

	// AbortUpload (success + missing + invalid ID).
	sess, err := vfs.InitUpload(ctx, slug, "uploads/aborted.txt", 10, "text/plain")
	if err != nil {
		t.Fatalf("InitUpload: %v", err)
	}
	if err := vfs.AbortUpload(ctx, sess.UploadID); err != nil {
		t.Fatalf("AbortUpload: %v", err)
	}
	if _, err := vfs.GetUploadSession(ctx, sess.UploadID); !errors.Is(err, ErrUploadNotFound) {
		t.Fatalf("GetUploadSession after Abort = %v, want ErrUploadNotFound", err)
	}
	if err := vfs.AbortUpload(ctx, "not-valid-id!!"); !errors.Is(err, ErrUploadNotFound) {
		t.Fatalf("AbortUpload invalid id = %v", err)
	}

	// UploadPart / CompleteUpload edge cases (incomplete parts, size mismatch, part too large, invalid part index).
	sess2, err := vfs.InitUpload(ctx, slug, "uploads/mismatch.txt", 20, "text/plain")
	if err != nil {
		t.Fatalf("InitUpload 2: %v", err)
	}
	if _, err := vfs.CompleteUpload(ctx, sess2.UploadID, tk.Owner.User.ID); !errors.Is(err, ErrUploadIncomplete) {
		t.Fatalf("CompleteUpload incomplete = %v", err)
	}
	if _, err := vfs.UploadPart(ctx, sess2.UploadID, 5, strings.NewReader("x")); !errors.Is(err, ErrInvalidPartIndex) {
		t.Fatalf("UploadPart out-of-range = %v", err)
	}
	if _, err := vfs.UploadPart(ctx, sess2.UploadID, 0, bytes.NewReader(bytes.Repeat([]byte("z"), int(vfs.PartSizeBytes())+10))); !errors.Is(err, ErrPartTooLarge) {
		t.Fatalf("UploadPart oversized = %v", err)
	}
	if _, err := vfs.UploadPart(ctx, sess2.UploadID, 0, strings.NewReader("short")); err != nil {
		t.Fatalf("UploadPart short: %v", err)
	}
	if _, err := vfs.CompleteUpload(ctx, sess2.UploadID, tk.Owner.User.ID); !errors.Is(err, ErrUploadSizeMismatch) {
		t.Fatalf("CompleteUpload size mismatch = %v", err)
	}

	// WriteFile v1 -> v2, MoveFile, ListFileVersions, RestoreFileVersion.
	ci := newStubChunkIndex()
	vfs.SetChunkIndex(ci)

	sf1, err := vfs.WriteFile(ctx, slug, "docs/spec.md", []byte("version one"), "text/markdown", tk.Owner.User.ID)
	if err != nil {
		t.Fatalf("WriteFile v1: %v", err)
	}
	sf2, err := vfs.WriteFile(ctx, slug, "docs/spec.md", []byte("version two"), "text/markdown", tk.Owner.User.ID)
	if err != nil {
		t.Fatalf("WriteFile v2: %v", err)
	}
	if sf1.ID != sf2.ID {
		t.Fatalf("expected stable file ID across versions, got %s vs %s", sf1.ID, sf2.ID)
	}

	// MoveFile happy path + errors (same path, reserved path, conflict, missing).
	moved, err := vfs.MoveFile(ctx, slug, "docs/spec.md", "docs/spec-renamed.md", tk.Owner.User.ID)
	if err != nil || moved.RelPath != "docs/spec-renamed.md" {
		t.Fatalf("MoveFile = (%+v, %v)", moved, err)
	}
	if _, err := vfs.MoveFile(ctx, slug, "docs/spec-renamed.md", "docs/spec-renamed.md", tk.Owner.User.ID); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("MoveFile same path err = %v", err)
	}
	if _, err := vfs.MoveFile(ctx, slug, "docs/spec-renamed.md", ".trash/x.md", tk.Owner.User.ID); !errors.Is(err, ErrInvalidPath) {
		t.Fatalf("MoveFile reserved dir err = %v", err)
	}
	if _, err := vfs.MoveFile(ctx, slug, "docs/missing.md", "docs/dst.md", tk.Owner.User.ID); !errors.Is(err, ErrFileNotFound) {
		t.Fatalf("MoveFile missing err = %v", err)
	}
	if _, err := vfs.WriteFile(ctx, slug, "docs/other.md", []byte("other"), "text/markdown", tk.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile other: %v", err)
	}
	if _, err := vfs.MoveFile(ctx, slug, "docs/spec-renamed.md", "docs/other.md", tk.Owner.User.ID); !errors.Is(err, ErrPathConflict) {
		t.Fatalf("MoveFile conflict err = %v", err)
	}

	// Versions + RestoreFileVersion (happy path, wrong path hint, missing version, invalid UUID).
	versions, err := vfs.ListFileVersions(ctx, slug, "docs/spec-renamed.md")
	if err != nil || len(versions) < 2 {
		t.Fatalf("ListFileVersions = (%d items, %v)", len(versions), err)
	}
	v1 := versions[len(versions)-1] // oldest version (v1)
	if _, err := vfs.RestoreFileVersion(ctx, slug, "bad-uuid", "", tk.Owner.User.ID); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("RestoreFileVersion bad uuid = %v", err)
	}
	if _, err := vfs.RestoreFileVersion(ctx, slug, uuid.NewString(), "", tk.Owner.User.ID); !errors.Is(err, ErrFileNotFound) {
		t.Fatalf("RestoreFileVersion missing = %v", err)
	}
	if _, err := vfs.RestoreFileVersion(ctx, slug, v1.ID, "docs/other.md", tk.Owner.User.ID); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("RestoreFileVersion mismatched hint = %v", err)
	}
	restoredVer, err := vfs.RestoreFileVersion(ctx, slug, v1.ID, "docs/spec-renamed.md", tk.Owner.User.ID)
	if err != nil {
		t.Fatalf("RestoreFileVersion v1: %v", err)
	}
	gotBytes, _, err := vfs.ReadFile(ctx, slug, restoredVer.RelPath)
	if err != nil || string(gotBytes) != "version one" {
		t.Fatalf("content after RestoreFileVersion = (%q, %v), want %q", string(gotBytes), err, "version one")
	}

	// SoftDeleteFile + ListTrashedFiles + RestoreFile.
	if _, err := vfs.SoftDeleteFile(ctx, slug, "docs/other.md", tk.Owner.User.ID); err != nil {
		t.Fatalf("SoftDeleteFile: %v", err)
	}
	trashed, err := vfs.ListTrashedFiles(ctx, slug)
	if err != nil || len(trashed) != 1 || trashed[0].RelPath != "docs/other.md" {
		t.Fatalf("ListTrashedFiles = (%+v, %v)", trashed, err)
	}

	// PreviewSheet with real multi-sheet XLSX.
	wb := excelize.NewFile()
	wb.SetSheetName("Sheet1", "Prices")
	_ = wb.SetCellValue("Prices", "A1", "SKU")
	_ = wb.SetCellValue("Prices", "B1", "Price")
	_ = wb.SetCellValue("Prices", "A2", "A-100")
	_ = wb.SetCellValue("Prices", "B2", 12.5)
	_ = wb.SetCellValue("Prices", "A3", "B-200")
	_ = wb.SetCellValue("Prices", "B3", 25.0)
	_, _ = wb.NewSheet("Notes")
	_ = wb.SetCellValue("Notes", "A1", "Note")
	_ = wb.SetCellValue("Notes", "A2", "Valid 30 days")
	var xlsxBuf bytes.Buffer
	if err := wb.Write(&xlsxBuf); err != nil {
		t.Fatalf("excelize Write: %v", err)
	}
	_ = wb.Close()

	if _, err := vfs.WriteFile(ctx, slug, "sheets/quote.xlsx", xlsxBuf.Bytes(), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", tk.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile xlsx: %v", err)
	}
	prev, err := vfs.PreviewSheet(ctx, slug, "sheets/quote.xlsx", "Prices", 0, 1)
	if err != nil || prev.SheetName != "Prices" || len(prev.Rows) != 1 || !prev.HasMore || len(prev.Sheets) != 2 {
		t.Fatalf("PreviewSheet page 1 = (%+v, %v)", prev, err)
	}
	prev2, err := vfs.PreviewSheet(ctx, slug, "sheets/quote.xlsx", "Notes", 0, 10)
	if err != nil || prev2.SheetName != "Notes" || len(prev2.Rows) != 2 || prev2.HasMore {
		t.Fatalf("PreviewSheet Notes = (%+v, %v)", prev2, err)
	}
	if _, err := vfs.PreviewSheet(ctx, slug, "sheets/quote.xlsx", "NoSuchSheet", 0, 10); !errors.Is(err, ErrSheetNotFound) {
		t.Fatalf("PreviewSheet missing sheet err = %v", err)
	}
	if _, err := vfs.PreviewSheet(ctx, slug, "docs/spec-renamed.md", "", 0, 10); !errors.Is(err, ErrUnsupportedFormat) {
		t.Fatalf("PreviewSheet non-xlsx err = %v", err)
	}

	// ServeDownload: HTML unsafe inline MIME forced to attachment + cloud asset streaming via openCloudAsset.
	if _, err := vfs.WriteFile(ctx, slug, "web/page.html", []byte("<html><script>alert(1)</script></html>"), "text/html", tk.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile html: %v", err)
	}
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/download", nil)
	if err := vfs.ServeDownload(rec, req, slug, "web/page.html"); err != nil {
		t.Fatalf("ServeDownload html: %v", err)
	}
	if disp := rec.Header().Get("Content-Disposition"); !strings.Contains(disp, "attachment") {
		t.Fatalf("expected attachment disposition for HTML, got %q", disp)
	}

	// Cloud asset download (exercises SetCloudAssetFetcher + openCloudAsset + markCloudAssetCached).
	storageID := uuid.NewString()
	extID := "ext-file-001"
	cloudBody := []byte("remote cloud document payload")
	fetcher := &testCloudAssetFetcher{
		blobs: map[string][]byte{storageID + "/" + extID: cloudBody},
	}
	vfs.SetCloudAssetFetcher(fetcher)
	cloudWriter := NewPGCloudFileWriter(tk.Pool)
	tx, err := tk.Pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin tx: %v", err)
	}
	sum := sha256.Sum256(cloudBody)
	err = cloudWriter.InsertCloudFileTx(ctx, tx, CloudFileInsert{
		ID:           uuid.NewString(),
		SpaceID:      spaceID,
		StorageID:    storageID,
		RelPath:      "cloud/remote.txt",
		ExternalID:   extID,
		ExternalRev:  "rev-1",
		SizeBytes:    int64(len(cloudBody)),
		MimeType:     "text/plain",
		SHA256:       hex.EncodeToString(sum[:]),
		SyncState:    "synced",
		CacheState:   "remote_only",
		ReplicaState: []byte(`{}`),
		Timestamp:    time.Now().UTC(),
	})
	if err != nil {
		_ = tx.Rollback(ctx)
		t.Fatalf("InsertCloudFileTx: %v", err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatalf("commit cloud insert: %v", err)
	}

	recCloud := httptest.NewRecorder()
	reqCloud := httptest.NewRequest(http.MethodGet, "/download", nil)
	if err := vfs.ServeDownload(recCloud, reqCloud, slug, "cloud/remote.txt"); err != nil {
		t.Fatalf("ServeDownload cloud asset: %v", err)
	}
	if recCloud.Body.String() != string(cloudBody) {
		t.Fatalf("cloud download body = %q, want %q", recCloud.Body.String(), string(cloudBody))
	}
	// Second download should hit AssetCache without re-fetching from cloud!
	recCloud2 := httptest.NewRecorder()
	if err := vfs.ServeDownload(recCloud2, httptest.NewRequest(http.MethodGet, "/download", nil), slug, "cloud/remote.txt"); err != nil {
		t.Fatalf("ServeDownload cached cloud asset: %v", err)
	}
	if fetcher.calls != 1 {
		t.Fatalf("expected cloud fetcher to be called once (second served from AssetCache), got %d", fetcher.calls)
	}
}

func TestTreePinMoveBatchRestoreAndQuota(t *testing.T) {
	tk, vfs, _, slug := newIsolatedKBEnv(t)
	ctx := context.Background()
	ci := newStubChunkIndex()
	vfs.SetChunkIndex(ci)

	// parentOfRelPath unit checks.
	if got := parentOfRelPath(""); got != "" {
		t.Fatalf("parentOfRelPath('') = %q", got)
	}
	if got := parentOfRelPath("readme.md"); got != "" {
		t.Fatalf("parentOfRelPath('readme.md') = %q", got)
	}
	if got := parentOfRelPath("a/b/c.md"); got != "a/b" {
		t.Fatalf("parentOfRelPath('a/b/c.md') = %q", got)
	}

	// Build folder hierarchy & files.
	if _, err := vfs.CreateFolder(ctx, slug, "projects/alpha"); err != nil {
		t.Fatalf("CreateFolder: %v", err)
	}
	if _, err := vfs.WriteFile(ctx, slug, "projects/alpha/doc1.md", []byte("doc 1"), "text/markdown", tk.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile doc1: %v", err)
	}
	if _, err := vfs.WriteFile(ctx, slug, "MEMORY.md", []byte("memory"), "text/markdown", tk.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile MEMORY.md: %v", err)
	}

	// Pin/unpin file & folder (including implicit folder and invalid kind / missing path).
	if p, pinned, err := vfs.SetEntryPinned(ctx, slug, "projects/alpha/doc1.md", "", true); err != nil || !pinned || p != "projects/alpha/doc1.md" {
		t.Fatalf("SetEntryPinned file = (%q, %v, %v)", p, pinned, err)
	}
	if p, pinned, err := vfs.SetEntryPinned(ctx, slug, "projects/alpha", "folder", true); err != nil || !pinned || p != "projects/alpha" {
		t.Fatalf("SetEntryPinned folder = (%q, %v, %v)", p, pinned, err)
	}
	if _, _, err := vfs.SetEntryPinned(ctx, slug, "projects/alpha", "invalid", true); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("SetEntryPinned invalid kind = %v", err)
	}
	if _, _, err := vfs.SetEntryPinned(ctx, slug, "no/such/file.md", "file", true); !errors.Is(err, ErrFileNotFound) {
		t.Fatalf("SetEntryPinned missing file = %v", err)
	}
	if _, _, err := vfs.SetEntryPinned(ctx, slug, "no/such/folder", "folder", true); !errors.Is(err, ErrFileNotFound) {
		t.Fatalf("SetEntryPinned missing folder = %v", err)
	}

	// Exercise listSingleDirTreeEntries, listPinnedEntries, computeSpaceQuota directly.
	space, err := vfs.lookupSpace(ctx, slug)
	if err != nil {
		t.Fatalf("lookupSpace: %v", err)
	}
	entries, err := vfs.listSingleDirTreeEntries(ctx, space, "projects", true)
	if err != nil || len(entries) != 1 || entries[0].RelPath != "projects/alpha" {
		t.Fatalf("listSingleDirTreeEntries = (%+v, %v)", entries, err)
	}
	pinnedEntries, err := vfs.listPinnedEntries(ctx, space)
	if err != nil || len(pinnedEntries) < 3 {
		t.Fatalf("listPinnedEntries expected >= 3 (doc1, alpha, MEMORY.md), got %d (%v)", len(pinnedEntries), err)
	}
	quota, err := vfs.computeSpaceQuota(ctx, space)
	if err != nil || quota.UsedBytes <= 0 {
		t.Fatalf("computeSpaceQuota = (%+v, %v)", quota, err)
	}

	// MoveEntry: cycle detection, folder subtree move, file move.
	if _, err := vfs.MoveEntry(ctx, slug, "projects", "projects/sub", tk.Owner.User.ID); !errors.Is(err, ErrInvalidPath) {
		t.Fatalf("MoveEntry cycle err = %v", err)
	}
	mvRes, err := vfs.MoveEntry(ctx, slug, "projects/alpha", "archive/alpha-v1", tk.Owner.User.ID)
	if err != nil || mvRes.Kind != "folder" || mvRes.ToPath != "archive/alpha-v1" || mvRes.UpdatedCount < 2 {
		t.Fatalf("MoveEntry folder = (%+v, %v)", mvRes, err)
	}
	if raw, _, err := vfs.ReadFile(ctx, slug, "archive/alpha-v1/doc1.md"); err != nil || string(raw) != "doc 1" {
		t.Fatalf("ReadFile after folder MoveEntry = (%q, %v)", string(raw), err)
	}

	// SoftDeleteEntry (folder subtree) -> RestoreTrashBatch (with conflict check + clean restore).
	delRes, err := vfs.SoftDeleteEntry(ctx, slug, "archive/alpha-v1", tk.Owner.User.ID)
	if err != nil || delRes.Kind != "folder" || delRes.TrashBatchID == "" || delRes.DeletedCount < 2 {
		t.Fatalf("SoftDeleteEntry folder = (%+v, %v)", delRes, err)
	}
	if _, _, err := vfs.ReadFile(ctx, slug, "archive/alpha-v1/doc1.md"); !errors.Is(err, ErrFileNotFound) {
		t.Fatalf("expected file to be deleted after folder SoftDeleteEntry, got err=%v", err)
	}

	// Invalid & missing batch IDs.
	if _, err := vfs.RestoreTrashBatch(ctx, slug, "not-a-uuid", tk.Owner.User.ID); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("RestoreTrashBatch invalid uuid = %v", err)
	}
	if _, err := vfs.RestoreTrashBatch(ctx, slug, uuid.NewString(), tk.Owner.User.ID); !errors.Is(err, ErrFileNotFound) {
		t.Fatalf("RestoreTrashBatch missing uuid = %v", err)
	}

	// Create a conflicting path, verify ErrPathConflict, remove conflict, then restore cleanly.
	if _, err := vfs.WriteFile(ctx, slug, "archive/alpha-v1/doc1.md", []byte("blocker"), "text/markdown", tk.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile conflict blocker: %v", err)
	}
	if _, err := vfs.RestoreTrashBatch(ctx, slug, delRes.TrashBatchID, tk.Owner.User.ID); !errors.Is(err, ErrPathConflict) {
		t.Fatalf("RestoreTrashBatch conflict = %v, want ErrPathConflict", err)
	}
	if _, err := vfs.SoftDeleteEntry(ctx, slug, "archive/alpha-v1", tk.Owner.User.ID); err != nil {
		t.Fatalf("SoftDeleteEntry blocker: %v", err)
	}

	restored, err := vfs.RestoreTrashBatch(ctx, slug, delRes.TrashBatchID, tk.Owner.User.ID)
	if err != nil || restored.RestoredCount < 2 || len(restored.Files) != 1 {
		t.Fatalf("RestoreTrashBatch = (%+v, %v)", restored, err)
	}
	if raw, _, err := vfs.ReadFile(ctx, slug, "archive/alpha-v1/doc1.md"); err != nil || string(raw) != "doc 1" {
		t.Fatalf("ReadFile after RestoreTrashBatch = (%q, %v)", string(raw), err)
	}
}

func ensureCloudColumnsForKBTest(t *testing.T, tk *testkernel.TestKernel) {
	t.Helper()
	ctx := context.Background()
	_, err := tk.Pool.Exec(ctx, `
		ALTER TABLE space_files
			ADD COLUMN IF NOT EXISTS storage_id       UUID,
			ADD COLUMN IF NOT EXISTS external_id      TEXT,
			ADD COLUMN IF NOT EXISTS external_rev     TEXT,
			ADD COLUMN IF NOT EXISTS sync_state       TEXT NOT NULL DEFAULT 'synced',
			ADD COLUMN IF NOT EXISTS cache_state      TEXT NOT NULL DEFAULT 'none',
			ADD COLUMN IF NOT EXISTS replica_state    JSONB NOT NULL DEFAULT '{}'::jsonb,
			ADD COLUMN IF NOT EXISTS cached_at        TIMESTAMPTZ,
			ADD COLUMN IF NOT EXISTS last_verified_at TIMESTAMPTZ;
		ALTER TABLE space_file_versions
			ADD COLUMN IF NOT EXISTS external_rev TEXT;
	`)
	if err != nil {
		t.Fatalf("ensureCloudColumnsForKBTest: %v", err)
	}
}

func TestPGCloudFileWriterFullLifecycle(t *testing.T) {
	tk, _, spaceID, _ := newIsolatedKBEnv(t)
	ensureCloudColumnsForKBTest(t, tk)
	ctx := context.Background()

	// Nil writer safety.
	var nilWriter *PGCloudFileWriter
	if ok, err := nilWriter.MarkLocalModified(ctx, uuid.NewString(), "abc", 1); err != nil || ok {
		t.Fatalf("nil MarkLocalModified = (%v, %v)", ok, err)
	}
	if list, err := nilWriter.ListConflictedFiles(ctx, spaceID, "conflict"); err != nil || len(list) != 0 {
		t.Fatalf("nil ListConflictedFiles = (%v, %v)", list, err)
	}
	if list, err := nilWriter.ListCloudEntries(ctx, "", 10); err != nil || len(list) != 0 {
		t.Fatalf("nil ListCloudEntries = (%v, %v)", list, err)
	}
	if _, err := nilWriter.StatCloudEntry(ctx, "x"); !errors.Is(err, contracts.ErrCloudFileNotFound) {
		t.Fatalf("nil StatCloudEntry = %v", err)
	}

	w := NewPGCloudFileWriter(tk.Pool)
	storeID := uuid.NewString()
	fileID := uuid.NewString()
	now := time.Now().UTC().Truncate(time.Second)

	tx, err := tk.Pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin tx: %v", err)
	}
	if err := w.InsertCloudFileTx(ctx, tx, CloudFileInsert{
		ID:           fileID,
		SpaceID:      spaceID,
		StorageID:    storeID,
		RelPath:      "drive/report.pdf",
		ExternalID:   "gdrive-001",
		ExternalRev:  "v1",
		SizeBytes:    1024,
		MimeType:     "application/pdf",
		SHA256:       "aaa111",
		SyncState:    "synced",
		CacheState:   "remote_only",
		ReplicaState: []byte(`{"etag":"1"}`),
		Timestamp:    now,
	}); err != nil {
		_ = tx.Rollback(ctx)
		t.Fatalf("InsertCloudFileTx: %v", err)
	}

	// Lookups & PathExistsTx.
	byExt, ok, err := w.LookupByExternalTx(ctx, tx, storeID, "gdrive-001")
	if err != nil || !ok || byExt.ID != fileID || byExt.ReplicaState["etag"] != "1" {
		t.Fatalf("LookupByExternalTx = (%+v, %v, %v)", byExt, ok, err)
	}
	byPath, ok, err := w.LookupByPathTx(ctx, tx, spaceID, "drive/report.pdf")
	if err != nil || !ok || byPath.ID != fileID {
		t.Fatalf("LookupByPathTx = (%+v, %v, %v)", byPath, ok, err)
	}
	byID, ok, err := w.LookupByIDTx(ctx, tx, fileID)
	if err != nil || !ok || byID.ExternalID != "gdrive-001" {
		t.Fatalf("LookupByIDTx = (%+v, %v, %v)", byID, ok, err)
	}
	if _, ok, err := w.LookupByIDTx(ctx, tx, uuid.NewString()); err != nil || ok {
		t.Fatalf("LookupByIDTx missing = (%v, %v)", ok, err)
	}
	exists, err := w.PathExistsTx(ctx, tx, spaceID, "drive/report.pdf")
	if err != nil || !exists {
		t.Fatalf("PathExistsTx = (%v, %v)", exists, err)
	}

	// UpdateCloudFileTx + AppendCloudFileVersionTx + SumStoreBytesTx + MarkConflictedTx.
	newPath := "drive/report-v2.pdf"
	newSize := int64(2048)
	newMime := "application/pdf"
	newSHA := "bbb222"
	newRev := "v2"
	if err := w.UpdateCloudFileTx(ctx, tx, CloudFileUpdate{
		ID:           fileID,
		RelPath:      &newPath,
		SizeBytes:    &newSize,
		MimeType:     &newMime,
		SHA256:       &newSHA,
		ExternalRev:  &newRev,
		SyncState:    "synced",
		ReplicaState: []byte(`{"etag":"2"}`),
		Timestamp:    now.Add(time.Minute),
	}); err != nil {
		_ = tx.Rollback(ctx)
		t.Fatalf("UpdateCloudFileTx: %v", err)
	}
	if err := w.AppendCloudFileVersionTx(ctx, tx, fileID, newSHA, newRev, newSize, "cloud sync"); err != nil {
		_ = tx.Rollback(ctx)
		t.Fatalf("AppendCloudFileVersionTx: %v", err)
	}
	sumBytes, err := w.SumStoreBytesTx(ctx, tx, storeID)
	if err != nil || sumBytes != 2048 {
		_ = tx.Rollback(ctx)
		t.Fatalf("SumStoreBytesTx = (%d, %v), want 2048", sumBytes, err)
	}
	if err := w.MarkConflictedTx(ctx, tx, fileID, "conflict", []byte(`{"conflict_reason":"diverged"}`)); err != nil {
		_ = tx.Rollback(ctx)
		t.Fatalf("MarkConflictedTx: %v", err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatalf("commit cloud tx: %v", err)
	}

	// Non-tx pool methods: MarkLocalModified, ListConflictedFiles, ListCloudEntries, StatCloudEntry.
	changed, err := w.MarkLocalModified(ctx, fileID, "ccc333", 4096)
	if err != nil || !changed {
		t.Fatalf("MarkLocalModified = (%v, %v)", changed, err)
	}
	conflicts, err := w.ListConflictedFiles(ctx, spaceID, "conflict")
	if err != nil || len(conflicts) != 1 || conflicts[0].SHA256 != "ccc333" || conflicts[0].SizeBytes != 4096 {
		t.Fatalf("ListConflictedFiles = (%+v, %v)", conflicts, err)
	}
	entries, err := w.ListCloudEntries(ctx, "drive/", 0)
	if err != nil || len(entries) != 1 || entries[0].ExternalID != "gdrive-001" {
		t.Fatalf("ListCloudEntries = (%+v, %v)", entries, err)
	}
	stat, err := w.StatCloudEntry(ctx, "gdrive-001")
	if err != nil || stat.RelPath != newPath || stat.SizeBytes != 4096 {
		t.Fatalf("StatCloudEntry = (%+v, %v)", stat, err)
	}
	if _, err := w.StatCloudEntry(ctx, "missing-ext-id"); !errors.Is(err, contracts.ErrCloudFileNotFound) {
		t.Fatalf("StatCloudEntry missing = %v", err)
	}

	// SoftDeleteFileTx.
	tx2, err := tk.Pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin tx2: %v", err)
	}
	if err := w.SoftDeleteFileTx(ctx, tx2, fileID, time.Now().UTC()); err != nil {
		_ = tx2.Rollback(ctx)
		t.Fatalf("SoftDeleteFileTx: %v", err)
	}
	if err := tx2.Commit(ctx); err != nil {
		t.Fatalf("commit tx2: %v", err)
	}
	if _, err := w.StatCloudEntry(ctx, "gdrive-001"); !errors.Is(err, contracts.ErrCloudFileNotFound) {
		t.Fatalf("StatCloudEntry after SoftDeleteFileTx = %v, want ErrCloudFileNotFound", err)
	}
}

func TestDashboardMetricsCollector(t *testing.T) {
	tk, vfs, spaceID, slug := newIsolatedKBEnv(t)
	ctx := context.Background()

	if vfs.CollectorName() != "vfs" {
		t.Fatalf("CollectorName = %q, want vfs", vfs.CollectorName())
	}
	var nilVFS *VFSService
	if snap, err := nilVFS.CollectDashboardMetrics(ctx, contracts.MetricScope{OrgID: tk.Org.ID}); err != nil || snap.DocumentsProcessed != 0 {
		t.Fatalf("nil CollectDashboardMetrics = (%+v, %v)", snap, err)
	}
	if snap, err := vfs.CollectDashboardMetrics(ctx, contracts.MetricScope{}); err != nil || snap.DocumentsProcessed != 0 {
		t.Fatalf("empty org CollectDashboardMetrics = (%+v, %v)", snap, err)
	}

	since := time.Now().UTC().Add(-time.Minute)
	if _, err := vfs.WriteFile(ctx, slug, "docs/a.md", []byte("a"), "text/markdown", tk.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile a: %v", err)
	}
	if _, err := vfs.WriteFile(ctx, slug, ".meetings/excluded.md", []byte("m"), "text/markdown", tk.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile meeting: %v", err)
	}

	// Open-ended Until (Until.IsZero() == true).
	snap1, err := vfs.CollectDashboardMetrics(ctx, contracts.MetricScope{
		OrgID:   tk.Org.ID,
		SpaceID: spaceID,
		Since:   since,
	})
	if err != nil || snap1.DocumentsProcessed != 1 {
		t.Fatalf("CollectDashboardMetrics(open Until) = (%+v, %v), want DocumentsProcessed=1", snap1, err)
	}

	// Bounded Until (Until.IsZero() == false).
	snap2, err := vfs.CollectDashboardMetrics(ctx, contracts.MetricScope{
		OrgID: tk.Org.ID,
		Since: since,
		Until: time.Now().UTC().Add(time.Minute),
	})
	if err != nil || snap2.DocumentsProcessed != 1 {
		t.Fatalf("CollectDashboardMetrics(bounded Until) = (%+v, %v), want DocumentsProcessed=1", snap2, err)
	}
}

func TestBlobStoreDownloadAndStreaming(t *testing.T) {
	tk, vfs, _, slug := newIsolatedKBEnv(t)
	ctx := context.Background()

	payload := []byte("blobstore-backed file content for streaming download")
	sf, err := vfs.WriteFile(ctx, slug, "blobs/item.txt", payload, "text/plain", tk.Owner.User.ID)
	if err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	// Remove on-disk copy to force openBlobStoreAsset / fetchBlobStoreBytes fallback!
	handle, err := vfs.getSpaceHandleForContext(ctx, slug)
	if err != nil {
		t.Fatalf("getSpaceHandle: %v", err)
	}
	_ = handle.root.Remove(sf.RelPath)

	rec := httptest.NewRecorder()
	if err := vfs.ServeDownload(rec, httptest.NewRequest(http.MethodGet, "/dl", nil), slug, sf.RelPath); err != nil {
		t.Fatalf("ServeDownload via BlobStore fallback: %v", err)
	}
	if rec.Body.String() != string(payload) {
		t.Fatalf("ServeDownload BlobStore body = %q, want %q", rec.Body.String(), string(payload))
	}

	// Also verify ReadFile falls back to BlobStore cleanly.
	got, _, err := vfs.ReadFile(ctx, slug, sf.RelPath)
	if err != nil || string(got) != string(payload) {
		t.Fatalf("ReadFile via BlobStore fallback = (%q, %v)", string(got), err)
	}
	_ = io.EOF
	_ = drivers.Event{}
}

func TestMoveEntryFileDiskOnlyAndPathMimeHelpers(t *testing.T) {
	tk, vfs, spaceID, slug := newIsolatedKBEnv(t)
	ensureCloudColumnsForKBTest(t, tk)
	ctx := context.Background()
	ci := newStubChunkIndex()
	vfs.SetChunkIndex(ci)

	// 1. MoveEntry on single PG file (happy path + conflict + missing).
	if _, err := vfs.WriteFile(ctx, slug, "single/a.md", []byte("A"), "text/markdown", tk.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile a: %v", err)
	}
	if _, err := vfs.WriteFile(ctx, slug, "single/b.md", []byte("B"), "text/markdown", tk.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile b: %v", err)
	}
	if _, err := vfs.MoveEntry(ctx, slug, "single/a.md", "single/b.md", tk.Owner.User.ID); !errors.Is(err, ErrPathConflict) {
		t.Fatalf("MoveEntry file conflict = %v", err)
	}
	resFile, err := vfs.MoveEntry(ctx, slug, "single/a.md", "moved/a-new.md", tk.Owner.User.ID)
	if err != nil || resFile.Kind != "file" || resFile.ToPath != "moved/a-new.md" {
		t.Fatalf("MoveEntry single file = (%+v, %v)", resFile, err)
	}
	if _, err := vfs.MoveEntry(ctx, slug, "single/missing.md", "moved/x.md", tk.Owner.User.ID); !errors.Is(err, ErrFileNotFound) {
		t.Fatalf("MoveEntry missing = %v", err)
	}

	// 2. MoveEntry on disk-only file (not yet in PG) + conflict.
	handle, err := vfs.getSpaceHandleForContext(ctx, slug)
	if err != nil {
		t.Fatalf("getSpaceHandle: %v", err)
	}
	if err := handle.storage.WriteAtomic(ctx, "diskonly.txt", []byte("disk-only"), 0o644); err != nil {
		t.Fatalf("WriteAtomic diskonly: %v", err)
	}
	if err := handle.storage.WriteAtomic(ctx, "diskconflict.txt", []byte("conflict"), 0o644); err != nil {
		t.Fatalf("WriteAtomic diskconflict: %v", err)
	}
	if _, err := vfs.MoveEntry(ctx, slug, "diskonly.txt", "diskconflict.txt", tk.Owner.User.ID); !errors.Is(err, ErrPathConflict) {
		t.Fatalf("MoveEntry disk-only conflict = %v", err)
	}
	resDisk, err := vfs.MoveEntry(ctx, slug, "diskonly.txt", "diskmoved/renamed.txt", tk.Owner.User.ID)
	if err != nil || resDisk.Kind != "file" || resDisk.ToPath != "diskmoved/renamed.txt" {
		t.Fatalf("MoveEntry disk-only = (%+v, %v)", resDisk, err)
	}

	// 3. MoveEntry folder conflict.
	if _, err := vfs.CreateFolder(ctx, slug, "fsrc"); err != nil {
		t.Fatalf("CreateFolder fsrc: %v", err)
	}
	if _, err := vfs.CreateFolder(ctx, slug, "fdst"); err != nil {
		t.Fatalf("CreateFolder fdst: %v", err)
	}
	if _, err := vfs.MoveEntry(ctx, slug, "fsrc", "fdst", tk.Owner.User.ID); !errors.Is(err, ErrPathConflict) {
		t.Fatalf("MoveEntry folder conflict = %v", err)
	}

	// 4. Tree listing with cloud file + disk-only file + ListFiles on subdir & root.
	cw := NewPGCloudFileWriter(tk.Pool)
	tx, err := tk.Pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin tx: %v", err)
	}
	if err := cw.InsertCloudFileTx(ctx, tx, CloudFileInsert{
		ID:           uuid.NewString(),
		SpaceID:      spaceID,
		StorageID:    uuid.NewString(),
		RelPath:      "cloudtree/doc.pdf",
		ExternalID:   "ext-tree-1",
		ExternalRev:  "r1",
		SizeBytes:    512,
		MimeType:     "application/pdf",
		SyncState:    "synced",
		CacheState:   "remote_only",
		ReplicaState: []byte(`{}`),
		Timestamp:    time.Now().UTC(),
	}); err != nil {
		_ = tx.Rollback(ctx)
		t.Fatalf("InsertCloudFileTx: %v", err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatalf("commit cloud tree file: %v", err)
	}

	batch, err := vfs.ListTreeBatch(ctx, slug, []string{"", "cloudtree", "diskmoved"}, true)
	if err != nil || len(batch.ChildrenByPath["cloudtree"]) != 1 || batch.ChildrenByPath["cloudtree"][0].Source != "cloud" {
		t.Fatalf("ListTreeBatch cloudtree = (%+v, %v)", batch, err)
	}
	filesList, err := vfs.ListFiles(ctx, slug, "moved")
	if err != nil || len(filesList) != 1 || filesList[0].RelPath != "moved/a-new.md" {
		t.Fatalf("ListFiles(moved) = (%+v, %v)", filesList, err)
	}

	// 5. detectMimeType, sanitizeRelPath, isUnsafeInlineMime, formatAttachmentDisposition edge cases.
	for ext, wantSub := range map[string]string{
		"a.md":            "text/markdown",
		"a.txt":           "text/plain",
		"a.csv":           "text/csv",
		"a.tsv":           "text/tab-separated-values",
		"a.json":          "application/json",
		"a.svg":           "image/svg+xml",
		"a.html":          "text/html",
		"a.xml":           "application/xml",
		"a.xlsx":          "spreadsheetml",
		"a.docx":          "wordprocessingml",
		"a.pptx":          "presentationml",
		"a.eml":           "message/rfc822",
		"a.pdf":           "application/pdf",
		"a.unknownext999": "application/octet-stream",
	} {
		if got := detectMimeType(ext); !strings.Contains(got, wantSub) {
			t.Errorf("detectMimeType(%q) = %q, want substring %q", ext, got, wantSub)
		}
	}
	for _, bad := range []string{"", "/", "../a", "a/../b", "a/\x00b", ".trash/x"} {
		if _, err := sanitizeRelPath(bad, false); err == nil && bad != ".trash/x" {
			t.Errorf("sanitizeRelPath(%q, false) expected error", bad)
		}
	}
	if !isUnsafeInlineMime("image/svg+xml; charset=utf-8") || isUnsafeInlineMime("application/pdf") {
		t.Fatal("isUnsafeInlineMime mismatch")
	}
	if disp := formatAttachmentDisposition("中文报告.pdf"); !strings.Contains(disp, "filename*=") {
		t.Fatalf("formatAttachmentDisposition non-ascii = %q", disp)
	}
	if disp := formatAttachmentDisposition(`""`); !strings.Contains(disp, `filename="download"`) {
		t.Fatalf("formatAttachmentDisposition fallback = %q", disp)
	}

	// 6. Multi-part resumable upload (2 parts) -> CompleteUpload -> SHA256 verify + RestoreFile by ID & path.
	partSize := int(vfs.PartSizeBytes())
	multiPayload := append(bytes.Repeat([]byte("A"), partSize), []byte("tail-part-2")...)
	mSess, err := vfs.InitUpload(ctx, slug, "uploads/multipart.bin", int64(len(multiPayload)), "application/octet-stream")
	if err != nil || mSess.TotalParts != 2 {
		t.Fatalf("InitUpload multipart = (%+v, %v)", mSess, err)
	}
	if _, err := vfs.UploadPart(ctx, mSess.UploadID, 0, bytes.NewReader(multiPayload[:partSize])); err != nil {
		t.Fatalf("UploadPart 0: %v", err)
	}
	if _, err := vfs.UploadPart(ctx, mSess.UploadID, 1, bytes.NewReader(multiPayload[partSize:])); err != nil {
		t.Fatalf("UploadPart 1: %v", err)
	}
	completed, err := vfs.CompleteUpload(ctx, mSess.UploadID, tk.Owner.User.ID)
	if err != nil || completed.SizeBytes != int64(len(multiPayload)) {
		t.Fatalf("CompleteUpload multipart = (%+v, %v)", completed, err)
	}
	gotMulti, _, err := vfs.ReadFile(ctx, slug, "uploads/multipart.bin")
	if err != nil || !bytes.Equal(gotMulti, multiPayload) {
		t.Fatalf("multipart payload mismatch (len=%d, err=%v)", len(gotMulti), err)
	}
	// SoftDeleteFile + RestoreFile by ID.
	if _, err := vfs.SoftDeleteFile(ctx, slug, "uploads/multipart.bin", tk.Owner.User.ID); err != nil {
		t.Fatalf("SoftDeleteFile multipart: %v", err)
	}
	restoredByID, err := vfs.RestoreFile(ctx, slug, completed.ID, tk.Owner.User.ID)
	if err != nil || restoredByID.ID != completed.ID {
		t.Fatalf("RestoreFile by ID = (%+v, %v)", restoredByID, err)
	}

	// 7. uploadSessionLastActive fallback paths (CreatedAt only + dir mtime fallback).
	tmpUpDir := t.TempDir()
	if ts := uploadSessionLastActive(tmpUpDir, nil); ts.IsZero() {
		t.Fatal("uploadSessionLastActive dir mtime fallback should be non-zero")
	}
	createdOnly := time.Date(2025, 1, 2, 3, 4, 5, 0, time.UTC)
	metaJSON := `{"created_at":"` + createdOnly.Format(time.RFC3339) + `"}`
	if err := os.WriteFile(filepath.Join(tmpUpDir, uploadMetaFilename), []byte(metaJSON), 0o644); err != nil {
		t.Fatalf("write meta.json: %v", err)
	}
	if ts := uploadSessionLastActive(tmpUpDir, nil); !ts.Equal(createdOnly) {
		t.Fatalf("uploadSessionLastActive CreatedAt fallback = %v, want %v", ts, createdOnly)
	}
}
