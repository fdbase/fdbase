package ragpgvector

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/platform/memory"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	// ModuleID is the canonical extension ID for the optional first-party RAG/pgvector plugin.
	ModuleID = "fdbase.ext.rag-pgvector"
	// ModuleSlug is the canonical extension slug used in profiles, patch overrides, and Cordis scopes.
	ModuleSlug = "rag-pgvector"

	maxConnectorDocIndexBytes = 2 << 20 // 2 MiB ceiling per connector document indexed into document_chunks
	connectorChunkMaxRunes    = 1200
	connectorMaxChunksPerDoc  = 64
)

var (
	_ extsdk.Extension    = (*Module)(nil)
	_ extsdk.EventHandler = (*Module)(nil)
)

// Config configures the optional ext-rag-pgvector first-party module.
type Config struct {
	Pool       *pgxpool.Pool
	DirectPool *pgxpool.Pool
	EventBus   drivers.EventBus
	Admission  *memory.Admission
	BlobStore  drivers.BlobStore
	Embedder   contracts.QueryEmbedder
}

// Module is the optional first-party Tier B extension (`ext-rag-pgvector`) that exclusively
// owns `document_chunks` indexing, dual-track FTS + pgvector HNSW hybrid retrieval, and
// event-driven indexing/cleanup for VFS and connector resources.
type Module struct {
	pool       *pgxpool.Pool
	directPool *pgxpool.Pool
	bus        drivers.EventBus
	admission  *memory.Admission
	blobStore  drivers.BlobStore
	store      *Store

	mu       sync.RWMutex
	embedder contracts.QueryEmbedder
	started  bool
	subs     []drivers.Subscription
}

// NewModule constructs the optional ext-rag-pgvector module.
func NewModule(cfg Config) *Module {
	return &Module{
		pool:       cfg.Pool,
		directPool: cfg.DirectPool,
		bus:        cfg.EventBus,
		admission:  cfg.Admission,
		blobStore:  cfg.BlobStore,
		embedder:   cfg.Embedder,
		store:      NewStoreWithPools(cfg.Pool, cfg.DirectPool, cfg.Admission),
	}
}

// SetEmbedder attaches (or detaches when nil) an optional QueryEmbedder for semantic vector indexing.
func (m *Module) SetEmbedder(emb contracts.QueryEmbedder) {
	if m == nil {
		return
	}
	m.mu.Lock()
	m.embedder = emb
	m.mu.Unlock()
}

func (m *Module) resolveEmbedder() contracts.QueryEmbedder {
	if m == nil {
		return nil
	}
	m.mu.RLock()
	emb := m.embedder
	m.mu.RUnlock()
	return emb
}

// Store returns the underlying db.ChunkIndexStore implementation for explicit DI wiring.
func (m *Module) Store() *Store {
	if m == nil {
		return nil
	}
	return m.store
}

// Manifest returns the authoritative v1 extension manifest for ext-rag-pgvector.
func Manifest() extsdk.Manifest {
	return *(&Module{}).Manifest()
}

// ManifestV2 returns the authoritative Cordis v2 manifest for ext-rag-pgvector.
func ManifestV2() extsdk.ManifestV2 {
	v2 := *extsdk.FromManifestV1((&Module{}).Manifest())
	v2.Provides = append(v2.Provides, "cap.rag.pgvector", "cap.chunk_index")
	return v2
}

