package gitkb

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// memChunkIndexStore is a thread-safe in-memory contracts.ChunkIndexStore test double with error injection,
// keeping gitkb tests isolated with zero cross-module imports.
type memChunkIndexStore struct {
	contracts.ChunkIndexStore

	mu                sync.Mutex
	chunksByURI       map[string][]contracts.ChunkRecord
	bulkReplaceCalls  int
	deleteByURIsCalls [][]string
	deleteByPrefixHit []string
	deleteByMetaHit   []string

	bulkReplaceErr    error
	deleteByURIsErr   error
	deleteByPrefixErr error
	deleteByMetaErr   error
}

func newMemChunkIndexStore() *memChunkIndexStore {
	return &memChunkIndexStore{
		chunksByURI: make(map[string][]contracts.ChunkRecord),
	}
}

func (m *memChunkIndexStore) BulkReplaceChunks(_ context.Context, _, _ string, deleteURIs []string, chunks []contracts.ChunkRecord) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.bulkReplaceCalls++
	if m.bulkReplaceErr != nil {
		return 0, m.bulkReplaceErr
	}
	for _, u := range deleteURIs {
		delete(m.chunksByURI, u)
	}
	for _, ch := range chunks {
		m.chunksByURI[ch.SourceURI] = append(m.chunksByURI[ch.SourceURI], ch)
	}
	return len(chunks), nil
}

func (m *memChunkIndexStore) DeleteByURIs(_ context.Context, _, _ string, uris []string) (int, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	copied := append([]string(nil), uris...)
	m.deleteByURIsCalls = append(m.deleteByURIsCalls, copied)
	if m.deleteByURIsErr != nil {
		return 0, m.deleteByURIsErr
	}
	deleted := 0
	for _, u := range uris {
		if _, ok := m.chunksByURI[u]; ok {
			delete(m.chunksByURI, u)
			deleted++
		}
	}
	return deleted, nil
}

func (m *memChunkIndexStore) DeleteByURIPrefix(_ context.Context, _, _, _, uriPrefix string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.deleteByPrefixHit = append(m.deleteByPrefixHit, uriPrefix)
	if m.deleteByPrefixErr != nil {
		return m.deleteByPrefixErr
	}
	trimmed := strings.TrimSuffix(uriPrefix, "%")
	for u := range m.chunksByURI {
		if strings.HasPrefix(u, trimmed) {
			delete(m.chunksByURI, u)
		}
	}
	return nil
}

func (m *memChunkIndexStore) DeleteByMeta(_ context.Context, _, _ string, uriPrefixes []string, metaKey, metaVal string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.deleteByMetaHit = append(m.deleteByMetaHit, metaKey+"="+metaVal)
	if m.deleteByMetaErr != nil {
		return m.deleteByMetaErr
	}
	for u := range m.chunksByURI {
		for _, pref := range uriPrefixes {
			if strings.HasPrefix(u, strings.TrimSuffix(pref, "%")) {
				delete(m.chunksByURI, u)
			}
		}
	}
	return nil
}

func (m *memChunkIndexStore) totalChunks() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	total := 0
	for _, list := range m.chunksByURI {
		total += len(list)
	}
	return total
}

func (m *memChunkIndexStore) hasURI(uri string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.chunksByURI[uri]) > 0
}

type failingSubscribeBus struct {
	drivers.EventBus
	failAfter int
	subCount  int
	unsubCnt  int
}

type stubSub struct {
	onUnsub func()
}

func (s *stubSub) Unsubscribe() {
	if s.onUnsub != nil {
		s.onUnsub()
	}
}

func (b *failingSubscribeBus) Subscribe(_ string, _ drivers.EventHandler) (drivers.Subscription, error) {
	if b.subCount >= b.failAfter {
		return nil, errors.New("subscribe denied")
	}
	b.subCount++
	return &stubSub{onUnsub: func() { b.unsubCnt++ }}, nil
}

