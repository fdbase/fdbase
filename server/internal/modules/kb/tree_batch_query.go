package kb

import (
	"context"
	"fmt"
	"path"
	"time"

	"github.com/jackc/pgx/v5"
)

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
