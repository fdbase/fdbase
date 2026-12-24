package kb

import (
	"context"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	modkb "github.com/realchendahuang/fdbase/server/internal/modules/kb"
)

func TestFilterSearchHitsForCaller_FailClosedWithoutRelPath(t *testing.T) {
	// Even with a non-nil VFS service, hits missing AnchorMeta["rel_path"] whose SourceURI
	// cannot be resolved to a space file MUST be dropped (fail-closed) rather than passed through.
	h := &Handler{
		KBVFS: &modkb.VFSService{},
	}
	hits := []modkb.SearchHit{
		{
			SpaceID:    "00000000-0000-0000-0000-000000000001",
			SourceURI:  "fdb://corp/kb/doc/nonexistent-id",
			Snippet:    "restricted secret without rel_path",
			AnchorMeta: map[string]any{"file_id": "nonexistent-id"},
		},
		{
			SpaceID:   "00000000-0000-0000-0000-000000000001",
			SourceURI: "",
			Snippet:   "orphan chunk with no uri or rel_path",
		},
	}
	got := h.filterSearchHitsForCaller(context.Background(), hits)
	if len(got) != 0 {
		t.Fatalf("SECURITY: filterSearchHitsForCaller failed open for hits lacking resolvable rel_path: got %+v", got)
	}
}

func TestFilterSearchHitsForCaller_CrossSourceNonVFSHitsRespectL1SpaceACL(t *testing.T) {
	crossSourceHits := []modkb.SearchHit{
		{
			SpaceID:        "00000000-0000-0000-0000-000000000001",
			SourceProvider: "ext:git-kb",
			SourceKind:     "code",
			SourceURI:      "fdb://org-all/ext:git-kb/code/repo1@main:tariff.go",
			Snippet:        "CalculateExportTariff",
			AnchorMeta:     map[string]any{"file_path": "tariff.go"},
		},
		{
			SpaceID:        "00000000-0000-0000-0000-000000000001",
			SourceProvider: "ext:meetings",
			SourceKind:     "meeting",
			SourceURI:      "fdb://org-all/ext:meetings/meeting/m1",
			Snippet:        "SolarInverterX900 warranty",
		},
		{
			SpaceID:        "00000000-0000-0000-0000-000000000001",
			SourceProvider: modkb.SourceProviderVFS,
			SourceKind:     "file",
			SourceURI:      "fdb://org-all/vfs/file/missing-id",
			Snippet:        "must fail-closed without rel_path",
		},
	}

	// Auth == nil simulates single-tenant / admin test caller: non-VFS hits pass while VFS without rel_path still fails closed.
	hAdmin := &Handler{KBVFS: &modkb.VFSService{}}
	got := hAdmin.filterSearchHitsForCaller(context.Background(), crossSourceHits)
	if len(got) != 2 || got[0].SourceProvider != "ext:git-kb" || got[1].SourceProvider != "ext:meetings" {
		t.Fatalf("expected 2 cross-source hits and 0 unresolved VFS hits, got %+v", got)
	}

	// Auth != nil with unauthenticated context (no L1 space permission): MUST fail closed even for non-VFS hits.
	hAuth := &Handler{Auth: &auth.Service{}, KBVFS: &modkb.VFSService{}}
	gotUnauth := hAuth.filterSearchHitsForCaller(context.Background(), crossSourceHits)
	if len(gotUnauth) != 0 {
		t.Fatalf("SECURITY: non-VFS cross-source hits leaked without L1 space read permission: got %+v", gotUnauth)
	}
}