func TestServiceNilPoolReturnsErrDatabaseRequired(t *testing.T) {
	ctx := context.Background()
	svc, err := NewService(ServiceConfig{DataDir: t.TempDir()})
	if err != nil {
		t.Fatalf("NewService(nil pool) failed: %v", err)
	}
	if svc.DataDir() == "" || svc.Git() == nil {
		t.Fatal("expected non-empty DataDir() and non-nil Git()")
	}

	// Default empty DataDir resolves to temp path.
	svcDefaultDir, err := NewService(ServiceConfig{})
	if err != nil || !strings.HasSuffix(svcDefaultDir.DataDir(), "fdbase-gitkb") {
		t.Fatalf("NewService(empty DataDir) = (%v, %v)", svcDefaultDir, err)
	}

	// Nil receiver safety for chunk index helpers & HasSpaceRepositories.
	var nilSvc *Service
	nilSvc.SetChunkIndex(nil)
	if nilSvc.resolveChunkIndex() != nil {
		t.Fatal("expected nil resolveChunkIndex on nil Service")
	}
	if inUse, err := nilSvc.HasSpaceRepositories(ctx, uuid.NewString()); err != nil || inUse {
		t.Fatalf("nilSvc.HasSpaceRepositories = (%v, %v), want (false, nil)", inUse, err)
	}
	if inUse, err := svc.HasSpaceRepositories(ctx, uuid.NewString()); err != nil || inUse {
		t.Fatalf("nil-pool HasSpaceRepositories = (%v, %v), want (false, nil)", inUse, err)
	}

	validUUID := uuid.NewString()
	// Calling any DB-backed method on nil-pool Service must return ErrDatabaseRequired, NEVER panic.
	if _, err := svc.BindRepository(ctx, BindRepositoryInput{SpaceID: validUUID, Name: "r", RemoteURL: "https://github.com/a/b.git"}); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("BindRepository(nil pool) = %v, want ErrDatabaseRequired", err)
	}
	if _, err := svc.GetRepository(ctx, validUUID); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("GetRepository(nil pool) = %v, want ErrDatabaseRequired", err)
	}
	if _, err := svc.ListRepositories(ctx, validUUID); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("ListRepositories(nil pool) = %v, want ErrDatabaseRequired", err)
	}
	if _, err := svc.ListRepositoriesBySpaceSlug(ctx, "eng"); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("ListRepositoriesBySpaceSlug(nil pool) = %v, want ErrDatabaseRequired", err)
	}
	if _, err := svc.SyncRepository(ctx, validUUID, SyncRepositoryInput{}); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("SyncRepository(nil pool) = %v, want ErrDatabaseRequired", err)
	}
	if _, err := svc.ListSyncRuns(ctx, validUUID, 10); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("ListSyncRuns(nil pool) = %v, want ErrDatabaseRequired", err)
	}
	if _, err := svc.UpsertIssues(ctx, validUUID, []IssueInput{{Number: 1, Title: "t"}}); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("UpsertIssues(nil pool) = %v, want ErrDatabaseRequired", err)
	}
	if _, err := svc.ListIssues(ctx, validUUID, ListIssuesFilter{}); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("ListIssues(nil pool) = %v, want ErrDatabaseRequired", err)
	}
	if err := svc.UnbindRepository(ctx, validUUID); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("UnbindRepository(nil pool) = %v, want ErrDatabaseRequired", err)
	}
	if err := svc.VerifyRepoWebhook(ctx, validUUID, http.Header{}, nil); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("VerifyRepoWebhook(nil pool) = %v, want ErrDatabaseRequired", err)
	}
	if _, err := svc.ReadRepoFile(ctx, validUUID, "main", "a.go"); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("ReadRepoFile(nil pool) = %v, want ErrDatabaseRequired", err)
	}
	if _, err := svc.ReadFileBlob(ctx, validUUID, "main", "a.go"); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("ReadFileBlob(nil pool) = %v, want ErrDatabaseRequired", err)
	}
	if _, err := svc.ListRepoTree(ctx, validUUID, "main", ""); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("ListRepoTree(nil pool) = %v, want ErrDatabaseRequired", err)
	}
	if _, err := svc.RepoLog(ctx, validUUID, "main", 5); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("RepoLog(nil pool) = %v, want ErrDatabaseRequired", err)
	}
	if _, err := svc.RepoGrep(ctx, validUUID, "main", "x", 5); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("RepoGrep(nil pool) = %v, want ErrDatabaseRequired", err)
	}
}

