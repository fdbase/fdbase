package refinery

import (
	"context"
	"errors"
	"log/slog"
	"strings"
	"sync"

	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	"github.com/realchendahuang/fdbase/server/internal/platform/db"
)

const (
	defaultEmbedModelPlaceholder = "none"
	defaultEmbedDimPlaceholder   = 1536
	defaultEmbedBatchSize        = 32
)

type embedScopeKey struct{}

type embedScope struct {
	orgID   string
	spaceID string
}

// WithEmbedScope attaches organization and space scoping to ctx for GatewayEmbedder calls.
func WithEmbedScope(ctx context.Context, orgID, spaceID string) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, embedScopeKey{}, embedScope{
		orgID:   strings.TrimSpace(orgID),
		spaceID: strings.TrimSpace(spaceID),
	})
}

// GatewayEmbeddingClient abstracts *gateway.Client for embedding generation.
type GatewayEmbeddingClient interface {
	Embed(ctx context.Context, req gateway.EmbedRequest) (gateway.EmbedResponse, error)
}

// GatewayEmbedderConfig configures GatewayEmbedder.
type GatewayEmbedderConfig struct {
	// Client executes OpenAI-compatible /embeddings requests via the Model Gateway.
	Client GatewayEmbeddingClient

	// DefaultOrgID is used when ctx does not carry WithEmbedScope.
	DefaultOrgID string

	// OrgIDResolver optionally resolves an org ID dynamically when DefaultOrgID and ctx scope are empty.
	OrgIDResolver func(ctx context.Context) string

	// ModelAlias specifies the Gateway model alias to resolve (defaults to "embedding").
	ModelAlias string

	// Dimensions optionally requests Matryoshka/truncated dimensions from supported models (e.g. 1536).
	Dimensions int

	// BatchSize bounds texts per upstream /embeddings request (defaults to 32).
	BatchSize int

	// BestEffort controls whether transient upstream embedding failures degrade gracefully
	// to FTS-only indexing (default: true). Set to false in strict tests.
	BestEffort *bool

	// Logger receives degradation warnings when BestEffort falls back to FTS-only.
	Logger *slog.Logger
}

// GatewayEmbedder implements kb.Embedder backed by an organization's Model Gateway provider.
// When no embedding-capable provider is configured, Embed degrades cleanly to a zero-error no-op
// (returning empty vectors so RefineryService persists dual-track FTS chunks without failing).
type GatewayEmbedder struct {
	client        GatewayEmbeddingClient
	defaultOrgID  string
	orgResolver   func(ctx context.Context) string
	modelAlias    string
	requestedDim  int
	batchSize     int
	bestEffort    bool
	logger        *slog.Logger

	mu    sync.RWMutex
	model string
	dim   int
}

// Compile-time check ensuring *GatewayEmbedder satisfies kb.Embedder.
var _ Embedder = (*GatewayEmbedder)(nil)

// NewGatewayEmbedder constructs a GatewayEmbedder with safe zero-key fallback defaults.
func NewGatewayEmbedder(cfg GatewayEmbedderConfig) *GatewayEmbedder {
	alias := strings.TrimSpace(cfg.ModelAlias)
	if alias == "" {
		alias = "embedding"
	}
	batchSize := cfg.BatchSize
	if batchSize <= 0 {
		batchSize = defaultEmbedBatchSize
	}
	bestEffort := true
	if cfg.BestEffort != nil {
		bestEffort = *cfg.BestEffort
	}
	initDim := cfg.Dimensions
	if initDim <= 0 || initDim > db.MaxHalfvecDim {
		initDim = defaultEmbedDimPlaceholder
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}

	return &GatewayEmbedder{
		client:       cfg.Client,
		defaultOrgID: strings.TrimSpace(cfg.DefaultOrgID),
		orgResolver:  cfg.OrgIDResolver,
		modelAlias:   alias,
		requestedDim: cfg.Dimensions,
		batchSize:    batchSize,
		bestEffort:   bestEffort,
		logger:       logger,
		model:        defaultEmbedModelPlaceholder,
		dim:          initDim,
	}
}

