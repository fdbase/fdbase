package providers

import (
	"context"
	"fmt"
	"net/url"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/compose/synergy"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// KBSearchProvider adapts core/kb.SearchService (native PG FTS + optional pgvector hybrid RRF)
// into a Cordis SearchProvider with fine-grained intersection path ACL enforcement.
type KBSearchProvider struct {
	KBSearch *kb.SearchService
	VFS      *kb.VFSService
	Embedder contracts.QueryEmbedder
}

func (p *KBSearchProvider) SearchProviderName() string { return "documents" }

func (p *KBSearchProvider) Search(ctx context.Context, principal extsdk.Principal, q extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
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

	caller := resolveComposeKBCaller(ctx, p.VFS, principal, sc.OrgID)
	callerPrincipals := buildComposeKBCallerPrincipals(sc.AllowedSpaceIDs, sc.OrgID, caller)

	searchIn := kb.SearchInput{
		AllowedSpaceIDs:   sc.AllowedSpaceIDs,
		AllowedPrincipals: callerPrincipals,
		Query:             q.Query,
		TopK:              limit * 2,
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

	permBySpace := make(map[string]string, len(sc.AllowedSpaceIDs))

	hits := make([]extsdk.SearchHit, 0, len(rawHits))
	for _, h := range rawHits {
		if !composeAnchorAllowsPrincipals(h.SourceProvider, h.AnchorMeta, callerPrincipals) {
			continue
		}
		sp := sc.SpaceByID[h.SpaceID]
		relPath := ""
		if h.AnchorMeta != nil {
			if rp, ok := h.AnchorMeta["rel_path"].(string); ok {
				relPath = strings.TrimSpace(rp)
			}
		}
		prov := strings.TrimSpace(h.SourceProvider)
		isVFS := prov == "" || prov == kb.SourceProviderVFS || prov == "kb"
		if p.VFS != nil && (isVFS || relPath != "") {
			if relPath == "" && strings.TrimSpace(h.SourceURI) != "" {
				if parsedURI, uErr := extsdk.ParseURI(h.SourceURI); uErr == nil {
					if meta, ok := p.VFS.LookupSpaceFile(ctx, h.SpaceID, parsedURI.ResourceID); ok && meta != nil {
						relPath = strings.TrimSpace(meta.RelPath)
					}
				}
			}
			// Fail-closed: drop any VFS document hit whose path cannot be verified against intersection ACL.
			if relPath == "" {
				continue
			}
			l1Perm, cached := permBySpace[h.SpaceID]
			if !cached {
				l1Perm = p.resolveSpacePermForSearch(ctx, sp, caller, sc.IsAdminOrOwner)
				permBySpace[h.SpaceID] = l1Perm
			}
			if _, aclErr := p.VFS.EnforcePathACL(ctx, h.SpaceID, relPath, false, caller, l1Perm, kb.ACLPermRead); aclErr != nil {
				continue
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

func (p *KBSearchProvider) resolveSpacePermForSearch(ctx context.Context, sp storage.Space, caller kb.CallerIdentity, isAdmin bool) string {
	if p.VFS == nil {
		return ""
	}
	perm, err := p.VFS.ResolveCallerSpacePermByID(ctx, sp.ID, sp.OrgID, caller)
	if err != nil {
		return ""
	}
	if perm != "" {
		return perm
	}
	if isAdmin && caller.UserID != "" {
		return kb.ACLPermAdmin
	}
	return ""
}

// VFSFileResolver resolves `fdb://<space>/kb/doc/<file_id>[#v<ver>|#sec-<slug>]`,
// `fdb://<space>/kb/collection/<term_or_folder_id>`, and legacy `fdb://<space>/(vfs|kb)/file/<id-or-path>` URIs.
type VFSFileResolver struct {
	Store storage.Store
	VFS   *kb.VFSService
}

func (r *VFSFileResolver) CanResolve(uri extsdk.ResourceURI) bool {
	return (uri.Provider == "vfs" || uri.Provider == "kb") && uri.Kind == "file"
}

func (r *VFSFileResolver) ResolveResource(ctx context.Context, principal extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	if r == nil {
		return nil, nil
	}
	sp, ok, err := resolveSpaceForURI(ctx, r.Store, nil, uri.Space)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, nil
	}

	if uri.Kind == "collection" && r.VFS != nil {
		col, foundCol := r.VFS.LookupCollection(ctx, sp.ID, sp.Slug, uri.ResourceID)
		if !foundCol || col == nil {
			return nil, nil
		}
		if col.Kind == "folder" {
			caller := r.VFS.ResolveCallerIdentity(ctx, principal)
			l1Perm, pErr := r.VFS.ResolveCallerSpacePermByID(ctx, sp.ID, sp.OrgID, caller)
			if pErr != nil {
				return nil, nil
			}
			if _, aclErr := r.VFS.EnforcePathACL(ctx, sp.ID, col.SlugOrPath, true, caller, l1Perm, kb.ACLPermRead); aclErr != nil {
				return nil, nil
			}
		}
		route := fmt.Sprintf("/spaces/%s?collection=%s", sp.Slug, col.ID)
		meta := SetResolveRouteHint(map[string]any{
			"collection_id":   col.ID,
			"collection_kind": col.Kind,
			"slug_or_path":    col.SlugOrPath,
			"canonical_uri":   col.URI,
		}, route)
		return &extsdk.ResolvedResource{
			URI:       uri.Format(),
			Title:     col.Name,
			Kind:      "collection",
			Provider:  uri.Provider,
			SpaceSlug: sp.Slug,
			Summary:   col.Description,
			Metadata:  meta,
		}, nil
	}

	var fileID, relPath, mimeType, sha, refStatus, snippet string
	var sizeBytes int64
	found := false

	if r.VFS != nil {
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
		if isSafeRelativeKBPath(vfsTarget) {
			if st, err := r.VFS.StatFile(ctx, sp.Slug, vfsTarget); err == nil && st != nil {
				found = true
				fileID = st.ID
				relPath = st.RelPath
				mimeType = st.MimeType
				sizeBytes = st.SizeBytes
				sha = st.SHA256
				refStatus = st.RefineryStatus
			}
		}
	}

	if !found {
		return nil, nil
	}

	effPerm := kb.ACLPermAdmin
	if r.VFS != nil {
		caller := r.VFS.ResolveCallerIdentity(ctx, principal)
		l1Perm, pErr := r.VFS.ResolveCallerSpacePermByID(ctx, sp.ID, sp.OrgID, caller)
		if pErr != nil {
			return nil, nil
		}
		eff, aclErr := r.VFS.EnforcePathACL(ctx, sp.ID, relPath, false, caller, l1Perm, kb.ACLPermRead)
		if aclErr != nil {
			// Return Anti-IDOR (nil, nil); DocumentChunkFallbackResolver.CanResolve explicitly
			// excludes "vfs" and "kb" URIs so restricted VFS files can NEVER leak via chunk fallback.
			return nil, nil
		}
		effPerm = eff
	}

	snippet = ""
	if r.VFS != nil && strings.HasPrefix(mimeType, "text/") && sizeBytes <= 256*1024 {
		if fc, err := r.VFS.ReadTextFileForView(ctx, sp.Slug, relPath, effPerm, ""); err == nil {
			snippet = TruncateSnippet(fc.Content, 240)
		}
	}

	route := fmt.Sprintf("/spaces/%s?file=%s", sp.Slug, relPath)
	if uri.Anchor != "" {
		route += "#" + uri.Anchor
	}
	metaMap := map[string]any{
		"file_id":         fileID,
		"rel_path":        relPath,
		"mime_type":       mimeType,
		"size_bytes":      sizeBytes,
		"sha256":          sha,
		"refinery_status": refStatus,
		"anchor":          uri.Anchor,
	}
	if fileID != "" {
		metaMap["canonical_uri"] = kb.BuildDocSourceURI(sp.Slug, fileID)
	}
	meta := SetResolveRouteHint(metaMap, route)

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

// DocumentChunkFallbackResolver is a wildcard fallback resolver checking indexed chunks by URI
// when the optional ext-rag-pgvector ChunkIndexStore is active.
// Enforces Space ACL, VFS PathACL (when VFS is attached), and fail-closed anchor_meta.allowed_principals.
type DocumentChunkFallbackResolver struct {
	Store      storage.Store
	Auth       *auth.Service
	VFS        *kb.VFSService
	ChunkIndex contracts.ChunkIndexStore
}

func (r *DocumentChunkFallbackResolver) CanResolve(uri extsdk.ResourceURI) bool {
	if r == nil || r.Store == nil || r.ChunkIndex == nil {
		return false
	}
	// Never bypass authoritative VFSFileResolver / KBDocResolver PathACL & Anti-IDOR decisions
	// for "vfs" or "kb" URIs via raw document_chunks fallback.
	if uri.Provider == "vfs" || uri.Provider == extsdk.URIProviderKB {
		return false
	}
	return true
}

func (r *DocumentChunkFallbackResolver) ResolveResource(ctx context.Context, principal extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	if !r.CanResolve(uri) {
		return nil, nil
	}
	sp, ok, err := resolveSpaceForURI(ctx, r.Store, r.Auth, uri.Space)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, nil
	}
	if pOrg := strings.TrimSpace(principal.OrgID); pOrg != "" && sp.OrgID != "" && pOrg != sp.OrgID {
		return nil, contracts.ErrSynergyForbidden
	}

	canonical := uri.Format()
	baseURI := canonical
	if idx := strings.IndexByte(baseURI, '#'); idx >= 0 {
		baseURI = baseURI[:idx]
	}
	rec, found := r.ChunkIndex.LookupFirstByURIs(ctx, sp.ID, []string{canonical, baseURI})
	if !found {
		return nil, nil
	}

	caller := resolveComposeKBCaller(ctx, r.VFS, principal, sp.OrgID)
	callerPrincipals := buildComposeKBCallerPrincipals([]string{sp.ID}, sp.OrgID, caller)
	if !composeAnchorAllowsPrincipals(uri.Provider, rec.AnchorMeta, callerPrincipals) {
		return nil, contracts.ErrSynergyForbidden
	}

	if r.VFS != nil {
		relPath := ""
		if rec.AnchorMeta != nil {
			if rp, ok := rec.AnchorMeta["rel_path"].(string); ok {
				relPath = strings.TrimSpace(rp)
			}
		}
		isVFSURI := uri.Provider == "vfs" || uri.Provider == "kb"
		if isVFSURI && relPath == "" {
			if meta, ok := r.VFS.LookupSpaceFile(ctx, sp.ID, uri.ResourceID); ok && meta != nil {
				relPath = strings.TrimSpace(meta.RelPath)
			}
		}
		if isVFSURI || relPath != "" {
			if relPath == "" {
				return nil, contracts.ErrSynergyForbidden
			}
			l1Perm, pErr := r.VFS.ResolveCallerSpacePermByID(ctx, sp.ID, sp.OrgID, caller)
			if pErr != nil {
				return nil, contracts.ErrSynergyForbidden
			}
			if _, aclErr := r.VFS.EnforcePathACL(ctx, sp.ID, relPath, false, caller, l1Perm, kb.ACLPermRead); aclErr != nil {
				return nil, contracts.ErrSynergyForbidden
			}
		}
	}

	resMeta := make(map[string]any, len(rec.AnchorMeta)+1)
	for k, v := range rec.AnchorMeta {
		resMeta[k] = v
	}
	resMeta = SetResolveRouteHint(resMeta, fmt.Sprintf("/spaces/%s", sp.Slug))
	return &extsdk.ResolvedResource{
		URI:       canonical,
		Title:     uri.ResourceID,
		Kind:      uri.Kind,
		Provider:  uri.Provider,
		SpaceSlug: sp.Slug,
		Summary:   TruncateSnippet(rec.Content, 220),
		Metadata:  resMeta,
	}, nil
}

func resolveComposeKBCaller(ctx context.Context, vfs *kb.VFSService, principal extsdk.Principal, fallbackOrgID string) kb.CallerIdentity {
	if vfs != nil {
		c := vfs.ResolveCallerIdentity(ctx, principal)
		if c.OrgID == "" {
			c.OrgID = strings.TrimSpace(fallbackOrgID)
		}
		return c
	}
	c := kb.CallerIdentity{
		OrgID:  strings.TrimSpace(principal.OrgID),
		UserID: strings.TrimSpace(principal.UserID),
		Role:   strings.TrimSpace(principal.Role),
	}
	if p, ok := auth.PrincipalFromContext(ctx); ok {
		if strings.TrimSpace(p.Org.ID) != "" {
			c.OrgID = strings.TrimSpace(p.Org.ID)
		}
		if strings.TrimSpace(p.User.ID) != "" {
			c.UserID = strings.TrimSpace(p.User.ID)
		}
		if strings.TrimSpace(p.User.Role) != "" {
			c.Role = strings.TrimSpace(p.User.Role)
		}
		if p.User.DepartmentID != nil {
			c.DepartmentID = strings.TrimSpace(*p.User.DepartmentID)
		}
	}
	if c.OrgID == "" {
		c.OrgID = strings.TrimSpace(fallbackOrgID)
	}
	return c
}

func buildComposeKBCallerPrincipals(spaceIDs []string, orgID string, caller kb.CallerIdentity) []string {
	seen := make(map[string]struct{}, len(spaceIDs)+4)
	out := make([]string, 0, len(spaceIDs)+4)
	add := func(tok string) {
		tok = strings.TrimSpace(tok)
		if tok == "" {
			return
		}
		if _, exists := seen[tok]; !exists {
			seen[tok] = struct{}{}
			out = append(out, tok)
		}
	}
	for _, sid := range spaceIDs {
		if s := strings.TrimSpace(sid); s != "" {
			add("space:" + s)
		}
	}
	if uid := strings.TrimSpace(caller.UserID); uid != "" {
		add(extsdk.PrincipalPrefixUser + uid)
		effOrg := strings.TrimSpace(caller.OrgID)
		if effOrg == "" {
			effOrg = strings.TrimSpace(orgID)
		}
		if effOrg != "" {
			add(extsdk.PrincipalPrefixOrg + effOrg)
		}
	}
	if did := strings.TrimSpace(caller.DepartmentID); did != "" {
		add(extsdk.PrincipalPrefixDept + did)
	}
	if role := strings.TrimSpace(caller.Role); role != "" {
		add("role:" + role)
	}
	return out
}

func composeAnchorAllowsPrincipals(sourceProvider string, anchor map[string]any, callerPrincipals []string) bool {
	prov := strings.ToLower(strings.TrimSpace(sourceProvider))
	isVFS := prov == "" || prov == kb.SourceProviderVFS || prov == "kb"
	if anchor == nil {
		return isVFS
	}
	raw, exists := anchor["allowed_principals"]
	if !exists || raw == nil {
		return isVFS
	}
	set := make(map[string]struct{}, len(callerPrincipals))
	for _, p := range callerPrincipals {
		set[strings.TrimSpace(p)] = struct{}{}
	}
	switch vals := raw.(type) {
	case []string:
		if len(vals) == 0 {
			return false
		}
		for _, v := range vals {
			t := strings.TrimSpace(v)
			if t == "*" {
				return true
			}
			if _, ok := set[t]; ok {
				return true
			}
		}
		return false
	case []any:
		if len(vals) == 0 {
			return false
		}
		for _, item := range vals {
			if s, ok := item.(string); ok {
				t := strings.TrimSpace(s)
				if t == "*" {
					return true
				}
				if _, ok := set[t]; ok {
					return true
				}
			}
		}
		return false
	default:
		return false
	}
}

// resolveSpaceForURI resolves the space strictly matching uriSpace and enforces Space ACL
// whenever authSvc is non-nil (never trusting a mismatched ResolveScope from another space).
func resolveSpaceForURI(ctx context.Context, store storage.Store, authSvc *auth.Service, uriSpace string) (storage.Space, bool, error) {
	var sp storage.Space
	var found bool
	if sc, ok := ResolveScopeFromContext(ctx); ok && sc.Space.ID != "" && strings.EqualFold(sc.Space.Slug, uriSpace) {
		sp = sc.Space
		found = true
	} else if store != nil && strings.TrimSpace(uriSpace) != "" {
		s, err := store.GetSpaceBySlug(ctx, CurrentOrgID(ctx), uriSpace)
		if err == nil {
			sp = s
			found = true
		}
	}
	if !found {
		return storage.Space{}, false, nil
	}
	if authSvc != nil {
		if _, _, _, err := ResolveCallerSpacePerm(ctx, authSvc, sp.ID); err != nil {
			return storage.Space{}, false, err
		}
	}
	return sp, true, nil
}

func isSafeRelativeKBPath(p string) bool {
	if p == "" || strings.HasPrefix(p, "/") || strings.ContainsRune(p, '\\') {
		return false
	}
	for i := 0; i < len(p); i++ {
		if p[i] < 0x20 || p[i] == 0x7f {
			return false
		}
	}
	for _, seg := range strings.Split(p, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return false
		}
	}
	return true
}

// KBDocResolver resolves Enterprise Knowledge Base `fdb://` URIs while coexisting with
// VFSFileResolver (`vfs/file/<id-or-path>`):
//   - `fdb://<space>/kb/doc/<file_id>[#v<ver>|#sec-<slug>]` (`file_id == space_files.id`)
//   - `fdb://<space>/kb/collection/<term_or_folder_id>`
//   - `fdb://<space>/kb/gap/<gap_id>`
//
// Enforces Space ACL ∩ PathACL and strict cross-space IDOR isolation before leaking any metadata.
type KBDocResolver struct {
	Store storage.Store
	Auth  *auth.Service
	VFS   *kb.VFSService

	mu               sync.RWMutex
	PathACL          contracts.KBPathACLChecker
	CollectionLookup contracts.KBCollectionLookup
	GapLookup        contracts.KBGapLookup
}

// SetPathACL dynamically binds or clears the PathACL checker (safe for concurrent reads).
func (r *KBDocResolver) SetPathACL(c contracts.KBPathACLChecker) {
	if r == nil {
		return
	}
	r.mu.Lock()
	r.PathACL = c
	r.mu.Unlock()
}

// SetCollectionLookup dynamically binds or clears the taxonomy/collection lookup SPI.
func (r *KBDocResolver) SetCollectionLookup(l contracts.KBCollectionLookup) {
	if r == nil {
		return
	}
	r.mu.Lock()
	r.CollectionLookup = l
	r.mu.Unlock()
}

// SetGapLookup dynamically binds or clears the knowledge gap lookup SPI.
func (r *KBDocResolver) SetGapLookup(l contracts.KBGapLookup) {
	if r == nil {
		return
	}
	r.mu.Lock()
	r.GapLookup = l
	r.mu.Unlock()
}

func (r *KBDocResolver) getPathACL() contracts.KBPathACLChecker {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.PathACL
}

func (r *KBDocResolver) getCollectionLookup() contracts.KBCollectionLookup {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.CollectionLookup
}

func (r *KBDocResolver) getGapLookup() contracts.KBGapLookup {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.GapLookup
}

func (r *KBDocResolver) CanResolve(uri extsdk.ResourceURI) bool {
	return uri.Provider == extsdk.URIProviderKB &&
		(uri.Kind == extsdk.URIKindKBDoc || uri.Kind == extsdk.URIKindKBCollection || uri.Kind == extsdk.URIKindKBGap)
}

func (r *KBDocResolver) checkPathACL(ctx context.Context, principal extsdk.Principal, spaceID, relPath, fileID string) error {
	checker := r.getPathACL()
	if checker == nil {
		return nil
	}
	callerUserID := strings.TrimSpace(principal.UserID)
	callerRole := strings.TrimSpace(principal.Role)
	if p, ok := auth.PrincipalFromContext(ctx); ok {
		if strings.TrimSpace(p.User.ID) != "" {
			callerUserID = p.User.ID
		}
		if strings.TrimSpace(p.User.Role) != "" {
			callerRole = p.User.Role
		}
	}
	return checker.CheckPathRead(ctx, spaceID, callerUserID, callerRole, relPath, fileID)
}

func (r *KBDocResolver) ResolveResource(ctx context.Context, principal extsdk.Principal, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	if r == nil {
		return nil, nil
	}
	if err := uri.Validate(); err != nil {
		return nil, fmt.Errorf("%w: %v", storage.ErrInvalid, err)
	}
	sp, ok, err := resolveSpaceForURI(ctx, r.Store, r.Auth, uri.Space)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, nil
	}

	switch uri.Kind {
	case extsdk.URIKindKBDoc:
		return r.resolveDoc(ctx, principal, sp, uri)
	case extsdk.URIKindKBCollection:
		return r.resolveCollection(ctx, principal, sp, uri)
	case extsdk.URIKindKBGap:
		return r.resolveGap(ctx, principal, sp, uri)
	default:
		return nil, nil
	}
}

func (r *KBDocResolver) resolveDoc(ctx context.Context, principal extsdk.Principal, sp storage.Space, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	versionNo, sectionSlug, anchorOK := extsdk.ParseKBDocAnchor(uri.Anchor)
	if !anchorOK {
		return nil, fmt.Errorf("%w: invalid kb doc anchor %q", storage.ErrInvalid, uri.Anchor)
	}
	if r.VFS == nil {
		return nil, nil
	}

	var fileID, relPath, mimeType, sha, refStatus, snippet string
	var sizeBytes int64
	found := false

	if meta, ok := r.VFS.LookupSpaceFile(ctx, sp.ID, uri.ResourceID); ok && meta != nil {
		if err := r.checkPathACL(ctx, principal, sp.ID, meta.RelPath, meta.ID); err != nil {
			return nil, err
		}
		found = true
		fileID = meta.ID
		relPath = meta.RelPath
		mimeType = meta.MimeType
		sizeBytes = meta.SizeBytes
		sha = meta.SHA256
		refStatus = meta.RefineryStatus
	} else {
		if r.VFS.Pool() != nil {
			if _, parseErr := uuid.Parse(uri.ResourceID); parseErr == nil {
				return nil, nil
			}
		}
		vfsTarget := uri.ResourceID
		if unesc, uErr := url.PathUnescape(vfsTarget); uErr == nil && unesc != "" {
			vfsTarget = unesc
		}
		if !isSafeRelativeKBPath(vfsTarget) {
			return nil, fmt.Errorf("%w: unsafe kb doc path %q", storage.ErrInvalid, uri.ResourceID)
		}
		// Enforce PathACL BEFORE reading file content to guarantee zero unauthorized leakage.
		if err := r.checkPathACL(ctx, principal, sp.ID, vfsTarget, ""); err != nil {
			return nil, err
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

	effPerm := kb.ACLPermAdmin
	if r.getPathACL() == nil && r.VFS != nil {
		caller := r.VFS.ResolveCallerIdentity(ctx, principal)
		l1Perm, pErr := r.VFS.ResolveCallerSpacePermByID(ctx, sp.ID, sp.OrgID, caller)
		if pErr != nil {
			return nil, nil
		}
		eff, aclErr := r.VFS.EnforcePathACL(ctx, sp.ID, relPath, false, caller, l1Perm, kb.ACLPermRead)
		if aclErr != nil {
			return nil, contracts.ErrSynergyForbidden
		}
		effPerm = eff
	}

	if snippet == "" && strings.HasPrefix(mimeType, "text/") && sizeBytes <= 256*1024 {
		if fc, err := r.VFS.ReadTextFileForView(ctx, sp.Slug, relPath, effPerm, ""); err == nil {
			snippet = TruncateSnippet(fc.Content, 240)
		}
	}

	route := fmt.Sprintf("/spaces/%s?file=%s", sp.Slug, relPath)
	if uri.Anchor != "" {
		route += "#" + uri.Anchor
	}
	meta := map[string]any{
		"file_id":         fileID,
		"rel_path":        relPath,
		"mime_type":       mimeType,
		"size_bytes":      sizeBytes,
		"sha256":          sha,
		"refinery_status": refStatus,
		"anchor":          uri.Anchor,
	}
	if versionNo > 0 {
		meta["version_no"] = versionNo
	}
	if sectionSlug != "" {
		meta["section_slug"] = sectionSlug
	}
	meta = SetResolveRouteHint(meta, route)

	return &extsdk.ResolvedResource{
		URI:       uri.Format(),
		Title:     filepath.Base(relPath),
		Kind:      extsdk.URIKindKBDoc,
		Provider:  extsdk.URIProviderKB,
		SpaceSlug: sp.Slug,
		MimeType:  mimeType,
		Summary:   snippet,
		Metadata:  meta,
	}, nil
}

func (r *KBDocResolver) resolveCollection(ctx context.Context, principal extsdk.Principal, sp storage.Space, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	if lookup := r.getCollectionLookup(); lookup != nil {
		col, found, err := lookup.LookupKBCollection(ctx, sp.ID, uri.ResourceID)
		if err != nil {
			return nil, err
		}
		if found && col != nil {
			if col.SpaceID != "" && col.SpaceID != sp.ID {
				return nil, nil
			}
			if err := r.checkPathACL(ctx, principal, sp.ID, col.RelPath, col.ID); err != nil {
				return nil, err
			}
			title := strings.TrimSpace(col.Name)
			if title == "" {
				title = col.Slug
			}
			if title == "" {
				title = col.ID
			}
			colKind := strings.TrimSpace(col.Kind)
			if colKind == "" {
				colKind = "taxonomy"
			}
			route := fmt.Sprintf("/spaces/%s?collection=%s", sp.Slug, col.ID)
			if col.RelPath != "" {
				route = fmt.Sprintf("/spaces/%s?path=%s", sp.Slug, col.RelPath)
			}
			meta := SetResolveRouteHint(map[string]any{
				"collection_id":   col.ID,
				"slug":            col.Slug,
				"rel_path":        col.RelPath,
				"collection_kind": colKind,
				"acl_level":       col.ACLLevel,
				"doc_count":       col.DocCount,
			}, route)
			return &extsdk.ResolvedResource{
				URI:       uri.Format(),
				Title:     title,
				Kind:      extsdk.URIKindKBCollection,
				Provider:  extsdk.URIProviderKB,
				SpaceSlug: sp.Slug,
				Summary:   TruncateSnippet(col.Description, 240),
				Metadata:  meta,
			}, nil
		}
	}

	if r.VFS == nil {
		return nil, nil
	}
	folderTarget := uri.ResourceID
	if unesc, uErr := url.PathUnescape(folderTarget); uErr == nil && unesc != "" {
		folderTarget = unesc
	}
	if !isSafeRelativeKBPath(folderTarget) {
		return nil, fmt.Errorf("%w: unsafe kb collection path %q", storage.ErrInvalid, uri.ResourceID)
	}
	if err := r.checkPathACL(ctx, principal, sp.ID, folderTarget, ""); err != nil {
		return nil, err
	}

	parentDir := path.Dir(folderTarget)
	if parentDir == "." {
		parentDir = ""
	}
	listing, err := r.VFS.ListTreeChildren(ctx, sp.Slug, parentDir, false)
	if err != nil || listing == nil {
		return nil, nil
	}
	for _, entry := range listing.Entries {
		if !entry.IsDir {
			continue
		}
		if entry.RelPath == folderTarget || (entry.ID != "" && entry.ID == uri.ResourceID) {
			if err := r.checkPathACL(ctx, principal, sp.ID, entry.RelPath, entry.ID); err != nil {
				return nil, err
			}
			meta := SetResolveRouteHint(map[string]any{
				"collection_id":   entry.ID,
				"rel_path":        entry.RelPath,
				"collection_kind": "folder",
				"child_count":     entry.ChildCount,
			}, fmt.Sprintf("/spaces/%s?path=%s", sp.Slug, entry.RelPath))
			return &extsdk.ResolvedResource{
				URI:       uri.Format(),
				Title:     entry.Name,
				Kind:      extsdk.URIKindKBCollection,
				Provider:  extsdk.URIProviderKB,
				SpaceSlug: sp.Slug,
				Metadata:  meta,
			}, nil
		}
	}
	return nil, nil
}

func (r *KBDocResolver) resolveGap(ctx context.Context, principal extsdk.Principal, sp storage.Space, uri extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	lookup := r.getGapLookup()
	if lookup == nil {
		return nil, nil
	}
	gap, found, err := lookup.LookupKBGap(ctx, sp.ID, uri.ResourceID)
	if err != nil {
		return nil, err
	}
	if !found || gap == nil {
		return nil, nil
	}
	if gap.SpaceID != "" && gap.SpaceID != sp.ID {
		return nil, nil
	}
	if err := r.checkPathACL(ctx, principal, sp.ID, gap.RelPath, gap.ID); err != nil {
		return nil, err
	}
	title := strings.TrimSpace(gap.Topic)
	if title == "" {
		title = strings.TrimSpace(gap.Query)
	}
	if title == "" {
		title = gap.ID
	}
	summary := strings.TrimSpace(gap.Summary)
	if summary == "" {
		summary = gap.Query
	}
	meta := SetResolveRouteHint(map[string]any{
		"gap_id":     gap.ID,
		"query":      gap.Query,
		"topic":      gap.Topic,
		"status":     gap.Status,
		"miss_count": gap.MissCount,
		"owner_id":   gap.OwnerID,
		"acl_level":  gap.ACLLevel,
	}, fmt.Sprintf("/spaces/%s/kb/gaps/%s", sp.Slug, gap.ID))
	return &extsdk.ResolvedResource{
		URI:       uri.Format(),
		Title:     title,
		Kind:      extsdk.URIKindKBGap,
		Provider:  extsdk.URIProviderKB,
		SpaceSlug: sp.Slug,
		Summary:   TruncateSnippet(summary, 240),
		Metadata:  meta,
	}, nil
}

// RegisterKBDocResolverInScope mounts KBDocResolver onto Cordis Scope s and dynamically injects
// optional KB-1 / KB-5 L2 SPI bridges (PathACL, CollectionLookup, GapLookup) with LIFO cleanup.
func RegisterKBDocResolverInScope(s *extruntime.Scope, store storage.Store, authSvc *auth.Service, vfsSvc *kb.VFSService) *KBDocResolver {
	if s == nil {
		return nil
	}
	res := &KBDocResolver{Store: store, Auth: authSvc, VFS: vfsSvc}
	s.RegisterResolver([]string{extsdk.URIProviderKB}, res)
	extruntime.Inject(s, synergy.CapKBPathACLChecker, func(child *extruntime.Scope, c contracts.KBPathACLChecker) error {
		res.SetPathACL(c)
		child.Defer(func(context.Context) error { res.SetPathACL(nil); return nil })
		return nil
	})
	extruntime.Inject(s, synergy.CapKBCollectionLookup, func(child *extruntime.Scope, l contracts.KBCollectionLookup) error {
		res.SetCollectionLookup(l)
		child.Defer(func(context.Context) error { res.SetCollectionLookup(nil); return nil })
		return nil
	})
	extruntime.Inject(s, synergy.CapKBGapLookup, func(child *extruntime.Scope, l contracts.KBGapLookup) error {
		res.SetGapLookup(l)
		child.Defer(func(context.Context) error { res.SetGapLookup(nil); return nil })
		return nil
	})
	return res
}
