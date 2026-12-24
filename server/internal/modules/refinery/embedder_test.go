package refinery

import (
	"context"
	"errors"
	"sync"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	"github.com/realchendahuang/fdbase/server/internal/platform/db"
)

type fakeEmbeddingClient struct {
	mu       sync.Mutex
	requests []gateway.EmbedRequest
	fn       func(req gateway.EmbedRequest) (gateway.EmbedResponse, error)
}

func (f *fakeEmbeddingClient) Embed(_ context.Context, req gateway.EmbedRequest) (gateway.EmbedResponse, error) {
	f.mu.Lock()
	f.requests = append(f.requests, req)
	fn := f.fn
	f.mu.Unlock()
	return fn(req)
}

func TestGatewayEmbedder_UnconfiguredGracefulNoOp(t *testing.T) {
	cl := &fakeEmbeddingClient{
		fn: func(_ gateway.EmbedRequest) (gateway.EmbedResponse, error) {
			return gateway.EmbedResponse{}, gateway.ErrNoUsableModel
		},
	}

	emb := NewGatewayEmbedder(GatewayEmbedderConfig{
		Client:       cl,
		DefaultOrgID: "org-1",
	})

	vecs, err := emb.Embed(context.Background(), []string{"chunk a", "chunk b"})
	if err != nil {
		t.Fatalf("expected graceful no-op, got err: %v", err)
	}
	if len(vecs) != 2 {
		t.Fatalf("expected 2 placeholder entries, got %d", len(vecs))
	}
	for i, v := range vecs {
		if len(v) != 0 {
			t.Fatalf("expected empty vector at index %d in zero-key mode, got len=%d", i, len(v))
		}
	}
	if err := db.ValidateEmbeddingModel(emb.Model()); err != nil {
		t.Fatalf("placeholder model must satisfy sqlkit validator: %v", err)
	}
	if err := db.ValidateEmbeddingDim(emb.Dim()); err != nil {
		t.Fatalf("placeholder dim must satisfy sqlkit validator: %v", err)
	}

	if _, _, _, ok := emb.EmbedQuery(context.Background(), "org-1", "space-1", "hello"); ok {
		t.Fatal("expected EmbedQuery ok=false when unconfigured")
	}
}

func TestGatewayEmbedder_BatchesAndUpdatesMetadata(t *testing.T) {
	cl := &fakeEmbeddingClient{
		fn: func(req gateway.EmbedRequest) (gateway.EmbedResponse, error) {
			vecs := make([][]float32, len(req.Texts))
			for i := range req.Texts {
				vecs[i] = []float32{0.1, 0.2, 0.3, 0.4}
			}
			return gateway.EmbedResponse{
				Embeddings: vecs,
				Model:      "text-embedding-3-small",
				Dim:        4,
			}, nil
		},
	}

	emb := NewGatewayEmbedder(GatewayEmbedderConfig{
		Client:       cl,
		DefaultOrgID: "org-default",
		BatchSize:    2,
	})

	ctx := WithEmbedScope(context.Background(), "org-scoped", "space-scoped")
	vecs, err := emb.Embed(ctx, []string{"a", "b", "c", "d", "e"})
	if err != nil {
		t.Fatalf("Embed failed: %v", err)
	}
	if len(vecs) != 5 {
		t.Fatalf("expected 5 vectors, got %d", len(vecs))
	}
	if len(cl.requests) != 3 {
		t.Fatalf("expected 3 batches (2+2+1), got %d", len(cl.requests))
	}
	if cl.requests[0].OrgID != "org-scoped" || cl.requests[0].SpaceID != "space-scoped" {
		t.Fatalf("expected scoped org/space, got %+v", cl.requests[0])
	}
	if emb.Model() != "text-embedding-3-small" || emb.Dim() != 4 {
		t.Fatalf("expected metadata text-embedding-3-small / 4, got %s / %d", emb.Model(), emb.Dim())
	}

	qVec, qModel, qDim, ok := emb.EmbedQuery(context.Background(), "org-1", "space-1", "search query")
	if !ok || len(qVec) != 4 || qModel != "text-embedding-3-small" || qDim != 4 {
		t.Fatalf("unexpected EmbedQuery result: ok=%v len=%d model=%s dim=%d", ok, len(qVec), qModel, qDim)
	}
}

func TestGatewayEmbedder_StrictModeReturnsUpstreamError(t *testing.T) {
	boom := errors.New("upstream 502")
	cl := &fakeEmbeddingClient{
		fn: func(_ gateway.EmbedRequest) (gateway.EmbedResponse, error) {
			return gateway.EmbedResponse{}, boom
		},
	}
	strict := false
	emb := NewGatewayEmbedder(GatewayEmbedderConfig{
		Client:     cl,
		BestEffort: &strict,
	})
	_, err := emb.Embed(context.Background(), []string{"hello"})
	if !errors.Is(err, boom) {
		t.Fatalf("expected boom error in strict mode, got %v", err)
	}
}