// Manifest declares the canonical fdbase-extension.json manifest for ext-rag-pgvector.
func (m *Module) Manifest() *extsdk.Manifest {
	return &extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            ModuleID,
		Slug:          ModuleSlug,
		Version:       "1.0.0",
		Name: map[string]string{
			"en":    "PGVector Hybrid RAG Index",
			"zh-CN": "PGVector 混合向量索引插件",
		},
		Description: map[string]string{
			"en":    "Optional first-party chunk indexing & hybrid RRF search plugin owning document_chunks and pgvector HNSW indexes, with graceful FTS degradation on plain PG17.",
			"zh-CN": "可选官方分块与混合向量检索插件，独占管理 document_chunks 与 pgvector HNSW 索引，纯标准 PG17 下自动降级为双轨全文检索。",
		},
		License: "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:      extsdk.TierInProcess,
			Transport: extsdk.TransportBuiltin,
		},
		Storage: &extsdk.StorageSpec{
			PGIsolation: extsdk.IsolationModuleNamespace,
		},
		Events: &extsdk.EventHooks{
			Subscribes: []string{
				extsdk.EventSpaceDeleted,
				extsdk.EventVFSFileDeleted,
				"vfs.entry.deleted",
				"vfs.entry.moved",
				extsdk.EventResourceUpserted,
				extsdk.EventResourceDeleted,
			},
		},
		Permissions: extsdk.Permissions{
			RequiredRole: extsdk.RoleMember,
			Scopes:       []string{"space:read", "kb:index"},
		},
	}
}

// Init probes pgvector availability on the configured pool without requiring pgvector to exist.
func (m *Module) Init(ctx context.Context, _ map[string]any) error {
	if m == nil || m.store == nil {
		return nil
	}
	_ = m.store.HasPGVector(ctx)
	return nil
}

// Start activates event-driven index maintenance cleanly (ChunkIndexStore is injected via Cordis CapChunkIndex).
func (m *Module) Start(_ context.Context) error {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.started {
		return nil
	}

	if m.bus != nil {
		patterns := []string{
			extsdk.EventSpaceDeleted,
			extsdk.EventVFSFileDeleted,
			"vfs.entry.deleted",
			"vfs.entry.moved",
			extsdk.EventResourceUpserted,
			extsdk.EventResourceDeleted,
		}
		subs := make([]drivers.Subscription, 0, len(patterns))
		for _, evtType := range patterns {
			sub, err := m.bus.Subscribe(evtType, func(eCtx context.Context, raw drivers.Event) {
				t := raw.Time
				_ = m.OnEvent(eCtx, &extsdk.DomainEvent{
					SpecVersion:     raw.SpecVersion,
					ID:              raw.ID,
					Type:            raw.Type,
					Source:          raw.Source,
					DataContentType: "application/json",
					OrgID:           raw.OrgID,
					SpaceID:         raw.SpaceID,
					SubjectURI:      raw.SubjectURI,
					Subject:         raw.SubjectURI,
					OccurredAt:      raw.Time,
					Time:            &t,
					Data:            raw.Data,
				})
			})
			if err != nil {
				for _, existing := range subs {
					existing.Unsubscribe()
				}
				return fmt.Errorf("ragpgvector: subscribe %s: %w", evtType, err)
			}
			subs = append(subs, sub)
		}
		m.subs = subs
	}
	m.started = true
	return nil
}

// Stop unsubscribes all event handlers cleanly.
func (m *Module) Stop(_ context.Context) error {
	if m == nil {
		return nil
	}
	m.mu.Lock()
	subs := m.subs
	m.subs = nil
	m.started = false
	m.mu.Unlock()

	for _, sub := range subs {
		if sub != nil {
			sub.Unsubscribe()
		}
	}
	return nil
}

// Health verifies pool reachability and reports pgvector capability status.
func (m *Module) Health(ctx context.Context) extsdk.HealthStatus {
	now := time.Now().UTC()
	if m == nil || m.pool == nil {
		return extsdk.HealthStatus{Healthy: true, State: "ready", Message: "rag-pgvector ready (no db pool)", CheckedAt: now}
	}
	if err := m.pool.Ping(ctx); err != nil {
		return extsdk.HealthStatus{Healthy: false, State: "degraded", Message: err.Error(), CheckedAt: now}
	}
	if m.store != nil && m.store.HasPGVector(ctx) {
		return extsdk.HealthStatus{Healthy: true, State: "ready", Message: "pgvector hybrid HNSW+FTS active", CheckedAt: now}
	}
	return extsdk.HealthStatus{Healthy: true, State: "ready", Message: "pg17 dual-track FTS active (pgvector absent)", CheckedAt: now}
}

