package kb

import (
	"context"
	"testing"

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
