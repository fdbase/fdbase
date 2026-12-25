package kb

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"path"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

var likePrefixReplacer = strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)

// normalizeParentPath normalizes a directory path for tree listing:
// "" or "." or "/" -> "", "a/b/" -> "a/b".
func normalizeParentPath(raw string) (string, error) {
	// Zero-allocation fast path for clean relative ASCII/UTF-8 paths without backslashes,
	// control characters, duplicate slashes, dot segments, or reserved internal prefixes.
	start, end := 0, len(raw)
	for start < end && isASCIIWhitespace(raw[start]) {
		start++
	}
	for end > start && isASCIIWhitespace(raw[end-1]) {
		end--
	}
	s := raw[start:end]
	if s == "" {
		return "", nil
	}
	// If leading/trailing byte is non-ASCII, fall back so unicode.IsSpace trimming stays exact.
	if s[0] < utf8.RuneSelf && s[len(s)-1] < utf8.RuneSelf {
		if s[len(s)-1] == '/' {
			s = s[:len(s)-1]
		}
		if s == "" || s == "." {
			return "", nil
		}
		if s[0] != '/' && isCleanRelPathFast(s) {
			return s, nil
		}
	}

	var replaced string
	if strings.IndexByte(raw, '\\') >= 0 {
		replaced = strings.ReplaceAll(raw, "\\", "/")
	} else {
		replaced = raw
	}
	trimmed := strings.TrimSpace(replaced)
	trimmed = strings.TrimSuffix(trimmed, "/")
	if trimmed == "" || trimmed == "." {
		return "", nil
	}
	clean, err := sanitizeRelPath(trimmed, true)
	if err != nil {
		return "", err
	}
	if clean == "." {
		return "", nil
	}
	return clean, nil
}

func isASCIIWhitespace(b byte) bool {
	return b == ' ' || b == '\t' || b == '\n' || b == '\r' || b == '\v' || b == '\f'
}

// isCleanRelPathFast returns true iff s requires zero normalization by sanitizeRelPath/path.Clean
// and contains no forbidden bytes, dot segments, or reserved path segments.
func isCleanRelPathFast(s string) bool {
	if s == "" || s[0] == '/' || s[len(s)-1] == '/' {
		return false
	}
	segStart := 0
	for i := 0; i <= len(s); i++ {
		if i < len(s) {
			b := s[i]
			if b == 0 || b == '\\' {
				return false
			}
			if b != '/' {
				continue
			}
		}
		seg := s[segStart:i]
		if seg == "" || seg == "." || seg == ".." ||
			seg == trashDirName || seg == versionsDirName ||
			strings.HasPrefix(seg, ".fdbase-tmp-") {
			return false
		}
		segStart = i + 1
	}
	return true
}

func parentOfRelPath(relPath string) string {
	idx := strings.LastIndexByte(relPath, '/')
	if idx < 0 {
		return ""
	}
	return relPath[:idx]
}

func ancestorPaths(relPath string) []string {
	slashes := strings.Count(relPath, "/")
	if slashes == 0 {
		return nil
	}
	out := make([]string, 0, slashes)
	for i := 0; i < len(relPath); i++ {
		if relPath[i] == '/' {
			out = append(out, relPath[:i])
		}
	}
	return out
}

func escapeLikePrefix(p string) string {
	for i := 0; i < len(p); i++ {
		switch p[i] {
		case '\\', '%', '_':
			return likePrefixReplacer.Replace(p)
		}
	}
	return p
}

func ensureAncestorFoldersTx(ctx context.Context, tx pgx.Tx, spaceID, relPath string) error {
	for _, anc := range ancestorPaths(relPath) {
		if _, err := tx.Exec(ctx, `
			INSERT INTO space_folders (space_id, rel_path)
			VALUES ($1::uuid, $2)
			ON CONFLICT (space_id, rel_path) WHERE deleted_at IS NULL DO NOTHING
		`, spaceID, anc); err != nil {
			return fmt.Errorf("kb: ensure ancestor folder %q: %w", anc, err)
		}
	}
	return nil
}