func TestModuleLifecycleSyncEventsAndSpaceInUseGuard_PG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	// EmbeddedMigrations lists 0001_mod_git_kb.sql
	migs := EmbeddedMigrations()
	if len(migs) != 1 || migs[0] != "0001_mod_git_kb.sql" {
		t.Fatalf("unexpected EmbeddedMigrations(): %v", migs)
	}

	// Nil Module defensive paths
	var nilMod *Module
	if nilMod.Service() != nil {
		t.Fatal("nil Module.Service() should return nil")
	}
	if err := nilMod.Init(ctx, nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("nil Module.Init = %v, want ErrInvalidInput", err)
	}
	if err := nilMod.Start(ctx); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("nil Module.Start = %v, want ErrInvalidInput", err)
	}
	if err := nilMod.Stop(ctx); err != nil {
		t.Fatalf("nil Module.Stop = %v, want nil", err)
	}
	if hs := nilMod.Health(ctx); hs.Healthy || hs.State != "unhealthy" {
		t.Fatalf("nil Module.Health = %+v, want unhealthy", hs)
	}
	if _, err := nilMod.Sync(ctx, extsdk.SourceSyncRequest{SpaceSlug: "eng"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("nil Module.Sync = %v, want ErrInvalidInput", err)
	}
	if err := nilMod.OnEvent(ctx, &extsdk.DomainEvent{}); err != nil {
		t.Fatalf("nil Module.OnEvent = %v, want nil", err)
	}

	// Failing EventBus Subscribe path on Module.Start
	badBusMod, err := NewModule(ServiceConfig{
		DataDir:  t.TempDir(),
		EventBus: &failingSubscribeBus{failAfter: 0},
	})
	if err != nil {
		t.Fatalf("NewModule(badBus): %v", err)
	}
	if err := badBusMod.Start(ctx); err == nil {
		t.Fatal("expected Module.Start to fail when EventBus.Subscribe returns error")
	}

	// Health checks: missing git binary -> degraded
	badGitMod, err := NewModule(ServiceConfig{
		DataDir: t.TempDir(),
		GitBin:  "nonexistent-git-bin-for-health-check",
	})
	if err != nil {
		t.Fatalf("NewModule(badGit): %v", err)
	}
	if hs := badGitMod.Health(ctx); hs.Healthy || hs.State != "degraded" {
		t.Fatalf("expected degraded health for missing git binary, got %+v", hs)
	}

	// Construct real Module wired to TestKernel PG17, Vault, EventBus
	chunkIdx := newMemChunkIndexStore()
	mod, err := NewModule(ServiceConfig{
		Pool:              tk.Pool,
		Vault:             tk.Vault,
		DataDir:           tk.DataDir,
		EventBus:          tk.EventBus,
		ChunkIndex:        chunkIdx,
		AllowLocalForTest: true,
	})
	if err != nil {
		t.Fatalf("NewModule failed: %v", err)
	}
	if mod.Service() == nil {
		t.Fatal("expected non-nil mod.Service()")
	}

	// Init with skip_migrate=true skips DDL
	if err := mod.Init(ctx, map[string]any{"skip_migrate": true}); err != nil {
		t.Fatalf("Init(skip_migrate=true) failed: %v", err)
	}
	// Init with direct_pool in cfg applies migrations cleanly
	if err := mod.Init(ctx, map[string]any{"direct_pool": tk.Pool}); err != nil {
		t.Fatalf("Init(direct_pool) failed: %v", err)
	}
	// SetMigrationPool + idempotent re-Init
	mod.SetMigrationPool(tk.Pool)
	if err := mod.Init(ctx, nil); err != nil {
		t.Fatalf("second Init with SetMigrationPool failed: %v", err)
	}

	// Health with canceled context triggers PG ping failure -> unhealthy
	canceledCtx, cancel := context.WithCancel(ctx)
	cancel()
	if hs := mod.Health(canceledCtx); hs.Healthy || hs.State != "unhealthy" {
		t.Fatalf("expected unhealthy on canceled PG ping, got %+v", hs)
	}

	// Start (twice to test idempotency) -> Health ready
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("mod.Start failed: %v", err)
	}
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("idempotent second mod.Start failed: %v", err)
	}
	if hs := mod.Health(ctx); !hs.Healthy || hs.State != "ready" {
		t.Fatalf("expected healthy ready, got %+v", hs)
	}

	// Create a Space via TestKernel & register SpaceInUseGuard
	sp := tk.CreateSpace(t, "git-guard-space", "Git Guard Space")
	svc := mod.Service()

	if inUse, err := svc.HasSpaceRepositories(ctx, ""); err != nil || inUse {
		t.Fatalf("HasSpaceRepositories('') = (%v, %v), want (false, nil)", inUse, err)
	}
	if inUse, err := svc.HasSpaceRepositories(ctx, sp.ID); err != nil || inUse {
		t.Fatalf("HasSpaceRepositories(empty space) = (%v, %v), want (false, nil)", inUse, err)
	}

	unreg := tk.Store.RegisterSpaceInUseGuard("gitkb", svc.HasSpaceRepositories)
	t.Cleanup(unreg)

	// Prepare local git repo
	srcDir := filepath.Join(t.TempDir(), "mod-sync-repo")
	if err := os.MkdirAll(srcDir, 0o755); err != nil {
		t.Fatalf("mkdir srcDir: %v", err)
	}
	runLocalGit(t, srcDir, "init", "-b", "main")
	writeTestFile(t, srcDir, "main.go", []byte("package main\nfunc Hello() string { return \"world\" }\n"))
	runLocalGit(t, srcDir, "add", ".")
	runLocalGit(t, srcDir, "commit", "-m", "init")
	headSHA := runLocalGit(t, srcDir, "rev-parse", "HEAD")

	// Bind two repositories: one active, one paused
	activeRepo, err := svc.BindRepository(ctx, BindRepositoryInput{
		SpaceSlug:         sp.Slug,
		Slug:              "active-repo",
		Name:              "Active Repo",
		Provider:          ProviderGitHub,
		RemoteURL:         srcDir,
		TrackedRefs:       []string{"main"},
		AllowLocalForTest: true,
	})
	if err != nil {
		t.Fatalf("BindRepository active failed: %v", err)
	}
	pausedRepo, err := svc.BindRepository(ctx, BindRepositoryInput{
		SpaceSlug:         sp.Slug,
		Slug:              "paused-repo",
		Name:              "Paused Repo",
		Provider:          ProviderGeneric,
		RemoteURL:         srcDir,
		TrackedRefs:       []string{"main"},
		AllowLocalForTest: true,
	})
	if err != nil {
		t.Fatalf("BindRepository paused failed: %v", err)
	}
	if _, err := tk.Pool.Exec(ctx, `UPDATE git_repositories SET status = 'paused' WHERE id = $1::uuid`, pausedRepo.ID); err != nil {
		t.Fatalf("mark paused: %v", err)
	}

	// SpaceInUseGuard MUST report true when bound, and protect placeholder personal space during reconciliation!
	if inUse, err := svc.HasSpaceRepositories(ctx, sp.ID); err != nil || !inUse {
		t.Fatalf("HasSpaceRepositories(bound) = (%v, %v), want (true, nil)", inUse, err)
	}
	if _, err := svc.HasSpaceRepositories(ctx, "not-a-uuid"); err == nil {
		t.Fatal("expected SQL error for invalid UUID in HasSpaceRepositories")
	}

	// Verify SpaceInUseGuard prevents ReconcilePlaceholderPersonalSpace from deleting a placeholder space with a bound repo.
	if _, err := tk.Pool.Exec(ctx, `
		INSERT INTO spaces (id, org_id, kind, slug, name, mount_path)
		VALUES ($1::uuid, $2::uuid, 'personal', 'personal', 'Personal', $3)
		ON CONFLICT (id) DO NOTHING
	`, storage.PlaceholderPersonalSpaceID, sp.OrgID, filepath.Join(tk.DataDir, "spaces", "personal")); err != nil {
		t.Fatalf("seed placeholder personal space: %v", err)
	}
	placeholderRepo, err := svc.BindRepository(ctx, BindRepositoryInput{
		SpaceID:           storage.PlaceholderPersonalSpaceID,
		Slug:              "placeholder-repo",
		Name:              "Placeholder Repo",
		Provider:          ProviderGeneric,
		RemoteURL:         srcDir,
		AllowLocalForTest: true,
	})
	if err != nil {
		t.Fatalf("BindRepository on placeholder space: %v", err)
	}
	tk.Store.ReconcilePlaceholderPersonalSpace(ctx, sp.OrgID)
	if _, err := tk.Store.GetSpaceDetail(ctx, storage.PlaceholderPersonalSpaceID); err != nil {
		t.Fatalf("expected placeholder personal space preserved while SpaceInUseGuard returns true, got %v", err)
	}
	if err := svc.UnbindRepository(ctx, placeholderRepo.ID); err != nil {
		t.Fatalf("UnbindRepository placeholder: %v", err)
	}
	tk.Store.ReconcilePlaceholderPersonalSpace(ctx, sp.OrgID)
	if _, err := tk.Store.GetSpaceDetail(ctx, storage.PlaceholderPersonalSpaceID); !errors.Is(err, storage.ErrNotFound) {
		t.Fatalf("expected placeholder personal space deleted once SpaceInUseGuard returns false, got %v", err)
	}

	// Module.Sync syncs activeRepo and skips pausedRepo
	syncRes, err := mod.Sync(ctx, extsdk.SourceSyncRequest{SpaceSlug: sp.Slug})
	if err != nil {
		t.Fatalf("mod.Sync failed: %v", err)
	}
	if len(syncRes.Documents) != 1 || syncRes.NextCursor != headSHA || syncRes.Documents[0].Rev != headSHA {
		t.Fatalf("unexpected mod.Sync result: %+v", syncRes)
	}
	if syncRes.Documents[0].AnchorMeta["repo_id"] != activeRepo.ID {
		t.Fatalf("expected activeRepo in SourceDocument AnchorMeta, got %+v", syncRes.Documents[0].AnchorMeta)
	}

	// Verify bare mirror dir exists before EventSpaceDeleted
	spaceMirrorRoot := filepath.Join(tk.DataDir, "git", sp.Slug)
	if _, err := os.Stat(spaceMirrorRoot); err != nil {
		t.Fatalf("expected mirror root %s to exist: %v", spaceMirrorRoot, err)
	}

	// Unbind both repos -> HasSpaceRepositories becomes false -> DeleteSpace succeeds (and invokes registered SpaceDeleteHook)
	var deleteHookCalled bool
	unregDelHook := tk.Store.RegisterSpaceDeleteHook("gitkb-mirror-cleanup", func(hCtx context.Context, spaceID, _ string) error {
		if spaceID == sp.ID {
			deleteHookCalled = true
			return svc.HandleDomainEvent(hCtx, &extsdk.DomainEvent{
				Type:       extsdk.EventSpaceDeleted,
				SubjectURI: "fdb://" + sp.Slug + "/core/space/" + sp.ID,
			})
		}
		return nil
	})
	t.Cleanup(unregDelHook)

	if err := svc.UnbindRepository(ctx, activeRepo.ID); err != nil {
		t.Fatalf("UnbindRepository active: %v", err)
	}
	if err := svc.UnbindRepository(ctx, pausedRepo.ID); err != nil {
		t.Fatalf("UnbindRepository paused: %v", err)
	}
	if inUse, err := svc.HasSpaceRepositories(ctx, sp.ID); err != nil || inUse {
		t.Fatalf("HasSpaceRepositories(after unbind) = (%v, %v), want (false, nil)", inUse, err)
	}
	if err := tk.Store.DeleteSpace(ctx, sp.ID, sp.OrgID); err != nil {
		t.Fatalf("DeleteSpace after unbind failed: %v", err)
	}
	if !deleteHookCalled {
		t.Fatal("expected registered SpaceDeleteHook to run during DeleteSpace")
	}

	// Re-create a dummy directory under <dataDir>/git/<sp.Slug> and publish EventSpaceDeleted on EventBus
	// to verify Module.Start subscriber -> Module.OnEvent -> Service.HandleDomainEvent deletes it!
	if err := os.MkdirAll(filepath.Join(spaceMirrorRoot, "orphan-repo", "mirror.git"), 0o755); err != nil {
		t.Fatalf("mkdir orphan mirror: %v", err)
	}
	if err := tk.EventBus.Publish(ctx, drivers.Event{
		ID:         uuid.NewString(),
		Type:       extsdk.EventSpaceDeleted,
		Source:     "/core/spaces",
		OrgID:      sp.OrgID,
		SpaceID:    sp.ID,
		SubjectURI: "fdb://" + sp.Slug + "/core/space/" + sp.ID,
		Time:       time.Now().UTC(),
	}); err != nil {
		t.Fatalf("EventBus.Publish space.deleted: %v", err)
	}
	// MemoryEventBus delivers asynchronously or synchronously; poll briefly for removal.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(spaceMirrorRoot); os.IsNotExist(err) {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if _, err := os.Stat(spaceMirrorRoot); !os.IsNotExist(err) {
		t.Fatalf("expected EventSpaceDeleted handler to remove %s", spaceMirrorRoot)
	}
	// Nil event is a safe no-op.
	if err := svc.HandleDomainEvent(ctx, nil); err != nil {
		t.Fatalf("HandleDomainEvent(nil) = %v, want nil", err)
	}

	if err := mod.Stop(ctx); err != nil {
		t.Fatalf("mod.Stop failed: %v", err)
	}
}

