package providers

import (
	"context"
	"fmt"
	"net/url"
	"path/filepath"
	"strings"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// KBSearchProvider adapts core/kb.SearchService (native PG FTS + optional pgvector hybrid RRF)
// into a Cordis SearchProvider.
type KBSearchProvider struct {
	KBSearch *kb.SearchService
	Embedder *kb.GatewayEmbedder
}

func (p *KBSearchProvider) SearchProviderName() string { return "documents" }

func (p *KBSearchProvider) Search(ctx context.Context, _ extsdk.Principal, q extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
	if p == nil || p.KBSearch == nil || strings.TrimSpace(q.Query) == "" {
		return &extsdk.SearchResponse{}, nil
	}
	sc, ok := SearchScopeFromContext(ctx)
	if !ok || len(sc.AllowedSpaceIDs) == 0 {
		return &extsdk.SearchResponse{}, nil
	}

	limit := q.Limit
	if limit <= 0 {
		limit = sc.PerTypeLimit
	}
	if limit <= 0 {
		limit = 12
	}

	searchIn := kb.SearchInput{
		AllowedSpaceIDs: sc.AllowedSpaceIDs,
		Query:           q.Query,
		TopK:            limit * 2,
	}
	if p.Embedder != nil && p.KBSearch.HasPGVector(ctx) {
		scopeSpace := ""
		if len(sc.AllowedSpaceIDs) == 1 {
			scopeSpace = sc.AllowedSpaceIDs[0]
		}
		embCtx, cancelEmb := context.WithTimeout(ctx, 400*time.Millisecond)
		vec, model, dim, embOK := p.Embedder.EmbedQuery(embCtx, sc.OrgID, scopeSpace, q.Query)
		cancelEmb()
		if embOK {
			searchIn.QueryEmbedding = vec
			searchIn.EmbeddingModel = model
			searchIn.EmbeddingDim = dim
		}
	}

	rawHits, err := p.KBSearch.Search(ctx, searchIn)
	if err != nil || len(rawHits) == 0 {
		return &extsdk.SearchResponse{}, err
	}

	hits := make([]extsdk.SearchHit, 0, len(rawHits))
	for _, h := range rawHits {
		sp := sc.SpaceByID[h.SpaceID]
		relPath := ""
		if h.AnchorMeta != nil {
			if rp, ok := h.AnchorMeta["rel_path"].(string); ok {
				relPath = strings.TrimSpace(rp)
			}
		}
		meta := SetHitHints(map[string]any{
			MetaKeyKBChunk: true,
			MetaKeySrcProv: h.SourceProvider,
			MetaKeySrcKind: h.SourceKind,
			MetaKeyRelPath: relPath,
			MetaKeyHeading: h.HeadingPath,
			MetaKeyAnchor:  h.AnchorMeta,
		}, "documents", h.ChunkID, h.SpaceID, "")

		hits = append(hits, extsdk.SearchHit{
			URI:       h.SourceURI,
			Title:     h.HeadingPath,
			Snippet:   h.Snippet,
			Kind:      "document",
			Provider:  "documents",
			SpaceSlug: sp.Slug,
			Score:     h.Score,
			Metadata:  meta,
		})
	}
	return &extsdk.SearchResponse{Hits: hits}, nil
}

// VFSFileResolver resolves `fdb://<space>/(vfs|kb)/file/<id-or-path>` URIs.
type VFSFileResolver struct {
	Store storage.Store
	VFS   *kb.VFSService
}

func (r *VFSFileResolver) CanResolve(uri extsdk.ResourceURI) bool {
	return (uri.Provider == "vfs" || uri.Provider == "kb") && uri.Kind == "file"
}

func (r *VFSFileResolver) ResolveResource(ctx context.Context, _ extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	if r == nil {
		return nil, nil
	}
	sp, ok := LookupSpaceForResolve(ctx, r.Store, uri.Space)
	if !ok {
		return nil, nil
	}

	var fileID, relPath, mimeType, sha, refStatus, snippet string
	var sizeBytes int64
	found := false

	if ext, ok := r.Store.(storage.ExtendedStore); ok {
		if meta, ok2 := ext.LookupSpaceFile(ctx, sp.ID, uri.ResourceID); ok2 && meta != nil {
			found = true
			fileID = meta.ID
			relPath = meta.RelPath
			mimeType = meta.MimeType
			sizeBytes = meta.SizeBytes
			sha = meta.SHA256
			refStatus = meta.RefineryStatus
		}
	}

	if !found && r.VFS != nil {
		if meta, ok2 := r.VFS.LookupSpaceFile(ctx, sp.ID, uri.ResourceID); ok2 && meta != nil {
			found = true
			fileID = meta.ID
			relPath = meta.RelPath
			mimeType = meta.MimeType
			sizeBytes = meta.SizeBytes
			sha = meta.SHA256
			refStatus = meta.RefineryStatus
		}
	}

	if !found && r.VFS != nil {
		vfsTarget := uri.ResourceID
		if unesc, uErr := url.PathUnescape(vfsTarget); uErr == nil && unesc != "" {
			vfsTarget = unesc
		}
		if fc, err := r.VFS.ReadTextFile(ctx, sp.Slug, vfsTarget); err == nil {
			found = true
			relPath = fc.RelPath
			mimeType = fc.MimeType
			sizeBytes = fc.SizeBytes
			snippet = TruncateSnippet(fc.Content, 240)
		}
	}

	if !found {
		return nil, nil
	}

	if snippet == "" && r.VFS != nil && strings.HasPrefix(mimeType, "text/") && sizeBytes <= 256*1024 {
		if raw, _, err := r.VFS.ReadFile(ctx, sp.Slug, relPath); err == nil {
			snippet = TruncateSnippet(string(raw), 240)
		}
	}

	route := fmt.Sprintf("/spaces/%s?file=%s", sp.Slug, relPath)
	if uri.Anchor != "" {
		route += "#" + uri.Anchor
	}
	meta := SetResolveRouteHint(map[string]any{
		"file_id":         fileID,
		"rel_path":        relPath,
		"mime_type":       mimeType,
		"size_bytes":      sizeBytes,
		"sha256":          sha,
		"refinery_status": refStatus,
		"anchor":          uri.Anchor,
	}, route)

	return &extsdk.ResolvedResource{
		URI:       uri.Format(),
		Title:     filepath.Base(relPath),
		Kind:      uri.Kind,
		Provider:  uri.Provider,
		SpaceSlug: sp.Slug,
		MimeType:  mimeType,
		Summary:   snippet,
		Metadata:  meta,
	}, nil
}

// DocumentChunkFallbackResolver is a wildcard fallback resolver checking indexed chunks by URI.
type DocumentChunkFallbackResolver struct {
	Store storage.Store
}

func (r *DocumentChunkFallbackResolver) CanResolve(_ extsdk.ResourceURI) bool { return r != nil && r.Store != nil }

func (r *DocumentChunkFallbackResolver) ResolveResource(ctx context.Context, _ extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	ext, ok := r.Store.(storage.ExtendedStore)
	if !ok {
		return nil, nil
	}
	sp, ok := LookupSpaceForResolve(ctx, r.Store, uri.Space)
	if !ok {
		return nil, nil
	}
	canonical := uri.Format()
	baseURI := canonical
	if idx := strings.IndexByte(baseURI, '#'); idx >= 0 {
		baseURI = baseURI[:idx]
	}
	content, meta, found := ext.LookupDocumentChunkByURI(ctx, sp.ID, canonical, baseURI)
	if !found {
		return nil, nil
	}
	resMeta := make(map[string]any, len(meta)+1)
	for k, v := range meta {
		resMeta[k] = v
	}
	resMeta = SetResolveRouteHint(resMeta, fmt.Sprintf("/spaces/%s", sp.Slug))
	return &extsdk.ResolvedResource{
		URI:       canonical,
		Title:     uri.ResourceID,
		Kind:      uri.Kind,
		Provider:  uri.Provider,
		SpaceSlug: sp.Slug,
		Summary:   TruncateSnippet(content, 220),
		Metadata:  resMeta,
	}, nil
}
