package kbconnectors

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func TestConnectorDocReader_TenantAndSpaceIsolation(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("kbconnectors.Migrate: %v", err)
	}

	spA := tk.CreateSpace(t, "kbc-space-a", "KBC Space A")
	spB := tk.CreateSpace(t, "kbc-space-b", "KBC Space B")

	blobStore, err := drivers.NewLocalCASBlobStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewLocalCASBlobStore: %v", err)
	}

	svc := NewService(ServiceConfig{
		Pool:       tk.Pool,
		DirectPool: tk.Pool,
		Vault:      tk.Vault,
		BlobStore:  blobStore,
		EventBus:   tk.EventBus,
	})

	var bindingAID string
	if err := tk.Pool.QueryRow(ctx, `
		INSERT INTO kb_connector_bindings (org_id, space_id, plugin_slug, name, root_ref, status)
		VALUES ($1::uuid, $2::uuid, 'ext-tencent-meeting', 'WeMeet', 'root-a', 'ready')
		RETURNING id::text
	`, tk.Org.ID, spA.ID).Scan(&bindingAID); err != nil {
		t.Fatalf("insert binding: %v", err)
	}

	body := []byte("# Tencent Meeting Sync\n\nAction item: launch v1.0.")
	sum := sha256.Sum256(body)
	blobKey := drivers.CASBlobKey(tk.Org.ID, hex.EncodeToString(sum[:]))
	if _, err := blobStore.Put(ctx, blobKey, bytes.NewReader(body), int64(len(body)), "text/markdown"); err != nil {
		t.Fatalf("blobStore.Put: %v", err)
	}

	now := time.Now().UTC()
	if _, err := tk.Pool.Exec(ctx, `
		INSERT INTO kb_connector_documents (
			org_id, binding_id, space_id, external_id, external_rev, title, rel_path,
			blob_key, mime_type, allowed_principals, synced_at
		) VALUES (
			$1::uuid, $2::uuid, $3::uuid, 'rec-101', 'rev-1', 'Weekly Sync', 'meetings/tencent/weekly.md',
			$4, 'text/markdown', $5::text[], $6
		)
	`, tk.Org.ID, bindingAID, spA.ID, blobKey, []string{"space:" + spA.ID}, now); err != nil {
		t.Fatalf("insert doc: %v", err)
	}

	// 1. Space A lists and reads its own connector document.
	docs, err := svc.ListConnectorDocsForGardener(ctx, spA.ID, "meetings/tencent", nil, nil, 10)
	if err != nil || len(docs) != 1 {
		t.Fatalf("ListConnectorDocsForGardener space A: len=%d err=%v", len(docs), err)
	}
	if docs[0].URI != "fdb://"+spA.Slug+"/ext:ext-tencent-meeting/doc/rec-101" {
		t.Fatalf("unexpected doc URI: %q", docs[0].URI)
	}
	gotBytes, err := svc.ReadConnectorDocContent(ctx, tk.Org.ID, spA.ID, blobKey, 1<<20)
	if err != nil || string(gotBytes) != string(body) {
		t.Fatalf("ReadConnectorDocContent space A: err=%v body=%q", err, string(gotBytes))
	}

	// 2. Space B MUST NOT see or read Space A's connector doc or blob!
	docsB, err := svc.ListConnectorDocsForGardener(ctx, spB.ID, "meetings/tencent", nil, nil, 10)
	if err != nil || len(docsB) != 0 {
		t.Fatalf("expected 0 docs for space B, got %d err=%v", len(docsB), err)
	}
	if _, err := svc.ReadConnectorDocContent(ctx, tk.Org.ID, spB.ID, blobKey, 1<<20); !errors.Is(err, ErrAccessDenied) {
		t.Fatalf("expected ErrAccessDenied for cross-space blob read, got %v", err)
	}

	// 3. LookupConnectorDocByURI enforces space isolation.
	if found, err := svc.LookupConnectorDocByURI(ctx, spA.ID, "ext-tencent-meeting", "rec-101"); err != nil || found == nil {
		t.Fatalf("LookupConnectorDocByURI space A failed: found=%v err=%v", found, err)
	}
	if cross, err := svc.LookupConnectorDocByURI(ctx, spB.ID, "ext-tencent-meeting", "rec-101"); err != nil || cross != nil {
		t.Fatalf("expected nil for cross-space LookupConnectorDocByURI, got %+v err=%v", cross, err)
	}
}