func TestServiceBindSyncIssuesTreeBlobWebhookAndErrorPaths_PG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("gitkb.Migrate: %v", err)
	}

	sp := tk.CreateSpace(t, "eng-gitkb", "Engineering GitKB")
	localOnlySp := tk.CreateSpace(t, "local-only-git", "Local Only Git", testkernel.WithSpaceModelPolicy("local_only"))

	chunkIdx := newMemChunkIndexStore()
	svc, err := NewService(ServiceConfig{
		Pool:              tk.Pool,
		Vault:             tk.Vault,
		DataDir:           tk.DataDir,
		EventBus:          tk.EventBus,
		ChunkIndex:        chunkIdx,
		AllowLocalForTest: true,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}

	// --- 1. BindRepository validation, resolveSpace branches, local_only & vault checks ---
	if _, err := svc.BindRepository(ctx, BindRepositoryInput{Name: "x", RemoteURL: "https://github.com/a/b.git"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput when both space_id & space_slug missing, got %v", err)
	}
	if _, err := svc.BindRepository(ctx, BindRepositoryInput{SpaceID: "not-a-uuid", Name: "x", RemoteURL: "https://github.com/a/b.git"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid space_id, got %v", err)
	}
	if _, err := svc.BindRepository(ctx, BindRepositoryInput{SpaceID: uuid.NewString(), Name: "x", RemoteURL: "https://github.com/a/b.git"}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for unknown space_id, got %v", err)
	}
	if _, err := svc.BindRepository(ctx, BindRepositoryInput{OrgID: uuid.NewString(), SpaceID: sp.ID, Name: "x", RemoteURL: "https://github.com/a/b.git"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for org_id mismatch, got %v", err)
	}
	if _, err := svc.BindRepository(ctx, BindRepositoryInput{OrgID: sp.OrgID, SpaceSlug: sp.Slug, Name: "", Slug: "", RemoteURL: "https://github.com/a/b.git"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty name & slug, got %v", err)
	}
	if _, err := svc.BindRepository(ctx, BindRepositoryInput{SpaceID: sp.ID, Name: "bad", Slug: "INVALID SLUG", RemoteURL: "https://github.com/a/b.git"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid slug, got %v", err)
	}
	if _, err := svc.BindRepository(ctx, BindRepositoryInput{SpaceID: sp.ID, Name: "bad", Provider: "svn", RemoteURL: "https://github.com/a/b.git"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid provider, got %v", err)
	}
	if _, err := svc.BindRepository(ctx, BindRepositoryInput{SpaceID: sp.ID, Name: "bad", AuthMode: "kerberos", RemoteURL: "https://github.com/a/b.git"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid auth_mode, got %v", err)
	}
	if _, err := svc.BindRepository(ctx, BindRepositoryInput{SpaceID: sp.ID, Name: "bad", AuthMode: AuthModePAT, RemoteURL: "https://github.com/a/b.git"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput when auth_mode=pat without auth_secret, got %v", err)
	}
	if _, err := svc.BindRepository(ctx, BindRepositoryInput{SpaceID: sp.ID, Name: "bad", SyncMode: "cron", RemoteURL: "https://github.com/a/b.git"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid sync_mode, got %v", err)
	}
	if _, err := svc.BindRepository(ctx, BindRepositoryInput{SpaceID: sp.ID, Name: "bad", RemoteURL: "/tmp/local", TrackedRefs: []string{"bad..ref"}}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid tracked_ref, got %v", err)
	}

	// local_only space blocks public internet repo when AllowLAN/AllowLocalForTest are false
	prodSvc, err := NewService(ServiceConfig{Pool: tk.Pool, Vault: tk.Vault, DataDir: tk.DataDir})
	if err != nil {
		t.Fatalf("NewService(prod): %v", err)
	}
	if _, err := prodSvc.BindRepository(ctx, BindRepositoryInput{
		SpaceID:   localOnlySp.ID,
		Name:      "Public Repo Blocked",
		Provider:  ProviderGitHub,
		RemoteURL: "https://93.184.216.34/org/repo.git",
	}); !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("expected ErrSSRFBlocked on local_only space with public URL, got %v", err)
	}

	// Service without Vault rejects auth_secret and webhook_secret with ErrVaultRequired
	noVaultSvc, err := NewService(ServiceConfig{Pool: tk.Pool, DataDir: tk.DataDir, AllowLocalForTest: true})
	if err != nil {
		t.Fatalf("NewService(noVault): %v", err)
	}
	if _, err := noVaultSvc.BindRepository(ctx, BindRepositoryInput{
		SpaceID:    sp.ID,
		Name:       "Needs Vault Auth",
		RemoteURL:  "/tmp/r",
		AuthSecret: "secret-pat",
	}); !errors.Is(err, ErrVaultRequired) {
		t.Fatalf("expected ErrVaultRequired when binding auth_secret without vault, got %v", err)
	}
	if _, err := noVaultSvc.BindRepository(ctx, BindRepositoryInput{
		SpaceID:       sp.ID,
		Name:          "Needs Vault Webhook",
		RemoteURL:     "/tmp/r",
		WebhookSecret: "whsec_123",
	}); !errors.Is(err, ErrVaultRequired) {
		t.Fatalf("expected ErrVaultRequired when binding webhook_secret without vault, got %v", err)
	}

	// Helper unit coverage for deriveRepoSlug & normalizeTrackedRefs
	if s := deriveRepoSlug("中文名称!!!"); !strings.HasPrefix(s, "repo-") {
		t.Fatalf("expected generated repo- prefix for non-ASCII name, got %q", s)
	}
	if s := deriveRepoSlug(strings.Repeat("a", 80)); len(s) != 60 {
		t.Fatalf("expected 60-char clamped slug, got len=%d (%q)", len(s), s)
	}
	refs := normalizeTrackedRefs([]string{"", " main ", "main", "develop"})
	if len(refs) != 2 || refs[0] != "main" || refs[1] != "develop" {
		t.Fatalf("unexpected normalizeTrackedRefs: %+v", refs)
	}

	// --- 2. Build local Git repository & test full/noop/force-full/incremental/quota/policy sync ---
	srcDir := filepath.Join(t.TempDir(), "svc-repo")
	if err := os.MkdirAll(srcDir, 0o755); err != nil {
		t.Fatalf("mkdir srcDir: %v", err)
	}
	runLocalGit(t, srcDir, "init", "-b", "main")
	writeTestFile(t, srcDir, "src/app.go", []byte("package app\n\nfunc RunApp() int { return 1 }\n"))
	writeTestFile(t, srcDir, "src/filtered.tmp", []byte("ignored by path_filters\n"))
	writeTestFile(t, srcDir, "docs/guide.md", []byte("# Guide\n\nHello documentation.\n"))
	writeTestFile(t, srcDir, "assets/icon.bin", []byte{0x89, 'P', 'N', 'G', 0x00, 0x01})
	writeTestFile(t, srcDir, "src/corrupt.go", []byte{'p', 'k', 'g', 0x00, 0x01, 0x02})
	writeTestFile(t, srcDir, "big.go", []byte("package big\n"+strings.Repeat("// padding line\n", 200)))
	runLocalGit(t, srcDir, "add", ".")
	runLocalGit(t, srcDir, "commit", "-m", "initial commit")
	commit1 := runLocalGit(t, srcDir, "rev-parse", "HEAD")

	// Bind using OrgID+SpaceSlug, Slug-only (derives Name), custom PathFilters & IndexPolicy
	repo, err := svc.BindRepository(ctx, BindRepositoryInput{
		OrgID:       sp.OrgID,
		SpaceSlug:   sp.Slug,
		Slug:        "core-svc",
		RemoteURL:   srcDir,
		TrackedRefs: []string{"main"},
		PathFilters: &PathFilters{
			Include: []string{"src/**", "docs/**", "assets/**", "big.go"},
			Exclude: []string{"**/*.tmp"},
		},
		IndexPolicy: &IndexPolicy{
			Depth:        5,
			Docs:         false, // disables docs/guide.md via policy_disabled
			Code:         true,
			Issues:       true,
			MaxFileBytes: 1024, // skips big.go as file_too_large
		},
		SyncMode:          SyncModeManual,
		AllowLocalForTest: true,
	})
	if err != nil {
		t.Fatalf("BindRepository core-svc: %v", err)
	}
	if repo.Name != "core-svc" || repo.Provider != ProviderGeneric || repo.SyncMode != SyncModeManual {
		t.Fatalf("unexpected bound repo defaults: %+v", repo)
	}

	// Duplicate slug in same space -> ErrConflict
	if _, err := svc.BindRepository(ctx, BindRepositoryInput{
		SpaceID:           sp.ID,
		Slug:              "core-svc",
		Name:              "Duplicate",
		RemoteURL:         srcDir,
		AllowLocalForTest: true,
	}); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict for duplicate slug, got %v", err)
	}

	// GetRepository / ListRepositories / ListRepositoriesBySpaceSlug checks
	if _, err := svc.GetRepository(ctx, "not-a-uuid"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("GetRepository(bad uuid) = %v, want ErrInvalidInput", err)
	}
	if _, err := svc.GetRepository(ctx, uuid.NewString()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("GetRepository(missing) = %v, want ErrNotFound", err)
	}
	if _, err := svc.ListRepositories(ctx, "not-a-uuid"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ListRepositories(bad uuid) = %v, want ErrInvalidInput", err)
	}
	bySlug, err := svc.ListRepositoriesBySpaceSlug(ctx, sp.Slug)
	if err != nil || len(bySlug) != 1 || bySlug[0].ID != repo.ID {
		t.Fatalf("ListRepositoriesBySpaceSlug = (%+v, %v)", bySlug, err)
	}

	// VerifyRepoWebhook on repo with no webhook secret -> ErrInvalidWebhookSignature
	if err := svc.VerifyRepoWebhook(ctx, repo.ID, http.Header{}, []byte(`{}`)); !errors.Is(err, ErrInvalidWebhookSignature) {
		t.Fatalf("expected ErrInvalidWebhookSignature when no secret configured, got %v", err)
	}

	// SyncRepository validation errors
	if _, err := svc.SyncRepository(ctx, repo.ID, SyncRepositoryInput{Trigger: "invalid"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid trigger, got %v", err)
	}
	if _, err := svc.SyncRepository(ctx, repo.ID, SyncRepositoryInput{Ref: "bad..ref"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid ref, got %v", err)
	}

	// 1st sync (default trigger -> initial, full mode)
	run1, err := svc.SyncRepository(ctx, repo.ID, SyncRepositoryInput{})
	if err != nil {
		t.Fatalf("initial SyncRepository failed: %v", err)
	}
	if run1.Trigger != TriggerInitial || run1.Status != SyncStatusSucceeded || run1.Stats.Mode != "full" || run1.AfterSHA != commit1 {
		t.Fatalf("unexpected run1: %+v", run1)
	}
	if run1.Stats.SkippedReasons["path_filtered"] != 1 ||
		run1.Stats.SkippedReasons["policy_disabled"] != 2 ||
		run1.Stats.SkippedReasons["file_too_large"] != 1 ||
		run1.Stats.SkippedReasons["binary_file"] != 1 {
		t.Fatalf("unexpected skipped reasons on run1: %+v", run1.Stats.SkippedReasons)
	}
	if run1.Stats.FilesIndexed != 1 || chunkIdx.totalChunks() == 0 {
		t.Fatalf("expected only src/app.go indexed, stats=%+v chunks=%d", run1.Stats, chunkIdx.totalChunks())
	}

	// 2nd sync on unchanged HEAD -> noop / SyncStatusSkipped (default trigger -> manual)
	run2, err := svc.SyncRepository(ctx, repo.ID, SyncRepositoryInput{})
	if err != nil {
		t.Fatalf("noop SyncRepository failed: %v", err)
	}
	if run2.Trigger != TriggerManual || run2.Status != SyncStatusSkipped || run2.Stats.Mode != "noop" {
		t.Fatalf("expected noop skipped run, got %+v", run2)
	}

	// 3rd sync with ForceFull=true on unchanged HEAD -> full reindex
	run3, err := svc.SyncRepository(ctx, repo.ID, SyncRepositoryInput{Trigger: TriggerManual, ForceFull: true})
	if err != nil {
		t.Fatalf("ForceFull SyncRepository failed: %v", err)
	}
	if run3.Status != SyncStatusSucceeded || run3.Stats.Mode != "full" {
		t.Fatalf("expected full reindex on ForceFull, got %+v", run3)
	}

	// 4th sync: modify src/app.go to contain a secret -> incremental sync skips it & purges stale chunk!
	appURI, _ := BuildCodeSourceURI(sp.Slug, repo.ID, "main", "src/app.go")
	if !chunkIdx.hasURI(appURI) {
		t.Fatalf("expected %s to be indexed before incremental secret replacement", appURI)
	}
	writeTestFile(t, srcDir, "src/app.go", []byte("package app\nconst Key = \"ghp_1234567890abcdefghijklmnop\"\n"))
	writeTestFile(t, srcDir, "src/new.go", []byte("package app\nfunc NewFunc() int { return 9 }\n"))
	writeTestFile(t, srcDir, "src/ignored.tmp", []byte("still filtered\n"))
	writeTestFile(t, srcDir, "docs/another.md", []byte("# Disabled doc\n"))
	runLocalGit(t, srcDir, "add", "-A")
	runLocalGit(t, srcDir, "commit", "-m", "secret in app.go + new.go + filtered + doc")

	run4, err := svc.SyncRepository(ctx, repo.ID, SyncRepositoryInput{Trigger: TriggerWebhook})
	if err != nil {
		t.Fatalf("incremental SyncRepository failed: %v", err)
	}
	if run4.Stats.Mode != "incremental" || run4.Stats.FilesIndexed != 1 || run4.Stats.FilesDeleted < 1 {
		t.Fatalf("unexpected incremental run4 stats: %+v", run4.Stats)
	}
	if chunkIdx.hasURI(appURI) {
		t.Fatal("expected stale chunks for src/app.go to be purged when file became secret-skipped")
	}

	// 5th sync: simulate unreachable last_synced_commit -> falls back cleanly to full index!
	if _, err := tk.Pool.Exec(ctx, `UPDATE git_repositories SET last_synced_commit = $2 WHERE id = $1::uuid`, repo.ID, strings.Repeat("b", 40)); err != nil {
		t.Fatalf("set unreachable commit: %v", err)
	}
	run5, err := svc.SyncRepository(ctx, repo.ID, SyncRepositoryInput{Trigger: TriggerPoll})
	if err != nil {
		t.Fatalf("fallback full SyncRepository failed: %v", err)
	}
	if run5.Stats.Mode != "full" || run5.Status != SyncStatusSucceeded {
		t.Fatalf("expected fallback to full mode on unreachable commit, got %+v", run5)
	}

	// ChunkIndex error injection during SyncRepository marks sync run failed and repo error
	chunkIdx.deleteByPrefixErr = errors.New("rag store unavailable")
	if _, err := svc.SyncRepository(ctx, repo.ID, SyncRepositoryInput{ForceFull: true}); err == nil {
		t.Fatal("expected SyncRepository error when ChunkIndex.DeleteByURIPrefix fails")
	}
	chunkIdx.deleteByPrefixErr = nil

	// Quota exceeded marks run failed and repo status error
	if _, err := tk.Pool.Exec(ctx, `UPDATE git_repositories SET quota_bytes = 1 WHERE id = $1::uuid`, repo.ID); err != nil {
		t.Fatalf("set tiny quota: %v", err)
	}
	if _, err := svc.SyncRepository(ctx, repo.ID, SyncRepositoryInput{ForceFull: true}); !errors.Is(err, ErrQuotaExceeded) {
		t.Fatalf("expected ErrQuotaExceeded, got %v", err)
	}
	gotErrRepo, err := svc.GetRepository(ctx, repo.ID)
	if err != nil || gotErrRepo.Status != RepoStatusError || !strings.Contains(gotErrRepo.LastError, "quota") {
		t.Fatalf("expected repo status=error with quota message, got %+v err=%v", gotErrRepo, err)
	}
	// Restore quota
	_, _ = tk.Pool.Exec(ctx, `UPDATE git_repositories SET quota_bytes = $2 WHERE id = $1::uuid`, repo.ID, DefaultQuotaBytes)

	// ListSyncRuns verification (invalid UUID, default limit, clamped limit, ordering)
	if _, err := svc.ListSyncRuns(ctx, "bad-uuid", 10); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for ListSyncRuns bad uuid, got %v", err)
	}
	runs, err := svc.ListSyncRuns(ctx, repo.ID, 0)
	if err != nil || len(runs) < 6 {
		t.Fatalf("expected >= 6 sync runs recorded, got len=%d err=%v", len(runs), err)
	}
	runsClamped, err := svc.ListSyncRuns(ctx, repo.ID, maxListLimit+100)
	if err != nil || len(runsClamped) != len(runs) {
		t.Fatalf("ListSyncRuns clamped limit mismatch: len=%d err=%v", len(runsClamped), err)
	}
	// Newest run should be the quota-failed run
	if runs[0].Status != SyncStatusFailed || !strings.Contains(runs[0].Error, "quota") {
		t.Fatalf("expected newest sync run to be quota failure, got %+v", runs[0])
	}

	// --- 3. ListRepoTree, ReadFileBlob (text + binary + errors), ReadRepoFile, RepoLog, RepoGrep ---
	rootTree, err := svc.ListRepoTree(ctx, repo.ID, "", ".")
	if err != nil || rootTree.RepositoryID != repo.ID || rootTree.Ref != "main" || rootTree.Path != "" || len(rootTree.Entries) < 3 {
		t.Fatalf("ListRepoTree root unexpected: %+v err=%v", rootTree, err)
	}
	srcTree, err := svc.ListRepoTree(ctx, repo.ID, "main", "/src/")
	if err != nil || srcTree.Path != "src" || len(srcTree.Entries) < 2 {
		t.Fatalf("ListRepoTree /src/ unexpected: %+v err=%v", srcTree, err)
	}
	if _, err := svc.ListRepoTree(ctx, repo.ID, "bad..ref", ""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ListRepoTree bad ref = %v, want ErrInvalidInput", err)
	}
	if _, err := svc.ListRepoTree(ctx, repo.ID, "main", "../escape"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ListRepoTree traversal = %v, want ErrInvalidInput", err)
	}
	if _, err := svc.ListRepoTree(ctx, uuid.NewString(), "main", ""); !errors.Is(err, ErrNotFound) {
		t.Fatalf("ListRepoTree unknown repo = %v, want ErrNotFound", err)
	}

	// ReadFileBlob binary file sets IsBinary=true and Content=""
	binBlob, err := svc.ReadFileBlob(ctx, repo.ID, "", "/assets/icon.bin")
	if err != nil || !binBlob.IsBinary || binBlob.Content != "" || binBlob.SizeBytes != 6 {
		t.Fatalf("ReadFileBlob binary unexpected: %+v err=%v", binBlob, err)
	}
	textBlob, err := svc.ReadFileBlob(ctx, repo.ID, "", "src/new.go")
	if err != nil || textBlob.IsBinary || textBlob.Language != "go" || !strings.Contains(textBlob.Content, "NewFunc") {
		t.Fatalf("ReadFileBlob text unexpected: %+v err=%v", textBlob, err)
	}
	if _, err := svc.ReadFileBlob(ctx, repo.ID, "bad..ref", "src/new.go"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ReadFileBlob bad ref = %v, want ErrInvalidInput", err)
	}
	if _, err := svc.ReadFileBlob(ctx, uuid.NewString(), "main", "src/new.go"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("ReadFileBlob missing repo = %v, want ErrNotFound", err)
	}
	if rawFile, err := svc.ReadRepoFile(ctx, repo.ID, "", "src/new.go"); err != nil || !strings.Contains(string(rawFile), "NewFunc") {
		t.Fatalf("ReadRepoFile default ref failed: err=%v", err)
	}
	if logs, err := svc.RepoLog(ctx, repo.ID, "", 5); err != nil || len(logs) != 2 {
		t.Fatalf("RepoLog default ref failed: len=%d err=%v", len(logs), err)
	}
	if hits, err := svc.RepoGrep(ctx, repo.ID, "", "NewFunc", 5); err != nil || len(hits) != 1 {
		t.Fatalf("RepoGrep default ref failed: hits=%+v err=%v", hits, err)
	}

	// --- 4. UpsertIssues & ListIssues edge cases ---
	emptyRes, err := svc.UpsertIssues(ctx, repo.ID, nil)
	if err != nil || len(emptyRes) != 0 {
		t.Fatalf("UpsertIssues(nil) = (%+v, %v)", emptyRes, err)
	}
	if _, err := svc.UpsertIssues(ctx, repo.ID, []IssueInput{{Number: 0, Title: "bad"}}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for issue number 0, got %v", err)
	}
	if _, err := svc.UpsertIssues(ctx, repo.ID, []IssueInput{{Number: 1, Title: "  "}}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for blank title, got %v", err)
	}
	if _, err := svc.UpsertIssues(ctx, repo.ID, []IssueInput{{Number: 1, Title: "t", State: "wontfix"}}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid state, got %v", err)
	}
	if _, err := svc.UpsertIssues(ctx, repo.ID, []IssueInput{{Number: 1, Title: "t", Meta: json.RawMessage(`{bad`)}}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid meta json, got %v", err)
	}

	t1 := time.Date(2026, 4, 1, 10, 0, 0, 0, time.UTC)
	upserted, err := svc.UpsertIssues(ctx, repo.ID, []IssueInput{
		{Number: 10, Title: "First bug", BodyMD: "Details alpha", UpdatedAt: &t1}, // default state -> open
		{Number: 11, Title: "Closed task", BodyMD: "Done beta", State: IssueStateClosed, Labels: []string{"done"}},
	})
	if err != nil || len(upserted) != 2 || upserted[0].State != IssueStateOpen {
		t.Fatalf("UpsertIssues failed: %+v err=%v", upserted, err)
	}
	// Upsert conflict update on #10 changes title & state
	updated, err := svc.UpsertIssues(ctx, repo.ID, []IssueInput{
		{Number: 10, Title: "First bug updated", BodyMD: "Details gamma", State: IssueStateClosed},
	})
	if err != nil || len(updated) != 1 || updated[0].Title != "First bug updated" || updated[0].State != IssueStateClosed {
		t.Fatalf("UpsertIssues conflict update failed: %+v err=%v", updated, err)
	}

	// ListIssues validation & filters (state, query, limit, offset)
	if _, err := svc.ListIssues(ctx, "bad-uuid", ListIssuesFilter{}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ListIssues(bad uuid) = %v, want ErrInvalidInput", err)
	}
	if _, err := svc.ListIssues(ctx, repo.ID, ListIssuesFilter{State: "invalid"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ListIssues(bad state) = %v, want ErrInvalidInput", err)
	}
	filtered, err := svc.ListIssues(ctx, repo.ID, ListIssuesFilter{State: IssueStateClosed, Query: "gamma", Limit: maxListLimit + 5, Offset: -1})
	if err != nil || len(filtered) != 1 || filtered[0].Number != 10 {
		t.Fatalf("ListIssues(state+query) = (%+v, %v), want [#10]", filtered, err)
	}

	// --- 5. Auth-protected repo with missing vault on SyncRepository & VerifyRepoWebhook ---
	authRepo, err := svc.BindRepository(ctx, BindRepositoryInput{
		SpaceID:           sp.ID,
		Slug:              "auth-repo",
		Name:              "Auth Repo",
		Provider:          ProviderGitHub,
		RemoteURL:         filepath.Join(t.TempDir(), "nonexistent-clone-target"),
		AuthMode:          AuthModePAT,
		AuthSecret:        "pat_secret_12345",
		WebhookSecret:     "whsec_auth_repo",
		AllowLocalForTest: true,
	})
	if err != nil {
		t.Fatalf("BindRepository auth-repo: %v", err)
	}
	if _, err := noVaultSvc.SyncRepository(ctx, authRepo.ID, SyncRepositoryInput{}); !errors.Is(err, ErrVaultRequired) {
		t.Fatalf("expected ErrVaultRequired on SyncRepository without vault, got %v", err)
	}
	if err := noVaultSvc.VerifyRepoWebhook(ctx, authRepo.ID, http.Header{}, []byte(`{}`)); !errors.Is(err, ErrVaultRequired) {
		t.Fatalf("expected ErrVaultRequired on VerifyRepoWebhook without vault, got %v", err)
	}
	// VerifyRepoWebhook valid signature works
	whBody := []byte(`{"event":"push"}`)
	whSig := "sha256=" + hex.EncodeToString(hmacSHA256([]byte("whsec_auth_repo"), whBody))
	whHeaders := http.Header{"X-Hub-Signature-256": []string{whSig}}
	if err := svc.VerifyRepoWebhook(ctx, authRepo.ID, whHeaders, whBody); err != nil {
		t.Fatalf("VerifyRepoWebhook valid failed: %v", err)
	}
	// SyncRepository git clone failure marks run failed & repo error
	if _, err := svc.SyncRepository(ctx, authRepo.ID, SyncRepositoryInput{Trigger: TriggerInitial}); !errors.Is(err, ErrGitCommand) {
		t.Fatalf("expected ErrGitCommand on clone failure, got %v", err)
	}

	// UnbindRepository error when ChunkIndex.DeleteByMeta fails, then clean unbind
	chunkIdx.deleteByMetaErr = errors.New("meta purge failed")
	if err := svc.UnbindRepository(ctx, authRepo.ID); err == nil {
		t.Fatal("expected UnbindRepository error when DeleteByMeta fails")
	}
	chunkIdx.deleteByMetaErr = nil
	if err := svc.UnbindRepository(ctx, uuid.NewString()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("UnbindRepository(missing) = %v, want ErrNotFound", err)
	}
	if err := svc.UnbindRepository(ctx, repo.ID); err != nil {
		t.Fatalf("UnbindRepository core-svc failed: %v", err)
	}
}
