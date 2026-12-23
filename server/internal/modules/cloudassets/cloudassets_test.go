package cloudassets

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	platformcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type cloudPGFixture struct {
	pool           *pgxpool.Pool
	vault          *platformcrypto.Vault
	orgID          string
	userID         string
	spaceID        string
	spaceSlug      string
	localSpaceID   string
	localSpaceSlug string
}

func openCloudTestPG(t *testing.T) cloudPGFixture {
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
		t.Fatalf("pgxpool.New failed: %v", err)
	}
	t.Cleanup(pool.Close)

	if err := pool.Ping(ctx); err != nil {
		t.Fatalf("postgres ping failed: %v", err)
	}
	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("kernel storage.Migrate failed: %v", err)
	}
	if err := kb.Migrate(ctx, pool); err != nil {
		t.Fatalf("kb.Migrate failed: %v", err)
	}
	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("cloudassets.Migrate failed: %v", err)
	}
	// Verify second migration call is completely idempotent.
	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("second cloudassets.Migrate failed: %v", err)
	}

	vault, err := platformcrypto.NewVault(platformcrypto.VaultConfig{
		DataDir:    t.TempDir(),
		DisableEnv: true,
	})
	if err != nil {
		t.Fatalf("NewVault failed: %v", err)
	}

	suffix := strings.ReplaceAll(uuid.NewString(), "-", "")[:10]
	orgSlug := "cloud-org-" + suffix
	spaceSlug := "cloud-any-" + suffix
	localSpaceSlug := "cloud-local-" + suffix

	var orgID, userID, spaceID, localSpaceID string
	if err := pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name, mode, base_currency, default_locale, default_timezone)
		VALUES ($1, $2, 'enterprise', 'USD', 'en', 'UTC')
		RETURNING id::text
	`, orgSlug, "CloudAssets Test Org "+suffix).Scan(&orgID); err != nil {
		t.Fatalf("seed org: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, email, display_name, role, status)
		VALUES ($1::uuid, $2, $3, 'Cloud Admin', 'owner', 'active')
		RETURNING id::text
	`, orgID, "cloud_admin_"+suffix, "cloud_admin_"+suffix+"@test.local").Scan(&userID); err != nil {
		t.Fatalf("seed user: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO spaces (org_id, owner_id, kind, slug, name, mount_path, model_policy)
		VALUES ($1::uuid, $2::uuid, 'team', $3, 'Standard Space', $4, 'any')
		RETURNING id::text
	`, orgID, userID, spaceSlug, "/tmp/fdbase-test/"+spaceSlug).Scan(&spaceID); err != nil {
		t.Fatalf("seed standard space: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO spaces (org_id, owner_id, kind, slug, name, mount_path, model_policy)
		VALUES ($1::uuid, $2::uuid, 'team', $3, 'Local Only Vault Space', $4, 'local_only')
		RETURNING id::text
	`, orgID, userID, localSpaceSlug, "/tmp/fdbase-test/"+localSpaceSlug).Scan(&localSpaceID); err != nil {
		t.Fatalf("seed local_only space: %v", err)
	}

	t.Cleanup(func() {
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cleanCancel()
		_, _ = pool.Exec(cleanCtx, `DELETE FROM organizations WHERE id = $1::uuid`, orgID)
	})

	return cloudPGFixture{
		pool:           pool,
		vault:          vault,
		orgID:          orgID,
		userID:         userID,
		spaceID:        spaceID,
		spaceSlug:      spaceSlug,
		localSpaceID:   localSpaceID,
		localSpaceSlug: localSpaceSlug,
	}
}

func TestModuleManifestAndRegistry(t *testing.T) {
	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()

	mod := NewModule(ServiceConfig{EventBus: bus})
	manifest := mod.Manifest()
	if err := manifest.Validate(); err != nil {
		t.Fatalf("Manifest.Validate() failed: %v", err)
	}
	if manifest.SchemaVersion != extsdk.SchemaVersionV1 {
		t.Fatalf("expected schemaVersion %q, got %q", extsdk.SchemaVersionV1, manifest.SchemaVersion)
	}
	if manifest.ID != "fdbase.cloud-assets" || manifest.Slug != "cloud-assets" {
		t.Fatalf("unexpected id/slug: %s / %s", manifest.ID, manifest.Slug)
	}
	if len(manifest.Contributes.Storages) != 6 {
		t.Fatalf("expected 6 contributed storage providers, got %d", len(manifest.Contributes.Storages))
	}

	reg := registry.New()
	if err := reg.Register(mod); err != nil {
		t.Fatalf("registry.Register(mod) failed: %v", err)
	}

	ctx := context.Background()
	if err := mod.Init(ctx, nil); err != nil {
		t.Fatalf("Init failed: %v", err)
	}
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	if h := mod.Health(ctx); !h.Healthy || h.State != "ready" {
		t.Fatalf("expected healthy ready status, got %+v", h)
	}
	if err := mod.Stop(ctx); err != nil {
		t.Fatalf("Stop failed: %v", err)
	}
}

