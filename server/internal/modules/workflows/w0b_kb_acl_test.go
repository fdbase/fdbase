package workflows

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
)

type spyWorkflowChunkIndex struct {
	contracts.ChunkIndexStore
	lastQuery contracts.ChunkSearchQuery
	hits      []contracts.ChunkSearchHit
}

func (s *spyWorkflowChunkIndex) Search(_ context.Context, q contracts.ChunkSearchQuery) ([]contracts.ChunkSearchHit, error) {
	s.lastQuery = q
	return append([]contracts.ChunkSearchHit(nil), s.hits...), nil
}

func TestW0B_WorkflowKBSearchStep_EnforcesSpacePrincipalAndBlocksRestrictedHits(t *testing.T) {
	ctx := context.Background()
	spaceID := uuid.NewString()

	ci := &spyWorkflowChunkIndex{
		hits: []contracts.ChunkSearchHit{
			{
				ID:             "chunk-pub",
				SpaceID:        spaceID,
				SourceProvider: "feishu_docs",
				SourceKind:     "doc",
				SourceURI:      "fdb://ops/kb/ext/feishu/pub-1",
				HeadingPath:    "Public SOP",
				Content:        "Public shipping SLA is 48 hours.",
				AnchorMeta: map[string]any{
					"allowed_principals": []string{"space:" + spaceID},
				},
				Score: 0.9,
			},
			{
				ID:             "chunk-ceo-only",
				SpaceID:        spaceID,
				SourceProvider: "feishu_docs",
				SourceKind:     "doc",
				SourceURI:      "fdb://ops/kb/ext/feishu/ceo-secret",
				HeadingPath:    "CEO M&A Notes",
				Content:        "Confidential acquisition target valuation.",
				AnchorMeta: map[string]any{
					"allowed_principals": []string{"user:ceo-1"},
				},
				Score: 0.99,
			},
			{
				ID:             "chunk-empty-acl",
				SpaceID:        spaceID,
				SourceProvider: "notion",
				SourceKind:     "doc",
				SourceURI:      "fdb://ops/kb/ext/notion/unmapped",
				HeadingPath:    "Unmapped External ACL",
				Content:        "Must fail closed when allowed_principals is empty.",
				AnchorMeta: map[string]any{
					"allowed_principals": []string{},
				},
				Score: 0.95,
			},
		},
	}

	svc := NewService(nil, nil, nil)
	svc.SetChunkIndex(ci)

	rawOut, err := svc.executeKBSearchStep(ctx, StepContext{
		OrgID:   uuid.NewString(),
		SpaceID: spaceID,
		RunID:   uuid.NewString(),
	}, json.RawMessage(`{"query":"shipping valuation","top_k":5}`))
	if err != nil {
		t.Fatalf("executeKBSearchStep: %v", err)
	}

	wantPrincipal := "space:" + spaceID
	if len(ci.lastQuery.AllowedPrincipals) != 1 || ci.lastQuery.AllowedPrincipals[0] != wantPrincipal {
		t.Fatalf("expected AllowedPrincipals=[%s] pushed down to ChunkIndexStore, got %v", wantPrincipal, ci.lastQuery.AllowedPrincipals)
	}

	var parsed struct {
		Count int              `json:"count"`
		Hits  []map[string]any `json:"hits"`
	}
	if err := json.Unmarshal(rawOut, &parsed); err != nil {
		t.Fatalf("unmarshal output: %v", err)
	}
	if parsed.Count != 1 || len(parsed.Hits) != 1 || parsed.Hits[0]["id"] != "chunk-pub" {
		t.Fatalf("expected only chunk-pub returned (restricted/empty-ACL chunks blocked), got %+v", parsed)
	}
}
