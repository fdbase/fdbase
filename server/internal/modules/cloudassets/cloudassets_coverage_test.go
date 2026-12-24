package cloudassets

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	smithyhttp "github.com/aws/smithy-go/transport/http"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/studio-b12/gowebdav"

	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

// memCloudFileWriter is a clean, self-contained in-memory contracts.CloudFileWriter
// used to test mod-cloud-assets service & conflict governance without cross-module imports.
type memCloudFileWriter struct {
	mu       sync.Mutex
	files    map[string]*contracts.CloudFileRow
	deleted  map[string]time.Time
	versions map[string]int
}

func newMemCloudFileWriter() *memCloudFileWriter {
	return &memCloudFileWriter{
		files:    make(map[string]*contracts.CloudFileRow),
		deleted:  make(map[string]time.Time),
		versions: make(map[string]int),
	}
}

func (m *memCloudFileWriter) seedFile(row contracts.CloudFileRow) {
	m.mu.Lock()
	defer m.mu.Unlock()
	cp := row
	if cp.ReplicaState == nil {
		cp.ReplicaState = map[string]any{}
	}
	m.files[cp.ID] = &cp
}

func (m *memCloudFileWriter) cloneRow(r *contracts.CloudFileRow) contracts.CloudFileRow {
	cp := *r
	cp.ReplicaState = cloneMap(r.ReplicaState)
	return cp
}

func (m *memCloudFileWriter) MarkLocalModified(_ context.Context, fileID, newSHA256 string, newSizeBytes int64) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.files[fileID]
	if !ok {
		return false, nil
	}
	if _, del := m.deleted[fileID]; del {
		return false, nil
	}
	r.SHA256 = newSHA256
	r.SizeBytes = newSizeBytes
	if r.ReplicaState == nil {
		r.ReplicaState = map[string]any{}
	}
	r.ReplicaState["local_dirty"] = true
	r.UpdatedAt = time.Now().UTC()
	return true, nil
}

func (m *memCloudFileWriter) LookupByExternalTx(_ context.Context, _ pgx.Tx, storeID, externalID string) (contracts.CloudFileRow, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for id, r := range m.files {
		if _, del := m.deleted[id]; del {
			continue
		}
		if r.StorageID == storeID && r.ExternalID == externalID {
			return m.cloneRow(r), true, nil
		}
	}
	return contracts.CloudFileRow{}, false, nil
}

func (m *memCloudFileWriter) LookupByPathTx(_ context.Context, _ pgx.Tx, spaceID, relPath string) (contracts.CloudFileRow, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for id, r := range m.files {
		if _, del := m.deleted[id]; del {
			continue
		}
		if r.SpaceID == spaceID && r.RelPath == relPath {
			return m.cloneRow(r), true, nil
		}
	}
	return contracts.CloudFileRow{}, false, nil
}

func (m *memCloudFileWriter) LookupByIDTx(_ context.Context, _ pgx.Tx, fileID string) (contracts.CloudFileRow, bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.files[fileID]
	if !ok {
		return contracts.CloudFileRow{}, false, nil
	}
	if _, del := m.deleted[fileID]; del {
		return contracts.CloudFileRow{}, false, nil
	}
	return m.cloneRow(r), true, nil
}

func (m *memCloudFileWriter) PathExistsTx(_ context.Context, _ pgx.Tx, spaceID, relPath string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for id, r := range m.files {
		if _, del := m.deleted[id]; del {
			continue
		}
		if r.SpaceID == spaceID && r.RelPath == relPath {
			return true, nil
		}
	}
	return false, nil
}

func (m *memCloudFileWriter) InsertCloudFileTx(_ context.Context, _ pgx.Tx, in contracts.CloudFileInsert) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.files[in.ID] = &contracts.CloudFileRow{
		ID:           in.ID,
		SpaceID:      in.SpaceID,
		StorageID:    in.StorageID,
		RelPath:      in.RelPath,
		ExternalID:   in.ExternalID,
		ExternalRev:  in.ExternalRev,
		SizeBytes:    in.SizeBytes,
		MimeType:     in.MimeType,
		SHA256:       in.SHA256,
		SyncState:    in.SyncState,
		CacheState:   in.CacheState,
		ReplicaState: decodeJSONMap(in.ReplicaState),
		UpdatedAt:    in.Timestamp,
	}
	return nil
}

func (m *memCloudFileWriter) UpdateCloudFileTx(_ context.Context, _ pgx.Tx, in contracts.CloudFileUpdate) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.files[in.ID]
	if !ok {
		return contracts.ErrCloudFileNotFound
	}
	if in.RelPath != nil {
		r.RelPath = *in.RelPath
	}
	if in.SizeBytes != nil {
		r.SizeBytes = *in.SizeBytes
	}
	if in.MimeType != nil {
		r.MimeType = *in.MimeType
	}
	if in.SHA256 != nil {
		r.SHA256 = *in.SHA256
	}
	if in.ExternalRev != nil {
		r.ExternalRev = *in.ExternalRev
	}
	if in.SyncState != "" {
		r.SyncState = in.SyncState
	}
	if len(in.ReplicaState) > 0 {
		r.ReplicaState = decodeJSONMap(in.ReplicaState)
	}
	r.UpdatedAt = in.Timestamp
	return nil
}

func (m *memCloudFileWriter) SoftDeleteFileTx(_ context.Context, _ pgx.Tx, fileID string, deletedAt time.Time) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.deleted[fileID] = deletedAt
	return nil
}

func (m *memCloudFileWriter) MarkConflictedTx(_ context.Context, _ pgx.Tx, fileID, syncState string, replicaState []byte) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	r, ok := m.files[fileID]
	if !ok {
		return contracts.ErrCloudFileNotFound
	}
	r.SyncState = syncState
	r.ReplicaState = decodeJSONMap(replicaState)
	return nil
}

func (m *memCloudFileWriter) AppendCloudFileVersionTx(_ context.Context, _ pgx.Tx, fileID, _, _ string, _ int64, _ string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.versions[fileID]++
	return nil
}

func (m *memCloudFileWriter) SumStoreBytesTx(_ context.Context, _ pgx.Tx, storeID string) (int64, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	var sum int64
	for id, r := range m.files {
		if _, del := m.deleted[id]; del {
			continue
		}
		if r.StorageID == storeID {
			sum += r.SizeBytes
		}
	}
	return sum, nil
}

func (m *memCloudFileWriter) ListConflictedFiles(_ context.Context, spaceID, syncState string) ([]contracts.CloudFileRow, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]contracts.CloudFileRow, 0)
	for id, r := range m.files {
		if _, del := m.deleted[id]; del {
			continue
		}
		if r.SpaceID == spaceID && r.SyncState == syncState {
			out = append(out, m.cloneRow(r))
		}
	}
	return out, nil
}

func (m *memCloudFileWriter) ListCloudEntries(_ context.Context, prefix string, limit int) ([]contracts.CloudStorageEntry, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]contracts.CloudStorageEntry, 0)
	for id, r := range m.files {
		if _, del := m.deleted[id]; del {
			continue
		}
		if prefix == "" || strings.HasPrefix(r.RelPath, prefix) {
			out = append(out, contracts.CloudStorageEntry{
				ExternalID:  r.ExternalID,
				ExternalRev: r.ExternalRev,
				RelPath:     r.RelPath,
				SizeBytes:   r.SizeBytes,
				SHA256:      r.SHA256,
				MimeType:    r.MimeType,
				ModifiedAt:  r.UpdatedAt,
			})
			if limit > 0 && len(out) >= limit {
				break
			}
		}
	}
	return out, nil
}