func TestMemoryProviderAdapterFullContract(t *testing.T) {
	ctx := context.Background()
	adapter := NewMemoryProviderAdapter(ProviderGDrive)

	// Put initial files + native Google Doc.
	f1 := adapter.PutFile("drive-root", "gd-1", "docs/spec.txt", "rev-1", "text/plain", []byte("0123456789abcdef"))
	_ = adapter.PutNativeFile("drive-root", "gd-doc", "docs/proposal.gdoc", "rev-2", "application/vnd.google-apps.document", "gdoc", []byte("Q3 Sales Plan"))

	// ListDelta initial cursor returns both items.
	page1, err := adapter.ListDelta(ctx, "drive-root", nil)
	if err != nil {
		t.Fatalf("ListDelta initial failed: %v", err)
	}
	if len(page1.Items) != 2 {
		t.Fatalf("expected 2 delta items, got %d", len(page1.Items))
	}

	// ListDelta with previous cursor returns 0 changes.
	page2, err := adapter.ListDelta(ctx, "drive-root", page1.NextCursor)
	if err != nil {
		t.Fatalf("ListDelta incremental failed: %v", err)
	}
	if len(page2.Items) != 0 {
		t.Fatalf("expected 0 delta items when unchanged, got %d", len(page2.Items))
	}

	// Stat & RangeRead.
	st, err := adapter.Stat(ctx, "drive-root", f1.ExternalID)
	if err != nil || st.ExternalRev != "rev-1" {
		t.Fatalf("Stat failed: %+v err=%v", st, err)
	}
	slice, err := adapter.RangeRead(ctx, "drive-root", f1.ExternalID, 4, 6)
	if err != nil || string(slice) != "456789" {
		t.Fatalf("RangeRead expected '456789', got %q err=%v", string(slice), err)
	}

	// Multi-chunk ResumableWrite.
	part1, err := adapter.ResumableWrite(ctx, "drive-root", ResumableWriteRequest{
		RelPath:     "uploads/chunked.bin",
		MimeType:    "application/octet-stream",
		TotalSize:   11,
		ChunkOffset: 0,
		Data:        []byte("hello "),
		Final:       false,
	})
	if err != nil || part1.Completed || part1.UploadSessionID == "" {
		t.Fatalf("ResumableWrite part 1 failed: %+v err=%v", part1, err)
	}
	part2, err := adapter.ResumableWrite(ctx, "drive-root", ResumableWriteRequest{
		UploadSessionID: part1.UploadSessionID,
		RelPath:         "uploads/chunked.bin",
		TotalSize:       11,
		ChunkOffset:     6,
		Data:            []byte("world"),
		Final:           true,
	})
	if err != nil || !part2.Completed || part2.SizeBytes != 11 || part2.SHA256 == "" {
		t.Fatalf("ResumableWrite part 2 failed: %+v err=%v", part2, err)
	}
	readBack, err := adapter.RangeRead(ctx, "drive-root", part2.ExternalID, 0, 0)
	if err != nil || !bytes.Equal(readBack, []byte("hello world")) {
		t.Fatalf("expected 'hello world', got %q err=%v", string(readBack), err)
	}

	// ExportNative.
	exported, err := adapter.ExportNative(ctx, "drive-root", "gd-doc", "pdf")
	if err != nil || exported.MimeType != "application/pdf" || !strings.Contains(string(exported.Data), "Q3 Sales Plan") {
		t.Fatalf("ExportNative pdf failed: %+v err=%v", exported, err)
	}
	if _, err := adapter.ExportNative(ctx, "drive-root", "gd-doc", "exe"); !errors.Is(err, ErrUnsupportedExport) {
		t.Fatalf("expected ErrUnsupportedExport, got %v", err)
	}
}

