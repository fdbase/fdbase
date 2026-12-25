package kb

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
)

const (
	maxFolderDisplayTitleRunes = 200
	maxFolderSummaryRunes      = 2000
)

// StorefrontFileInfo describes the resolved storefront Markdown file (e.g. README.md or explicit file).
type StorefrontFileInfo struct {
	FileID             string    `json:"file_id,omitempty"`
	RelPath            string    `json:"rel_path"`
	Name               string    `json:"name"`
	SHA256             string    `json:"sha256,omitempty"`
	SizeBytes          int64     `json:"size_bytes"`
	UpdatedAt          time.Time `json:"updated_at"`
	LifecycleStatus    string    `json:"lifecycle_status"`
	PublishedVersionNo *int      `json:"published_version_no,omitempty"`
	CandidateVersionNo *int      `json:"candidate_version_no,omitempty"`
	ReviewState        string    `json:"review_state"`
	AuthorityTier      string    `json:"authority_tier"`
}

// StorefrontSubfolder summarizes a direct child folder rendered inside a folder storefront.
type StorefrontSubfolder struct {
	RelPath         string    `json:"rel_path"`
	Name            string    `json:"name"`
	DisplayTitle    string    `json:"display_title"`
	Summary         string    `json:"summary"`
	ChildCount      int       `json:"child_count"`
	HasStorefront   bool      `json:"has_storefront"`
	Pinned          bool      `json:"pinned"`
	PortalVisible   bool      `json:"portal_visible"`
	PortalSortOrder int       `json:"portal_sort_order"`
	UpdatedAt       time.Time `json:"updated_at"`
}

// StorefrontItem summarizes a direct child handbook (.md) or source file inside a folder storefront.
type StorefrontItem struct {
	ID                 string    `json:"id,omitempty"`
	Name               string    `json:"name"`
	RelPath            string    `json:"rel_path"`
	ItemKind           string    `json:"item_kind"` // "handbook" | "source_file"
	MimeType           string    `json:"mime_type"`
	SizeBytes          int64     `json:"size_bytes"`
	Pinned             bool      `json:"pinned"`
	LifecycleStatus    string    `json:"lifecycle_status"`
	ReviewState        string    `json:"review_state"`
	AuthorityTier      string    `json:"authority_tier"`
	PublishedVersionNo *int      `json:"published_version_no,omitempty"`
	ACLRestricted      bool      `json:"acl_restricted"`
	UpdatedAt          time.Time `json:"updated_at"`
}

// FolderStorefront is the payload returned by GET /api/v1/spaces/{slug}/folders/storefront.
type FolderStorefront struct {
	SpaceSlug          string                `json:"space_slug"`
	FolderPath         string                `json:"folder_path"`
	FolderName         string                `json:"folder_name"`
	IsRoot             bool                  `json:"is_root"`
	View               string                `json:"view"` // "published" | "draft"
	CanEdit            bool                  `json:"can_edit"`
	DisplayTitle       string                `json:"display_title"`
	Summary            string                `json:"summary"`
	StorefrontFilePath string                `json:"storefront_file_path"`
	PortalVisible      bool                  `json:"portal_visible"`
	PortalSortOrder    int                   `json:"portal_sort_order"`
	HasStorefront      bool                  `json:"has_storefront"`
	StorefrontFile     *StorefrontFileInfo   `json:"storefront_file,omitempty"`
	ContentMD          string                `json:"content_md"`
	Subfolders         []StorefrontSubfolder `json:"subfolders"`
	Handbooks          []StorefrontItem      `json:"handbooks"`
	SourceFiles        []StorefrontItem      `json:"source_files"`
}

// FolderMeta is the persisted metadata record returned by PATCH /api/v1/spaces/{slug}/folders/meta.
type FolderMeta struct {
	ID                 string    `json:"id"`
	SpaceSlug          string    `json:"space_slug"`
	RelPath            string    `json:"rel_path"`
	ParentPath         string    `json:"parent_path"`
	DisplayTitle       string    `json:"display_title"`
	Summary            string    `json:"summary"`
	StorefrontFilePath string    `json:"storefront_file_path"`
	PortalVisible      bool      `json:"portal_visible"`
	PortalSortOrder    int       `json:"portal_sort_order"`
	UpdatedAt          time.Time `json:"updated_at"`
}

