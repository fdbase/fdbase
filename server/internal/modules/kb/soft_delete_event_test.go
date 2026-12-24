package kb

import (
	"context"
	"encoding/json"
	"sync"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestSoftDeleteEntry_EmitsCanonicalVFSFileDeletedCloudEvent_PG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("kb.Migrate: %v", err)
	}

	sp, err := tk.Store.GetSpaceBySlug(ctx, tk.Org.ID, "org-all")
	if err != nil {
		t.Fatalf("GetSpaceBySlug: %v", err)
	}
	if _, err := EnsureSpaceRoot(tk.DataDir, sp.Slug, sp.Name, ""); err != nil {
		t.Fatalf("EnsureSpaceRoot: %v", err)
	}

	var mu sync.Mutex
	var events []drivers.Event
	sub, err := tk.EventBus.Subscribe(extsdk.EventVFSFileDeleted, func(_ context.Context, ev drivers.Event) {
		mu.Lock()
		events = append(events, ev)
		mu.Unlock()
	})
	if err != nil {
		t.Fatalf("subscribe: %v", err)
	}
	defer sub.Unsubscribe()

	vfs, err := NewVFSService(VFSConfig{
		DataDir:   tk.DataDir,
		Pool:      tk.Pool,
		EventBus:  tk.EventBus,
		BlobStore: tk.BlobStore,
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	t.Cleanup(func() { _ = vfs.Close() })

	// 1. Write two files inside a folder subtree and one standalone file.
	f1, err := vfs.WriteFile(ctx, sp.Slug, "docs/sub/alpha.md", []byte("# Alpha"), "text/markdown", tk.Owner.User.ID)
	if err != nil {
		t.Fatalf("WriteFile alpha: %v", err)
	}
	f2, err := vfs.WriteFile(ctx, sp.Slug, "docs/sub/beta.md", []byte("# Beta"), "text/markdown", tk.Owner.User.ID)
	if err != nil {
		t.Fatalf("WriteFile beta: %v", err)
	}
	f3, err := vfs.WriteFile(ctx, sp.Slug, "standalone.md", []byte("# Solo"), "text/markdown", tk.Owner.User.ID)
	if err != nil {
		t.Fatalf("WriteFile standalone: %v", err)
	}

	// 2. SoftDeleteEntry on the standalone file delegates to SoftDeleteFile -> emits vfs.file.deleted.
	if _, err := vfs.SoftDeleteEntry(ctx, sp.Slug, "standalone.md", tk.Owner.User.ID); err != nil {
		t.Fatalf("SoftDeleteEntry(file): %v", err)
	}

	// 3. SoftDeleteEntry on the folder subtree -> MUST ALSO emit canonical vfs.file.deleted with full CloudEvents metadata and subtree file IDs/URIs/paths!
	res, err := vfs.SoftDeleteEntry(ctx, sp.Slug, "docs/sub", tk.Owner.User.ID)
	if err != nil {
		t.Fatalf("SoftDeleteEntry(folder): %v", err)
	}
	if res.Kind != "folder" || res.DeletedCount < 2 {
		t.Fatalf("unexpected TrashEntryResult: %+v", res)
	}

	mu.Lock()
	got := append([]drivers.Event(nil), events...)
	mu.Unlock()

	if len(got) != 2 {
		t.Fatalf("expected 2 %q events (1 file + 1 folder), got %d", extsdk.EventVFSFileDeleted, len(got))
	}

	// Verify file soft-delete event.
	fileEv := got[0]
	if fileEv.SpecVersion != drivers.CloudEventsSpecVersion || fileEv.ID == "" || fileEv.Time.IsZero() {
		t.Fatalf("file delete event missing CloudEvents attributes: %+v", fileEv)
	}
	if fileEv.SubjectURI != BuildFileSourceURI(sp.Slug, f3.ID) {
		t.Fatalf("file delete SubjectURI=%q, want %q", fileEv.SubjectURI, BuildFileSourceURI(sp.Slug, f3.ID))
	}
	if _, err := extsdk.ParseURI(fileEv.SubjectURI); err != nil {
		t.Fatalf("file delete SubjectURI invalid: %v", err)
	}

	// Verify folder soft-delete event.
	folderEv := got[1]
	if folderEv.Type != extsdk.EventVFSFileDeleted || folderEv.SpecVersion != drivers.CloudEventsSpecVersion || folderEv.ID == "" || folderEv.Time.IsZero() {
		t.Fatalf("folder delete event missing CloudEvents attributes: %+v", folderEv)
	}
	if _, err := extsdk.ParseURI(folderEv.SubjectURI); err != nil {
		t.Fatalf("folder delete SubjectURI %q failed ParseURI: %v", folderEv.SubjectURI, err)
	}
	var payload extsdk.VFSFileDeletedPayload
	if err := json.Unmarshal(folderEv.Data, &payload); err != nil {
		t.Fatalf("unmarshal folder VFSFileDeletedPayload: %v", err)
	}
	if payload.Kind != "folder" || payload.RelPath != "docs/sub" || payload.SpaceID != sp.ID || payload.SpaceSlug != sp.Slug || payload.TrashBatchID == "" {
		t.Fatalf("unexpected folder delete payload: %+v", payload)
	}
	if len(payload.DeletedFileIDs) != 2 || len(payload.DeletedFileURIs) != 2 || len(payload.DeletedRelPaths) != 2 {
		t.Fatalf("expected 2 deleted file IDs/URIs/paths in folder delete payload, got ids=%v uris=%v paths=%v", payload.DeletedFileIDs, payload.DeletedFileURIs, payload.DeletedRelPaths)
	}
	wantURIs := map[string]bool{
		BuildFileSourceURI(sp.Slug, f1.ID): true,
		BuildFileSourceURI(sp.Slug, f2.ID): true,
	}
	for _, u := range payload.DeletedFileURIs {
		if !wantURIs[u] {
			t.Fatalf("unexpected deleted file URI %q in %v", u, payload.DeletedFileURIs)
		}
	}
}