func (m *memCloudFileWriter) StatCloudEntry(_ context.Context, externalID string) (*contracts.CloudStorageEntry, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for id, r := range m.files {
		if _, del := m.deleted[id]; del {
			continue
		}
		if r.ExternalID == externalID {
			return &contracts.CloudStorageEntry{
				ExternalID:  r.ExternalID,
				ExternalRev: r.ExternalRev,
				RelPath:     r.RelPath,
				SizeBytes:   r.SizeBytes,
				SHA256:      r.SHA256,
				MimeType:    r.MimeType,
				ModifiedAt:  r.UpdatedAt,
			}, nil
		}
	}
	return nil, contracts.ErrCloudFileNotFound
}

// failingAdapter is a test ProviderAdapter that returns configured errors on ListDelta & TestConnection.
type failingAdapter struct {
	provider  string
	listErr   error
	testRes   *ConnectionTestResult
	testErr   error
	hasTester bool
	readData  []byte
	readErr   error
}

func (f *failingAdapter) Provider() string { return f.provider }
func (f *failingAdapter) ListDelta(context.Context, string, map[string]any) (DeltaPage, error) {
	return DeltaPage{}, f.listErr
}
func (f *failingAdapter) Stat(context.Context, string, string) (RemoteItem, error) {
	return RemoteItem{}, ErrNotFound
}
func (f *failingAdapter) RangeRead(context.Context, string, string, int64, int64) ([]byte, error) {
	return f.readData, f.readErr
}
func (f *failingAdapter) ResumableWrite(context.Context, string, ResumableWriteRequest) (ResumableWriteResult, error) {
	return ResumableWriteResult{}, ErrInvalidInput
}
func (f *failingAdapter) ExportNative(context.Context, string, string, string) (ExportResult, error) {
	return ExportResult{}, ErrUnsupportedExport
}

type failingTesterAdapter struct {
	*failingAdapter
}

func (f *failingTesterAdapter) TestConnection(context.Context, string) (*ConnectionTestResult, error) {
	return f.testRes, f.testErr
}

func TestSpaceInUseGuardAndModuleLifecycle_PG17(t *testing.T) {
	// EmbeddedMigrations check
	migs := EmbeddedMigrations()
	found := false
	for _, f := range migs {
		if f == "0001_mod_cloud_assets.sql" {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("expected 0001_mod_cloud_assets.sql in EmbeddedMigrations, got %v", migs)
	}

	// Nil Module defensive paths
	var nilMod *Module
	nilMod.SetMigrationPool(nil)
	if nilMod.Service() != nil {
		t.Fatalf("expected nil Service() on nil Module")
	}
	if err := nilMod.Init(context.Background(), nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("nil Module Init expected ErrInvalidInput, got %v", err)
	}
	if err := nilMod.Start(context.Background()); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("nil Module Start expected ErrInvalidInput, got %v", err)
	}
	if err := nilMod.Stop(context.Background()); err != nil {
		t.Fatalf("nil Module Stop expected nil, got %v", err)
	}
	if h := nilMod.Health(context.Background()); h.Healthy || h.State != "unhealthy" {
		t.Fatalf("nil Module Health unexpected: %+v", h)
	}
	if list, err := nilMod.List(context.Background(), ""); err != nil || len(list) != 0 {
		t.Fatalf("nil Module List unexpected: %v %v", list, err)
	}
	if _, err := nilMod.Stat(context.Background(), "x"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("nil Module Stat expected ErrNotFound, got %v", err)
	}

	// Nil Service / empty spaceID on HasSpaceAssetStores
	if inUse, err := (*Service)(nil).HasSpaceAssetStores(context.Background(), uuid.NewString()); err != nil || inUse {
		t.Fatalf("nil service HasSpaceAssetStores: inUse=%v err=%v", inUse, err)
	}
	if inUse, err := NewService(ServiceConfig{}).HasSpaceAssetStores(context.Background(), ""); err != nil || inUse {
		t.Fatalf("nil pool HasSpaceAssetStores: inUse=%v err=%v", inUse, err)
	}

	fx := openCloudTestPG(t)
	ctx := context.Background()

	mod := NewModule(ServiceConfig{Pool: fx.pool, Vault: fx.vault})
	if mod.Service() == nil {
		t.Fatalf("expected non-nil Service()")
	}
	if err := mod.Init(ctx, map[string]any{"skip_migrate": true}); err != nil {
		t.Fatalf("Init skip_migrate: %v", err)
	}
	if err := mod.Init(ctx, map[string]any{"direct_pool": fx.pool}); err != nil {
		t.Fatalf("Init direct_pool: %v", err)
	}
	mod.SetMigrationPool(fx.pool)
	if err := mod.Init(ctx, nil); err != nil {
		t.Fatalf("Init with migrationPool: %v", err)
	}
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	if h := mod.Health(ctx); !h.Healthy || h.State != "ready" {
		t.Fatalf("Health ready: %+v", h)
	}
	canceledCtx, cancel := context.WithCancel(ctx)
	cancel()
	if h := mod.Health(canceledCtx); h.Healthy || h.State != "unhealthy" {
		t.Fatalf("Health canceled ctx: %+v", h)
	}
	if err := mod.Stop(ctx); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	if h := mod.Health(ctx); !h.Healthy || h.State != "stopped" {
		t.Fatalf("Health stopped: %+v", h)
	}

	// Test SpaceInUseGuard & SpaceDeleteHook with PostgresStore!
	svc := mod.Service()
	pgStore := storage.NewPostgresStore(fx.pool)
	unregGuard := pgStore.RegisterSpaceInUseGuard("cloud-assets", svc.HasSpaceAssetStores)
	defer unregGuard()
	if guards := pgStore.RegisteredSpaceInUseGuards(); len(guards) != 1 || guards[0] != "cloud-assets" {
		t.Fatalf("expected cloud-assets SpaceInUseGuard registered, got %v", guards)
	}
	unregDelHook := pgStore.RegisterSpaceDeleteHook("cloud-assets", func(hCtx context.Context, spaceID, _ string) error {
		used, err := svc.HasSpaceAssetStores(hCtx, spaceID)
		if err != nil {
			return err
		}
		if used {
			return storage.ErrConflict
		}
		return nil
	})
	defer unregDelHook()

	// Invalid UUID surfaces PG error from HasSpaceAssetStores
	if _, err := svc.HasSpaceAssetStores(ctx, "not-a-uuid"); err == nil {
		t.Fatalf("expected error from HasSpaceAssetStores for invalid UUID")
	}

	// Seed a dedicated disposable space
	dispSlug := "disp-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:8]
	dispSpace, err := pgStore.CreateSpace(ctx, storage.CreateSpaceInput{
		OrgID:   fx.orgID,
		OwnerID: fx.userID,
		Kind:    "team",
		Slug:    dispSlug,
		Name:    "Disposable Space",
	})
	if err != nil {
		t.Fatalf("CreateSpace: %v", err)
	}

	// Initially false
	inUse, err := svc.HasSpaceAssetStores(ctx, dispSpace.ID)
	if err != nil || inUse {
		t.Fatalf("expected HasSpaceAssetStores=false before bind, got %v err=%v", inUse, err)
	}

	// Bind a store -> HasSpaceAssetStores=true -> SpaceDeleteHook vetoes DeleteSpace!
	st, err := svc.BindStore(ctx, BindStoreInput{
		SpaceID:  dispSpace.ID,
		Name:     "Guard Store",
		Provider: ProviderWebDAV,
		RootRef:  "https://nas.local/dav",
	})
	if err != nil {
		t.Fatalf("BindStore: %v", err)
	}
	inUse, err = svc.HasSpaceAssetStores(ctx, dispSpace.ID)
	if err != nil || !inUse {
		t.Fatalf("expected HasSpaceAssetStores=true after bind, got %v err=%v", inUse, err)
	}
	if err := pgStore.DeleteSpace(ctx, dispSpace.ID, fx.orgID); !errors.Is(err, storage.ErrConflict) {
		t.Fatalf("DeleteSpace while asset store bound expected storage.ErrConflict, got %v", err)
	}

	// Unmount store -> HasSpaceAssetStores=false -> DeleteSpace succeeds!
	if err := svc.DeleteStore(ctx, st.ID); err != nil {
		t.Fatalf("DeleteStore: %v", err)
	}
	if err := svc.DeleteStore(ctx, st.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("second DeleteStore expected ErrNotFound, got %v", err)
	}
	if err := svc.DeleteStore(ctx, "not-a-uuid"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("invalid DeleteStore expected ErrInvalidInput, got %v", err)
	}
	inUse, err = svc.HasSpaceAssetStores(ctx, dispSpace.ID)
	if err != nil || inUse {
		t.Fatalf("expected HasSpaceAssetStores=false after DeleteStore, got %v err=%v", inUse, err)
	}
	if err := pgStore.DeleteSpace(ctx, dispSpace.ID, fx.orgID); err != nil {
		t.Fatalf("DeleteSpace after unmount failed: %v", err)
	}
}