// PatchFolderMetaInput configures PATCH /api/v1/spaces/{slug}/folders/meta.
type PatchFolderMetaInput struct {
	Path               string  `json:"path"`
	DisplayTitle       *string `json:"display_title,omitempty"`
	Summary            *string `json:"summary,omitempty"`
	StorefrontFilePath *string `json:"storefront_file_path,omitempty"`
	PortalVisible      *bool   `json:"portal_visible,omitempty"`
	PortalSortOrder    *int    `json:"portal_sort_order,omitempty"`
}

type folderMetaRow struct {
	DisplayTitle       string
	Summary            string
	StorefrontFilePath string
	PortalVisible      bool
	PortalSortOrder    int
}

func isMarkdownHandbook(name, mimeType string) bool {
	ext := strings.ToLower(path.Ext(strings.TrimSpace(name)))
	switch ext {
	case ".md", ".markdown", ".mdx":
		return true
	}
	mt := strings.ToLower(strings.TrimSpace(mimeType))
	return mt == "text/markdown" || strings.HasPrefix(mt, "text/markdown;")
}

func isUnpublishedWIP(lifecycleStatus string, publishedVersionNo *int) bool {
	if publishedVersionNo != nil && *publishedVersionNo > 0 {
		return false
	}
	return lifecycleStatus == LifecycleDraft || lifecycleStatus == LifecycleInReview
}

func storefrontCandidateRank(name string) int {
	switch strings.ToLower(strings.TrimSpace(name)) {
	case "readme.md":
		return 1
	case "index.md":
		return 2
	case "_index.md":
		return 3
	default:
		return 0
	}
}

func resolveExplicitStorefrontPath(normFolder, raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	if !strings.Contains(trimmed, "/") && normFolder != "" {
		trimmed = normFolder + "/" + trimmed
	}
	clean, err := sanitizeRelPath(trimmed, false)
	if err != nil {
		return "", fmt.Errorf("%w: invalid storefront_file_path: %v", ErrInvalidInput, err)
	}
	if parentOfRelPath(clean) != normFolder {
		return "", fmt.Errorf("%w: storefront_file_path must reside directly inside folder %q", ErrInvalidInput, normFolder)
	}
	return clean, nil
}