// CreateFolder creates a first-class folder entity in space_folders (plus ancestors)
// and materializes the directory inside os.Root.
func (s *VFSService) CreateFolder(ctx context.Context, spaceSlug, relPath string) (*SpaceFolder, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	cleanPath, err := sanitizeRelPath(relPath, false)
	if err != nil {
		return nil, err
	}
	if _, err := s.checkDiskForWrite(ctx); err != nil {
		return nil, err
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}
	handle, err := s.getSpaceHandleForSpace(space)
	if err != nil {
		return nil, err
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("kb: begin create folder tx: %w", err)
	}
	defer tx.Rollback(ctx)

	var fileConflict bool
	if err := tx.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM space_files
			WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
		)
	`, space.ID, cleanPath).Scan(&fileConflict); err != nil {
		return nil, fmt.Errorf("kb: check folder conflict with space_files: %w", err)
	}
	if fileConflict {
		return nil, fmt.Errorf("%w: active file exists at %s", ErrPathConflict, cleanPath)
	}

	if err := ensureAncestorFoldersTx(ctx, tx, space.ID, cleanPath); err != nil {
		return nil, err
	}

	var folder SpaceFolder
	err = tx.QueryRow(ctx, `
		INSERT INTO space_folders (space_id, rel_path)
		VALUES ($1::uuid, $2)
		ON CONFLICT (space_id, rel_path) WHERE deleted_at IS NULL
		DO UPDATE SET updated_at = now()
		RETURNING id::text, space_id::text, rel_path, parent_path, pinned, created_at, updated_at
	`, space.ID, cleanPath).Scan(
		&folder.ID, &folder.SpaceID, &folder.RelPath, &folder.ParentPath,
		&folder.Pinned, &folder.CreatedAt, &folder.UpdatedAt,
	)
	if err != nil {
		return nil, fmt.Errorf("kb: upsert space_folders: %w", err)
	}

	if err := handle.root.MkdirAll(cleanPath, 0o755); err != nil {
		return nil, fmt.Errorf("kb: mkdir %s: %w", cleanPath, err)
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("kb: commit create folder tx: %w", err)
	}

	folder.SpaceSlug = space.Slug
	folder.CreatedAt = folder.CreatedAt.UTC()
	folder.UpdatedAt = folder.UpdatedAt.UTC()
	return &folder, nil
}

// ListTreeChildren merges space_folders ∪ space_files (including uncached cloud files) ∪ os.Root
// for parentPath, plus computes per-folder child_count & has_error, pinned entries, and space quota.
func (s *VFSService) ListTreeChildren(ctx context.Context, spaceSlug, parentPath string, includeCounts bool) (*TreeListing, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	normParent, err := normalizeParentPath(parentPath)
	if err != nil {
		return nil, err
	}
	batchRes, err := s.ListTreeBatch(ctx, spaceSlug, []string{normParent}, includeCounts)
	if err != nil {
		return nil, err
	}
	entries := batchRes.ChildrenByPath[normParent]
	if entries == nil {
		entries = []TreeEntry{}
	}
	return &TreeListing{
		SpaceSlug: batchRes.SpaceSlug,
		Path:      normParent,
		Entries:   entries,
		Pinned:    batchRes.Pinned,
		Quota:     batchRes.Quota,
	}, nil
}

// ListTreeBatch returns children for multiple expanded directory paths in one call,
// along with shared pinned entries and space quota (preventing tree waterfall requests).
// Uses ANY($paths) batched SQL pipelined in a single pgx.Batch with zero to_jsonb(sf) overhead.
func (s *VFSService) ListTreeBatch(ctx context.Context, spaceSlug string, paths []string, includeCounts bool) (*TreeBatchResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}

	if len(paths) == 0 {
		paths = []string{""}
	}
	normPaths := make([]string, 0, len(paths))
	seen := make(map[string]struct{}, len(paths))
	for _, raw := range paths {
		norm, err := normalizeParentPath(raw)
		if err != nil {
			return nil, err
		}
		if _, dup := seen[norm]; dup {
			continue
		}
		seen[norm] = struct{}{}
		normPaths = append(normPaths, norm)
	}

	childrenByPath, pinned, quota, err := s.fetchTreeBatch(ctx, space, normPaths, includeCounts)
	if err != nil {
		return nil, err
	}

	return &TreeBatchResult{
		SpaceSlug:      space.Slug,
		ChildrenByPath: childrenByPath,
		Pinned:         pinned,
		Quota:          quota,
	}, nil
}

// ListTreeChildrenForCaller lists directory children while enforcing intersection ACL:
// if parentPath itself is denied for caller, returns ErrACLForbidden; restricted child folders/files
// and pinned entries inaccessible to caller are pruned.
func (s *VFSService) ListTreeChildrenForCaller(ctx context.Context, spaceSlug, parentPath string, includeCounts bool, caller CallerIdentity, l1SpacePerm string) (*TreeListing, error) {
	normParent, err := normalizeParentPath(parentPath)
	if err != nil {
		return nil, err
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}
	if _, err := s.EnforcePathACL(ctx, space.ID, normParent, true, caller, l1SpacePerm, ACLPermRead); err != nil {
		return nil, err
	}
	listing, err := s.ListTreeChildren(ctx, spaceSlug, normParent, includeCounts)
	if err != nil {
		return nil, err
	}
	listing.Entries, err = s.FilterTreeEntriesForCaller(ctx, space.ID, listing.Entries, caller, l1SpacePerm)
	if err != nil {
		return nil, err
	}
	listing.Pinned, err = s.FilterTreeEntriesForCaller(ctx, space.ID, listing.Pinned, caller, l1SpacePerm)
	if err != nil {
		return nil, err
	}
	s.enrichTreeEntriesGovernance(ctx, space.ID, listing.Entries)
	s.enrichTreeEntriesGovernance(ctx, space.ID, listing.Pinned)
	return listing, nil
}

// ListTreeChildrenForPublicChannel lists directory children under DECISIONS #20 public #channel
// semantics (visibility='space'): rejects restricted parent directories and prunes every
// restricted child folder/file regardless of caller privilege.
func (s *VFSService) ListTreeChildrenForPublicChannel(ctx context.Context, spaceSlug, parentPath string, includeCounts bool, l1SpacePerm string) (*TreeListing, error) {
	normParent, err := normalizeParentPath(parentPath)
	if err != nil {
		return nil, err
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}
	if _, err := s.EnforcePublicChannelPathACL(ctx, space.ID, normParent, true, l1SpacePerm); err != nil {
		return nil, err
	}
	listing, err := s.ListTreeChildren(ctx, spaceSlug, normParent, includeCounts)
	if err != nil {
		return nil, err
	}
	listing.Entries, err = s.FilterTreeEntriesForPublicChannel(ctx, space.ID, listing.Entries, l1SpacePerm)
	if err != nil {
		return nil, err
	}
	listing.Pinned, err = s.FilterTreeEntriesForPublicChannel(ctx, space.ID, listing.Pinned, l1SpacePerm)
	if err != nil {
		return nil, err
	}
	s.enrichTreeEntriesGovernance(ctx, space.ID, listing.Entries)
	s.enrichTreeEntriesGovernance(ctx, space.ID, listing.Pinned)
	return listing, nil
}

// ListTreeBatchForCaller lists multiple directories while pruning restricted entries inaccessible to caller.
func (s *VFSService) ListTreeBatchForCaller(ctx context.Context, spaceSlug string, paths []string, includeCounts bool, caller CallerIdentity, l1SpacePerm string) (*TreeBatchResult, error) {
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}
	batchRes, err := s.ListTreeBatch(ctx, spaceSlug, paths, includeCounts)
	if err != nil {
		return nil, err
	}
	for p, entries := range batchRes.ChildrenByPath {
		if _, aErr := s.EnforcePathACL(ctx, space.ID, p, true, caller, l1SpacePerm, ACLPermRead); aErr != nil {
			batchRes.ChildrenByPath[p] = []TreeEntry{}
			continue
		}
		filtered, fErr := s.FilterTreeEntriesForCaller(ctx, space.ID, entries, caller, l1SpacePerm)
		if fErr != nil {
			return nil, fErr
		}
		s.enrichTreeEntriesGovernance(ctx, space.ID, filtered)
		batchRes.ChildrenByPath[p] = filtered
	}
	batchRes.Pinned, err = s.FilterTreeEntriesForCaller(ctx, space.ID, batchRes.Pinned, caller, l1SpacePerm)
	if err != nil {
		return nil, err
	}
	s.enrichTreeEntriesGovernance(ctx, space.ID, batchRes.Pinned)
	return batchRes, nil
}

func (s *VFSService) enrichTreeEntriesGovernance(ctx context.Context, spaceID string, entries []TreeEntry) {
	if s == nil || s.pool == nil || len(entries) == 0 || !s.hasGovernanceTables(ctx) {
		return
	}
	ids := make([]string, 0, len(entries))
	idxByID := make(map[string]int, len(entries))
	for i, e := range entries {
		if !e.IsDir && e.ID != "" {
			ids = append(ids, e.ID)
			idxByID[e.ID] = i
		}
	}
	if len(ids) == 0 {
		return
	}
	rows, err := s.pool.Query(ctx, `
		SELECT file_id::text, lifecycle_status, review_state, authority_tier, published_version_no,
		       (acl_scope_id IS NOT NULL) AS acl_restricted
		FROM kb_doc_governance
		WHERE space_id = $1::uuid AND file_id = ANY($2::uuid[])
	`, spaceID, ids)
	if err != nil {
		return
	}
	defer rows.Close()
	for rows.Next() {
		var fid, status, revState, tier string
		var pubVer sql.NullInt32
		var restricted bool
		if err := rows.Scan(&fid, &status, &revState, &tier, &pubVer, &restricted); err != nil {
			return
		}
		if idx, ok := idxByID[fid]; ok {
			entries[idx].LifecycleStatus = status
			entries[idx].ReviewState = revState
			entries[idx].AuthorityTier = tier
			entries[idx].PublishedVersionNo = nullableInt32Ptr(pubVer)
			if restricted {
				entries[idx].ACLRestricted = true
			}
		}
	}
}

func (s *VFSService) hasCloudAssetColumns(ctx context.Context) bool {
	if s == nil || s.pool == nil {
		return false
	}
	s.cloudColsMu.RLock()
	if s.hasCloudCols {
		s.cloudColsMu.RUnlock()
		return true
	}
	if !s.cloudColsCheckedAt.IsZero() && time.Since(s.cloudColsCheckedAt) < 10*time.Second {
		s.cloudColsMu.RUnlock()
		return false
	}
	s.cloudColsMu.RUnlock()

	var cnt int
	err := s.pool.QueryRow(ctx, `
		SELECT COUNT(*)
		FROM information_schema.columns
		WHERE table_schema = current_schema()
		  AND table_name = 'space_files'
		  AND column_name IN ('storage_id', 'sync_state', 'cache_state')
	`).Scan(&cnt)
	hasAll := err == nil && cnt == 3

	s.cloudColsMu.Lock()
	s.hasCloudCols = hasAll
	s.cloudColsCheckedAt = time.Now()
	s.cloudColsMu.Unlock()
	return hasAll
}

const (
	directTreeBatchSQLNoCloud = `
		SELECT 'folder' AS kind, id::text, rel_path, parent_path, 0::bigint AS size_bytes,
		       '' AS mime_type, pinned, '' AS refinery_tier, '' AS refinery_status,
		       '' AS refinery_engine, '' AS refinery_error, 0 AS chunks_count,
		       '' AS storage_id, '' AS sync_state, '' AS cache_state, updated_at
		FROM space_folders
		WHERE space_id = $1::uuid AND parent_path = ANY($2::text[]) AND deleted_at IS NULL
		UNION ALL
		SELECT 'file' AS kind, sf.id::text, sf.rel_path, sf.parent_path, sf.size_bytes,
		       COALESCE(sf.mime_type, ''), sf.pinned, sf.refinery_tier, sf.refinery_status,
		       COALESCE(sf.refinery_engine, ''), COALESCE(sf.refinery_error, ''), sf.chunks_count,
		       '' AS storage_id, '' AS sync_state, '' AS cache_state, sf.updated_at
		FROM space_files sf
		WHERE sf.space_id = $1::uuid AND sf.parent_path = ANY($2::text[]) AND sf.deleted_at IS NULL
	`
	directTreeBatchSQLWithCloud = `
		SELECT 'folder' AS kind, id::text, rel_path, parent_path, 0::bigint AS size_bytes,
		       '' AS mime_type, pinned, '' AS refinery_tier, '' AS refinery_status,
		       '' AS refinery_engine, '' AS refinery_error, 0 AS chunks_count,
		       '' AS storage_id, '' AS sync_state, '' AS cache_state, updated_at
		FROM space_folders
		WHERE space_id = $1::uuid AND parent_path = ANY($2::text[]) AND deleted_at IS NULL
		UNION ALL
		SELECT 'file' AS kind, sf.id::text, sf.rel_path, sf.parent_path, sf.size_bytes,
		       COALESCE(sf.mime_type, ''), sf.pinned, sf.refinery_tier, sf.refinery_status,
		       COALESCE(sf.refinery_engine, ''), COALESCE(sf.refinery_error, ''), sf.chunks_count,
		       COALESCE(sf.storage_id::text, '') AS storage_id, COALESCE(sf.sync_state, '') AS sync_state, COALESCE(sf.cache_state, '') AS cache_state, sf.updated_at
		FROM space_files sf
		WHERE sf.space_id = $1::uuid AND sf.parent_path = ANY($2::text[]) AND sf.deleted_at IS NULL
	`
)

func buildDirectTreeBatchSQL(hasCloudCols bool) string {
	if hasCloudCols {
		return directTreeBatchSQLWithCloud
	}
	return directTreeBatchSQLNoCloud
}

var (
	implicitAndCountsBatchSQLNoCloud   = formatImplicitAndCountsBatchSQL(false)
	implicitAndCountsBatchSQLWithCloud = formatImplicitAndCountsBatchSQL(true)
)

func buildImplicitAndCountsBatchSQL(hasCloudCols bool) string {
	if hasCloudCols {
		return implicitAndCountsBatchSQLWithCloud
	}
	return implicitAndCountsBatchSQLNoCloud
}

func formatImplicitAndCountsBatchSQL(hasCloudCols bool) string {
	isCloudExpr := "FALSE"
	syncErrExpr := ""
	if hasCloudCols {
		isCloudExpr = "(COALESCE(sf.storage_id::text, '') <> '')"
		syncErrExpr = " OR COALESCE(sf.sync_state, '') IN ('conflict', 'error')"
	}
	return fmt.Sprintf(`
		WITH req_paths(p) AS (
			SELECT unnest($2::text[])
		),
		file_desc AS (
			SELECT
				rp.p AS parent_p,
				split_part(
					CASE WHEN rp.p = '' THEN sf.rel_path ELSE substr(sf.rel_path, char_length(rp.p) + 2) END,
					'/', 1
				) AS child_name,
				COUNT(*)::int AS file_count,
				MAX(sf.updated_at) AS latest_at,
				BOOL_OR(%s) AS has_cloud,
				BOOL_OR(sf.refinery_status IN ('failed', 'partial')%s) AS has_error
			FROM req_paths rp
			JOIN space_files sf
			  ON sf.space_id = $1::uuid
			 AND sf.deleted_at IS NULL
			 AND (
				 (rp.p = '' AND strpos(sf.rel_path, '/') > 0)
				 OR (rp.p <> '' AND sf.rel_path LIKE (replace(replace(replace(rp.p, '\', '\\'), '%%', '\%%'), '_', '\_') || '/%%') ESCAPE '\'
					 AND strpos(substr(sf.rel_path, char_length(rp.p) + 2), '/') > 0)
			 )
			GROUP BY 1, 2
		),
		folder_desc AS (
			SELECT
				rp.p AS parent_p,
				split_part(
					CASE WHEN rp.p = '' THEN fd.rel_path ELSE substr(fd.rel_path, char_length(rp.p) + 2) END,
					'/', 1
				) AS child_name,
				COUNT(*)::int AS folder_count,
				MAX(fd.updated_at) AS latest_at
			FROM req_paths rp
			JOIN space_folders fd
			  ON fd.space_id = $1::uuid
			 AND fd.deleted_at IS NULL
			 AND (
				 (rp.p = '' AND strpos(fd.rel_path, '/') > 0)
				 OR (rp.p <> '' AND fd.rel_path LIKE (replace(replace(replace(rp.p, '\', '\\'), '%%', '\%%'), '_', '\_') || '/%%') ESCAPE '\'
					 AND strpos(substr(fd.rel_path, char_length(rp.p) + 2), '/') > 0)
			 )
			GROUP BY 1, 2
		)
		SELECT
			COALESCE(f.parent_p, d.parent_p) AS parent_p,
			COALESCE(f.child_name, d.child_name) AS child_name,
			COALESCE(f.file_count, 0)::int AS file_count,
			COALESCE(d.folder_count, 0)::int AS folder_count,
			GREATEST(COALESCE(f.latest_at, '-infinity'::timestamptz), COALESCE(d.latest_at, '-infinity'::timestamptz)) AS latest_at,
			COALESCE(f.has_cloud, FALSE) AS has_cloud,
			COALESCE(f.has_error, FALSE) AS has_error
		FROM file_desc f
		FULL OUTER JOIN folder_desc d
		  ON f.parent_p = d.parent_p AND f.child_name = d.child_name
		WHERE COALESCE(f.child_name, d.child_name) <> ''
	`, isCloudExpr, syncErrExpr)
}

func (s *VFSService) fetchTreeBatch(
	ctx context.Context,
	space spaceRecord,
	normPaths []string,
	includeCounts bool,
) (map[string][]TreeEntry, []TreeEntry, SpaceQuota, error) {
	byParent := make(map[string]map[string]TreeEntry, len(normPaths))
	for _, p := range normPaths {
		byParent[p] = make(map[string]TreeEntry)
	}
	pinnedMap := make(map[string]TreeEntry)
	quota := SpaceQuota{LimitBytes: space.StorageQuotaBytes}

	if space.ID != "" && s.pool != nil {
		hasCloudCols := s.hasCloudAssetColumns(ctx)

		var batch pgx.Batch
		// Query 1: Direct folders & files across all expanded paths (hits idx_space_folders_parent & idx_space_files_parent).
		batch.Queue(buildDirectTreeBatchSQL(hasCloudCols), space.ID, normPaths)
		// Query 2: Implicit subfolders + subtree file/folder counts & error flags across all expanded paths.
		batch.Queue(buildImplicitAndCountsBatchSQL(hasCloudCols), space.ID, normPaths)
		// Query 3: Pinned folders & files in one UNION ALL query.
		batch.Queue(`
			SELECT 'folder' AS kind, id::text, rel_path, parent_path, 0::bigint, '', '', '', '', 0, updated_at
			FROM space_folders
			WHERE space_id = $1::uuid AND deleted_at IS NULL
			  AND (pinned = TRUE OR rel_path = 'skills')
			UNION ALL
			SELECT 'file' AS kind, id::text, rel_path, parent_path, size_bytes, COALESCE(mime_type, ''),
			       refinery_tier, refinery_status, COALESCE(refinery_engine, ''), chunks_count, updated_at
			FROM space_files
			WHERE space_id = $1::uuid AND deleted_at IS NULL
			  AND (pinned = TRUE OR rel_path = 'MEMORY.md')
		`, space.ID)
		// Query 4: Space quota (used_bytes + trash_count) in one query.
		batch.Queue(`
			SELECT
				COALESCE((SELECT SUM(size_bytes) FROM space_files WHERE space_id = $1::uuid AND deleted_at IS NULL), 0)::bigint,
				(
					(SELECT COUNT(*) FROM space_files WHERE space_id = $1::uuid AND deleted_at IS NOT NULL AND trash_batch_id IS NULL)
					+
					(SELECT COUNT(DISTINCT trash_batch_id) FROM (
						SELECT trash_batch_id FROM space_files WHERE space_id = $1::uuid AND deleted_at IS NOT NULL AND trash_batch_id IS NOT NULL
						UNION
						SELECT trash_batch_id FROM space_folders WHERE space_id = $1::uuid AND deleted_at IS NOT NULL AND trash_batch_id IS NOT NULL
					) batches)
				)::int
		`, space.ID)

		br := s.pool.SendBatch(ctx, &batch)

		// Process Query 1: direct folders & files.
		directRows, err := br.Query()
		if err != nil {
			_ = br.Close()
			return nil, nil, quota, fmt.Errorf("kb: query direct tree batch: %w", err)
		}
		for directRows.Next() {
			var (
				rowKind, id, relPath, pPath, mimeType string
				sizeBytes                             int64
				pinned                                bool
				tier, status, engine, rErr            string
				chunksCount                           int
				storageID, syncState, cache           string
				updatedAt                             time.Time
			)
			if err := directRows.Scan(
				&rowKind, &id, &relPath, &pPath, &sizeBytes,
				&mimeType, &pinned, &tier, &status, &engine, &rErr, &chunksCount,
				&storageID, &syncState, &cache, &updatedAt,
			); err != nil {
				directRows.Close()
				_ = br.Close()
				return nil, nil, quota, fmt.Errorf("kb: scan direct tree batch: %w", err)
			}
			dirMap := byParent[pPath]
			if dirMap == nil {
				continue
			}
			if rowKind == "folder" {
				dirMap[relPath] = TreeEntry{
					ID:         id,
					Name:       path.Base(relPath),
					RelPath:    relPath,
					ParentPath: pPath,
					Kind:       "folder",
					IsDir:      true,
					MimeType:   "inode/directory",
					Pinned:     pinned,
					Source:     "local",
					UpdatedAt:  updatedAt.UTC(),
				}
				continue
			}
			if mimeType == "" {
				mimeType = detectMimeType(relPath)
			}
			source := "local"
			if storageID != "" {
				source = "cloud"
			} else if cache == "" {
				cache = "full"
			}
			hasErr := status == RefineryStatusFailed || status == RefineryStatusPartial ||
				syncState == "conflict" || syncState == "error"
			dirMap[relPath] = TreeEntry{
				ID:             id,
				Name:           path.Base(relPath),
				RelPath:        relPath,
				ParentPath:     pPath,
				Kind:           "file",
				IsDir:          false,
				SizeBytes:      sizeBytes,
				MimeType:       mimeType,
				Pinned:         pinned,
				HasError:       hasErr,
				RefineryTier:   tier,
				RefineryStatus: status,
				RefineryEngine: engine,
				RefineryError:  rErr,
				ChunksCount:    chunksCount,
				StorageID:      storageID,
				SyncState:      syncState,
				CacheState:     cache,
				Source:         source,
				UpdatedAt:      updatedAt.UTC(),
			}
		}
		if err := directRows.Err(); err != nil {
			directRows.Close()
			_ = br.Close()
			return nil, nil, quota, fmt.Errorf("kb: iterate direct tree batch: %w", err)
		}
		directRows.Close()

		// Process Query 2: implicit folders + child counts + error flags.
		impRows, err := br.Query()
		if err != nil {
			_ = br.Close()
			return nil, nil, quota, fmt.Errorf("kb: query implicit folders batch: %w", err)
		}
		for impRows.Next() {
			var (
				parentP, childName     string
				fileCount, folderCount int
				latestAt               time.Time
				hasCloud, hasErr       bool
			)
			if err := impRows.Scan(&parentP, &childName, &fileCount, &folderCount, &latestAt, &hasCloud, &hasErr); err != nil {
				impRows.Close()
				_ = br.Close()
				return nil, nil, quota, fmt.Errorf("kb: scan implicit folders batch: %w", err)
			}
			dirMap := byParent[parentP]
			if dirMap == nil {
				continue
			}
			childRel := childName
			if parentP != "" {
				childRel = parentP + "/" + childName
			}
			entry, exists := dirMap[childRel]
			if !exists {
				src := "local"
				if hasCloud {
					src = "cloud"
				}
				entry = TreeEntry{
					Name:       childName,
					RelPath:    childRel,
					ParentPath: parentP,
					Kind:       "folder",
					IsDir:      true,
					MimeType:   "inode/directory",
					Source:     src,
					UpdatedAt:  latestAt.UTC(),
				}
			}
			if entry.IsDir && includeCounts {
				if fileCount > 0 {
					entry.ChildCount = fileCount
				} else if entry.ChildCount == 0 && folderCount > 0 {
					entry.ChildCount = folderCount
				}
				if hasErr {
					entry.HasError = true
				}
			}
			dirMap[childRel] = entry
		}
		if err := impRows.Err(); err != nil {
			impRows.Close()
			_ = br.Close()
			return nil, nil, quota, fmt.Errorf("kb: iterate implicit folders batch: %w", err)
		}
		impRows.Close()

		// Process Query 3: pinned entries.
		pinRows, pinErr := br.Query()
		if pinErr == nil {
			for pinRows.Next() {
				var (
					rowKind, id, relPath, pPath, mimeType, tier, status, engine string
					sizeBytes                                                   int64
					chunksCount                                                 int
					updatedAt                                                   time.Time
				)
				if pinRows.Scan(&rowKind, &id, &relPath, &pPath, &sizeBytes, &mimeType, &tier, &status, &engine, &chunksCount, &updatedAt) == nil {
					if rowKind == "folder" {
						pinnedMap["folder:"+relPath] = TreeEntry{
							ID:         id,
							Name:       path.Base(relPath),
							RelPath:    relPath,
							ParentPath: pPath,
							Kind:       "folder",
							IsDir:      true,
							MimeType:   "inode/directory",
							Pinned:     true,
							Source:     "local",
							UpdatedAt:  updatedAt.UTC(),
						}
					} else {
						if mimeType == "" {
							mimeType = detectMimeType(relPath)
						}
						pinnedMap["file:"+relPath] = TreeEntry{
							ID:             id,
							Name:           path.Base(relPath),
							RelPath:        relPath,
							ParentPath:     pPath,
							Kind:           "file",
							IsDir:          false,
							SizeBytes:      sizeBytes,
							MimeType:       mimeType,
							Pinned:         true,
							RefineryTier:   tier,
							RefineryStatus: status,
							RefineryEngine: engine,
							ChunksCount:    chunksCount,
							Source:         "local",
							UpdatedAt:      updatedAt.UTC(),
						}
					}
				}
			}
			pinRows.Close()
		}

		// Process Query 4: quota.
		if err := br.QueryRow().Scan(&quota.UsedBytes, &quota.TrashCount); err != nil {
			_ = br.Close()
			return nil, nil, quota, fmt.Errorf("kb: compute space quota: %w", err)
		}

		if err := br.Close(); err != nil {
			return nil, nil, quota, fmt.Errorf("kb: close tree batch: %w", err)
		}
	}

	// Lazy fallback merge with os.Root for direct-on-disk files/dirs & conventional pinned entries.
	if handle, hErr := s.getSpaceHandleForSpace(space); hErr == nil {
		for _, normParent := range normPaths {
			dirMap := byParent[normParent]
			diskDir := normParent
			if diskDir == "" {
				diskDir = "."
			}
			if diskItems, listErr := handle.storage.List(ctx, diskDir); listErr == nil {
				for _, item := range diskItems {
					if isReservedEntryName(item.Name) || isReservedRelPath(item.RelPath) {
						continue
					}
					if _, exists := dirMap[item.RelPath]; exists {
						continue
					}
					if item.IsDir {
						dirMap[item.RelPath] = TreeEntry{
							Name:       item.Name,
							RelPath:    item.RelPath,
							ParentPath: normParent,
							Kind:       "folder",
							IsDir:      true,
							MimeType:   "inode/directory",
							Source:     "local",
							UpdatedAt:  item.ModTime.UTC(),
						}
					} else {
						dirMap[item.RelPath] = TreeEntry{
							Name:           item.Name,
							RelPath:        item.RelPath,
							ParentPath:     normParent,
							Kind:           "file",
							IsDir:          false,
							SizeBytes:      item.Size,
							MimeType:       detectMimeType(item.Name),
							RefineryTier:   RefineryTierMetaOnly,
							RefineryStatus: RefineryStatusPending,
							CacheState:     "full",
							Source:         "local",
							UpdatedAt:      item.ModTime.UTC(),
						}
					}
				}
			}

			if includeCounts {
				for rel, entry := range dirMap {
					if !entry.IsDir || entry.ChildCount > 0 {
						continue
					}
					if children, listErr := handle.storage.List(ctx, rel); listErr == nil {
						cnt := 0
						for _, ch := range children {
							if !isReservedEntryName(ch.Name) {
								cnt++
							}
						}
						if cnt > 0 {
							entry.ChildCount = cnt
							dirMap[rel] = entry
						}
					}
				}
			}
		}

		// Disk fallback for conventional pinned entries (MEMORY.md and skills).
		if _, ok := pinnedMap["file:MEMORY.md"]; !ok {
			if info, err := handle.root.Lstat("MEMORY.md"); err == nil && !info.IsDir() {
				pinnedMap["file:MEMORY.md"] = TreeEntry{
					Name:       "MEMORY.md",
					RelPath:    "MEMORY.md",
					ParentPath: "",
					Kind:       "file",
					IsDir:      false,
					SizeBytes:  info.Size(),
					MimeType:   detectMimeType("MEMORY.md"),
					Pinned:     true,
					Source:     "local",
					UpdatedAt:  info.ModTime().UTC(),
				}
			}
		}
		if _, ok := pinnedMap["folder:skills"]; !ok {
			if info, err := handle.root.Lstat("skills"); err == nil && info.IsDir() {
				pinnedMap["folder:skills"] = TreeEntry{
					Name:       "skills",
					RelPath:    "skills",
					ParentPath: "",
					Kind:       "folder",
					IsDir:      true,
					MimeType:   "inode/directory",
					Pinned:     true,
					Source:     "local",
					UpdatedAt:  info.ModTime().UTC(),
				}
			}
		}
	}

	childrenByPath := make(map[string][]TreeEntry, len(normPaths))
	for _, p := range normPaths {
		dirMap := byParent[p]
		out := make([]TreeEntry, 0, len(dirMap))
		for _, e := range dirMap {
			out = append(out, e)
		}
		sortTreeEntries(out)
		childrenByPath[p] = out
	}

	pinned := make([]TreeEntry, 0, len(pinnedMap))
	for _, e := range pinnedMap {
		pinned = append(pinned, e)
	}
	sortTreeEntries(pinned)

	return childrenByPath, pinned, quota, nil
}

func (s *VFSService) listSingleDirTreeEntries(ctx context.Context, space spaceRecord, normParent string, includeCounts bool) ([]TreeEntry, error) {
	childrenByPath, _, _, err := s.fetchTreeBatch(ctx, space, []string{normParent}, includeCounts)
	if err != nil {
		return nil, err
	}
	out := childrenByPath[normParent]
	if out == nil {
		return []TreeEntry{}, nil
	}
	return out, nil
}

func (s *VFSService) listPinnedEntries(ctx context.Context, space spaceRecord) ([]TreeEntry, error) {
	pinnedMap := make(map[string]TreeEntry)

	if space.ID != "" {
		fRows, err := s.pool.Query(ctx, `
			SELECT id::text, rel_path, parent_path, updated_at
			FROM space_folders
			WHERE space_id = $1::uuid AND deleted_at IS NULL
			  AND (pinned = TRUE OR rel_path = 'skills')
		`, space.ID)
		if err == nil {
			for fRows.Next() {
				var id, relPath, pPath string
				var updatedAt time.Time
				if fRows.Scan(&id, &relPath, &pPath, &updatedAt) == nil {
					pinnedMap["folder:"+relPath] = TreeEntry{
						ID:         id,
						Name:       path.Base(relPath),
						RelPath:    relPath,
						ParentPath: pPath,
						Kind:       "folder",
						IsDir:      true,
						MimeType:   "inode/directory",
						Pinned:     true,
						Source:     "local",
						UpdatedAt:  updatedAt.UTC(),
					}
				}
			}
			fRows.Close()
		}

		fileRows, err := s.pool.Query(ctx, `
			SELECT id::text, rel_path, parent_path, size_bytes, COALESCE(mime_type, ''),
			       refinery_tier, refinery_status, COALESCE(refinery_engine, ''), chunks_count, updated_at
			FROM space_files
			WHERE space_id = $1::uuid AND deleted_at IS NULL
			  AND (pinned = TRUE OR rel_path = 'MEMORY.md')
		`, space.ID)
		if err == nil {
			for fileRows.Next() {
				var id, relPath, pPath, mimeType, tier, status, engine string
				var sizeBytes int64
				var chunksCount int
				var updatedAt time.Time
				if fileRows.Scan(&id, &relPath, &pPath, &sizeBytes, &mimeType, &tier, &status, &engine, &chunksCount, &updatedAt) == nil {
					if mimeType == "" {
						mimeType = detectMimeType(relPath)
					}
					pinnedMap["file:"+relPath] = TreeEntry{
						ID:             id,
						Name:           path.Base(relPath),
						RelPath:        relPath,
						ParentPath:     pPath,
						Kind:           "file",
						IsDir:          false,
						SizeBytes:      sizeBytes,
						MimeType:       mimeType,
						Pinned:         true,
						RefineryTier:   tier,
						RefineryStatus: status,
						RefineryEngine: engine,
						ChunksCount:    chunksCount,
						Source:         "local",
						UpdatedAt:      updatedAt.UTC(),
					}
				}
			}
			fileRows.Close()
		}
	}

	// Disk fallback for conventional pinned entries (MEMORY.md and skills) if present on disk.
	if handle, hErr := s.getSpaceHandleForSpace(space); hErr == nil {
		if _, ok := pinnedMap["file:MEMORY.md"]; !ok {
			if info, err := handle.root.Lstat("MEMORY.md"); err == nil && !info.IsDir() {
				pinnedMap["file:MEMORY.md"] = TreeEntry{
					Name:       "MEMORY.md",
					RelPath:    "MEMORY.md",
					ParentPath: "",
					Kind:       "file",
					IsDir:      false,
					SizeBytes:  info.Size(),
					MimeType:   detectMimeType("MEMORY.md"),
					Pinned:     true,
					Source:     "local",
					UpdatedAt:  info.ModTime().UTC(),
				}
			}
		}
		if _, ok := pinnedMap["folder:skills"]; !ok {
			if info, err := handle.root.Lstat("skills"); err == nil && info.IsDir() {
				pinnedMap["folder:skills"] = TreeEntry{
					Name:       "skills",
					RelPath:    "skills",
					ParentPath: "",
					Kind:       "folder",
					IsDir:      true,
					MimeType:   "inode/directory",
					Pinned:     true,
					Source:     "local",
					UpdatedAt:  info.ModTime().UTC(),
				}
			}
		}
	}

	out := make([]TreeEntry, 0, len(pinnedMap))
	for _, e := range pinnedMap {
		out = append(out, e)
	}
	sortTreeEntries(out)
	return out, nil
}

func (s *VFSService) computeSpaceQuota(ctx context.Context, space spaceRecord) (SpaceQuota, error) {
	q := SpaceQuota{
		LimitBytes: space.StorageQuotaBytes,
	}
	if space.ID == "" {
		return q, nil
	}
	if err := s.pool.QueryRow(ctx, `
		SELECT COALESCE(SUM(size_bytes), 0)
		FROM space_files
		WHERE space_id = $1::uuid AND deleted_at IS NULL
	`, space.ID).Scan(&q.UsedBytes); err != nil {
		return q, fmt.Errorf("kb: compute space used_bytes: %w", err)
	}
	if err := s.pool.QueryRow(ctx, `
		SELECT (
			(SELECT COUNT(*) FROM space_files WHERE space_id = $1::uuid AND deleted_at IS NOT NULL AND trash_batch_id IS NULL)
			+
			(SELECT COUNT(DISTINCT trash_batch_id) FROM (
				SELECT trash_batch_id FROM space_files WHERE space_id = $1::uuid AND deleted_at IS NOT NULL AND trash_batch_id IS NOT NULL
				UNION
				SELECT trash_batch_id FROM space_folders WHERE space_id = $1::uuid AND deleted_at IS NOT NULL AND trash_batch_id IS NOT NULL
			) batches)
		)::int
	`, space.ID).Scan(&q.TrashCount); err != nil {
		return q, fmt.Errorf("kb: compute space trash_count: %w", err)
	}
	return q, nil
}

// MoveEntry atomically moves or renames either a file or a folder (and its entire subtree)
// in a single PostgreSQL transaction with cycle detection, prefix rewrites across
// space_folders / space_files, optional RAG index rel_path hooks, os.Root.Rename, and vfs.entry.moved event publication.
func (s *VFSService) MoveEntry(ctx context.Context, spaceSlug, fromPath, toPath, actorID string) (*MoveEntryResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	srcClean, err := sanitizeRelPath(fromPath, false)
	if err != nil {
		return nil, err
	}
	dstClean, err := sanitizeRelPath(toPath, false)
	if err != nil {
		return nil, err
	}
	if srcClean == dstClean {
		return nil, fmt.Errorf("%w: destination path must differ from source path", ErrInvalidInput)
	}
	// Cycle detection: reject moving a folder into itself or any of its descendants.
	if strings.HasPrefix(dstClean, srcClean+"/") {
		return nil, fmt.Errorf("%w: cannot move %q into its own descendant %q", ErrInvalidPath, srcClean, dstClean)
	}

	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}
	handle, err := s.getSpaceHandleForSpace(space)
	if err != nil {
		return nil, err
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("kb: begin move entry tx: %w", err)
	}
	defer tx.Rollback(ctx)

	// Determine whether source is a file or folder.
	var srcFileID string
	errFile := tx.QueryRow(ctx, `
		SELECT id::text FROM space_files
		WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
		FOR UPDATE
	`, space.ID, srcClean).Scan(&srcFileID)

	if errFile == nil {
		// Moving a single file.
		var conflict bool
		if err := tx.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM space_files WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
			) OR EXISTS(
				SELECT 1 FROM space_folders WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
			)
		`, space.ID, dstClean).Scan(&conflict); err != nil {
			return nil, fmt.Errorf("kb: check file move conflict: %w", err)
		}
		if conflict {
			return nil, fmt.Errorf("%w: %s", ErrPathConflict, dstClean)
		}

		if err := ensureAncestorFoldersTx(ctx, tx, space.ID, dstClean); err != nil {
			return nil, err
		}

		sf, err := scanSpaceFileRow(tx.QueryRow(ctx, `
			UPDATE space_files
			SET rel_path = $3,
			    updated_by = COALESCE($4::uuid, updated_by),
			    updated_at = now()
			WHERE space_id = $1::uuid AND id = $2::uuid AND deleted_at IS NULL
			RETURNING id::text, space_id::text, rel_path, size_bytes, mime_type, COALESCE(sha256, ''),
			          refinery_tier, refinery_status, COALESCE(refinery_cache_sha256, ''),
			          refined_at, COALESCE(updated_by::text, ''), updated_at, created_at, deleted_at
		`, space.ID, srcFileID, dstClean, nullableUUID(actorID)), space.Slug)
		if err != nil {
			return nil, fmt.Errorf("kb: move space_files row: %w", err)
		}

		if err := s.rewriteACLPoliciesForMoveTx(ctx, tx, space.ID, srcClean, dstClean, false); err != nil {
			return nil, err
		}
		if err := s.rewriteFTSRelPathForMoveTx(ctx, tx, space.ID, srcClean, dstClean, false); err != nil {
			return nil, err
		}

		renamedOnDisk := false
		if _, statErr := handle.root.Lstat(srcClean); statErr == nil {
			if parent := path.Dir(dstClean); parent != "." && parent != "" {
				if mkErr := handle.root.MkdirAll(parent, 0o755); mkErr != nil {
					return nil, fmt.Errorf("kb: create destination parent dir: %w", mkErr)
				}
			}
			if mvErr := handle.root.Rename(srcClean, dstClean); mvErr != nil {
				return nil, fmt.Errorf("kb: rename physical file: %w", mvErr)
			}
			renamedOnDisk = true
		}

		if err := tx.Commit(ctx); err != nil {
			if renamedOnDisk {
				if rbErr := handle.root.Rename(dstClean, srcClean); rbErr != nil {
					slog.Error("kb: compensating reverse rename failed after file move tx commit error",
						"space_id", space.ID,
						"space_slug", space.Slug,
						"from", dstClean,
						"to", srcClean,
						"commit_err", err,
						"rollback_err", rbErr,
					)
				}
			}
			return nil, fmt.Errorf("kb: commit file move tx: %w", err)
		}

		if ci := s.resolveChunkIndex(); ci != nil {
			sourceURI := BuildFileSourceURI(space.Slug, sf.ID)
			if err := ci.RewriteRelPath(ctx, space.ID, SourceProviderVFS, sourceURI, srcClean, dstClean); err != nil {
				slog.Warn("kb: post-commit index rel_path rewrite failed after file move",
					"space_id", space.ID,
					"space_slug", space.Slug,
					"source_uri", sourceURI,
					"from", srcClean,
					"to", dstClean,
					"error", err,
				)
			}
		}
		_, _, _ = s.ReprojectACLForTarget(ctx, space, ACLTargetFile, dstClean)

		res := &MoveEntryResult{
			Moved:        true,
			FromPath:     srcClean,
			ToPath:       dstClean,
			Kind:         "file",
			UpdatedCount: 1,
		}
		s.publishFileEvent(ctx, "vfs.file.moved", space, sf, actorID)
		s.publishEntryMovedEvent(ctx, space, res, sf.ID, actorID)
		return res, nil
	}
	if !errors.Is(errFile, pgx.ErrNoRows) {
		return nil, fmt.Errorf("kb: lookup source file: %w", errFile)
	}

	// Check whether source is a folder (in space_folders, implicit prefix of space_files, or directory on disk).
	srcPrefixLike := escapeLikePrefix(srcClean) + "/%"
	var folderExists bool
	if err := tx.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM space_folders
			WHERE space_id = $1::uuid AND deleted_at IS NULL AND (rel_path = $2 OR rel_path LIKE $3 ESCAPE '\')
		) OR EXISTS(
			SELECT 1 FROM space_files
			WHERE space_id = $1::uuid AND deleted_at IS NULL AND rel_path LIKE $3 ESCAPE '\'
		)
	`, space.ID, srcClean, srcPrefixLike).Scan(&folderExists); err != nil {
		return nil, fmt.Errorf("kb: check source folder existence: %w", err)
	}

	diskInfo, diskStatErr := handle.root.Lstat(srcClean)
	diskExists := diskStatErr == nil
	if !folderExists && !diskExists {
		return nil, fmt.Errorf("%w: %s", ErrFileNotFound, srcClean)
	}
	if !folderExists && diskExists && !diskInfo.IsDir() {
		// Disk-only file not yet in PG: move on disk.
		if _, dstErr := handle.root.Lstat(dstClean); dstErr == nil {
			return nil, fmt.Errorf("%w: %s", ErrPathConflict, dstClean)
		}
		if parent := path.Dir(dstClean); parent != "." && parent != "" {
			if mkErr := handle.root.MkdirAll(parent, 0o755); mkErr != nil {
				return nil, fmt.Errorf("kb: create destination parent dir: %w", mkErr)
			}
		}
		if mvErr := handle.root.Rename(srcClean, dstClean); mvErr != nil {
			return nil, fmt.Errorf("kb: rename disk-only file: %w", mvErr)
		}
		res := &MoveEntryResult{Moved: true, FromPath: srcClean, ToPath: dstClean, Kind: "file", UpdatedCount: 1}
		s.publishEntryMovedEvent(ctx, space, res, "", actorID)
		return res, nil
	}

	// Lock source subtree rows in deterministic order to avoid deadlocks.
	if _, err := tx.Exec(ctx, `
		SELECT id FROM space_folders
		WHERE space_id = $1::uuid AND deleted_at IS NULL AND (rel_path = $2 OR rel_path LIKE $3 ESCAPE '\')
		ORDER BY rel_path ASC
		FOR UPDATE
	`, space.ID, srcClean, srcPrefixLike); err != nil {
		return nil, fmt.Errorf("kb: lock source folders: %w", err)
	}
	if _, err := tx.Exec(ctx, `
		SELECT id FROM space_files
		WHERE space_id = $1::uuid AND deleted_at IS NULL AND rel_path LIKE $2 ESCAPE '\'
		ORDER BY rel_path ASC
		FOR UPDATE
	`, space.ID, srcPrefixLike); err != nil {
		return nil, fmt.Errorf("kb: lock source files: %w", err)
	}

	// Check destination conflicts (target path itself or any prefix clash).
	dstPrefixLike := escapeLikePrefix(dstClean) + "/%"
	var dstConflict bool
	if err := tx.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM space_folders
			WHERE space_id = $1::uuid AND deleted_at IS NULL AND (rel_path = $2 OR rel_path LIKE $3 ESCAPE '\')
		) OR EXISTS(
			SELECT 1 FROM space_files
			WHERE space_id = $1::uuid AND deleted_at IS NULL AND (rel_path = $2 OR rel_path LIKE $3 ESCAPE '\')
		)
	`, space.ID, dstClean, dstPrefixLike).Scan(&dstConflict); err != nil {
		return nil, fmt.Errorf("kb: check folder move conflict: %w", err)
	}
	if dstConflict {
		return nil, fmt.Errorf("%w: destination %s already exists", ErrPathConflict, dstClean)
	}

	if err := ensureAncestorFoldersTx(ctx, tx, space.ID, dstClean); err != nil {
		return nil, err
	}

	// Rewrite space_folders subtree.
	folderTag, err := tx.Exec(ctx, `
		UPDATE space_folders
		SET rel_path = $3 || substr(rel_path, char_length($2) + 1),
		    updated_at = now()
		WHERE space_id = $1::uuid AND deleted_at IS NULL
		  AND (rel_path = $2 OR rel_path LIKE $4 ESCAPE '\')
	`, space.ID, srcClean, dstClean, srcPrefixLike)
	if err != nil {
		return nil, fmt.Errorf("kb: rewrite space_folders subtree: %w", err)
	}
	if folderTag.RowsAffected() == 0 {
		// Implicit folder was not yet materialized in space_folders — persist it now.
		if _, err := tx.Exec(ctx, `
			INSERT INTO space_folders (space_id, rel_path)
			VALUES ($1::uuid, $2)
			ON CONFLICT (space_id, rel_path) WHERE deleted_at IS NULL DO NOTHING
		`, space.ID, dstClean); err != nil {
			return nil, fmt.Errorf("kb: insert moved folder row: %w", err)
		}
	}

	// Rewrite space_files subtree.
	fileTag, err := tx.Exec(ctx, `
		UPDATE space_files
		SET rel_path = $3 || substr(rel_path, char_length($2) + 1),
		    updated_by = COALESCE($5::uuid, updated_by),
		    updated_at = now()
		WHERE space_id = $1::uuid AND deleted_at IS NULL
		  AND rel_path LIKE $4 ESCAPE '\'
	`, space.ID, srcClean, dstClean, srcPrefixLike, nullableUUID(actorID))
	if err != nil {
		return nil, fmt.Errorf("kb: rewrite space_files subtree: %w", err)
	}

	if err := s.rewriteACLPoliciesForMoveTx(ctx, tx, space.ID, srcClean, dstClean, true); err != nil {
		return nil, err
	}
	if err := s.rewriteFTSRelPathForMoveTx(ctx, tx, space.ID, srcClean, dstClean, true); err != nil {
		return nil, err
	}

	// Move physical directory via os.Root.Rename.
	renamedOnDisk := false
	if diskExists {
		if parent := path.Dir(dstClean); parent != "." && parent != "" {
			if mkErr := handle.root.MkdirAll(parent, 0o755); mkErr != nil {
				return nil, fmt.Errorf("kb: create destination parent dir: %w", mkErr)
			}
		}
		if mvErr := handle.root.Rename(srcClean, dstClean); mvErr != nil {
			return nil, fmt.Errorf("kb: rename physical folder: %w", mvErr)
		}
		renamedOnDisk = true
	}

	if err := tx.Commit(ctx); err != nil {
		if renamedOnDisk {
			if rbErr := handle.root.Rename(dstClean, srcClean); rbErr != nil {
				slog.Error("kb: compensating reverse rename failed after folder move tx commit error",
					"space_id", space.ID,
					"space_slug", space.Slug,
					"from", dstClean,
					"to", srcClean,
					"commit_err", err,
					"rollback_err", rbErr,
				)
			}
		}
		return nil, fmt.Errorf("kb: commit folder move tx: %w", err)
	}

	// Rewrite optional RAG index rel_path metadata for the moved subtree.
	if ci := s.resolveChunkIndex(); ci != nil {
		if err := ci.RewriteRelPathSubtree(ctx, space.ID, SourceProviderVFS, srcClean, dstClean); err != nil {
			slog.Warn("kb: post-commit index subtree rel_path rewrite failed after folder move",
				"space_id", space.ID,
				"space_slug", space.Slug,
				"from", srcClean,
				"to", dstClean,
				"error", err,
			)
		}
	}
	_, _, _ = s.ReprojectACLForTarget(ctx, space, ACLTargetFolder, dstClean)

	updatedCount := int(folderTag.RowsAffected() + fileTag.RowsAffected())
	if updatedCount == 0 {
		updatedCount = 1
	}
	res := &MoveEntryResult{
		Moved:        true,
		FromPath:     srcClean,
		ToPath:       dstClean,
		Kind:         "folder",
		UpdatedCount: updatedCount,
	}
	s.publishEntryMovedEvent(ctx, space, res, "", actorID)
	return res, nil
}

// SetEntryPinned pins or unpins a file or folder in space_files / space_folders.
func (s *VFSService) SetEntryPinned(ctx context.Context, spaceSlug, relPath, kind string, pinned bool) (string, bool, error) {
	if err := ctx.Err(); err != nil {
		return "", false, err
	}
	cleanPath, err := sanitizeRelPath(relPath, false)
	if err != nil {
		return "", false, err
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return "", false, err
	}

	normKind := strings.ToLower(strings.TrimSpace(kind))
	if normKind != "" && normKind != "file" && normKind != "folder" {
		return "", false, fmt.Errorf("%w: kind must be 'file' or 'folder'", ErrInvalidInput)
	}

	if normKind == "" {
		// Infer kind from PG tables or disk.
		var isFile bool
		if err := s.pool.QueryRow(ctx, `
			SELECT EXISTS(SELECT 1 FROM space_files WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL)
		`, space.ID, cleanPath).Scan(&isFile); err == nil && isFile {
			normKind = "file"
		} else {
			normKind = "folder"
		}
	}

	if normKind == "file" {
		tag, err := s.pool.Exec(ctx, `
			UPDATE space_files
			SET pinned = $3, updated_at = now()
			WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
		`, space.ID, cleanPath, pinned)
		if err != nil {
			return "", false, fmt.Errorf("kb: pin space_files: %w", err)
		}
		if tag.RowsAffected() == 0 {
			return "", false, fmt.Errorf("%w: %s", ErrFileNotFound, cleanPath)
		}
		return cleanPath, pinned, nil
	}

	// Folder pin: update or materialize implicit/disk folder row.
	tag, err := s.pool.Exec(ctx, `
		UPDATE space_folders
		SET pinned = $3, updated_at = now()
		WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
	`, space.ID, cleanPath, pinned)
	if err != nil {
		return "", false, fmt.Errorf("kb: pin space_folders: %w", err)
	}
	if tag.RowsAffected() == 0 {
		// Check if it exists as an implicit prefix or on disk.
		exists := false
		prefixLike := escapeLikePrefix(cleanPath) + "/%"
		_ = s.pool.QueryRow(ctx, `
			SELECT EXISTS(SELECT 1 FROM space_files WHERE space_id = $1::uuid AND rel_path LIKE $2 ESCAPE '\' AND deleted_at IS NULL)
		`, space.ID, prefixLike).Scan(&exists)
		if !exists {
			if handle, hErr := s.getSpaceHandleForSpace(space); hErr == nil {
				if info, stErr := handle.root.Lstat(cleanPath); stErr == nil && info.IsDir() {
					exists = true
				}
			}
		}
		if !exists {
			return "", false, fmt.Errorf("%w: folder %s", ErrFileNotFound, cleanPath)
		}
		if _, err := s.pool.Exec(ctx, `
			INSERT INTO space_folders (space_id, rel_path, pinned)
			VALUES ($1::uuid, $2, $3)
			ON CONFLICT (space_id, rel_path) WHERE deleted_at IS NULL
			DO UPDATE SET pinned = EXCLUDED.pinned, updated_at = now()
		`, space.ID, cleanPath, pinned); err != nil {
			return "", false, fmt.Errorf("kb: upsert pin space_folders: %w", err)
		}
	}
	return cleanPath, pinned, nil
}

// SoftDeleteEntry soft-deletes either a single file or an entire folder subtree with a shared
// trash_batch_id — eliminating ghost rows in space_files and optional RAG indexes without hard-deleting
// folders via os.RemoveAll.
func (s *VFSService) SoftDeleteEntry(ctx context.Context, spaceSlug, relPath, actorID string) (*TrashEntryResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	cleanPath, err := sanitizeRelPath(relPath, false)
	if err != nil {
		return nil, err
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}
	handle, err := s.getSpaceHandleForSpace(space)
	if err != nil {
		return nil, err
	}

	// Check if cleanPath is an active file first.
	var isActiveFile bool
	if err := s.pool.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM space_files
			WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
		)
	`, space.ID, cleanPath).Scan(&isActiveFile); err != nil {
		return nil, fmt.Errorf("kb: check file for soft delete: %w", err)
	}
	if isActiveFile {
		sf, err := s.SoftDeleteFile(ctx, spaceSlug, cleanPath, actorID)
		if err != nil {
			return nil, err
		}
		return &TrashEntryResult{
			TrashBatchID: sf.TrashBatchID,
			RelPath:      sf.RelPath,
			Kind:         "file",
			DeletedCount: 1,
		}, nil
	}

	// Otherwise treat as folder subtree (or disk-only entry).
	prefixLike := escapeLikePrefix(cleanPath) + "/%"
	var hasPGFolder bool
	if err := s.pool.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM space_folders
			WHERE space_id = $1::uuid AND deleted_at IS NULL AND (rel_path = $2 OR rel_path LIKE $3 ESCAPE '\')
		) OR EXISTS(
			SELECT 1 FROM space_files
			WHERE space_id = $1::uuid AND deleted_at IS NULL AND rel_path LIKE $3 ESCAPE '\'
		)
	`, space.ID, cleanPath, prefixLike).Scan(&hasPGFolder); err != nil {
		return nil, fmt.Errorf("kb: check folder for soft delete: %w", err)
	}

	diskInfo, diskErr := handle.root.Lstat(cleanPath)
	diskExists := diskErr == nil
	if !hasPGFolder && !diskExists {
		return nil, fmt.Errorf("%w: %s", ErrFileNotFound, cleanPath)
	}

	batchID := uuid.NewString()
	kind := "folder"
	if !hasPGFolder && diskExists && !diskInfo.IsDir() {
		kind = "file"
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("kb: begin folder soft delete tx: %w", err)
	}
	defer tx.Rollback(ctx)

	var deletedFolders int64
	var deletedFileIDs []string
	var deletedRelPaths []string

	if kind == "folder" {
		fTag, err := tx.Exec(ctx, `
			UPDATE space_folders
			SET deleted_at = now(),
			    trash_batch_id = $4::uuid,
			    updated_at = now()
			WHERE space_id = $1::uuid AND deleted_at IS NULL
			  AND (rel_path = $2 OR rel_path LIKE $3 ESCAPE '\')
		`, space.ID, cleanPath, prefixLike, batchID)
		if err != nil {
			return nil, fmt.Errorf("kb: soft delete space_folders subtree: %w", err)
		}
		deletedFolders = fTag.RowsAffected()

		// Ensure the root folder itself has a soft-deleted anchor row for batch restore.
		var rootRecorded bool
		_ = tx.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM space_folders
				WHERE space_id = $1::uuid AND rel_path = $2 AND trash_batch_id = $3::uuid
			)
		`, space.ID, cleanPath, batchID).Scan(&rootRecorded)
		if !rootRecorded {
			if _, err := tx.Exec(ctx, `
				INSERT INTO space_folders (space_id, rel_path, trash_batch_id, deleted_at)
				VALUES ($1::uuid, $2, $3::uuid, now())
			`, space.ID, cleanPath, batchID); err != nil {
				return nil, fmt.Errorf("kb: record soft-deleted root folder: %w", err)
			}
			deletedFolders++
		}

		rows, err := tx.Query(ctx, `
			UPDATE space_files
			SET deleted_at = now(),
			    trash_batch_id = $3::uuid,
			    updated_by = COALESCE($4::uuid, updated_by),
			    updated_at = now()
			WHERE space_id = $1::uuid AND deleted_at IS NULL
			  AND rel_path LIKE $2 ESCAPE '\'
			RETURNING id::text, rel_path
		`, space.ID, prefixLike, batchID, nullableUUID(actorID))
		if err != nil {
			return nil, fmt.Errorf("kb: soft delete space_files subtree: %w", err)
		}
		for rows.Next() {
			var fid, rp string
			if err := rows.Scan(&fid, &rp); err != nil {
				rows.Close()
				return nil, err
			}
			deletedFileIDs = append(deletedFileIDs, fid)
			if rp != "" {
				deletedRelPaths = append(deletedRelPaths, rp)
			}
		}
		rows.Close()
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("kb: commit folder soft delete tx: %w", err)
	}

	var deletedFileURIs []string
	if len(deletedFileIDs) > 0 {
		deletedFileURIs = make([]string, len(deletedFileIDs))
		for i, fid := range deletedFileIDs {
			deletedFileURIs[i] = BuildFileSourceURI(space.Slug, fid)
		}
		// Purge optional RAG index entries for every deleted file in the subtree.
		if ci := s.resolveChunkIndex(); ci != nil {
			if _, err := ci.DeleteByURIs(ctx, space.ID, SourceProviderVFS, deletedFileURIs); err != nil {
				return nil, fmt.Errorf("kb: purge subtree chunks: %w", err)
			}
		}
	}

	// Move physical directory/file into .trash/<batchID>/tree via os.Root (never os.RemoveAll).
	if diskExists {
		if mkErr := handle.root.MkdirAll(trashDirName+"/"+batchID, 0o755); mkErr == nil {
			_ = handle.root.Rename(cleanPath, trashDirName+"/"+batchID+"/tree")
		}
	}

	deletedCount := int(deletedFolders) + len(deletedFileIDs)
	if deletedCount == 0 {
		deletedCount = 1
	}

	if s.eventBus != nil {
		payload, _ := json.Marshal(extsdk.VFSFileDeletedPayload{
			SpaceID:         space.ID,
			SpaceSlug:       space.Slug,
			RelPath:         cleanPath,
			Kind:            kind,
			TrashBatchID:    batchID,
			DeletedCount:    deletedCount,
			DeletedFileIDs:  deletedFileIDs,
			DeletedFileURIs: deletedFileURIs,
			DeletedRelPaths: deletedRelPaths,
			ActorID:         actorID,
		})
		_ = s.eventBus.Publish(ctx, drivers.Event{
			SpecVersion: drivers.CloudEventsSpecVersion,
			ID:          uuid.NewString(),
			Type:        extsdk.EventVFSFileDeleted,
			Source:      "/core/kb/vfs",
			OrgID:       space.OrgID,
			SpaceID:     space.ID,
			SubjectURI:  buildVFSEntrySubjectURI(space.Slug, kind, cleanPath),
			Time:        time.Now().UTC(),
			Data:        payload,
		})
	}

	return &TrashEntryResult{
		TrashBatchID: batchID,
		RelPath:      cleanPath,
		Kind:         kind,
		DeletedCount: deletedCount,
	}, nil
}

// RestoreTrashBatch atomically restores an entire soft-deleted folder/file batch by trash_batch_id.
func (s *VFSService) RestoreTrashBatch(ctx context.Context, spaceSlug, trashBatchID, actorID string) (*RestoreBatchResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	batchID := strings.TrimSpace(trashBatchID)
	if _, err := uuid.Parse(batchID); err != nil {
		return nil, fmt.Errorf("%w: invalid trash_batch_id %q", ErrInvalidInput, trashBatchID)
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("kb: begin restore batch tx: %w", err)
	}
	defer tx.Rollback(ctx)

	// Load folders and files belonging to this batch.
	var folderPaths []string
	fRows, err := tx.Query(ctx, `
		SELECT rel_path FROM space_folders
		WHERE space_id = $1::uuid AND trash_batch_id = $2::uuid AND deleted_at IS NOT NULL
		ORDER BY char_length(rel_path) ASC, rel_path ASC
		FOR UPDATE
	`, space.ID, batchID)
	if err != nil {
		return nil, fmt.Errorf("kb: lookup trashed batch folders: %w", err)
	}
	for fRows.Next() {
		var p string
		if err := fRows.Scan(&p); err != nil {
			fRows.Close()
			return nil, err
		}
		folderPaths = append(folderPaths, p)
	}
	fRows.Close()

	var filePaths []string
	fiRows, err := tx.Query(ctx, `
		SELECT rel_path FROM space_files
		WHERE space_id = $1::uuid AND trash_batch_id = $2::uuid AND deleted_at IS NOT NULL
		ORDER BY rel_path ASC
		FOR UPDATE
	`, space.ID, batchID)
	if err != nil {
		return nil, fmt.Errorf("kb: lookup trashed batch files: %w", err)
	}
	for fiRows.Next() {
		var p string
		if err := fiRows.Scan(&p); err != nil {
			fiRows.Close()
			return nil, err
		}
		filePaths = append(filePaths, p)
	}
	fiRows.Close()

	if len(folderPaths) == 0 && len(filePaths) == 0 {
		return nil, fmt.Errorf("%w: trash batch %s", ErrFileNotFound, batchID)
	}

	// Check for active path conflicts.
	allPaths := append(append([]string(nil), folderPaths...), filePaths...)
	var hasConflict bool
	if err := tx.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM space_folders WHERE space_id = $1::uuid AND rel_path = ANY($2::text[]) AND deleted_at IS NULL
		) OR EXISTS(
			SELECT 1 FROM space_files WHERE space_id = $1::uuid AND rel_path = ANY($2::text[]) AND deleted_at IS NULL
		)
	`, space.ID, allPaths).Scan(&hasConflict); err != nil {
		return nil, fmt.Errorf("kb: check restore batch conflicts: %w", err)
	}
	if hasConflict {
		return nil, fmt.Errorf("%w: one or more paths in trash batch %s already exist", ErrPathConflict, batchID)
	}

	// Ensure ancestors of top-level restored entry exist.
	rootRestorePath := ""
	if len(folderPaths) > 0 {
		rootRestorePath = folderPaths[0]
		if err := ensureAncestorFoldersTx(ctx, tx, space.ID, rootRestorePath); err != nil {
			return nil, err
		}
	} else if len(filePaths) > 0 {
		rootRestorePath = filePaths[0]
		if err := ensureAncestorFoldersTx(ctx, tx, space.ID, rootRestorePath); err != nil {
			return nil, err
		}
	}

	fTag, err := tx.Exec(ctx, `
		UPDATE space_folders
		SET deleted_at = NULL,
		    trash_batch_id = NULL,
		    updated_at = now()
		WHERE space_id = $1::uuid AND trash_batch_id = $2::uuid AND deleted_at IS NOT NULL
	`, space.ID, batchID)
	if err != nil {
		return nil, fmt.Errorf("kb: restore batch folders: %w", err)
	}

	restoredRows, err := tx.Query(ctx, `
		UPDATE space_files
		SET deleted_at = NULL,
		    trash_batch_id = NULL,
		    updated_by = COALESCE($3::uuid, updated_by),
		    updated_at = now()
		WHERE space_id = $1::uuid AND trash_batch_id = $2::uuid AND deleted_at IS NOT NULL
		RETURNING id::text, space_id::text, rel_path, size_bytes, mime_type, COALESCE(sha256, ''),
		          refinery_tier, refinery_status, COALESCE(refinery_cache_sha256, ''),
		          refined_at, COALESCE(updated_by::text, ''), updated_at, created_at, deleted_at
	`, space.ID, batchID, nullableUUID(actorID))
	if err != nil {
		return nil, fmt.Errorf("kb: restore batch files: %w", err)
	}
	restoredFiles := make([]SpaceFile, 0, len(filePaths))
	for restoredRows.Next() {
		sf, scanErr := scanSpaceFileRow(restoredRows, space.Slug)
		if scanErr != nil {
			restoredRows.Close()
			return nil, fmt.Errorf("kb: scan restored batch file: %w", scanErr)
		}
		restoredFiles = append(restoredFiles, *sf)
	}
	restoredRows.Close()

	// Restore physical payload from .trash/<batchID>/tree or per-file .trash/<fileID>.
	handle, err := s.getSpaceHandleForSpace(space)
	if err != nil {
		return nil, err
	}
	batchTreeTrash := trashDirName + "/" + batchID + "/tree"
	if _, statErr := handle.root.Lstat(batchTreeTrash); statErr == nil && rootRestorePath != "" {
		if parent := path.Dir(rootRestorePath); parent != "." && parent != "" {
			if mkErr := handle.root.MkdirAll(parent, 0o755); mkErr != nil {
				return nil, fmt.Errorf("kb: recreate parent dir on batch restore: %w", mkErr)
			}
		}
		if mvErr := handle.root.Rename(batchTreeTrash, rootRestorePath); mvErr != nil {
			return nil, fmt.Errorf("kb: restore physical folder from trash: %w", mvErr)
		}
		_ = handle.root.Remove(trashDirName + "/" + batchID)
	} else {
		for _, sf := range restoredFiles {
			trashPath := trashDirName + "/" + sf.ID
			if _, statErr := handle.root.Lstat(trashPath); statErr == nil {
				if parent := path.Dir(sf.RelPath); parent != "." && parent != "" {
					_ = handle.root.MkdirAll(parent, 0o755)
				}
				_ = handle.root.Rename(trashPath, sf.RelPath)
			}
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("kb: commit restore batch tx: %w", err)
	}

	for i := range restoredFiles {
		s.publishFileEvent(ctx, "vfs.file.restored", space, &restoredFiles[i], actorID)
	}

	return &RestoreBatchResult{
		TrashBatchID:  batchID,
		RestoredCount: int(fTag.RowsAffected()) + len(restoredFiles),
		Files:         restoredFiles,
	}, nil
}

func (s *VFSService) publishEntryMovedEvent(ctx context.Context, space spaceRecord, res *MoveEntryResult, fileID, actorID string) {
	if s.eventBus == nil || res == nil {
		return
	}
	payload, err := json.Marshal(EntryMovedEventPayload{
		SpaceID:      space.ID,
		SpaceSlug:    space.Slug,
		FromPath:     res.FromPath,
		ToPath:       res.ToPath,
		Kind:         res.Kind,
		FileID:       fileID,
		UpdatedCount: res.UpdatedCount,
		ActorID:      actorID,
	})
	if err != nil {
		return
	}
	subjectURI := buildVFSEntrySubjectURI(space.Slug, res.Kind, res.ToPath)
	if fileID != "" {
		subjectURI = BuildFileSourceURI(space.Slug, fileID)
	}
	_ = s.eventBus.Publish(ctx, drivers.Event{
		SpecVersion: drivers.CloudEventsSpecVersion,
		ID:          uuid.NewString(),
		Type:        EventVFSEntryMoved,
		Source:      "/core/kb/vfs",
		OrgID:       space.OrgID,
		SpaceID:     space.ID,
		SubjectURI:  subjectURI,
		Time:        time.Now().UTC(),
		Data:        payload,
	})
}

func buildVFSEntrySubjectURI(spaceSlug, kind, relPath string) string {
	clean := strings.TrimPrefix(strings.TrimSpace(relPath), "/")
	raw := fmt.Sprintf("fdb://%s/%s/%s/%s", spaceSlug, SourceProviderVFS, kind, clean)
	if _, err := extsdk.ParseURI(raw); err == nil {
		return raw
	}
	segs := strings.Split(clean, "/")
	for i, seg := range segs {
		segs[i] = url.PathEscape(seg)
	}
	return fmt.Sprintf("fdb://%s/%s/%s/%s", spaceSlug, SourceProviderVFS, kind, strings.Join(segs, "/"))
}

func compareLowerCase(a, b string) int {
	i, j := 0, 0
	for i < len(a) && j < len(b) {
		ba, bb := a[i], b[j]
		if ba < utf8.RuneSelf && bb < utf8.RuneSelf {
			if ba >= 'A' && ba <= 'Z' {
				ba += 'a' - 'A'
			}
			if bb >= 'A' && bb <= 'Z' {
				bb += 'a' - 'A'
			}
			if ba != bb {
				if ba < bb {
					return -1
				}
				return 1
			}
			i++
			j++
			continue
		}
		ra, sa := utf8.DecodeRuneInString(a[i:])
		rb, sb := utf8.DecodeRuneInString(b[j:])
		la := unicode.ToLower(ra)
		lb := unicode.ToLower(rb)
		if la != lb {
			if la < lb {
				return -1
			}
			return 1
		}
		i += sa
		j += sb
	}
	if i < len(a) {
		return 1
	}
	if j < len(b) {
		return -1
	}
	return 0
}

func sortTreeEntries(entries []TreeEntry) {
	slices.SortFunc(entries, func(a, b TreeEntry) int {
		if a.IsDir != b.IsDir {
			if a.IsDir {
				return -1
			}
			return 1
		}
		return compareLowerCase(a.Name, b.Name)
	})
}

func isReservedEntryName(name string) bool {
	return name == trashDirName || name == versionsDirName || strings.HasPrefix(name, ".fdbase-tmp-")
}

func isReservedRelPath(relPath string) bool {
	return relPath == trashDirName || relPath == versionsDirName ||
		strings.HasPrefix(relPath, trashDirName+"/") ||
		strings.HasPrefix(relPath, versionsDirName+"/")
}