// OnEvent reacts to domain lifecycle events (space deletions, file deletions, path moves)
// so chunk rows stay consistent without business modules issuing document_chunks SQL directly.
func (m *Module) OnEvent(ctx context.Context, evt *extsdk.DomainEvent) error {
	if m == nil || m.store == nil || evt == nil {
		return nil
	}
	spaceID := strings.TrimSpace(evt.SpaceID)
	if _, err := uuid.Parse(spaceID); err != nil {
		return nil
	}
	switch evt.Type {
	case extsdk.EventSpaceDeleted:
		return m.store.DeleteByProvider(ctx, spaceID, "")
	case extsdk.EventVFSFileDeleted, "vfs.entry.deleted":
		var payload extsdk.VFSFileDeletedPayload
		if len(evt.Data) > 0 {
			_ = json.Unmarshal(evt.Data, &payload)
		}
		uris := collectDeletedVFSURIs(evt, payload)
		if len(uris) > 0 {
			if _, err := m.store.DeleteByURIs(ctx, spaceID, "vfs", uris); err != nil {
				return err
			}
		}
		if payload.Kind == "folder" && strings.TrimSpace(payload.RelPath) != "" {
			if _, err := m.store.DeleteByRelPathSubtree(ctx, spaceID, "vfs", payload.RelPath); err != nil {
				return err
			}
		}
		return nil
	case "vfs.entry.moved":
		var payload struct {
			FromPath string `json:"from_path"`
			ToPath   string `json:"to_path"`
			Kind     string `json:"kind"`
		}
		if len(evt.Data) > 0 && json.Unmarshal(evt.Data, &payload) == nil && payload.FromPath != "" && payload.ToPath != "" {
			if payload.Kind == "folder" {
				return m.store.RewriteRelPathSubtree(ctx, spaceID, "vfs", payload.FromPath, payload.ToPath)
			}
			return m.store.RewriteRelPath(ctx, spaceID, "vfs", evt.SubjectURI, payload.FromPath, payload.ToPath)
		}
	case extsdk.EventResourceUpserted:
		return m.handleResourceUpserted(ctx, evt, spaceID)
	case extsdk.EventResourceDeleted:
		return m.handleResourceDeleted(ctx, evt, spaceID)
	}
	return nil
}