// GetFolderStorefront returns the folder storefront metadata, resolved README/index/explicit
// storefront Markdown body, and ACL-filtered direct child subfolders, handbooks, and source files.
//
// Security & architectural invariants:
//   - Space root ("") NEVER reads or inserts a rel_path='' row in space_folders (avoiding
//     parent_path self-cycle); it reuses spaces.name / spaces.description + root README.md/index.md.
//   - Strictly enforces EnforcePathACL on the target folder, storefront file, and all direct children.
//   - Strictly enforces dual-track read-only isolation: when requestedView=="published" OR caller
//     lacks PermWrite on the folder/file, unpublished WIP drafts are NEVER exposed and published
//     documents always serve their published snapshot (never candidate WIP edits).
func (s *VFSService) GetFolderStorefront(
	ctx context.Context,
	spaceSlug, folderPath, requestedView string,
	caller CallerIdentity,
	l1SpacePerm string,
) (*FolderStorefront, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	normPath, err := normalizeParentPath(folderPath)
	if err != nil {
		return nil, err
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}

	dirEffPerm, err := s.EnforcePathACL(ctx, space.ID, normPath, true, caller, l1SpacePerm, ACLPermRead)
	if err != nil {
		return nil, err
	}

	canEdit := aclPermRank(dirEffPerm) >= aclPermRank(ACLPermWrite)
	wantPublished := strings.EqualFold(strings.TrimSpace(requestedView), "published") || !canEdit
	effectiveView := "draft"
	if wantPublished {
		effectiveView = "published"
	}

	var (
		folderName             string
		displayTitle           string
		summary                string
		explicitStorefrontPath string
		portalVisible          = true
		portalSortOrder        = 0
	)

	if normPath == "" {
		// Space root: reuse spaces.name / spaces.description directly (never query space_folders for '').
		folderName = strings.TrimSpace(space.Name)
		if folderName == "" {
			folderName = space.Slug
		}
		displayTitle = folderName
		summary = strings.TrimSpace(space.Description)
	} else {
		folderName = path.Base(normPath)
		meta, found, mErr := s.lookupFolderMeta(ctx, space, normPath)
		if mErr != nil {
			return nil, mErr
		}
		if !found {
			exists, eErr := s.folderExistsAnywhere(ctx, space, normPath)
			if eErr != nil {
				return nil, eErr
			}
			if !exists {
				return nil, fmt.Errorf("%w: %s", ErrFolderNotFound, normPath)
			}
			displayTitle = folderName
		} else {
			displayTitle = strings.TrimSpace(meta.DisplayTitle)
			if displayTitle == "" {
				displayTitle = folderName
			}
			summary = meta.Summary
			explicitStorefrontPath = strings.TrimSpace(meta.StorefrontFilePath)
			portalVisible = meta.PortalVisible
			portalSortOrder = meta.PortalSortOrder
		}
	}

	listing, err := s.ListTreeChildrenForCaller(ctx, space.Slug, normPath, true, caller, l1SpacePerm)
	if err != nil {
		return nil, err
	}

	// Build candidate list in resolution order:
	// 1. Explicit storefront_file_path (subfolder only)
	// 2. README.md -> index.md -> _index.md (case-insensitive)
	candidates := make([]string, 0, 4)
	seenCand := make(map[string]struct{}, 4)
	addCandidate := func(rel string) {
		rel = strings.TrimSpace(rel)
		if rel == "" {
			return
		}
		key := strings.ToLower(rel)
		if _, dup := seenCand[key]; dup {
			return
		}
		seenCand[key] = struct{}{}
		candidates = append(candidates, rel)
	}

	if explicitStorefrontPath != "" {
		if resolved, rErr := resolveExplicitStorefrontPath(normPath, explicitStorefrontPath); rErr == nil {
			addCandidate(resolved)
		}
	}

	type rankedEntry struct {
		rank    int
		relPath string
	}
	var fallbackCands []rankedEntry
	for _, entry := range listing.Entries {
		if entry.IsDir {
			continue
		}
		if r := storefrontCandidateRank(entry.Name); r > 0 {
			fallbackCands = append(fallbackCands, rankedEntry{rank: r, relPath: entry.RelPath})
		}
	}
	sort.Slice(fallbackCands, func(i, j int) bool {
		if fallbackCands[i].rank != fallbackCands[j].rank {
			return fallbackCands[i].rank < fallbackCands[j].rank
		}
		return fallbackCands[i].relPath < fallbackCands[j].relPath
	})
	for _, fc := range fallbackCands {
		addCandidate(fc.relPath)
	}

	var (
		resolvedStorefrontPath string
		storefrontFileInfo     *StorefrontFileInfo
		contentMD              string
	)
	for _, candPath := range candidates {
		info, content, ok, loadErr := s.loadStorefrontFile(ctx, space, candPath, wantPublished, caller, l1SpacePerm)
		if loadErr != nil {
			continue
		}
		if ok {
			resolvedStorefrontPath = candPath
			storefrontFileInfo = info
			contentMD = content
			break
		}
	}

	// Collect child subfolders and files (filtering out resolved storefront file & WIP drafts in published view).
	var subfolderEntries []TreeEntry
	subfolderPaths := make([]string, 0)
	handbooks := make([]StorefrontItem, 0)
	sourceFiles := make([]StorefrontItem, 0)

	for _, entry := range listing.Entries {
		if entry.IsDir {
			subfolderEntries = append(subfolderEntries, entry)
			subfolderPaths = append(subfolderPaths, entry.RelPath)
			continue
		}
		if resolvedStorefrontPath != "" && strings.EqualFold(entry.RelPath, resolvedStorefrontPath) {
			continue
		}
		if wantPublished && isUnpublishedWIP(entry.LifecycleStatus, entry.PublishedVersionNo) {
			continue
		}

		lifecycle := entry.LifecycleStatus
		if lifecycle == "" {
			lifecycle = LifecyclePublished
		} else if wantPublished && entry.PublishedVersionNo != nil && *entry.PublishedVersionNo > 0 &&
			(lifecycle == LifecycleDraft || lifecycle == LifecycleInReview) {
			lifecycle = LifecyclePublished
		}
		reviewState := entry.ReviewState
		if reviewState == "" {
			reviewState = ReviewStateOK
		}
		authorityTier := entry.AuthorityTier
		if authorityTier == "" {
			authorityTier = AuthorityTierStandard
		}

		item := StorefrontItem{
			ID:                 entry.ID,
			Name:               entry.Name,
			RelPath:            entry.RelPath,
			MimeType:           entry.MimeType,
			SizeBytes:          entry.SizeBytes,
			Pinned:             entry.Pinned,
			LifecycleStatus:    lifecycle,
			ReviewState:        reviewState,
			AuthorityTier:      authorityTier,
			PublishedVersionNo: entry.PublishedVersionNo,
			ACLRestricted:      entry.ACLRestricted,
			UpdatedAt:          entry.UpdatedAt,
		}
		if isMarkdownHandbook(entry.Name, entry.MimeType) {
			item.ItemKind = "handbook"
			handbooks = append(handbooks, item)
		} else {
			item.ItemKind = "source_file"
			sourceFiles = append(sourceFiles, item)
		}
	}

	subfolders := s.buildStorefrontSubfolders(ctx, space, subfolderEntries, subfolderPaths, wantPublished, caller, l1SpacePerm)

	return &FolderStorefront{
		SpaceSlug:          space.Slug,
		FolderPath:         normPath,
		FolderName:         folderName,
		IsRoot:             normPath == "",
		View:               effectiveView,
		CanEdit:            canEdit,
		DisplayTitle:       displayTitle,
		Summary:            summary,
		StorefrontFilePath: explicitStorefrontPath,
		PortalVisible:      portalVisible,
		PortalSortOrder:    portalSortOrder,
		HasStorefront:      storefrontFileInfo != nil,
		StorefrontFile:     storefrontFileInfo,
		ContentMD:          contentMD,
		Subfolders:         subfolders,
		Handbooks:          handbooks,
		SourceFiles:        sourceFiles,
	}, nil
}