// Model returns the last observed embedding model identifier (or a valid placeholder when unconfigured).
func (e *GatewayEmbedder) Model() string {
	if e == nil {
		return defaultEmbedModelPlaceholder
	}
	e.mu.RLock()
	defer e.mu.RUnlock()
	if e.model == "" {
		return defaultEmbedModelPlaceholder
	}
	return e.model
}

// Dim returns the last observed embedding vector dimension (or a valid placeholder when unconfigured).
func (e *GatewayEmbedder) Dim() int {
	if e == nil {
		return defaultEmbedDimPlaceholder
	}
	e.mu.RLock()
	defer e.mu.RUnlock()
	if e.dim <= 0 {
		return defaultEmbedDimPlaceholder
	}
	return e.dim
}

// Embed computes vector embeddings for texts via the Model Gateway.
// When unconfigured (no embedding provider / API key), returns make([][]float32, len(texts)) and nil error
// so RefineryService cleanly indexes dual-track FTS chunks without vectors.
func (e *GatewayEmbedder) Embed(ctx context.Context, texts []string) ([][]float32, error) {
	if len(texts) == 0 {
		return [][]float32{}, nil
	}
	if e == nil || e.client == nil {
		return make([][]float32, len(texts)), nil
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	orgID, spaceID := e.resolveScope(ctx)
	out := make([][]float32, 0, len(texts))

	for start := 0; start < len(texts); start += e.batchSize {
		end := start + e.batchSize
		if end > len(texts) {
			end = len(texts)
		}

		resp, err := e.client.Embed(ctx, gateway.EmbedRequest{
			OrgID:      orgID,
			SpaceID:    spaceID,
			ModelAlias: e.modelAlias,
			Texts:      texts[start:end],
			Dimensions: e.requestedDim,
		})
		if err != nil {
			if errors.Is(err, gateway.ErrNoUsableModel) || errors.Is(err, gateway.ErrModelNotFound) || errors.Is(err, gateway.ErrLocalOnlyViolation) {
				return make([][]float32, len(texts)), nil
			}
			if e.bestEffort {
				e.logger.Warn("kb gateway embedder degraded to FTS-only", "model_alias", e.modelAlias, "error", err)
				return make([][]float32, len(texts)), nil
			}
			return nil, err
		}

		if len(resp.Embeddings) != end-start {
			if e.bestEffort {
				return make([][]float32, len(texts)), nil
			}
			return nil, ErrInvalidInput
		}

		e.recordMetadata(resp.Model, resp.Dim)
		out = append(out, resp.Embeddings...)
	}

	return out, nil
}

// EmbedQuery embeds a single search query for PG17 RRF hybrid search.
// Returns ok=false cleanly when no embedding provider is configured so callers fall back to FTS.
func (e *GatewayEmbedder) EmbedQuery(ctx context.Context, orgID, spaceID, query string) (vec []float32, model string, dim int, ok bool) {
	if e == nil || e.client == nil || strings.TrimSpace(query) == "" {
		return nil, "", 0, false
	}
	scopedCtx := WithEmbedScope(ctx, orgID, spaceID)
	vecs, err := e.Embed(scopedCtx, []string{query})
	if err != nil || len(vecs) != 1 || len(vecs[0]) == 0 {
		return nil, "", 0, false
	}
	m := e.Model()
	d := len(vecs[0])
	if db.ValidateEmbeddingModel(m) != nil || db.ValidateEmbeddingDim(d) != nil {
		return nil, "", 0, false
	}
	return vecs[0], m, d, true
}

func (e *GatewayEmbedder) resolveScope(ctx context.Context) (orgID, spaceID string) {
	if sc, ok := ctx.Value(embedScopeKey{}).(embedScope); ok {
		orgID = sc.orgID
		spaceID = sc.spaceID
	}
	if orgID == "" {
		orgID = e.defaultOrgID
	}
	if orgID == "" && e.orgResolver != nil {
		orgID = strings.TrimSpace(e.orgResolver(ctx))
	}
	return orgID, spaceID
}

func (e *GatewayEmbedder) recordMetadata(model string, dim int) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if m := strings.TrimSpace(model); m != "" && db.ValidateEmbeddingModel(m) == nil {
		e.model = m
	}
	if dim > 0 && db.ValidateEmbeddingDim(dim) == nil {
		e.dim = dim
	}
}