func TestServiceBindingValidationAdaptersTestConnFetchAndSyncFailures_PG17(t *testing.T) {
	fx := openCloudTestPG(t)
	ctx := context.Background()

	// Spin up a real local WebDAV httptest server to exercise Vault decryption -> ResolveAdapter -> TestConnection -> FetchAsset -> SyncStore!
	davFiles := map[string][]byte{
		"/docs/hello.txt": []byte("hello cloudassets"),
	}
	davSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer dav-secret-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		switch r.Method {
		case "PROPFIND":
			w.Header().Set("Content-Type", "application/xml; charset=utf-8")
			w.WriteHeader(http.StatusMultiStatus)
			if r.URL.Path == "/" || r.URL.Path == "" {
				_, _ = w.Write([]byte(`<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response><d:href>/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
  <d:response><d:href>/docs/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
  <d:response><d:href>/docs/hello.txt</d:href><d:propstat><d:prop><d:getcontentlength>17</d:getcontentlength><d:getetag>"etag-1"</d:getetag><d:getcontenttype>text/plain</d:getcontenttype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
</d:multistatus>`))
			} else {
				_, _ = w.Write([]byte(`<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response><d:href>/docs/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
</d:multistatus>`))
			}
		case http.MethodGet:
			data, ok := davFiles[r.URL.Path]
			if !ok {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("ETag", `"etag-1"`)
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(data)
		default:
			w.WriteHeader(http.StatusMethodNotAllowed)
		}
	}))
	defer davSrv.Close()

	writer := newMemCloudFileWriter()
	var syncedMu sync.Mutex
	var syncedEvents []FileSyncedEvent

	svc := NewService(ServiceConfig{
		Pool:  fx.pool,
		Vault: fx.vault,
		AdapterOptions: AdapterFactoryOptions{
			AllowLoopback:   true,
			AllowPrivateLAN: true,
		},
	})

	// Test vfsWriter == nil errors BEFORE setting writer
	if err := svc.MarkLocalModified(ctx, uuid.NewString(), "abc", 10); err == nil {
		t.Fatalf("expected error when vfsWriter is nil on MarkLocalModified")
	}
	if _, err := svc.ListConflicts(ctx, fx.spaceID); err == nil {
		t.Fatalf("expected error when vfsWriter is nil on ListConflicts")
	}
	if _, err := svc.ResolveConflict(ctx, uuid.NewString(), ResolveKeepLocal); err == nil {
		t.Fatalf("expected error when vfsWriter is nil on ResolveConflict")
	}
	if _, err := svc.ListStorageEntries(ctx, ""); err == nil {
		t.Fatalf("expected error when vfsWriter is nil on ListStorageEntries")
	}
	if _, err := svc.StatStorageEntry(ctx, "x"); err == nil {
		t.Fatalf("expected error when vfsWriter is nil on StatStorageEntry")
	}

	// Nil receiver setter/getter safety
	(*Service)(nil).SetVFSFileWriter(writer)
	(*Service)(nil).SetOnFileSynced(nil)
	(*Service)(nil).RegisterAdapter("s3", nil)
	if _, ok := (*Service)(nil).AdapterFor("", "s3"); ok {
		t.Fatalf("nil service AdapterFor should return false")
	}
	if _, err := (*Service)(nil).FetchAsset(ctx, "a", "b"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("nil service FetchAsset expected ErrNotFound, got %v", err)
	}

	svc.SetVFSFileWriter(writer)
	svc.SetOnFileSynced(func(_ context.Context, evt FileSyncedEvent) {
		syncedMu.Lock()
		syncedEvents = append(syncedEvents, evt)
		syncedMu.Unlock()
	})

	// BindStore validation edge cases
	if _, err := svc.BindStore(ctx, BindStoreInput{Provider: ProviderS3, Name: "NoSpace", RootRef: "s3://b"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("missing space expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.BindStore(ctx, BindStoreInput{SpaceID: "bad-uuid", Provider: ProviderS3, Name: "x", RootRef: "s3://b"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("bad space_id expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.BindStore(ctx, BindStoreInput{SpaceID: uuid.NewString(), Provider: ProviderS3, Name: "x", RootRef: "s3://b"}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unknown space expected ErrNotFound, got %v", err)
	}
	if _, err := svc.BindStore(ctx, BindStoreInput{SpaceID: fx.spaceID, Provider: "dropbox", Name: "x", RootRef: "r"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("unsupported provider expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.BindStore(ctx, BindStoreInput{SpaceID: fx.spaceID, Provider: ProviderS3, RootRef: "s3://b"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("empty name+slug expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.BindStore(ctx, BindStoreInput{SpaceID: fx.spaceID, Provider: ProviderS3, Name: "ok", Slug: "INVALID SLUG!", RootRef: "s3://b"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("invalid slug expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.BindStore(ctx, BindStoreInput{SpaceID: fx.spaceID, Provider: ProviderS3, Name: "ok", Role: "bad", RootRef: "s3://b"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("invalid role expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.BindStore(ctx, BindStoreInput{SpaceID: fx.spaceID, Provider: ProviderS3, Name: "ok", RootRef: ""}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("empty root_ref expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.BindStore(ctx, BindStoreInput{SpaceID: fx.spaceID, Provider: ProviderS3, Name: "ok", RootRef: "s3://b", AuthMode: "bogus"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("invalid auth_mode expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.BindStore(ctx, BindStoreInput{SpaceID: fx.spaceID, Provider: ProviderS3, Name: "ok", RootRef: "s3://b", AuthMode: AuthModeAccessKey}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("missing creds for access_key expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.BindStore(ctx, BindStoreInput{SpaceID: fx.spaceID, Provider: ProviderS3, Name: "ok", RootRef: "s3://b", SyncMode: "bogus"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("invalid sync_mode expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.BindStore(ctx, BindStoreInput{SpaceID: fx.spaceID, Provider: ProviderS3, Name: "ok", RootRef: "s3://b", CreatedBy: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("invalid created_by expected ErrInvalidInput, got %v", err)
	}

	// Nil Vault rejecting credentials & webhook secret
	noVaultSvc := NewService(ServiceConfig{Pool: fx.pool})
	if _, err := noVaultSvc.BindStore(ctx, BindStoreInput{SpaceSlug: fx.spaceSlug, Provider: ProviderS3, Name: "nv", RootRef: "s3://b", Credentials: `{"a":"b"}`}); !errors.Is(err, ErrVaultRequired) {
		t.Fatalf("nil vault credentials expected ErrVaultRequired, got %v", err)
	}
	if _, err := noVaultSvc.BindStore(ctx, BindStoreInput{SpaceSlug: fx.spaceSlug, Provider: ProviderS3, Name: "nv2", RootRef: "s3://b", WebhookSecret: "sec"}); !errors.Is(err, ErrVaultRequired) {
		t.Fatalf("nil vault webhook expected ErrVaultRequired, got %v", err)
	}

	// Bind real WebDAV store resolved by SpaceSlug alone + Name derived from Slug + custom MirrorPolicy
	davCreds, _ := json.Marshal(map[string]any{
		"endpoint":     davSrv.URL,
		"bearer_token": "dav-secret-token",
	})
	davStore, err := svc.BindStore(ctx, BindStoreInput{
		SpaceSlug:   fx.spaceSlug,
		Slug:        "live-dav",
		Provider:    ProviderWebDAV,
		RootRef:     davSrv.URL,
		Credentials: string(davCreds),
		MirrorPolicy: &MirrorPolicy{
			Exclude: []string{"*.tmp"},
		},
	})
	if err != nil {
		t.Fatalf("BindStore live-dav: %v", err)
	}
	if davStore.Name != "live-dav" || davStore.AuthMode != AuthModeAccessKey {
		t.Fatalf("unexpected davStore defaults: %+v", davStore)
	}

	// TestConnection via real Vault decryption -> WebDAVAdapter -> httptest.Server!
	connRes, err := svc.TestConnection(ctx, davStore.ID)
	if err != nil || connRes == nil || !connRes.OK || connRes.StoreID != davStore.ID {
		t.Fatalf("TestConnection live-dav failed: res=%+v err=%v", connRes, err)
	}
	// ResolveAdapter + FetchAsset via real Vault decryption -> WebDAVAdapter!
	resolvedAdapter, err := svc.ResolveAdapter(ctx, davStore.ID)
	if err != nil || resolvedAdapter.Provider() != ProviderWebDAV {
		t.Fatalf("ResolveAdapter live-dav failed: adapter=%v err=%v", resolvedAdapter, err)
	}
	fetched, err := svc.FetchAsset(ctx, davStore.ID, "/docs/hello.txt")
	if err != nil || string(fetched) != "hello cloudassets" {
		t.Fatalf("FetchAsset live-dav failed: got=%q err=%v", string(fetched), err)
	}
	if _, err := svc.FetchAsset(ctx, "", "x"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("FetchAsset empty storageID expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.FetchAsset(ctx, uuid.NewString(), "x"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("FetchAsset unknown store expected ErrNotFound, got %v", err)
	}

	// SyncStore pulling live from WebDAV httptest server!
	liveRun, err := svc.SyncStore(ctx, davStore.ID, "")
	if err != nil || liveRun.Status != SyncRunSucceeded || liveRun.Stats.Added != 1 || liveRun.Stats.Skipped != 1 {
		t.Fatalf("SyncStore live-dav unexpected: run=%+v err=%v", liveRun, err)
	}
	syncedMu.Lock()
	if len(syncedEvents) != 1 || syncedEvents[0].Action != "added" || syncedEvents[0].RelPath != "hello.txt" {
		t.Fatalf("expected OnFileSynced added event, got %+v", syncedEvents)
	}
	syncedMu.Unlock()

	// Test nil vault on ResolveAdapter / TestConnection for encrypted store
	if _, err := noVaultSvc.ResolveAdapter(ctx, davStore.ID); !errors.Is(err, ErrVaultRequired) {
		t.Fatalf("noVaultSvc.ResolveAdapter expected ErrVaultRequired, got %v", err)
	}
	failRes, err := noVaultSvc.TestConnection(ctx, davStore.ID)
	if !errors.Is(err, ErrVaultRequired) || failRes == nil || failRes.OK {
		t.Fatalf("noVaultSvc.TestConnection expected ErrVaultRequired + OK=false, got res=%+v err=%v", failRes, err)
	}

	// Register per-store failing ConnectionTester (returning nil res + error) and test TestConnection
	ft := &failingTesterAdapter{failingAdapter: &failingAdapter{
		provider: ProviderWebDAV,
		listErr:  errors.New("remote down"),
		testRes:  nil,
		testErr:  ErrAuthFailed,
	}}
	svc.RegisterAdapter(davStore.ID, ft)
	connRes, err = svc.TestConnection(ctx, davStore.ID)
	if !errors.Is(err, ErrAuthFailed) || connRes == nil || connRes.OK || connRes.Message == "" {
		t.Fatalf("TestConnection failing ConnectionTester: res=%+v err=%v", connRes, err)
	}

	// Record failed sync run when adapter.ListDelta fails!
	failedRun, err := svc.SyncStore(ctx, davStore.ID, TriggerPoll)
	if err == nil || failedRun.Status != SyncRunFailed || !strings.Contains(failedRun.Error, "remote down") {
		t.Fatalf("expected failed sync run on ListDelta error, got run=%+v err=%v", failedRun, err)
	}
	reloadedStore, err := svc.GetStore(ctx, davStore.ID)
	if err != nil || reloadedStore.Status != StatusError || !strings.Contains(reloadedStore.LastError, "remote down") {
		t.Fatalf("expected store status=error after failed sync, got %+v err=%v", reloadedStore, err)
	}

	// Fallback TestConnection for non-ConnectionTester (MemoryProviderAdapter & failing non-tester)
	nonTester := &failingAdapter{provider: ProviderS3, listErr: errors.New("list failed")}
	svc.RegisterAdapter("", nonTester) // empty key falls back to adapter.Provider()
	s3Store, err := svc.BindStore(ctx, BindStoreInput{
		SpaceID:  fx.spaceID,
		Name:     "Fallback Store",
		Provider: ProviderS3,
		RootRef:  "s3://fallback-bucket",
	})
	if err != nil {
		t.Fatalf("BindStore s3Store: %v", err)
	}
	resFail, err := svc.TestConnection(ctx, s3Store.ID)
	if err == nil || resFail == nil || resFail.OK {
		t.Fatalf("non-ConnectionTester fail expected OK=false, got %+v err=%v", resFail, err)
	}
	svc.RegisterAdapter(s3Store.ID, NewMemoryProviderAdapter(ProviderS3))
	resOK, err := svc.TestConnection(ctx, s3Store.ID)
	if err != nil || resOK == nil || !resOK.OK {
		t.Fatalf("non-ConnectionTester MemoryProviderAdapter expected OK=true, got %+v err=%v", resOK, err)
	}

	// Test finalizeFailedSyncRun (tx error on empty ExternalID & invalid trigger & bad RelPath)
	if _, err := svc.SyncDeltaWithOptions(ctx, SyncDeltaInput{StoreID: s3Store.ID, Trigger: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("invalid trigger expected ErrInvalidInput, got %v", err)
	}
	failTxRun, err := svc.SyncDelta(ctx, s3Store.ID, []RemoteItem{{ExternalID: "", RelPath: "a.txt"}})
	if !errors.Is(err, ErrInvalidInput) || failTxRun.Status != SyncRunFailed {
		t.Fatalf("expected finalizeFailedSyncRun with ErrInvalidInput, got run=%+v err=%v", failTxRun, err)
	}
	failPathRun, err := svc.SyncDelta(ctx, s3Store.ID, []RemoteItem{{ExternalID: "e1", RelPath: "../escape.txt"}})
	if !errors.Is(err, ErrInvalidInput) || failPathRun.Status != SyncRunFailed {
		t.Fatalf("expected finalizeFailedSyncRun on unsafe rel_path, got run=%+v err=%v", failPathRun, err)
	}

	// Test IsDir skipped, Deleted not-found unchanged, path collision, rename collision, same-second double conflict, and resolving via conflict COPY ID!
	fixedNow := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	// Seed a pre-existing local file at "shared/doc.md" (no external_id) and another at "shared/other.md"
	localDocID := uuid.NewString()
	writer.seedFile(contracts.CloudFileRow{
		ID:        localDocID,
		SpaceID:   fx.spaceID,
		RelPath:   "shared/doc.md",
		SizeBytes: 50,
		SHA256:    "local-only-sha",
		SyncState: SyncStateSynced,
		UpdatedAt: fixedNow,
	})
	runEdge, err := svc.SyncDeltaWithOptions(ctx, SyncDeltaInput{
		StoreID: s3Store.ID,
		Now:     &fixedNow,
		RemoteItems: []RemoteItem{
			{ExternalID: "dir-1", RelPath: "shared", IsDir: true},
			{ExternalID: "missing-del", Deleted: true},
			// Brand-new remote file colliding with existing local file "shared/doc.md" -> conflict copy #1!
			{ExternalID: "rem-collide-1", ExternalRev: "r1", RelPath: "shared/doc.md", SizeBytes: 60, SHA256: "rem-sha-1"},
			// Another brand-new remote file colliding at the EXACT SAME timestamp -> exercises nextAvailableConflictPath attempt=2!
			{ExternalID: "rem-collide-2", ExternalRev: "r2", RelPath: "shared/doc.md", SizeBytes: 70, SHA256: "rem-sha-2"},
			// Clean file to test remote rename collision next
			{ExternalID: "rem-clean", ExternalRev: "r1", RelPath: "shared/clean.md", SizeBytes: 30, SHA256: "clean-sha-1"},
		},
	})
	if err != nil {
		t.Fatalf("SyncDelta edge batch failed: %v", err)
	}
	if runEdge.Stats.Skipped != 1 || runEdge.Stats.Unchanged != 1 || runEdge.Stats.Conflicts != 2 || runEdge.Stats.Added != 1 {
		t.Fatalf("unexpected edge stats: %+v", runEdge.Stats)
	}

	// Now remotely rename "rem-clean" into occupied path "shared/doc.md" -> exercises rename collision path!
	runRename, err := svc.SyncDeltaWithOptions(ctx, SyncDeltaInput{
		StoreID: s3Store.ID,
		Now:     &fixedNow,
		RemoteItems: []RemoteItem{
			{ExternalID: "rem-clean", ExternalRev: "r2", RelPath: "shared/doc.md", SizeBytes: 35, SHA256: "clean-sha-2"},
		},
	})
	if err != nil || runRename.Stats.Conflicts != 1 {
		t.Fatalf("expected rename collision conflict=1, got run=%+v err=%v", runRename, err)
	}

	// ListConflicts & resolve by passing the CONFLICT COPY's ID (covers conflict_of_file_id branch!)
	conflicts, err := svc.ListConflicts(ctx, fx.spaceID)
	if err != nil || len(conflicts) < 2 {
		t.Fatalf("expected conflicts, got %+v err=%v", conflicts, err)
	}
	var copyID string
	for _, c := range conflicts {
		if c.ConflictOfFileID == localDocID {
			copyID = c.ID
			break
		}
	}
	if copyID == "" {
		t.Fatalf("expected conflict copy referencing %s in %+v", localDocID, conflicts)
	}
	resolvedViaCopy, err := svc.ResolveConflict(ctx, copyID, ResolveKeepRemote)
	if err != nil || resolvedViaCopy.ID != localDocID || resolvedViaCopy.SyncState != SyncStateSynced {
		t.Fatalf("ResolveConflict via copyID failed: %+v err=%v", resolvedViaCopy, err)
	}

	// Resolving an already-synced file must return ErrConflict; invalid resolution -> ErrInvalidInput; unknown -> ErrNotFound
	if _, err := svc.ResolveConflict(ctx, localDocID, ResolveKeepLocal); !errors.Is(err, ErrConflict) {
		t.Fatalf("ResolveConflict non-conflicted expected ErrConflict, got %v", err)
	}
	if _, err := svc.ResolveConflict(ctx, localDocID, "invalid"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ResolveConflict invalid resolution expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.ResolveConflict(ctx, uuid.NewString(), ResolveKeepLocal); !errors.Is(err, ErrNotFound) {
		t.Fatalf("ResolveConflict unknown file expected ErrNotFound, got %v", err)
	}

	// StatStorageEntry validation & not-found
	if _, err := svc.StatStorageEntry(ctx, ""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("StatStorageEntry empty expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.StatStorageEntry(ctx, "no-such-ext-id"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("StatStorageEntry missing expected ErrNotFound, got %v", err)
	}
	// MarkLocalModified not-found & invalid UUID
	if err := svc.MarkLocalModified(ctx, "bad", "sha", 1); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("MarkLocalModified bad UUID: %v", err)
	}
	if err := svc.MarkLocalModified(ctx, uuid.NewString(), "sha", 1); !errors.Is(err, ErrNotFound) {
		t.Fatalf("MarkLocalModified missing file: %v", err)
	}
	// ListSyncRuns invalid & limit clamping
	if _, err := svc.ListSyncRuns(ctx, "bad", 10); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ListSyncRuns bad storeID: %v", err)
	}
	if runs, err := svc.ListSyncRuns(ctx, s3Store.ID, 0); err != nil || len(runs) == 0 {
		t.Fatalf("ListSyncRuns default limit failed: %v %v", len(runs), err)
	}
}

func TestCloudAssetsProviderTypesAndHelpersUnit(t *testing.T) {
	ctx := context.Background()

	// MemoryProviderAdapter edge cases
	mem := NewMemoryProviderAdapter("")
	if mem.Provider() != ProviderGDrive {
		t.Fatalf("expected default provider gdrive, got %q", mem.Provider())
	}
	if mem.DeleteFile("missing-root", "x") {
		t.Fatalf("DeleteFile missing root should be false")
	}
	mem.PutFile("r1", "f1", "a.txt", "", "", []byte("abcdef"))
	if mem.DeleteFile("r1", "missing-id") {
		t.Fatalf("DeleteFile missing id should be false")
	}
	if !mem.DeleteFile("r1", "f1") {
		t.Fatalf("DeleteFile existing should be true")
	}
	if _, err := mem.Stat(ctx, "r1", "f1"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Stat deleted expected ErrNotFound, got %v", err)
	}
	if _, err := mem.Stat(ctx, "no-root", "f1"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("Stat missing root expected ErrNotFound, got %v", err)
	}
	if _, err := mem.RangeRead(ctx, "r1", "f1", -1, 5); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("RangeRead negative offset expected ErrInvalidInput, got %v", err)
	}
	if _, err := mem.RangeRead(ctx, "no-root", "f1", 0, 5); !errors.Is(err, ErrNotFound) {
		t.Fatalf("RangeRead missing root expected ErrNotFound, got %v", err)
	}
	if _, err := mem.RangeRead(ctx, "r1", "f1", 0, 5); !errors.Is(err, ErrNotFound) {
		t.Fatalf("RangeRead deleted expected ErrNotFound, got %v", err)
	}
	mem.PutNativeFile("r1", "doc1", "d.gdoc", "v1", "application/vnd.google-apps.document", "gdoc", []byte("body"))
	if got, err := mem.RangeRead(ctx, "r1", "doc1", 100, 5); err != nil || len(got) != 0 {
		t.Fatalf("RangeRead past EOF expected empty slice, got %q err=%v", string(got), err)
	}
	for _, fmtName := range []string{"docx", "xlsx", "pptx"} {
		exp, err := mem.ExportNative(ctx, "r1", "doc1", fmtName)
		if err != nil || exp.TargetFormat != fmtName || exp.MimeType == "" {
			t.Fatalf("ExportNative(%s) failed: %+v err=%v", fmtName, exp, err)
		}
	}
	if _, err := mem.ExportNative(ctx, "no-root", "doc1", "pdf"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("ExportNative missing root expected ErrNotFound, got %v", err)
	}
	if _, err := mem.ExportNative(ctx, "r1", "f1", "pdf"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("ExportNative deleted expected ErrNotFound, got %v", err)
	}
	if _, err := mem.ResumableWrite(ctx, "r1", ResumableWriteRequest{RelPath: ""}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ResumableWrite empty rel_path: %v", err)
	}
	if _, err := mem.ResumableWrite(ctx, "r1", ResumableWriteRequest{RelPath: "a", ChunkOffset: -1}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("ResumableWrite negative offset: %v", err)
	}
	resSingle, err := mem.ResumableWrite(ctx, "r1", ResumableWriteRequest{
		RelPath: "x.bin", ExternalID: "custom-ext", Data: []byte("ok"), Final: true,
	})
	if err != nil || !resSingle.Completed || resSingle.ExternalID != "custom-ext" {
		t.Fatalf("ResumableWrite single chunk failed: %+v err=%v", resSingle, err)
	}

	// extractInt64 all branches
	if extractInt64(5) != 5 || extractInt64(int64(6)) != 6 || extractInt64(float64(7)) != 7 || extractInt64(" 8 ") != 8 || extractInt64(true) != 0 {
		t.Fatalf("extractInt64 mismatch")
	}

	// Types & helpers unit coverage
	now := time.Date(2026, 12, 20, 1, 2, 3, 0, time.UTC)
	if p := FormatConflictPath(".gitignore", now); p != ".gitignore (conflict 2026-12-20 010203)" {
		t.Fatalf("FormatConflictPath dotfile got %q", p)
	}
	if p := formatConflictPathWithAttempt(".env", now, 2); p != ".env (conflict 2026-12-20 010203 -2)" {
		t.Fatalf("formatConflictPathWithAttempt dotfile got %q", p)
	}
	if p := formatConflictPathWithAttempt("docs/a.md", now, 3); p != "docs/a (conflict 2026-12-20 010203 -3).md" {
		t.Fatalf("formatConflictPathWithAttempt attempt 3 got %q", p)
	}
	for _, badPath := range []string{"", "a\\b", "a\x00b", ".", "..", "../secret"} {
		if _, err := normalizeRelPath(badPath); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("normalizeRelPath(%q) expected ErrInvalidInput, got %v", badPath, err)
		}
	}
	if s := slugifyStoreName("!!!"); s != "asset-store" {
		t.Fatalf("slugifyStoreName symbols expected asset-store, got %q", s)
	}
	if s := slugifyStoreName(strings.Repeat("a", 80)); len(s) != 48 {
		t.Fatalf("slugifyStoreName long expected len 48, got %d", len(s))
	}
	if nullableString("  ") != nil || nullableString("abc") != "abc" {
		t.Fatalf("nullableString unexpected")
	}
	if stringFromMap(nil, "k") != "" || stringFromMap(map[string]any{"k": nil}, "k") != "" {
		t.Fatalf("stringFromMap unexpected")
	}
	if m := decodeJSONMap([]byte("invalid")); len(m) != 0 {
		t.Fatalf("decodeJSONMap invalid unexpected: %+v", m)
	}
	t0 := time.Now().UTC()
	if !isFileLocallyModified(contracts.CloudFileRow{SyncState: SyncStateUploading}) {
		t.Fatalf("expected uploading file to be locally modified")
	}
	if !isFileLocallyModified(contracts.CloudFileRow{SHA256: "new", ReplicaState: map[string]any{"synced_sha256": "old"}}) {
		t.Fatalf("expected sha mismatch to be locally modified")
	}
	if !isFileLocallyModified(contracts.CloudFileRow{LastVerifiedAt: &t0, UpdatedAt: t0.Add(time.Second)}) {
		t.Fatalf("expected updated_at > last_verified_at to be locally modified")
	}
	// mapPGError branches
	if err := mapPGError(&pgconn.PgError{Code: "23505", Message: "dup"}, "op"); !errors.Is(err, ErrConflict) {
		t.Fatalf("23505: %v", err)
	}
	if err := mapPGError(&pgconn.PgError{Code: "23503", Message: "fk"}, "op"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("23503: %v", err)
	}
	if err := mapPGError(&pgconn.PgError{Code: "22P02", Message: "uuid"}, "op"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("22P02: %v", err)
	}
	if err := mapPGError(errors.New("other"), "op"); !strings.Contains(err.Error(), "cloudassets: op:") {
		t.Fatalf("other err: %v", err)
	}
	// scanConflictRecord unit check
	fakeRow := fakeConflictScanner{
		vals: []any{
			"id-1", "sp-1", "st-1", "slug-1", "a.md", "ext-1", "rev-1",
			int64(42), "sha-1", SyncStateConflict, CacheStateNone,
			[]byte(`{"remote_rev":"r9","conflict_of_file_id":"p-1"}`), now,
		},
	}
	rec, err := scanConflictRecord(fakeRow)
	if err != nil || rec.ID != "id-1" || rec.RemoteRev != "r9" || rec.ConflictOfFileID != "p-1" {
		t.Fatalf("scanConflictRecord failed: %+v err=%v", rec, err)
	}
}

type fakeConflictScanner struct {
	vals []any
}

func (f fakeConflictScanner) Scan(dest ...any) error {
	for i := range dest {
		switch d := dest[i].(type) {
		case *string:
			*d = f.vals[i].(string)
		case *int64:
			*d = f.vals[i].(int64)
		case *[]byte:
			*d = f.vals[i].([]byte)
		case *time.Time:
			*d = f.vals[i].(time.Time)
		}
	}
	return nil
}

func TestAdaptersFactorySSRFAndErrorPaths(t *testing.T) {
	ctx := context.Background()

	// 1. NewAdapterFromCredentials across all 4 built-in providers + errors
	if _, err := NewAdapterFromCredentials(ProviderS3, "s3://b", []byte("{bad"), AdapterFactoryOptions{}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("invalid JSON expected ErrInvalidInput, got %v", err)
	}
	if _, err := NewAdapterFromCredentials("onedrive", "root", []byte(`{}`), AdapterFactoryOptions{}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("unsupported provider expected ErrInvalidInput, got %v", err)
	}

	s3Adp, err := NewAdapterFromCredentials(ProviderS3, "s3://mybucket/sub", []byte(`{
		"endpoint":"http://127.0.0.1:9000",
		"region":"us-east-1",
		"access_key":"ak",
		"secret_key":"sk",
		"use_path_style":true,
		"allow_loopback":true
	}`), AdapterFactoryOptions{})
	if err != nil || s3Adp.Provider() != ProviderS3 {
		t.Fatalf("NewAdapterFromCredentials S3 failed: %v %v", s3Adp, err)
	}

	davAdp, err := NewAdapterFromCredentials(ProviderWebDAV, "http://127.0.0.1:8080/dav", []byte(`{
		"bearer_token":"tok",
		"allow_loopback":true
	}`), AdapterFactoryOptions{})
	if err != nil || davAdp.Provider() != ProviderWebDAV {
		t.Fatalf("NewAdapterFromCredentials WebDAV failed: %v %v", davAdp, err)
	}
	if _, err := davAdp.ExportNative(ctx, "", "x", "pdf"); !errors.Is(err, ErrUnsupportedExport) {
		t.Fatalf("WebDAV ExportNative expected ErrUnsupportedExport, got %v", err)
	}

	gdAdp, err := NewAdapterFromCredentials(ProviderGDrive, "folder-1", []byte(`{
		"access_token":"ya29.mock",
		"api_base_url":"http://127.0.0.1:8081",
		"token_url":"http://127.0.0.1:8081/token",
		"allow_loopback":true
	}`), AdapterFactoryOptions{})
	if err != nil || gdAdp.Provider() != ProviderGDrive {
		t.Fatalf("NewAdapterFromCredentials GDrive failed: %v %v", gdAdp, err)
	}

	fsAdp, err := NewAdapterFromCredentials(ProviderFeishuDrive, "feishu://space/fld123", []byte(`{
		"app_id":"cli_123",
		"app_secret":"sec_123",
		"api_base_url":"http://127.0.0.1:8082",
		"allow_loopback":true
	}`), AdapterFactoryOptions{})
	if err != nil || fsAdp.Provider() != ProviderFeishuDrive {
		t.Fatalf("NewAdapterFromCredentials FeishuDrive failed: %v %v", fsAdp, err)
	}

	// 2. SSRF helpers: LookupIP blocking private IP, control chars, unsupported scheme, newSSRFSafeHTTPClient redirect guard
	if _, err := validateEndpointURL("http://example.com/a\nb", endpointSSRFOptions{}); !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("control char URL expected ErrSSRFBlocked, got %v", err)
	}
	if _, err := validateEndpointURL("ftp://example.com/file", endpointSSRFOptions{}); !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("ftp scheme expected ErrSSRFBlocked, got %v", err)
	}
	if _, err := validateEndpointURL("https://internal.example.test", endpointSSRFOptions{
		LookupIP: func(context.Context, string) ([]net.IP, error) {
			return []net.IP{net.ParseIP("10.0.0.5")}, nil
		},
	}); !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("DNS resolving to private IP expected ErrSSRFBlocked, got %v", err)
	}

	// Test newSSRFSafeHTTPClient CheckRedirect blocking redirect to loopback when AllowLoopback=false
	redirSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://127.0.0.1:1/secret", http.StatusFound)
	}))
	defer redirSrv.Close()
	safeClient := newSSRFSafeHTTPClient(0, endpointSSRFOptions{AllowLoopback: false})
	if err := safeClient.CheckRedirect(httptest.NewRequest(http.MethodGet, "http://127.0.0.1/x", nil), []*http.Request{{}}); !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("CheckRedirect to loopback expected ErrSSRFBlocked, got %v", err)
	}
	if err := safeClient.CheckRedirect(httptest.NewRequest(http.MethodGet, "https://example.com", nil), make([]*http.Request, 5)); err == nil {
		t.Fatalf("CheckRedirect >=5 redirects expected error")
	}

	// 3. S3 helpers: sliceRangeBytes, mapS3Error, resolveBucketAndPrefix, resolveObjectKey, parseRemoteTime, sanitizeEndpoint, isLowerHex
	if got := sliceRangeBytes([]byte("abcdef"), 10, 2); len(got) != 0 {
		t.Fatalf("sliceRangeBytes past EOF: %q", string(got))
	}
	if got := sliceRangeBytes([]byte("abcdef"), 2, 3); string(got) != "cde" {
		t.Fatalf("sliceRangeBytes middle: %q", string(got))
	}
	if got := sliceRangeBytes([]byte("abcdef"), 3, 0); string(got) != "def" {
		t.Fatalf("sliceRangeBytes to EOF: %q", string(got))
	}
	if err := mapS3Error("get", "b", netsec.ErrSSRFBlocked); !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("mapS3Error SSRF: %v", err)
	}
	for _, tc := range []struct {
		code int
		want error
	}{
		{http.StatusUnauthorized, ErrAuthFailed},
		{http.StatusForbidden, ErrAuthFailed},
		{http.StatusNotFound, ErrNotFound},
	} {
		re := &smithyhttp.ResponseError{
			Response: &smithyhttp.Response{Response: &http.Response{StatusCode: tc.code}},
			Err:      errors.New("http err"),
		}
		if err := mapS3Error("head", "b", re); !errors.Is(err, tc.want) {
			t.Fatalf("mapS3Error %d expected %v, got %v", tc.code, tc.want, err)
		}
	}
	re500 := &smithyhttp.ResponseError{
		Response: &smithyhttp.Response{Response: &http.Response{StatusCode: http.StatusInternalServerError}},
		Err:      errors.New("boom"),
	}
	if err := mapS3Error("head", "b", re500); !strings.Contains(err.Error(), "HTTP 500") {
		t.Fatalf("mapS3Error 500: %v", err)
	}

	s3Real := s3Adp.(*S3Adapter)
	if b, p, err := s3Real.resolveBucketAndPrefix("s3://bucket1/dir/sub"); err != nil || b != "bucket1" || p != "dir/sub/" {
		t.Fatalf("resolveBucketAndPrefix: b=%q p=%q err=%v", b, p, err)
	}
	if _, _, err := s3Real.resolveBucketAndPrefix(""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("resolveBucketAndPrefix empty expected ErrInvalidInput, got %v", err)
	}
	if k := s3Real.resolveObjectKey("pre/", "/file.txt"); k != "pre/file.txt" {
		t.Fatalf("resolveObjectKey: %q", k)
	}
	if k := s3Real.resolveObjectKey("pre/", ""); k != "" {
		t.Fatalf("resolveObjectKey empty: %q", k)
	}
	if parseRemoteTime("").IsZero() == false || parseRemoteTime("2026-12-20T01:02:03Z").IsZero() || parseRemoteTime("Mon, 02 Jan 2006 15:04:05 GMT").IsZero() || parseRemoteTime("1700000000").IsZero() || !parseRemoteTime("not-a-time").IsZero() {
		t.Fatalf("parseRemoteTime branch mismatch")
	}
	if sanitizeEndpoint(nil) != "" || isLowerHex("XYZ") || !isLowerHex("0123abcdef") {
		t.Fatalf("sanitizeEndpoint/isLowerHex mismatch")
	}

	// 4. WebDAV helpers: mapWebDAVError, resolveRootURL, cleanWebDAVPath, Bearer + 401 Verify
	if err := mapWebDAVError("stat", netsec.ErrSSRFBlocked); !errors.Is(err, ErrSSRFBlocked) {
		t.Fatalf("mapWebDAVError SSRF: %v", err)
	}
	if err := mapWebDAVError("stat", &os.PathError{Op: "Stat", Path: "/a", Err: gowebdav.StatusError{Status: 401}}); !errors.Is(err, ErrAuthFailed) {
		t.Fatalf("mapWebDAVError 401: %v", err)
	}
	if err := mapWebDAVError("stat", &os.PathError{Op: "Stat", Path: "/a", Err: gowebdav.StatusError{Status: 404}}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("mapWebDAVError 404: %v", err)
	}
	if err := mapWebDAVError("stat", &os.PathError{Op: "Stat", Path: "/a", Err: gowebdav.StatusError{Status: 502}}); !strings.Contains(err.Error(), "HTTP 502") {
		t.Fatalf("mapWebDAVError 502: %v", err)
	}
	if err := mapWebDAVError("stat", errors.New("io fail")); !strings.Contains(err.Error(), "io fail") {
		t.Fatalf("mapWebDAVError generic: %v", err)
	}
	davReal := davAdp.(*WebDAVAdapter)
	if u := davReal.resolveRootURL("http://127.0.0.1:8080/dav/sub"); !strings.HasSuffix(u, "/dav/sub/") {
		t.Fatalf("resolveRootURL overlap: %q", u)
	}
	if cleanWebDAVPath("") != "/" || cleanWebDAVPath("docs/a.md") != "/docs/a.md" {
		t.Fatalf("cleanWebDAVPath mismatch")
	}

	// Hit WebDAV 401 auth failure + RangeRead negative offset
	unauthSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer unauthSrv.Close()
	unauthDav, err := NewWebDAVAdapter(WebDAVConfig{
		Endpoint:      unauthSrv.URL,
		BearerToken:   "wrong",
		AllowLoopback: true,
	})
	if err != nil {
		t.Fatalf("NewWebDAVAdapter unauth: %v", err)
	}
	if _, err := unauthDav.TestConnection(ctx, ""); !errors.Is(err, ErrAuthFailed) {
		t.Fatalf("WebDAV 401 TestConnection expected ErrAuthFailed, got %v", err)
	}
	if _, err := unauthDav.RangeRead(ctx, "", "a.txt", -1, 10); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("WebDAV RangeRead negative offset: %v", err)
	}

	// 5. OAuth Cloud helpers: resolveExportMime, cleanFeishuFolderRef, boolFromMap, optionalBoolFromMap, error paths
	for _, f := range []string{"pdf", "docx", "xlsx", "pptx"} {
		if _, m, err := resolveExportMime(f); err != nil || m == "" {
			t.Fatalf("resolveExportMime(%s): %q %v", f, m, err)
		}
	}
	if _, _, err := resolveExportMime("bmp"); !errors.Is(err, ErrUnsupportedExport) {
		t.Fatalf("resolveExportMime unsupported: %v", err)
	}
	if cleanFeishuFolderRef("feishu://space/fld999/") != "fld999" {
		t.Fatalf("cleanFeishuFolderRef mismatch")
	}
	if !boolFromMap(map[string]any{"k": true}, "k") || boolFromMap(map[string]any{}, "k") {
		t.Fatalf("boolFromMap mismatch")
	}
	if b, ok := optionalBoolFromMap(map[string]any{"path_style": false}, "use_path_style", "path_style"); !ok || b {
		t.Fatalf("optionalBoolFromMap mismatch")
	}

	// GDrive & Feishu error paths on invalid inputs + 401/404 mock HTTP
	errSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "tenant_access_token") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"code":0,"tenant_access_token":"t-tok","expire":3600}`))
			return
		}
		if strings.Contains(r.URL.Path, "notfound") {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer errSrv.Close()

	gdErrAdp, err := NewGDriveAdapter(GDriveConfig{
		AccessToken:   "tok",
		TokenURL:      errSrv.URL + "/token",
		APIBaseURL:    errSrv.URL,
		AllowLoopback: true,
	})
	if err != nil {
		t.Fatalf("NewGDriveAdapter: %v", err)
	}
	if _, err := gdErrAdp.TestConnection(ctx, ""); !errors.Is(err, ErrAuthFailed) {
		t.Fatalf("GDrive 401 TestConnection expected ErrAuthFailed, got %v", err)
	}
	if _, err := gdErrAdp.Stat(ctx, "", "notfound"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("GDrive 404 Stat expected ErrNotFound, got %v", err)
	}
	if _, err := gdErrAdp.RangeRead(ctx, "", "id", -1, 5); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("GDrive RangeRead negative offset: %v", err)
	}
	if _, err := gdErrAdp.ExportNative(ctx, "", "id", "exe"); !errors.Is(err, ErrUnsupportedExport) {
		t.Fatalf("GDrive ExportNative unsupported: %v", err)
	}

	fsErrAdp, err := NewFeishuDriveAdapter(FeishuDriveConfig{
		AppID:         "app",
		AppSecret:     "sec",
		APIBaseURL:    errSrv.URL,
		AllowLoopback: true,
	})
	if err != nil {
		t.Fatalf("NewFeishuDriveAdapter: %v", err)
	}
	if _, err := fsErrAdp.TestConnection(ctx, ""); !errors.Is(err, ErrAuthFailed) {
		t.Fatalf("Feishu 401 TestConnection expected ErrAuthFailed, got %v", err)
	}
	if _, err := fsErrAdp.RangeRead(ctx, "", "id", -1, 5); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("Feishu RangeRead negative offset: %v", err)
	}
	if _, err := fsErrAdp.ExportNative(ctx, "", "id", "exe"); !errors.Is(err, ErrUnsupportedExport) {
		t.Fatalf("Feishu ExportNative unsupported: %v", err)
	}

	// Ensure bytes import used for clean range read verification
	if !bytes.Equal(sliceRangeBytes([]byte("012345"), 1, 2), []byte("12")) {
		t.Fatalf("sliceRangeBytes check failed")
	}
}