func (s *VFSService) loadStorefrontFile(
	ctx context.Context,
	space spaceRecord,
	relPath string,
	wantPublished bool,
	caller CallerIdentity,
	l1SpacePerm string,
) (*StorefrontFileInfo, string, bool, error) {
	fileEffPerm, err := s.EnforcePathACL(ctx, space.ID, relPath, false, caller, l1SpacePerm, ACLPermRead)
	if err != nil {
		return nil, "", false, err
	}

	effectiveWantPublished := wantPublished || aclPermRank(fileEffPerm) < aclPermRank(ACLPermWrite)

	var (
		fileID         string
		lifecycle      = LifecyclePublished
		reviewState    = ReviewStateOK
		authorityTier  = AuthorityTierStandard
		publishedVer   *int
		candidateVer   *int
		hasGovRow      bool
		publishedSHA   string
		hasPublishedAt bool
		publishedAt    time.Time
	)

	if s.pool != nil {
		sf, deletedOnly, mErr := s.lookupFileMeta(ctx, space, relPath)
		if mErr == nil && !deletedOnly && sf != nil {
			fileID = sf.ID
			if s.hasGovernanceTables(ctx) {
				var (
					pubVer sql.NullInt32
					candV  sql.NullInt32
					pubAt  sql.NullTime
					ls     string
					rs     string
					at     string
					pubSHA string
				)
				gErr := s.pool.QueryRow(ctx, `
					SELECT lifecycle_status, published_version_no, published_sha256, published_at,
					       candidate_version_no, review_state, authority_tier
					FROM kb_doc_governance
					WHERE file_id = $1::uuid
				`, sf.ID).Scan(&ls, &pubVer, &pubSHA, &pubAt, &candV, &rs, &at)
				if gErr == nil {
					hasGovRow = true
					lifecycle = ls
					reviewState = rs
					authorityTier = at
					publishedSHA = pubSHA
					if pubVer.Valid && pubVer.Int32 > 0 {
						v := int(pubVer.Int32)
						publishedVer = &v
					}
					if candV.Valid && candV.Int32 > 0 {
						v := int(candV.Int32)
						candidateVer = &v
					}
					if pubAt.Valid {
						hasPublishedAt = true
						publishedAt = pubAt.Time.UTC()
					}
				}
			}
		}
	}

	// Dual-track hard guard: NEVER expose unpublished WIP draft in published/read-only view!
	if effectiveWantPublished && hasGovRow && isUnpublishedWIP(lifecycle, publishedVer) {
		return nil, "", false, nil
	}

	readView := "draft"
	if effectiveWantPublished {
		readView = "published"
	}
	fc, err := s.ReadTextFileForView(ctx, space.Slug, relPath, fileEffPerm, readView)
	if err != nil {
		return nil, "", false, err
	}

	displayLifecycle := lifecycle
	displaySHA := fc.SHA256
	displayUpdated := fc.UpdatedAt
	if effectiveWantPublished && publishedVer != nil {
		if displayLifecycle == LifecycleDraft || displayLifecycle == LifecycleInReview {
			displayLifecycle = LifecyclePublished
		}
		if publishedSHA != "" {
			displaySHA = publishedSHA
		}
		if hasPublishedAt {
			displayUpdated = publishedAt
		}
	}

	info := &StorefrontFileInfo{
		FileID:             fileID,
		RelPath:            fc.RelPath,
		Name:               filepath.Base(fc.RelPath),
		SHA256:             displaySHA,
		SizeBytes:          fc.SizeBytes,
		UpdatedAt:          displayUpdated,
		LifecycleStatus:    displayLifecycle,
		PublishedVersionNo: publishedVer,
		CandidateVersionNo: candidateVer,
		ReviewState:        reviewState,
		AuthorityTier:      authorityTier,
	}
	return info, fc.Content, true, nil
}