func (m *Module) handleResourceUpserted(ctx context.Context, evt *extsdk.DomainEvent, spaceID string) error {
	if len(evt.Data) == 0 {
		return nil
	}
	var payload extsdk.ConnectorResourceUpsertedPayload
	if err := json.Unmarshal(evt.Data, &payload); err != nil {
		return nil
	}
	if pSpace := strings.TrimSpace(payload.SpaceID); pSpace != "" && pSpace != spaceID {
		return nil
	}
	uri := strings.TrimSpace(payload.URI)
	if uri == "" {
		uri = strings.TrimSpace(evt.SubjectURI)
	}
	if uri == "" {
		uri = strings.TrimSpace(evt.Subject)
	}
	pluginSlug := strings.TrimPrefix(strings.TrimSpace(payload.PluginSlug), "ext:")
	if pluginSlug == "" && uri != "" {
		if parsed, err := extsdk.ParseURI(uri); err == nil && strings.HasPrefix(strings.ToLower(parsed.Provider), "ext:") {
			pluginSlug = strings.TrimPrefix(strings.TrimSpace(parsed.Provider), "ext:")
		}
	}
	if uri == "" || pluginSlug == "" {
		return nil
	}

	var rawText string
	blobKey := strings.TrimSpace(payload.BlobKey)
	if m.blobStore != nil && blobKey != "" {
		if !isBlobKeyScopedToOrg(evt.OrgID, blobKey) {
			slog.Warn("ragpgvector: rejecting cross-org connector blob_key", "org_id", evt.OrgID, "uri", uri)
			return nil
		}
		if rc, _, err := m.blobStore.Get(ctx, blobKey); err == nil && rc != nil {
			data, rErr := io.ReadAll(io.LimitReader(rc, maxConnectorDocIndexBytes))
			_ = rc.Close()
			if rErr == nil {
				rawText = strings.TrimSpace(string(data))
			}
		}
	}

	sections := chunkConnectorText(payload.Title, payload.RelPath, rawText)
	if len(sections) == 0 {
		return nil
	}

	allowedPrincipals := normalizeStringList(payload.AllowedPrincipals)
	if allowedPrincipals == nil {
		allowedPrincipals = []string{}
	}
	provider := "ext:" + pluginSlug
	emb := m.resolveEmbedder()
	canEmbed := emb != nil && m.store.HasPGVector(ctx)

	chunks := make([]contracts.ChunkRecord, 0, len(sections))
	for i, sec := range sections {
		rec := contracts.ChunkRecord{
			SpaceID:          spaceID,
			SourceProvider:   provider,
			SourceKind:       "doc",
			SourceURI:        uri,
			SourceRev:        strings.TrimSpace(payload.ExternalRev),
			ChunkIndex:       i,
			ParentChunkIndex: -1,
			BlockType:        "paragraph",
			HeadingPath:      sec.headingPath,
			Content:          sec.content,
			AnchorMeta: map[string]any{
				"title":              strings.TrimSpace(payload.Title),
				"rel_path":           strings.TrimSpace(payload.RelPath),
				"external_id":        strings.TrimSpace(payload.ExternalID),
				"external_url":       strings.TrimSpace(payload.ExternalURL),
				"plugin_slug":        pluginSlug,
				"binding_id":         strings.TrimSpace(payload.BindingID),
				"blob_key":           blobKey,
				"allowed_principals": allowedPrincipals,
			},
		}
		if canEmbed {
			if vec, model, dim, ok := emb.EmbedQuery(ctx, evt.OrgID, spaceID, sec.content); ok && len(vec) > 0 {
				rec.Embedding = vec
				rec.EmbeddingModel = model
				rec.EmbeddingDim = dim
			}
		}
		chunks = append(chunks, rec)
	}
	_, err := m.store.ReplaceSourceChunks(ctx, spaceID, provider, uri, chunks)
	return err
}

func (m *Module) handleResourceDeleted(ctx context.Context, evt *extsdk.DomainEvent, spaceID string) error {
	var payload extsdk.ConnectorResourceDeletedPayload
	if len(evt.Data) > 0 {
		_ = json.Unmarshal(evt.Data, &payload)
	}
	if pSpace := strings.TrimSpace(payload.SpaceID); pSpace != "" && pSpace != spaceID {
		return nil
	}
	uri := strings.TrimSpace(payload.URI)
	if uri == "" {
		uri = strings.TrimSpace(evt.SubjectURI)
	}
	if uri == "" {
		uri = strings.TrimSpace(evt.Subject)
	}
	if uri == "" {
		return nil
	}
	pluginSlug := strings.TrimPrefix(strings.TrimSpace(payload.PluginSlug), "ext:")
	if pluginSlug == "" {
		if parsed, err := extsdk.ParseURI(uri); err == nil && strings.HasPrefix(strings.ToLower(parsed.Provider), "ext:") {
			pluginSlug = strings.TrimPrefix(strings.TrimSpace(parsed.Provider), "ext:")
		}
	}
	if pluginSlug == "" {
		return nil
	}
	_, err := m.store.DeleteByURIs(ctx, spaceID, "ext:"+pluginSlug, []string{uri})
	return err
}