func TestLocalOnlyBlocksPublicCloudAndVaultEncryption_PG17(t *testing.T) {
	fx := openCloudTestPG(t)
	ctx := context.Background()
	svc := NewService(ServiceConfig{
		Pool:          fx.pool,
		Vault:         fx.vault,
		VFSFileWriter: kb.NewPGCloudFileWriter(fx.pool),
	})

	// Confirm module_schema_migrations recorded cloud-assets.
	var migRecorded bool
	if err := fx.pool.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM module_schema_migrations
			WHERE module_slug = 'cloud-assets' AND version = '0001_mod_cloud_assets.sql'
		)
	`).Scan(&migRecorded); err != nil || !migRecorded {
		t.Fatalf("expected cloud-assets migration recorded, got %v (err=%v)", migRecorded, err)
	}

	// Empty ListStores must return non-nil [].
	emptyStores, err := svc.ListStores(ctx, fx.localSpaceID)
	if err != nil {
		t.Fatalf("ListStores empty failed: %v", err)
	}
	if emptyStores == nil || len(emptyStores) != 0 {
		t.Fatalf("expected non-nil empty slice, got %#v", emptyStores)
	}

	// SECURITY REDLINE: All 4 public cloud providers MUST be hard-rejected in local_only space.
	for _, pubProvider := range []string{ProviderGDrive, ProviderFeishuDrive, ProviderOneDrive, ProviderSharePoint} {
		_, err := svc.BindStore(ctx, BindStoreInput{
			SpaceID:     fx.localSpaceID,
			Name:        "Blocked " + pubProvider,
			Provider:    pubProvider,
			Role:        RoleMirror,
			RootRef:     "folder-root",
			Credentials: `{"token":"secret"}`,
			CreatedBy:   fx.userID,
		})
		if !errors.Is(err, ErrPublicCloudForbidden) {
			t.Fatalf("provider %q in local_only space: expected ErrPublicCloudForbidden, got %v", pubProvider, err)
		}
	}

	// Self-hosted s3 (primary) and webdav (mirror) MUST succeed in local_only space.
	secretCreds := `{"access_key":"AKIA-SELFHOST","secret_key":"super-secret-s3-key"}`
	secretWebhook := "whsec_local_s3_987654321"
	s3Store, err := svc.BindStore(ctx, BindStoreInput{
		SpaceID:       fx.localSpaceID,
		Slug:          "local-rustfs",
		Name:          "Local RustFS Primary",
		Provider:      ProviderS3,
		Role:          RolePrimary,
		RootRef:       "s3://fdbase-local/vault",
		AuthMode:      AuthModeAccessKey,
		Credentials:   secretCreds,
		WebhookSecret: secretWebhook,
		CreatedBy:     fx.userID,
	})
	if err != nil {
		t.Fatalf("BindStore s3 in local_only space failed: %v", err)
	}
	if !s3Store.HasCredentials || !s3Store.HasWebhookSecret {
		t.Fatalf("expected HasCredentials and HasWebhookSecret true, got %+v", s3Store)
	}

	// Serialized API JSON must NEVER expose plaintext or enc:v1: ciphertext.
	marshaled, _ := json.Marshal(s3Store)
	jsonStr := string(marshaled)
	if strings.Contains(jsonStr, "super-secret-s3-key") || strings.Contains(jsonStr, "whsec_local_s3") || strings.Contains(jsonStr, "enc:v1:") {
		t.Fatalf("AssetStore JSON leaked secret or ciphertext: %s", jsonStr)
	}

	// Verify DB row actually stores Vault enc:v1: ciphertext bound to row-level AAD.
	var credEnc, whEnc string
	if err := fx.pool.QueryRow(ctx, `
		SELECT credentials_enc, webhook_secret_enc
		FROM asset_stores
		WHERE id = $1::uuid
	`, s3Store.ID).Scan(&credEnc, &whEnc); err != nil {
		t.Fatalf("query encrypted columns failed: %v", err)
	}
	if !strings.HasPrefix(credEnc, platformcrypto.CiphertextPrefix) || !strings.HasPrefix(whEnc, platformcrypto.CiphertextPrefix) {
		t.Fatalf("expected enc:v1: ciphertexts in DB, got cred=%q wh=%q", credEnc, whEnc)
	}
	decCred, err := fx.vault.DecryptSecret(credEnc, platformcrypto.RowAAD("asset_stores", s3Store.ID, "credentials_enc"))
	if err != nil || string(decCred) != secretCreds {
		t.Fatalf("DecryptSecret credentials failed: got %q err=%v", string(decCred), err)
	}
	decWH, err := fx.vault.DecryptSecret(whEnc, platformcrypto.RowAAD("asset_stores", s3Store.ID, "webhook_secret_enc"))
	if err != nil || string(decWH) != secretWebhook {
		t.Fatalf("DecryptSecret webhook failed: got %q err=%v", string(decWH), err)
	}
	// Wrong AAD must fail authentication.
	if _, err := fx.vault.DecryptSecret(credEnc, platformcrypto.RowAAD("asset_stores", uuid.NewString(), "credentials_enc")); err == nil {
		t.Fatalf("expected DecryptSecret to fail with mismatched row AAD")
	}

	// Second primary store in the same space must fail with ErrConflict (uq_asset_stores_primary).
	if _, err := svc.BindStore(ctx, BindStoreInput{
		SpaceID:  fx.localSpaceID,
		Slug:     "second-primary",
		Name:     "Duplicate Primary",
		Provider: ProviderWebDAV,
		Role:     RolePrimary,
		RootRef:  "https://nas.local/dav",
	}); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict for second primary store in same space, got %v", err)
	}

	// Mirror webdav in local_only space succeeds alongside primary s3.
	davStore, err := svc.BindStore(ctx, BindStoreInput{
		SpaceID:  fx.localSpaceID,
		Slug:     "nas-webdav",
		Name:     "LAN NAS WebDAV Mirror",
		Provider: ProviderWebDAV,
		Role:     RoleMirror,
		RootRef:  "https://nas.local/dav/archive",
	})
	if err != nil {
		t.Fatalf("BindStore webdav mirror failed: %v", err)
	}

	stores, err := svc.ListStores(ctx, fx.localSpaceID)
	if err != nil || len(stores) != 2 {
		t.Fatalf("expected 2 stores in local_only space, got %d (err=%v)", len(stores), err)
	}
	if err := svc.DeleteStore(ctx, davStore.ID); err != nil {
		t.Fatalf("DeleteStore failed: %v", err)
	}
}

func TestSyncDeltaIdempotencyZeroSilentOverwriteAndConflictCenter_PG17(t *testing.T) {
	fx := openCloudTestPG(t)
	ctx := context.Background()

	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()

	var mu sync.Mutex
	var events []drivers.Event
	sub, err := bus.Subscribe("ext.cloud-assets.*", func(_ context.Context, evt drivers.Event) {
		mu.Lock()
		events = append(events, evt)
		mu.Unlock()
	})
	if err != nil {
		t.Fatalf("bus.Subscribe failed: %v", err)
	}
	defer sub.Unsubscribe()

	adapter := NewMemoryProviderAdapter(ProviderGDrive)
	svc := NewService(ServiceConfig{
		Pool:          fx.pool,
		Vault:         fx.vault,
		EventBus:      bus,
		VFSFileWriter: kb.NewPGCloudFileWriter(fx.pool),
		Adapters: map[string]ProviderAdapter{
			ProviderGDrive: adapter,
		},
	})

	store, err := svc.BindStore(ctx, BindStoreInput{
		SpaceSlug:   fx.spaceSlug,
		OrgID:       fx.orgID,
		Slug:        "sales-gdrive",
		Name:        "Sales Google Drive",
		Provider:    ProviderGDrive,
		Role:        RolePrimary,
		RootRef:     "gdrive://shared/sales",
		Credentials: `{"refresh_token":"rt_mock_123"}`,
		CreatedBy:   fx.userID,
	})
	if err != nil {
		t.Fatalf("BindStore gdrive in standard space failed: %v", err)
	}

	// Seed mock remote drive and pull initial delta via SyncStore.
	adapter.PutFile(store.RootRef, "gd-quote-1", "contracts/quote.pdf", "rev-1", "application/pdf", []byte("quote v1"))
	adapter.PutFile(store.RootRef, "gd-notes-2", "notes/readme.md", "rev-1", "text/markdown", []byte("# Notes v1"))

	run1, err := svc.SyncStore(ctx, store.ID, TriggerInitial)
	if err != nil {
		t.Fatalf("SyncStore initial failed: %v", err)
	}
	if run1.Status != SyncRunSucceeded || run1.Stats.Added != 2 || run1.Stats.Conflicts != 0 {
		t.Fatalf("unexpected initial sync run: %+v", run1)
	}

	// Idempotent replay with identical external_id + external_rev: 0 changes, 0 conflicts.
	run2, err := svc.SyncDelta(ctx, store.ID, []RemoteItem{
		{
			ExternalID:  "gd-quote-1",
			ExternalRev: "rev-1",
			RelPath:     "contracts/quote.pdf",
			SizeBytes:   8,
			MimeType:    "application/pdf",
		},
	})
	if err != nil {
		t.Fatalf("SyncDelta idempotent replay failed: %v", err)
	}
	if run2.Stats.Added != 0 || run2.Stats.Updated != 0 || run2.Stats.Unchanged != 1 || run2.Stats.Conflicts != 0 {
		t.Fatalf("expected pure idempotent replay (unchanged=1), got %+v", run2.Stats)
	}

	// Clean remote update (no local modification): updates cleanly without conflict.
	run3, err := svc.SyncDelta(ctx, store.ID, []RemoteItem{
		{
			ExternalID:  "gd-quote-1",
			ExternalRev: "rev-2",
			RelPath:     "contracts/quote.pdf",
			SizeBytes:   12,
			SHA256:      "remote-sha-v2",
			MimeType:    "application/pdf",
		},
	})
	if err != nil {
		t.Fatalf("SyncDelta clean update failed: %v", err)
	}
	if run3.Stats.Updated != 1 || run3.Stats.Conflicts != 0 {
		t.Fatalf("expected updated=1 conflicts=0, got %+v", run3.Stats)
	}

	// Locate the synced space_file row and simulate a concurrent local edit.
	var quoteFileID string
	if err := fx.pool.QueryRow(ctx, `
		SELECT id::text FROM space_files
		WHERE storage_id = $1::uuid AND external_id = 'gd-quote-1' AND deleted_at IS NULL
	`, store.ID).Scan(&quoteFileID); err != nil {
		t.Fatalf("lookup quote file failed: %v", err)
	}

	if err := svc.MarkLocalModified(ctx, quoteFileID, "local-sha-edited", 15); err != nil {
		t.Fatalf("MarkLocalModified failed: %v", err)
	}

	// Remote advances to rev-3 while local has unsynced edits -> MUST produce conflict copy, NEVER overwrite local!
	conflictClock := time.Date(2026, 12, 17, 8, 15, 30, 0, time.UTC)
	run4, err := svc.SyncDeltaWithOptions(ctx, SyncDeltaInput{
		StoreID: store.ID,
		Trigger: TriggerWebhook,
		Now:     &conflictClock,
		RemoteItems: []RemoteItem{
			{
				ExternalID:  "gd-quote-1",
				ExternalRev: "rev-3",
				RelPath:     "contracts/quote.pdf",
				SizeBytes:   20,
				SHA256:      "remote-sha-v3",
				MimeType:    "application/pdf",
			},
		},
	})
	if err != nil {
		t.Fatalf("SyncDelta conflict run failed: %v", err)
	}
	if run4.Stats.Conflicts != 1 || run4.Stats.Updated != 0 {
		t.Fatalf("expected conflicts=1 updated=0, got %+v", run4.Stats)
	}

	// Verify local file still preserves local-sha-edited and is marked sync_state='conflict'.
	var localSHA, localSyncState string
	if err := fx.pool.QueryRow(ctx, `
		SELECT sha256, sync_state FROM space_files WHERE id = $1::uuid
	`, quoteFileID).Scan(&localSHA, &localSyncState); err != nil {
		t.Fatalf("verify local file preserved failed: %v", err)
	}
	if localSHA != "local-sha-edited" || localSyncState != SyncStateConflict {
		t.Fatalf("ZERO SILENT OVERWRITE VIOLATED: sha=%q state=%q", localSHA, localSyncState)
	}

	// Verify conflict copy exists with exact naming convention: `name (conflict YYYY-MM-DD HHMMSS).ext`.
	expectedCopyPath := "contracts/quote (conflict 2026-12-17 081530).pdf"
	conflicts, err := svc.ListConflicts(ctx, fx.spaceID)
	if err != nil {
		t.Fatalf("ListConflicts failed: %v", err)
	}
	if len(conflicts) != 2 {
		t.Fatalf("expected 2 conflict records (primary + conflict copy), got %d: %+v", len(conflicts), conflicts)
	}
	foundCopy := false
	for _, c := range conflicts {
		if c.RelPath == expectedCopyPath {
			foundCopy = true
			if c.SHA256 != "remote-sha-v3" || c.ExternalRev != "rev-3" || c.SyncState != SyncStateConflict || c.ConflictOfFileID != quoteFileID {
				t.Fatalf("unexpected conflict copy metadata: %+v", c)
			}
		}
	}
	if !foundCopy {
		t.Fatalf("expected conflict copy %q in ListConflicts, got %+v", expectedCopyPath, conflicts)
	}

	// Resolve conflict keeping remote version -> primary adopts remote-sha-v3 & conflict copy is soft-deleted.
	resolved, err := svc.ResolveConflict(ctx, quoteFileID, ResolveKeepRemote)
	if err != nil {
		t.Fatalf("ResolveConflict keep_remote failed: %v", err)
	}
	if resolved.SyncState != SyncStateSynced || resolved.SHA256 != "remote-sha-v3" || resolved.ExternalRev != "rev-3" {
		t.Fatalf("unexpected resolved record: %+v", resolved)
	}
	remainingConflicts, err := svc.ListConflicts(ctx, fx.spaceID)
	if err != nil {
		t.Fatalf("ListConflicts after resolve failed: %v", err)
	}
	if remainingConflicts == nil || len(remainingConflicts) != 0 {
		t.Fatalf("expected 0 remaining conflicts, got %+v", remainingConflicts)
	}

	// Test remote deletion soft-deletes file (30-day trash tombstone).
	run5, err := svc.SyncDelta(ctx, store.ID, []RemoteItem{
		{
			ExternalID:  "gd-notes-2",
			ExternalRev: "del-5",
			Deleted:     true,
		},
	})
	if err != nil {
		t.Fatalf("SyncDelta remote deletion failed: %v", err)
	}
	if run5.Stats.Deleted != 1 {
		t.Fatalf("expected deleted=1, got %+v", run5.Stats)
	}
	var deletedAt *time.Time
	if err := fx.pool.QueryRow(ctx, `
		SELECT deleted_at FROM space_files
		WHERE storage_id = $1::uuid AND external_id = 'gd-notes-2'
	`, store.ID).Scan(&deletedAt); err != nil || deletedAt == nil {
		t.Fatalf("expected soft-delete tombstone deleted_at != nil, got %v (err=%v)", deletedAt, err)
	}

	// Verify sync run audit trail recorded all 5 runs.
	runs, err := svc.ListSyncRuns(ctx, store.ID, 10)
	if err != nil || len(runs) != 5 {
		t.Fatalf("expected 5 sync runs recorded, got %d (err=%v)", len(runs), err)
	}

	// Verify StorageExtension List/Stat through Module wrapper.
	mod := NewModule(ServiceConfig{Pool: fx.pool, Vault: fx.vault, VFSFileWriter: kb.NewPGCloudFileWriter(fx.pool)})
	entries, err := mod.List(ctx, "contracts/")
	if err != nil || len(entries) != 1 || entries[0].ExternalID != "gd-quote-1" {
		t.Fatalf("Module.List expected 1 entry under contracts/, got %+v (err=%v)", entries, err)
	}
	stEntry, err := mod.Stat(ctx, "gd-quote-1")
	if err != nil || stEntry.ExternalRev != "rev-3" {
		t.Fatalf("Module.Stat failed: %+v (err=%v)", stEntry, err)
	}

	// Verify CloudEvents emitted (store.created, store.synced x5, conflict.detected, conflict.resolved).
	mu.Lock()
	defer mu.Unlock()
	hasConflictDetected := false
	hasConflictResolved := false
	for _, evt := range events {
		if evt.Type == EventConflictDetected {
			hasConflictDetected = true
		}
		if evt.Type == EventConflictResolved {
			hasConflictResolved = true
		}
	}
	if !hasConflictDetected || !hasConflictResolved {
		t.Fatalf("expected conflict detected & resolved CloudEvents, got %+v", events)
	}
}

func TestResolveConflictKeepLocalAndKeepBoth_PG17(t *testing.T) {
	fx := openCloudTestPG(t)
	ctx := context.Background()
	svc := NewService(ServiceConfig{
		Pool:          fx.pool,
		Vault:         fx.vault,
		VFSFileWriter: kb.NewPGCloudFileWriter(fx.pool),
	})

	store, err := svc.BindStore(ctx, BindStoreInput{
		SpaceID:  fx.spaceID,
		Slug:     "feishu-mirror",
		Name:     "Feishu Drive Mirror",
		Provider: ProviderFeishuDrive,
		Role:     RoleMirror,
		RootRef:  "feishu://space/root",
	})
	if err != nil {
		t.Fatalf("BindStore feishu_drive failed: %v", err)
	}

	// Create initial file and trigger conflict #1 -> resolve with keep_local.
	if _, err := svc.SyncDelta(ctx, store.ID, []RemoteItem{
		{ExternalID: "fs-1", ExternalRev: "r1", RelPath: "sheet/bom.xlsx", SizeBytes: 100, SHA256: "sha-r1"},
		{ExternalID: "fs-2", ExternalRev: "r1", RelPath: "sheet/pricing.xlsx", SizeBytes: 200, SHA256: "sha-p1"},
	}); err != nil {
		t.Fatalf("initial sync failed: %v", err)
	}

	var id1, id2 string
	_ = fx.pool.QueryRow(ctx, `SELECT id::text FROM space_files WHERE storage_id=$1::uuid AND external_id='fs-1'`, store.ID).Scan(&id1)
	_ = fx.pool.QueryRow(ctx, `SELECT id::text FROM space_files WHERE storage_id=$1::uuid AND external_id='fs-2'`, store.ID).Scan(&id2)

	if err := svc.MarkLocalModified(ctx, id1, "sha-local-1", 110); err != nil {
		t.Fatalf("MarkLocalModified id1 failed: %v", err)
	}
	if err := svc.MarkLocalModified(ctx, id2, "sha-local-2", 220); err != nil {
		t.Fatalf("MarkLocalModified id2 failed: %v", err)
	}

	if _, err := svc.SyncDelta(ctx, store.ID, []RemoteItem{
		{ExternalID: "fs-1", ExternalRev: "r2", RelPath: "sheet/bom.xlsx", SizeBytes: 120, SHA256: "sha-remote-2"},
		{ExternalID: "fs-2", ExternalRev: "r2", RelPath: "sheet/pricing.xlsx", SizeBytes: 240, SHA256: "sha-remote-p2"},
	}); err != nil {
		t.Fatalf("conflict sync failed: %v", err)
	}

	// Resolve id1 with keep_local: keeps sha-local-1 and soft-deletes conflict copy.
	res1, err := svc.ResolveConflict(ctx, id1, ResolveKeepLocal)
	if err != nil {
		t.Fatalf("ResolveKeepLocal failed: %v", err)
	}
	if res1.SHA256 != "sha-local-1" || res1.SyncState != SyncStateSynced {
		t.Fatalf("expected sha-local-1 synced, got %+v", res1)
	}

	// Resolve id2 with keep_both: both original and conflict copy stay active and synced.
	res2, err := svc.ResolveConflict(ctx, id2, ResolveKeepBoth)
	if err != nil {
		t.Fatalf("ResolveKeepBoth failed: %v", err)
	}
	if res2.SHA256 != "sha-local-2" || res2.SyncState != SyncStateSynced {
		t.Fatalf("expected sha-local-2 synced, got %+v", res2)
	}

	var activeCount int
	if err := fx.pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM space_files
		WHERE storage_id = $1::uuid AND deleted_at IS NULL
	`, store.ID).Scan(&activeCount); err != nil {
		t.Fatalf("count active files failed: %v", err)
	}
	// id1 (1) + id2 (1) + id2's kept conflict copy (1) = 3 active files!
	if activeCount != 3 {
		t.Fatalf("expected 3 active files after keep_local + keep_both, got %d", activeCount)
	}

	remaining, err := svc.ListConflicts(ctx, fx.spaceID)
	if err != nil || len(remaining) != 0 {
		t.Fatalf("expected 0 remaining conflicts, got %+v (err=%v)", remaining, err)
	}
}
