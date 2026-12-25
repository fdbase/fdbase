package kb

import (
	"context"
	"database/sql"
	"fmt"
	"path"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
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