func isBlobKeyScopedToOrg(orgID, blobKey string) bool {
	orgID = strings.TrimSpace(orgID)
	if orgID == "" {
		return false
	}
	probe := drivers.CASBlobKey(orgID, "00")
	// probe has form "blobs/<sanitized_org>/00/00" -> verify prefix "blobs/<sanitized_org>/"
	idx := strings.Index(probe, "/00/")
	if idx <= 0 {
		return false
	}
	return strings.HasPrefix(blobKey, probe[:idx+1])
}

type connectorTextChunk struct {
	headingPath string
	content     string
}

func chunkConnectorText(title, relPath, rawText string) []connectorTextChunk {
	title = strings.TrimSpace(title)
	relPath = strings.TrimSpace(relPath)
	rawText = strings.TrimSpace(rawText)
	if rawText == "" {
		fallback := strings.TrimSpace(strings.Join([]string{title, relPath}, " "))
		if fallback == "" {
			return nil
		}
		return []connectorTextChunk{{headingPath: title, content: fallback}}
	}

	var out []connectorTextChunk
	curHeading := title
	var buf strings.Builder
	flush := func() {
		body := strings.TrimSpace(buf.String())
		buf.Reset()
		if body == "" || len(out) >= connectorMaxChunksPerDoc {
			return
		}
		out = append(out, connectorTextChunk{headingPath: curHeading, content: body})
	}

	for _, line := range strings.Split(rawText, "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "#") {
			h := strings.TrimSpace(strings.TrimLeft(trimmed, "#"))
			if h != "" {
				flush()
				if title != "" && !strings.EqualFold(title, h) {
					curHeading = title + " > " + h
				} else {
					curHeading = h
				}
				continue
			}
		}
		if utf8.RuneCountInString(buf.String())+utf8.RuneCountInString(line)+1 > connectorChunkMaxRunes && buf.Len() > 0 {
			flush()
			if len(out) >= connectorMaxChunksPerDoc {
				break
			}
		}
		if buf.Len() > 0 {
			buf.WriteByte('\n')
		}
		buf.WriteString(line)
	}
	flush()
	return out
}

func collectDeletedVFSURIs(evt *extsdk.DomainEvent, payload extsdk.VFSFileDeletedPayload) []string {
	seen := make(map[string]struct{}, len(payload.DeletedFileURIs)+len(payload.DeletedFileIDs)+2)
	out := make([]string, 0, len(payload.DeletedFileURIs)+len(payload.DeletedFileIDs)+2)
	add := func(u string) {
		u = strings.TrimSpace(u)
		if u == "" {
			return
		}
		if _, dup := seen[u]; dup {
			return
		}
		seen[u] = struct{}{}
		out = append(out, u)
	}
	if evt != nil {
		add(evt.SubjectURI)
		add(evt.Subject)
	}
	for _, u := range payload.DeletedFileURIs {
		add(u)
	}
	spaceSlug := strings.TrimSpace(payload.SpaceSlug)
	if spaceSlug != "" {
		if fid := strings.TrimSpace(payload.FileID); fid != "" {
			add(fmt.Sprintf("fdb://%s/vfs/file/%s", spaceSlug, fid))
		}
		for _, fid := range payload.DeletedFileIDs {
			if fid = strings.TrimSpace(fid); fid != "" {
				add(fmt.Sprintf("fdb://%s/vfs/file/%s", spaceSlug, fid))
			}
		}
		for _, rp := range payload.DeletedRelPaths {
			if rp = strings.TrimPrefix(strings.TrimSpace(rp), "/"); rp != "" {
				add(fmt.Sprintf("fdb://%s/vfs/file/%s", spaceSlug, rp))
			}
		}
		if payload.Kind != "folder" {
			if rp := strings.TrimPrefix(strings.TrimSpace(payload.RelPath), "/"); rp != "" {
				add(fmt.Sprintf("fdb://%s/vfs/file/%s", spaceSlug, rp))
			}
		}
	}
	return out
}
