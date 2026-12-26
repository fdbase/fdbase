package bootstrap

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/modules/kbconnectors"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func TestBuildCASReferenceChecker_ChecksVFSAndKBConnectors(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := kb.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("kb.Migrate: %v", err)
	}
	if err := kbconnectors.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("kbconnectors.Migrate: %v", err)
	}

	sp := tk.CreateSpace(t, "cas-ref-space", "CAS Ref Space")
	blobRoot := filepath.Join(t.TempDir(), "blobs")
	blobStore, err := drivers.NewLocalCASBlobStore(blobRoot)
	if err != nil {
		t.Fatalf("NewLocalCASBlobStore: %v", err)
	}

	vfsSvc, err := kb.NewVFSService(kb.VFSConfig{
		DataDir:   t.TempDir(),
		Pool:      tk.Pool,
		BlobStore: blobStore,
		EventBus:  tk.EventBus,
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	defer func() { _ = vfsSvc.Close() }()

	kbConnSvc := kbconnectors.NewService(kbconnectors.ServiceConfig{
		Pool:       tk.Pool,
		DirectPool: tk.Pool,
		Vault:      tk.Vault,
		BlobStore:  blobStore,
		EventBus:   tk.EventBus,
	})

	container := extruntime.NewContainer()
	extruntime.Provide(container.RootScope(), CapKBVFS, vfsSvc)
	extruntime.Provide(container.RootScope(), CapKBConnectorsService, kbConnSvc)

	checker := buildCASReferenceChecker(ControlPlaneRuntime{CordisContainer: container})

	// 1. Seed a VFS file with a known blob_key.
	vfsBody := []byte("vfs referenced payload")
	vfsSum := sha256.Sum256(vfsBody)
	vfsSHA := hex.EncodeToString(vfsSum[:])
	vfsKey := drivers.CASBlobKey(tk.Org.ID, vfsSHA)
	if _, err := blobStore.Put(ctx, vfsKey, bytes.NewReader(vfsBody), int64(len(vfsBody)), "text/plain"); err != nil {
		t.Fatalf("put vfs blob: %v", err)
	}
	if _, err := tk.Pool.Exec(ctx, `
		INSERT INTO space_files (space_id, rel_path, mime_type, size_bytes, sha256, blob_key)
		VALUES ($1::uuid, 'docs/ref.txt', 'text/plain', $2, $3, $4)
	`, sp.ID, len(vfsBody), vfsSHA, vfsKey); err != nil {
		t.Fatalf("insert space_files: %v", err)
	}

	// 2. Seed a kb_connector_documents row with a plugin CAS blob_key.
	connSHA := strings.Repeat("d", 64)
	connKey, err := drivers.PluginCASBlobKey(tk.Org.ID, "ext-feishu", connSHA)
	if err != nil {
		t.Fatalf("PluginCASBlobKey: %v", err)
	}
	var bindingID string
	if err := tk.Pool.QueryRow(ctx, `
		INSERT INTO kb_connector_bindings (org_id, space_id, plugin_slug, name, root_ref, status)
		VALUES ($1::uuid, $2::uuid, 'ext-feishu', 'Feishu', 'root', 'ready')
		RETURNING id::text
	`, tk.Org.ID, sp.ID).Scan(&bindingID); err != nil {
		t.Fatalf("insert binding: %v", err)
	}
	if _, err := tk.Pool.Exec(ctx, `
		INSERT INTO kb_connector_documents (
			org_id, binding_id, space_id, external_id, external_rev, title, rel_path,
			blob_key, mime_type, allowed_principals, synced_at
		) VALUES (
			$1::uuid, $2::uuid, $3::uuid, 'ext-1', 'v1', 'Doc', 'feishu/doc.md',
			$4, 'text/markdown', $5::text[], $6
		)
	`, tk.Org.ID, bindingID, sp.ID, connKey, []string{"space:" + sp.ID}, time.Now().UTC()); err != nil {
		t.Fatalf("insert kb_connector_documents: %v", err)
	}

	// Verify VFS key is reported referenced.
	ref, err := checker(ctx, tk.Org.ID, "ext-feishu", vfsKey, vfsSHA)
	if err != nil || !ref {
		t.Fatalf("expected VFS key referenced=true, got ref=%v err=%v", ref, err)
	}

	// Verify connector key is reported referenced.
	ref, err = checker(ctx, tk.Org.ID, "ext-feishu", connKey, connSHA)
	if err != nil || !ref {
		t.Fatalf("expected connector key referenced=true, got ref=%v err=%v", ref, err)
	}

	// Verify unreferenced key returns false.
	unreferencedSHA := strings.Repeat("e", 64)
	unreferencedKey, _ := drivers.PluginCASBlobKey(tk.Org.ID, "ext-feishu", unreferencedSHA)
	ref, err = checker(ctx, tk.Org.ID, "ext-feishu", unreferencedKey, unreferencedSHA)
	if err != nil || ref {
		t.Fatalf("expected unreferenced key referenced=false, got ref=%v err=%v", ref, err)
	}
}

func TestKBPlugin_ExternalBlobRefCheckerProtectsConnectorBlobsInGC(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := kb.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("kb.Migrate: %v", err)
	}
	if err := kbconnectors.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("kbconnectors.Migrate: %v", err)
	}

	sp := tk.CreateSpace(t, "gc-wired-space", "GC Wired Space")
	dataDir := t.TempDir()
	blobRoot := filepath.Join(dataDir, "blobs")
	blobStore, err := drivers.NewLocalCASBlobStore(blobRoot)
	if err != nil {
		t.Fatalf("NewLocalCASBlobStore: %v", err)
	}

	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	kbPlugin := kb.NewPlugin(kb.PluginConfig{
		DataDir:     dataDir,
		Pool:        tk.Pool,
		DirectPool:  tk.Pool,
		BlobStore:   blobStore,
		EventBus:    tk.EventBus,
		SkipMigrate: true,
		Now:         func() time.Time { return now },
	})

	container := extruntime.NewContainer()
	if err := container.Register(kbPlugin); err != nil {
		t.Fatalf("register kb plugin: %v", err)
	}
	if err := container.ActivatePlugin(ctx, kb.ModuleSlug); err != nil {
		t.Fatalf("activate kb plugin: %v", err)
	}

	kbConnSvc := kbconnectors.NewService(kbconnectors.ServiceConfig{
		Pool:       tk.Pool,
		DirectPool: tk.Pool,
		Vault:      tk.Vault,
		BlobStore:  blobStore,
		EventBus:   tk.EventBus,
	})
	extruntime.Provide(container.RootScope(), kb.CapExternalBlobRefChecker, kb.ExternalBlobRefChecker(kbConnSvc.FilterReferencedBlobKeys))

	// Put two aged (>24h) blobs: one referenced by kb_connector_documents, one orphan.
	connKey := drivers.CASBlobKey(tk.Org.ID, strings.Repeat("1", 64))
	orphanKey := drivers.CASBlobKey(tk.Org.ID, strings.Repeat("2", 64))
	for _, k := range []string{connKey, orphanKey} {
		if _, err := blobStore.Put(ctx, k, bytes.NewReader([]byte("payload")), 7, "application/octet-stream"); err != nil {
			t.Fatalf("put %s: %v", k, err)
		}
		absPath := filepath.Join(blobRoot, filepath.FromSlash(k))
		oldTime := now.Add(-48 * time.Hour)
		if err := os.Chtimes(absPath, oldTime, oldTime); err != nil {
			t.Fatalf("chtimes %s: %v", absPath, err)
		}
	}

	var bindingID string
	if err := tk.Pool.QueryRow(ctx, `
		INSERT INTO kb_connector_bindings (org_id, space_id, plugin_slug, name, root_ref, status)
		VALUES ($1::uuid, $2::uuid, 'ext-notion', 'Notion', 'root', 'ready')
		RETURNING id::text
	`, tk.Org.ID, sp.ID).Scan(&bindingID); err != nil {
		t.Fatalf("insert binding: %v", err)
	}
	if _, err := tk.Pool.Exec(ctx, `
		INSERT INTO kb_connector_documents (
			org_id, binding_id, space_id, external_id, external_rev, title, rel_path,
			blob_key, mime_type, allowed_principals, synced_at
		) VALUES (
			$1::uuid, $2::uuid, $3::uuid, 'n-1', 'v1', 'Notion Page', 'notion/page.md',
			$4, 'text/markdown', $5::text[], $6
		)
	`, tk.Org.ID, bindingID, sp.ID, connKey, []string{"space:" + sp.ID}, now); err != nil {
		t.Fatalf("insert connector doc: %v", err)
	}

	rep, err := kbPlugin.VFS().SweepOrphanLocalCASBlobs(ctx, blobRoot, kb.DefaultBlobOrphanGracePeriod)
	if err != nil {
		t.Fatalf("SweepOrphanLocalCASBlobs: %v", err)
	}
	if rep.RetainedReferenced != 1 || rep.DeletedOrphanObjects != 1 {
		t.Fatalf("expected retained=1 deleted=1, got %+v", rep)
	}
	if _, err := blobStore.Stat(ctx, connKey); err != nil {
		t.Fatalf("connector-referenced blob must be retained: %v", err)
	}
	if _, err := blobStore.Stat(ctx, orphanKey); err == nil {
		t.Fatalf("orphan blob older than 24h must be deleted")
	}
}