func (s *VFSService) lookupFolderMeta(ctx context.Context, space spaceRecord, normPath string) (folderMetaRow, bool, error) {
	if s.pool == nil || normPath == "" {
		return folderMetaRow{}, false, nil
	}
	var row folderMetaRow
	err := s.pool.QueryRow(ctx, `
		SELECT COALESCE(display_title, ''), COALESCE(summary, ''), COALESCE(storefront_file_path, ''),
		       COALESCE(portal_visible, true), COALESCE(portal_sort_order, 0)
		FROM space_folders
		WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
		LIMIT 1
	`, space.ID, normPath).Scan(
		&row.DisplayTitle, &row.Summary, &row.StorefrontFilePath, &row.PortalVisible, &row.PortalSortOrder,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return folderMetaRow{}, false, nil
		}
		return folderMetaRow{}, false, fmt.Errorf("kb: lookup folder meta %q: %w", normPath, err)
	}
	return row, true, nil
}

func (s *VFSService) folderExistsAnywhere(ctx context.Context, space spaceRecord, normPath string) (bool, error) {
	if normPath == "" {
		return true, nil
	}
	if s.pool != nil {
		likePrefix := escapeLikePrefix(normPath) + "/%"
		var exists bool
		err := s.pool.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM space_folders
				WHERE space_id = $1::uuid AND deleted_at IS NULL AND (rel_path = $2 OR rel_path LIKE $3 ESCAPE '\')
			) OR EXISTS(
				SELECT 1 FROM space_files
				WHERE space_id = $1::uuid AND deleted_at IS NULL AND (parent_path = $2 OR rel_path LIKE $3 ESCAPE '\')
			)
		`, space.ID, normPath, likePrefix).Scan(&exists)
		if err != nil {
			return false, fmt.Errorf("kb: check folder existence %q: %w", normPath, err)
		}
		if exists {
			return true, nil
		}
	}
	handle, err := s.getSpaceHandleForSpace(space)
	if err == nil {
		if info, sErr := handle.storage.Stat(ctx, normPath); sErr == nil && info.IsDir {
			return true, nil
		}
	}
	return false, nil
}

func (s *VFSService) buildStorefrontSubfolders(
	ctx context.Context,
	space spaceRecord,
	entries []TreeEntry,
	paths []string,
	wantPublished bool,
	caller CallerIdentity,
	l1SpacePerm string,
) []StorefrontSubfolder {
	if len(entries) == 0 {
		return []StorefrontSubfolder{}
	}

	metaByPath := make(map[string]folderMetaRow, len(paths))
	hasStorefrontByPath := make(map[string]bool, len(paths))

	if s.pool != nil && len(paths) > 0 {
		rows, err := s.pool.Query(ctx, `
			SELECT rel_path, COALESCE(display_title, ''), COALESCE(summary, ''),
			       COALESCE(storefront_file_path, ''), COALESCE(portal_visible, true),
			       COALESCE(portal_sort_order, 0)
			FROM space_folders
			WHERE space_id = $1::uuid AND deleted_at IS NULL AND rel_path = ANY($2::text[])
		`, space.ID, paths)
		if err == nil {
			defer rows.Close()
			for rows.Next() {
				var rp string
				var m folderMetaRow
				if sErr := rows.Scan(&rp, &m.DisplayTitle, &m.Summary, &m.StorefrontFilePath, &m.PortalVisible, &m.PortalSortOrder); sErr == nil {
					metaByPath[rp] = m
				}
			}
		}

		// P1-1: Push storefront candidate resolution down into PG17 using DISTINCT ON (sf.parent_path)
		// filtering ONLY README.md / index.md / _index.md or explicit storefront_file_path — turning a
		// 100k-file subtree scan into <= len(paths) rows!
		explicitPaths := make([]string, 0)
		for parentPath, m := range metaByPath {
			if strings.TrimSpace(m.StorefrontFilePath) != "" {
				if expPath, rErr := resolveExplicitStorefrontPath(parentPath, m.StorefrontFilePath); rErr == nil && expPath != "" {
					explicitPaths = append(explicitPaths, strings.ToLower(expPath))
				}
			}
		}
		policies, _ := s.loadSpaceRestrictedPolicies(ctx, space.ID)

		var sfQuery string
		if s.hasGovernanceTables(ctx) {
			sfQuery = `
				SELECT DISTINCT ON (sf.parent_path)
				       sf.parent_path, sf.rel_path,
				       COALESCE(g.lifecycle_status, ''), g.published_version_no
				FROM space_files sf
				LEFT JOIN kb_doc_governance g ON g.file_id = sf.id
				WHERE sf.space_id = $1::uuid
				  AND sf.deleted_at IS NULL
				  AND sf.parent_path = ANY($2::text[])
				  AND (
					  lower(substring(sf.rel_path FROM '[^/]+$')) IN ('readme.md', 'index.md', '_index.md')
					  OR (cardinality($3::text[]) > 0 AND lower(sf.rel_path) = ANY($3::text[]))
				  )
				  AND (
					  NOT $4
					  OR COALESCE(g.lifecycle_status, '') = ''
					  OR g.published_version_no IS NOT NULL
					  OR COALESCE(g.lifecycle_status, '') NOT IN ('draft', 'in_review')
				  )
				ORDER BY sf.parent_path,
				         CASE
				             WHEN cardinality($3::text[]) > 0 AND lower(sf.rel_path) = ANY($3::text[]) THEN 0
				             WHEN lower(substring(sf.rel_path FROM '[^/]+$')) = 'readme.md' THEN 1
				             WHEN lower(substring(sf.rel_path FROM '[^/]+$')) = 'index.md' THEN 2
				             WHEN lower(substring(sf.rel_path FROM '[^/]+$')) = '_index.md' THEN 3
				             ELSE 4
				         END,
				         sf.rel_path ASC
			`
		} else {
			sfQuery = `
				SELECT DISTINCT ON (sf.parent_path)
				       sf.parent_path, sf.rel_path, '', NULL::int
				FROM space_files sf
				WHERE sf.space_id = $1::uuid
				  AND sf.deleted_at IS NULL
				  AND sf.parent_path = ANY($2::text[])
				  AND (
					  lower(substring(sf.rel_path FROM '[^/]+$')) IN ('readme.md', 'index.md', '_index.md')
					  OR (cardinality($3::text[]) > 0 AND lower(sf.rel_path) = ANY($3::text[]))
				  )
				ORDER BY sf.parent_path,
				         CASE
				             WHEN cardinality($3::text[]) > 0 AND lower(sf.rel_path) = ANY($3::text[]) THEN 0
				             WHEN lower(substring(sf.rel_path FROM '[^/]+$')) = 'readme.md' THEN 1
				             WHEN lower(substring(sf.rel_path FROM '[^/]+$')) = 'index.md' THEN 2
				             WHEN lower(substring(sf.rel_path FROM '[^/]+$')) = '_index.md' THEN 3
				             ELSE 4
				         END,
				         sf.rel_path ASC
			`
		}
		var sfRows pgx.Rows
		var fErr error
		if s.hasGovernanceTables(ctx) {
			sfRows, fErr = s.pool.Query(ctx, sfQuery, space.ID, paths, explicitPaths, wantPublished)
		} else {
			sfRows, fErr = s.pool.Query(ctx, sfQuery, space.ID, paths, explicitPaths)
		}
		if fErr == nil {
			defer sfRows.Close()
			for sfRows.Next() {
				var parentPath, relPath, ls string
				var pubVer sql.NullInt32
				if sErr := sfRows.Scan(&parentPath, &relPath, &ls, &pubVer); sErr != nil {
					continue
				}
				var pvPtr *int
				if pubVer.Valid && pubVer.Int32 > 0 {
					v := int(pubVer.Int32)
					pvPtr = &v
				}
				if wantPublished && ls != "" && isUnpublishedWIP(ls, pvPtr) {
					continue
				}
				if len(policies) > 0 {
					eff, _ := evaluatePathWithPolicies(policies, relPath, false, caller, l1SpacePerm)
					if aclPermRank(eff) >= aclPermRank(ACLPermRead) {
						hasStorefrontByPath[parentPath] = true
					}
				} else if aclPermRank(l1SpacePerm) >= aclPermRank(ACLPermRead) {
					hasStorefrontByPath[parentPath] = true
				}
			}
		}
	}

	out := make([]StorefrontSubfolder, 0, len(entries))
	for _, e := range entries {
		m, hasMeta := metaByPath[e.RelPath]
		displayTitle := strings.TrimSpace(m.DisplayTitle)
		if displayTitle == "" {
			displayTitle = e.Name
		}
		portalVisible := true
		portalSortOrder := 0
		if hasMeta {
			portalVisible = m.PortalVisible
			portalSortOrder = m.PortalSortOrder
		}
		out = append(out, StorefrontSubfolder{
			RelPath:         e.RelPath,
			Name:            e.Name,
			DisplayTitle:    displayTitle,
			Summary:         m.Summary,
			ChildCount:      e.ChildCount,
			HasStorefront:   hasStorefrontByPath[e.RelPath],
			Pinned:          e.Pinned,
			PortalVisible:   portalVisible,
			PortalSortOrder: portalSortOrder,
			UpdatedAt:       e.UpdatedAt,
		})
	}

	sort.Slice(out, func(i, j int) bool {
		if out[i].PortalSortOrder != out[j].PortalSortOrder {
			return out[i].PortalSortOrder < out[j].PortalSortOrder
		}
		if out[i].Pinned != out[j].Pinned {
			return out[i].Pinned
		}
		return strings.ToLower(out[i].DisplayTitle) < strings.ToLower(out[j].DisplayTitle)
	})
	return out
}

// PatchFolderMeta updates storefront metadata on a non-root subfolder in space_folders.
// Explicitly rejects space root ("") with ErrInvalidInput to guarantee space_folders never
// receives a rel_path='' row (which would cause a parent_path generated-column self-cycle).
func (s *VFSService) PatchFolderMeta(
	ctx context.Context,
	spaceSlug string,
	in PatchFolderMetaInput,
	caller CallerIdentity,
	l1SpacePerm string,
) (*FolderMeta, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	normPath, err := normalizeParentPath(in.Path)
	if err != nil {
		return nil, err
	}
	if normPath == "" {
		return nil, fmt.Errorf("%w: cannot set folder metadata on space root; update space name and description instead", ErrInvalidInput)
	}

	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}
	if _, err := s.EnforcePathACL(ctx, space.ID, normPath, true, caller, l1SpacePerm, ACLPermWrite); err != nil {
		return nil, err
	}

	if in.DisplayTitle != nil && utf8.RuneCountInString(strings.TrimSpace(*in.DisplayTitle)) > maxFolderDisplayTitleRunes {
		return nil, fmt.Errorf("%w: display_title exceeds %d characters", ErrInvalidInput, maxFolderDisplayTitleRunes)
	}
	if in.Summary != nil && utf8.RuneCountInString(strings.TrimSpace(*in.Summary)) > maxFolderSummaryRunes {
		return nil, fmt.Errorf("%w: summary exceeds %d characters", ErrInvalidInput, maxFolderSummaryRunes)
	}

	var sanitizedStorefrontPath *string
	if in.StorefrontFilePath != nil {
		resolved, rErr := resolveExplicitStorefrontPath(normPath, *in.StorefrontFilePath)
		if rErr != nil {
			return nil, rErr
		}
		sanitizedStorefrontPath = &resolved
	}

	exists, err := s.folderExistsAnywhere(ctx, space, normPath)
	if err != nil {
		return nil, err
	}
	if !exists {
		return nil, fmt.Errorf("%w: %s", ErrFolderNotFound, normPath)
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("kb: begin patch folder meta tx: %w", err)
	}
	defer tx.Rollback(ctx)

	if err := ensureAncestorFoldersTx(ctx, tx, space.ID, normPath); err != nil {
		return nil, err
	}

	// Ensure folder row exists (safe because normPath is guaranteed non-empty).
	if _, err := tx.Exec(ctx, `
		INSERT INTO space_folders (space_id, rel_path)
		VALUES ($1::uuid, $2)
		ON CONFLICT (space_id, rel_path) WHERE deleted_at IS NULL DO NOTHING
	`, space.ID, normPath); err != nil {
		return nil, fmt.Errorf("kb: ensure folder row %q: %w", normPath, err)
	}

	setClauses := []string{"updated_at = now()"}
	args := []any{space.ID, normPath}
	argIdx := 3

	if in.DisplayTitle != nil {
		setClauses = append(setClauses, fmt.Sprintf("display_title = $%d", argIdx))
		args = append(args, strings.TrimSpace(*in.DisplayTitle))
		argIdx++
	}
	if in.Summary != nil {
		setClauses = append(setClauses, fmt.Sprintf("summary = $%d", argIdx))
		args = append(args, strings.TrimSpace(*in.Summary))
		argIdx++
	}
	if sanitizedStorefrontPath != nil {
		setClauses = append(setClauses, fmt.Sprintf("storefront_file_path = $%d", argIdx))
		args = append(args, *sanitizedStorefrontPath)
		argIdx++
	}
	if in.PortalVisible != nil {
		setClauses = append(setClauses, fmt.Sprintf("portal_visible = $%d", argIdx))
		args = append(args, *in.PortalVisible)
		argIdx++
	}
	if in.PortalSortOrder != nil {
		setClauses = append(setClauses, fmt.Sprintf("portal_sort_order = $%d", argIdx))
		args = append(args, *in.PortalSortOrder)
		argIdx++
	}

	var meta FolderMeta
	query := fmt.Sprintf(`
		UPDATE space_folders
		SET %s
		WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
		RETURNING id::text, rel_path, parent_path, display_title, summary,
		          storefront_file_path, portal_visible, portal_sort_order, updated_at
	`, strings.Join(setClauses, ", "))
	if err := tx.QueryRow(ctx, query, args...).Scan(
		&meta.ID, &meta.RelPath, &meta.ParentPath, &meta.DisplayTitle, &meta.Summary,
		&meta.StorefrontFilePath, &meta.PortalVisible, &meta.PortalSortOrder, &meta.UpdatedAt,
	); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("%w: %s", ErrFolderNotFound, normPath)
		}
		return nil, fmt.Errorf("kb: update folder meta %q: %w", normPath, err)
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("kb: commit patch folder meta tx: %w", err)
	}
	meta.SpaceSlug = space.Slug
	meta.UpdatedAt = meta.UpdatedAt.UTC()
	return &meta, nil
}
