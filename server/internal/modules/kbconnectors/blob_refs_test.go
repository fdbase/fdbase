package kbconnectors

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func TestFilterReferencedBlobKeys_UnitGuards(t *testing.T) {
	ctx := context.Background()

	var nilSvc *Service
	if got, err := nilSvc.FilterReferencedBlobKeys(ctx, []string{"blobs/a/b/c"}); err != nil || len(got) != 0 {
		t.Fatalf("nil service: got=%v err=%v", got, err)
	}

	emptySvc := &Service{}
	if got, err := emptySvc.FilterReferencedBlobKeys(ctx, []string{"blobs/a/b/c"}); err != nil || len(got) != 0 {
		t.Fatalf("nil pool: got=%v err=%v", got, err)
	}
	if got, err := emptySvc.FilterReferencedBlobKeys(ctx, nil); err != nil || len(got) != 0 {
		t.Fatalf("empty keys: got=%v err=%v", got, err)
	}
}

func TestFilterReferencedBlobKeys_PG17(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("kbconnectors.Migrate: %v", err)
	}

	sp := tk.CreateSpace(t, "kbc-blob-refs", "KBC Blob Refs")
	svc := NewService(ServiceConfig{
		Pool:       tk.Pool,
		DirectPool: tk.Pool,
		Vault:      tk.Vault,
		EventBus:   tk.EventBus,
	})

	var bindingID string
	if err := tk.Pool.QueryRow(ctx, `
		INSERT INTO kb_connector_bindings (org_id, space_id, plugin_slug, name, root_ref, status)
		VALUES ($1::uuid, $2::uuid, 'ext-feishu', 'Feishu Docs', 'root-1', 'ready')
		RETURNING id::text
	`, tk.Org.ID, sp.ID).Scan(&bindingID); err != nil {
		t.Fatalf("insert binding: %v", err)
	}

	activeKey := drivers.CASBlobKey(tk.Org.ID, strings.Repeat("a", 64))
	orphanKey := drivers.CASBlobKey(tk.Org.ID, strings.Repeat("b", 64))

	if _, err := tk.Pool.Exec(ctx, `
		INSERT INTO kb_connector_documents (
			org_id, binding_id, space_id, external_id, external_rev, title, rel_path,
			blob_key, mime_type, allowed_principals, synced_at
		) VALUES (
			$1::uuid, $2::uuid, $3::uuid, 'doc-1', 'rev-1', 'Spec', 'feishu/spec.md',
			$4, 'text/markdown', $5::text[], $6
		)
	`, tk.Org.ID, bindingID, sp.ID, activeKey, []string{"space:" + sp.ID}, time.Now().UTC()); err != nil {
		t.Fatalf("insert connector doc: %v", err)
	}

	refs, err := svc.FilterReferencedBlobKeys(ctx, []string{activeKey, orphanKey})
	if err != nil {
		t.Fatalf("FilterReferencedBlobKeys: %v", err)
	}
	if _, ok := refs[activeKey]; !ok {
		t.Fatalf("expected activeKey %q to be reported as referenced", activeKey)
	}
	if _, ok := refs[orphanKey]; ok {
		t.Fatalf("expected orphanKey %q not to be reported as referenced", orphanKey)
	}
}
