package kb

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
)

// WriteFile is a convenience helper that atomically writes a complete byte slice via
// drivers.LocalRootStorage (os.Root), enforces disk watermark & space quota, persists
// space_files + space_file_versions, and publishes vfs.file.upserted.
func (s *VFSService) WriteFile(ctx context.Context, spaceSlug, relPath string, data []byte, mimeType string, actorID string) (*SpaceFile, error) {
	return s.WriteFileWithExpectedSHA256(ctx, spaceSlug, relPath, data, mimeType, actorID, "")
}

// WriteFileWithExpectedSHA256 behaves like WriteFile, and when expectedSHA256 is non-empty,
// performs an optimistic concurrency check against the current file's SHA-256 digest,
// returning ErrVersionConflict if the file was modified concurrently.
func (s *VFSService) WriteFileWithExpectedSHA256(ctx context.Context, spaceSlug, relPath string, data []byte, mimeType string, actorID string, expectedSHA256 string) (*SpaceFile, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	cleanPath, err := sanitizeRelPath(relPath, false)
	if err != nil {
		return nil, err
	}
	wm, err := s.checkDiskForWrite(ctx)
	if err != nil {
		return nil, err
	}

	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}
	sizeBytes := int64(len(data))
	if err := s.checkSpaceQuota(ctx, space, cleanPath, sizeBytes); err != nil {
		return nil, err
	}

	if strings.TrimSpace(mimeType) == "" {
		mimeType = detectMimeType(cleanPath)
	}

	handle, err := s.getSpaceHandleForSpace(space)
	if err != nil {
		return nil, err
	}

	expected := normalizeExpectedSHA256(expectedSHA256)
	if expected != "" {
		currentSHA, exists, err := s.currentFileSHA256(ctx, space, handle, cleanPath)
		if err != nil {
			return nil, err
		}
		if !exists || currentSHA == "" || !strings.EqualFold(currentSHA, expected) {
			return nil, fmt.Errorf("%w: expected=%s actual=%s exists=%v", ErrVersionConflict, expected, currentSHA, exists)
		}
	}

	sum := sha256.Sum256(data)
	digest := hex.EncodeToString(sum[:])

	var blobKey string
	if s.blobStore != nil {
		blobKey = drivers.CASBlobKey(space.OrgID, digest)
		if _, putErr := s.blobStore.Put(ctx, blobKey, bytes.NewReader(data), sizeBytes, mimeType); putErr != nil {
			return nil, fmt.Errorf("kb: store blob %s: %w", blobKey, putErr)
		}
		if s.assetCache != nil {
			_, _, _ = s.assetCache.Put(s.assetCache.CacheKey("blobstore", blobKey, ""), data)
		}
	}

	writeDisk := func() error {
		if err := handle.storage.WriteAtomic(ctx, cleanPath, data, 0o644); err != nil {
			return fmt.Errorf("kb: atomic write %s/%s: %w", spaceSlug, cleanPath, err)
		}
		return nil
	}

	sf, isNewFile, err := s.recordFileUpsertWithExpectedSHA256(ctx, space, cleanPath, sizeBytes, mimeType, digest, blobKey, actorID, "direct_write", expected, writeDisk)
	if err != nil {
		return nil, err
	}
	sf.DiskWarning = wm.Warning

	s.syncGovernanceOnFileUpsert(ctx, space, sf, data, actorID, isNewFile)
	var extractedURIs []string
	if IsMarkdownFile(cleanPath, mimeType) {
		extractedURIs = ExtractMarkdownLinks(string(data), space.Slug)
	}
	s.publishFileEventWithLinks(ctx, "vfs.file.upserted", space, sf, actorID, extractedURIs)
	return sf, nil
}

func normalizeExpectedSHA256(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" || s == "*" {
		return ""
	}
	s = strings.TrimPrefix(s, "W/")
	s = strings.Trim(s, `"`)
	return strings.ToLower(strings.TrimSpace(s))
}

func (s *VFSService) currentFileSHA256(ctx context.Context, space spaceRecord, handle *spaceHandle, cleanPath string) (string, bool, error) {
	if s.pool != nil {
		meta, deletedOnly, err := s.lookupFileMeta(ctx, space, cleanPath)
		if err != nil {
			return "", false, err
		}
		if deletedOnly {
			return "", false, nil
		}
		if meta != nil && strings.TrimSpace(meta.SHA256) != "" {
			return strings.ToLower(strings.TrimSpace(meta.SHA256)), true, nil
		}
	}
	raw, err := handle.storage.Read(ctx, cleanPath)
	if err != nil {
		if os.IsNotExist(err) {
			return "", false, nil
		}
		return "", false, err
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:]), true, nil
}

// ReadFile reads a file strictly through drivers.LocalRootStorage (os.Root).
func (s *VFSService) ReadFile(ctx context.Context, spaceSlug, relPath string) ([]byte, *SpaceFile, error) {
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	cleanPath, err := sanitizeRelPath(relPath, false)
	if err != nil {
		return nil, nil, err
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, nil, err
	}
	meta, deletedOnly, err := s.lookupFileMeta(ctx, space, cleanPath)
	if err != nil {
		return nil, nil, err
	}
	if deletedOnly {
		return nil, nil, fmt.Errorf("%w: %s", ErrFileNotFound, cleanPath)
	}

	handle, err := s.getSpaceHandleForSpace(space)
	if err != nil {
		return nil, nil, err
	}
	data, err := handle.storage.Read(ctx, cleanPath)
	if err != nil {
		if os.IsNotExist(err) {
			if meta != nil && meta.BlobKey != "" && s.blobStore != nil {
				blobBytes, bErr := s.fetchBlobStoreBytes(ctx, meta.BlobKey)
				if bErr != nil {
					return nil, nil, bErr
				}
				return blobBytes, meta, nil
			}
			if meta != nil && meta.StorageID != "" && meta.ExternalID != "" {
				cloudBytes, cErr := s.fetchCloudAssetBytes(ctx, meta)
				if cErr != nil {
					return nil, nil, cErr
				}
				return cloudBytes, meta, nil
			}
			return nil, nil, fmt.Errorf("%w: %s", ErrFileNotFound, cleanPath)
		}
		return nil, nil, err
	}
	if meta == nil {
		info, statErr := handle.storage.Stat(ctx, cleanPath)
		if statErr == nil {
			sum := sha256.Sum256(data)
			meta = &SpaceFile{
				SpaceID:        space.ID,
				SpaceSlug:      space.Slug,
				RelPath:        cleanPath,
				SizeBytes:      info.Size,
				MimeType:       detectMimeType(cleanPath),
				SHA256:         hex.EncodeToString(sum[:]),
				RefineryTier:   "meta_only",
				RefineryStatus: "pending",
				UpdatedAt:      info.ModTime,
				CreatedAt:      info.ModTime,
			}
		}
	}
	return data, meta, nil
}

// ReadFileBounded streams at most maxBytes from the Space VFS (or backing BlobStore without
// filling AssetCache) using io.LimitReader(maxBytes+1), returning ErrTooLarge immediately if
// the underlying file exceeds maxBytes (closing any StatFile -> ReadFile TOCTOU growth window).
func (s *VFSService) ReadFileBounded(ctx context.Context, spaceSlug, relPath string, maxBytes int64) ([]byte, *SpaceFile, error) {
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	if maxBytes <= 0 {
		return s.ReadFile(ctx, spaceSlug, relPath)
	}
	cleanPath, err := sanitizeRelPath(relPath, false)
	if err != nil {
		return nil, nil, err
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, nil, err
	}
	meta, deletedOnly, err := s.lookupFileMeta(ctx, space, cleanPath)
	if err != nil {
		return nil, nil, err
	}
	if deletedOnly {
		return nil, nil, fmt.Errorf("%w: %s", ErrFileNotFound, cleanPath)
	}
	if meta != nil && meta.SizeBytes > maxBytes {
		return nil, nil, fmt.Errorf("%w: %s (%d bytes > %d limit)", ErrTooLarge, cleanPath, meta.SizeBytes, maxBytes)
	}

	readBoundedStream := func(r io.Reader) ([]byte, error) {
		data, rErr := io.ReadAll(io.LimitReader(r, maxBytes+1))
		if rErr != nil {
			return nil, rErr
		}
		if int64(len(data)) > maxBytes {
			return nil, fmt.Errorf("%w: %s exceeds %d bytes limit", ErrTooLarge, cleanPath, maxBytes)
		}
		return data, nil
	}

	handle, err := s.getSpaceHandleForSpace(space)
	if err != nil {
		return nil, nil, err
	}
	f, openErr := handle.root.Open(cleanPath)
	if openErr != nil {
		if os.IsNotExist(openErr) {
			if meta != nil && meta.BlobKey != "" && s.blobStore != nil {
				rc, _, bErr := s.blobStore.Get(ctx, meta.BlobKey)
				if bErr != nil {
					if errors.Is(bErr, drivers.ErrBlobNotFound) {
						return nil, nil, fmt.Errorf("%w: %s", ErrFileNotFound, cleanPath)
					}
					return nil, nil, bErr
				}
				defer rc.Close()
				data, rErr := readBoundedStream(rc)
				if rErr != nil {
					return nil, nil, rErr
				}
				return data, meta, nil
			}
			if meta != nil && meta.StorageID != "" && meta.ExternalID != "" {
				cloudBytes, cErr := s.fetchCloudAssetBytes(ctx, meta)
				if cErr != nil {
					return nil, nil, cErr
				}
				if int64(len(cloudBytes)) > maxBytes {
					return nil, nil, fmt.Errorf("%w: %s exceeds %d bytes limit", ErrTooLarge, cleanPath, maxBytes)
				}
				return cloudBytes, meta, nil
			}
			return nil, nil, fmt.Errorf("%w: %s", ErrFileNotFound, cleanPath)
		}
		return nil, nil, openErr
	}
	defer f.Close()

	info, statErr := f.Stat()
	if statErr != nil {
		return nil, nil, statErr
	}
	if info.IsDir() {
		return nil, nil, fmt.Errorf("%w: %s", ErrIsDir, cleanPath)
	}
	if info.Size() > maxBytes {
		return nil, nil, fmt.Errorf("%w: %s (%d bytes > %d limit)", ErrTooLarge, cleanPath, info.Size(), maxBytes)
	}
	data, rErr := readBoundedStream(f)
	if rErr != nil {
		return nil, nil, rErr
	}
	if meta == nil {
		sum := sha256.Sum256(data)
		meta = &SpaceFile{
			SpaceID:        space.ID,
			SpaceSlug:      space.Slug,
			RelPath:        cleanPath,
			SizeBytes:      info.Size(),
			MimeType:       detectMimeType(cleanPath),
			SHA256:         hex.EncodeToString(sum[:]),
			RefineryTier:   "meta_only",
			RefineryStatus: "pending",
			UpdatedAt:      info.ModTime().UTC(),
			CreatedAt:      info.ModTime().UTC(),
		}
	}
	return data, meta, nil
}

// StatFile returns active file metadata (including normalized RelPath, SizeBytes, MimeType, and
// SHA256) without loading the full file into memory. Returns ErrFileNotFound when missing/deleted
// and ErrIsDir when relPath points to a directory.
func (s *VFSService) StatFile(ctx context.Context, spaceSlug, relPath string) (*SpaceFile, error) {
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
	meta, deletedOnly, err := s.lookupFileMeta(ctx, space, cleanPath)
	if err != nil {
		return nil, err
	}
	if deletedOnly {
		return nil, fmt.Errorf("%w: %s", ErrFileNotFound, cleanPath)
	}
	if meta != nil && strings.TrimSpace(meta.SHA256) != "" {
		cp := *meta
		cp.RelPath = cleanPath
		if strings.TrimSpace(cp.MimeType) == "" {
			cp.MimeType = detectMimeType(cleanPath)
		}
		return &cp, nil
	}

	handle, err := s.getSpaceHandleForSpace(space)
	if err != nil {
		return nil, err
	}
	f, err := handle.root.Open(cleanPath)
	if err != nil {
		if os.IsNotExist(err) {
			if meta != nil {
				cp := *meta
				cp.RelPath = cleanPath
				if strings.TrimSpace(cp.MimeType) == "" {
					cp.MimeType = detectMimeType(cleanPath)
				}
				return &cp, nil
			}
			return nil, fmt.Errorf("%w: %s", ErrFileNotFound, cleanPath)
		}
		return nil, err
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if info.IsDir() {
		return nil, fmt.Errorf("%w: %s", ErrIsDir, cleanPath)
	}
	hasher := sha256.New()
	if _, err := io.Copy(hasher, f); err != nil {
		return nil, fmt.Errorf("kb: hash %s/%s: %w", spaceSlug, cleanPath, err)
	}
	digest := hex.EncodeToString(hasher.Sum(nil))
	if meta != nil {
		cp := *meta
		cp.RelPath = cleanPath
		cp.SHA256 = digest
		if cp.SizeBytes == 0 {
			cp.SizeBytes = info.Size()
		}
		if strings.TrimSpace(cp.MimeType) == "" {
			cp.MimeType = detectMimeType(cleanPath)
		}
		return &cp, nil
	}
	return &SpaceFile{
		SpaceID:        space.ID,
		SpaceSlug:      space.Slug,
		RelPath:        cleanPath,
		SizeBytes:      info.Size(),
		MimeType:       detectMimeType(cleanPath),
		SHA256:         digest,
		RefineryTier:   "meta_only",
		RefineryStatus: "pending",
		UpdatedAt:      info.ModTime().UTC(),
		CreatedAt:      info.ModTime().UTC(),
	}, nil
}

// ListFiles enumerates direct children of relDir via drivers.LocalRootStorage (os.Root),
// omitting internal .trash and temporary staging entries. Always returns a non-nil slice.
func (s *VFSService) ListFiles(ctx context.Context, spaceSlug, relDir string) ([]FileEntry, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	cleanDir, err := sanitizeRelPath(relDir, true)
	if err != nil {
		return nil, err
	}
	handle, err := s.getSpaceHandleForContext(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}
	raw, err := handle.storage.List(ctx, cleanDir)
	if err != nil {
		if os.IsNotExist(err) && cleanDir == "." {
			return []FileEntry{}, nil
		}
		return nil, err
	}
	out := make([]FileEntry, 0, len(raw))
	for _, item := range raw {
		if item.Name == trashDirName || item.Name == versionsDirName ||
			strings.HasPrefix(item.Name, ".fdbase-tmp-") ||
			strings.HasPrefix(item.RelPath, trashDirName+"/") ||
			strings.HasPrefix(item.RelPath, versionsDirName+"/") {
			continue
		}
		mt := "inode/directory"
		if !item.IsDir {
			mt = detectMimeType(item.Name)
		}
		out = append(out, FileEntry{
			Name:      item.Name,
			RelPath:   item.RelPath,
			IsDir:     item.IsDir,
			SizeBytes: item.Size,
			MimeType:  mt,
			UpdatedAt: item.ModTime,
		})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].IsDir != out[j].IsDir {
			return out[i].IsDir
		}
		return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name)
	})
	return out, nil
}

// ServeDownloadForView serves the published stable snapshot for read-only viewers when a published
// version exists, falling back to ServeDownload for editors or unpublished files.
func (s *VFSService) ServeDownloadForView(w http.ResponseWriter, r *http.Request, spaceSlug, relPath, effectivePerm string) error {
	ctx := r.Context()
	if raw, modTime, mimeType, ok, err := s.ReadPublishedSnapshotBytesIfNeeded(ctx, spaceSlug, relPath, effectivePerm); err != nil {
		return err
	} else if ok {
		cleanPath, cErr := sanitizeRelPath(relPath, false)
		if cErr != nil {
			return cErr
		}
		baseName := path.Base(cleanPath)
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Type", mimeType)
		if isUnsafeInlineExtension(cleanPath) || isUnsafeInlineMime(mimeType) {
			w.Header().Set("Content-Disposition", formatAttachmentDisposition(baseName))
			w.Header().Set("Content-Security-Policy", "sandbox")
			w.Header().Set("X-Frame-Options", "DENY")
		} else if r.URL != nil && r.URL.Query().Get("download") == "1" {
			w.Header().Set("Content-Disposition", formatAttachmentDisposition(baseName))
			w.Header().Set("X-Frame-Options", "DENY")
		} else {
			// Safe inline previews (e.g. PDFs rendered in same-origin Spaces / Tables / Hub iframes).
			w.Header().Set("X-Frame-Options", "SAMEORIGIN")
		}
		http.ServeContent(w, r, baseName, modTime, bytes.NewReader(raw))
		return nil
	}
	return s.ServeDownload(w, r, spaceSlug, relPath)
}

// ServeDownload streams a Space VFS file via os.Root with full HTTP Range support
// (http.ServeContent) and enforces anti-XSS download headers on active/scriptable formats
// (.svg, .html, .htm, .xml, .xhtml).
func (s *VFSService) ServeDownload(w http.ResponseWriter, r *http.Request, spaceSlug, relPath string) error {
	ctx := r.Context()
	cleanPath, err := sanitizeRelPath(relPath, false)
	if err != nil {
		return err
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return err
	}
	meta, deletedOnly, err := s.lookupFileMeta(ctx, space, cleanPath)
	if err != nil {
		return err
	}
	if deletedOnly {
		return fmt.Errorf("%w: %s", ErrFileNotFound, cleanPath)
	}

	handle, err := s.getSpaceHandleForSpace(space)
	if err != nil {
		return err
	}
	baseName := path.Base(cleanPath)
	mimeType := ""
	if meta != nil && strings.TrimSpace(meta.MimeType) != "" {
		mimeType = meta.MimeType
	} else {
		mimeType = detectMimeType(cleanPath)
	}

	var (
		contentReader io.ReadSeeker
		modTime       time.Time
		closeFn       func()
	)

	f, err := handle.root.Open(cleanPath)
	if err != nil {
		if os.IsNotExist(err) && meta != nil && meta.BlobKey != "" && s.blobStore != nil {
			// Fast path 1: local O(1) AssetCache disk hit -> zero-copy http.ServeContent with Range support.
			cacheKey := s.assetCache.CacheKey("blobstore", meta.BlobKey, "")
			if bf, bfInfo, ok, openErr := s.assetCache.Open(cacheKey); openErr == nil && ok {
				contentReader = bf
				modTime = bfInfo.ModTime()
				closeFn = func() { _ = bf.Close() }
			} else {
				// Fast path 2: stream directly from BlobStore (GetRange / Get + io.CopyBuffer,
				// or optional <=60s PresignGet for safe non-inline files) — NEVER io.ReadAll into RAM!
				return s.serveBlobStoreStreaming(w, r, cleanPath, baseName, mimeType, meta)
			}
		} else if os.IsNotExist(err) && meta != nil && meta.StorageID != "" && meta.ExternalID != "" {
			cf, cfInfo, memData, cErr := s.openCloudAsset(ctx, meta)
			if cErr != nil {
				return cErr
			}
			if cf != nil {
				contentReader = cf
				modTime = cfInfo.ModTime()
				closeFn = func() { _ = cf.Close() }
			} else {
				contentReader = bytes.NewReader(memData)
				modTime = meta.UpdatedAt
			}
		} else {
			if os.IsNotExist(err) {
				return fmt.Errorf("%w: %s", ErrFileNotFound, cleanPath)
			}
			return err
		}
	} else {
		info, statErr := f.Stat()
		if statErr != nil {
			_ = f.Close()
			return statErr
		}
		if info.IsDir() {
			_ = f.Close()
			return fmt.Errorf("%w: %s is a directory", ErrFileNotFound, cleanPath)
		}
		contentReader = f
		modTime = info.ModTime()
		closeFn = func() { _ = f.Close() }
	}
	if closeFn != nil {
		defer closeFn()
	}

	writeDownloadSecurityHeaders(w, r, cleanPath, baseName, mimeType)
	http.ServeContent(w, r, baseName, modTime, contentReader)
	return nil
}

func (s *VFSService) recordFileUpsert(ctx context.Context, space spaceRecord, relPath string, sizeBytes int64, mimeType, sha256Hex, blobKey, actorID, note string) (*SpaceFile, bool, error) {
	return s.recordFileUpsertWithExpectedSHA256(ctx, space, relPath, sizeBytes, mimeType, sha256Hex, blobKey, actorID, note, "", nil)
}

func (s *VFSService) recordFileUpsertWithExpectedSHA256(ctx context.Context, space spaceRecord, relPath string, sizeBytes int64, mimeType, sha256Hex, blobKey, actorID, note, expectedSHA string, beforeCommitDiskFn func() error) (*SpaceFile, bool, error) {
	hasBlobCol := s.hasBlobKeyColumn(ctx)

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, false, fmt.Errorf("kb: begin upsert tx: %w", err)
	}
	defer tx.Rollback(ctx)

	// Push optimistic lock validation inside PG tx row lock (FOR UPDATE) to eliminate TOCTOU & resurrection.
	if expectedSHA != "" {
		var curSHA string
		lockErr := tx.QueryRow(ctx, `
			SELECT COALESCE(sha256, '')
			FROM space_files
			WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
			FOR UPDATE
		`, space.ID, relPath).Scan(&curSHA)
		if errors.Is(lockErr, pgx.ErrNoRows) {
			return nil, false, fmt.Errorf("%w: target %s no longer exists (expected=%s)", ErrVersionConflict, relPath, expectedSHA)
		}
		if lockErr != nil {
			return nil, false, fmt.Errorf("kb: lock space_files for optimistic check: %w", lockErr)
		}
		if !strings.EqualFold(strings.TrimSpace(curSHA), expectedSHA) {
			return nil, false, fmt.Errorf("%w: expected=%s actual=%s", ErrVersionConflict, expectedSHA, curSHA)
		}
	}

	actorArg := nullableUUID(actorID)

	if err := ensureAncestorFoldersTx(ctx, tx, space.ID, relPath); err != nil {
		return nil, false, err
	}

	var isNewFile bool
	var sf SpaceFile
	var refinedAt, deletedAt sql.NullTime
	err = tx.QueryRow(ctx, `
		INSERT INTO space_files (
			space_id, rel_path, size_bytes, mime_type, sha256,
			updated_by, updated_at, refinery_tier, refinery_status
		)
		VALUES ($1::uuid, $2, $3, $4, $5, $6::uuid, now(), 'meta_only', 'pending')
		ON CONFLICT (space_id, rel_path) WHERE deleted_at IS NULL
		DO UPDATE SET
			size_bytes = EXCLUDED.size_bytes,
			mime_type = EXCLUDED.mime_type,
			sha256 = EXCLUDED.sha256,
			updated_by = COALESCE(EXCLUDED.updated_by, space_files.updated_by),
			updated_at = now(),
			refinery_status = CASE
				WHEN space_files.sha256 = EXCLUDED.sha256 THEN space_files.refinery_status
				ELSE 'pending'
			END
		RETURNING id::text, space_id::text, rel_path, size_bytes, mime_type, COALESCE(sha256, ''),
		          refinery_tier, refinery_status, COALESCE(refinery_cache_sha256, ''),
		          refined_at, COALESCE(updated_by::text, ''), updated_at, created_at, deleted_at,
		          (xmax = 0) AS is_new
	`, space.ID, relPath, sizeBytes, mimeType, sha256Hex, actorArg).Scan(
		&sf.ID, &sf.SpaceID, &sf.RelPath, &sf.SizeBytes, &sf.MimeType, &sf.SHA256,
		&sf.RefineryTier, &sf.RefineryStatus, &sf.RefineryCacheSHA256,
		&refinedAt, &sf.UpdatedBy, &sf.UpdatedAt, &sf.CreatedAt, &deletedAt,
		&isNewFile,
	)
	if err != nil {
		return nil, false, fmt.Errorf("kb: upsert space_files: %w", err)
	}
	sf.SpaceSlug = space.Slug
	if refinedAt.Valid {
		t := refinedAt.Time.UTC()
		sf.RefinedAt = &t
	}
	if deletedAt.Valid {
		t := deletedAt.Time.UTC()
		sf.DeletedAt = &t
	}
	sf.UpdatedAt = sf.UpdatedAt.UTC()
	sf.CreatedAt = sf.CreatedAt.UTC()

	var versionNo int
	err = tx.QueryRow(ctx, `
		INSERT INTO space_file_versions (
			file_id, version_no, sha256, size_bytes, note, snapshot_path, created_by
		)
		VALUES (
			$1::uuid,
			COALESCE((SELECT MAX(version_no) FROM space_file_versions WHERE file_id = $1::uuid), 0) + 1,
			$2, $3, $4, '', $5::uuid
		)
		RETURNING version_no
	`, sf.ID, sha256Hex, sizeBytes, note, actorArg).Scan(&versionNo)
	if err != nil {
		return nil, false, fmt.Errorf("kb: insert space_file_versions: %w", err)
	}
	sf.VersionNo = versionNo

	if strings.TrimSpace(blobKey) != "" && hasBlobCol {
		if _, bkErr := tx.Exec(ctx, `UPDATE space_files SET blob_key = $2 WHERE id = $1::uuid`, sf.ID, blobKey); bkErr != nil {
			return nil, false, fmt.Errorf("kb: update space_files blob_key: %w", bkErr)
		}
		if _, vkErr := tx.Exec(ctx, `UPDATE space_file_versions SET blob_key = $3 WHERE file_id = $1::uuid AND version_no = $2`, sf.ID, versionNo, blobKey); vkErr != nil {
			return nil, false, fmt.Errorf("kb: update space_file_versions blob_key: %w", vkErr)
		}
		sf.BlobKey = blobKey
	}

	if beforeCommitDiskFn != nil {
		if diskErr := beforeCommitDiskFn(); diskErr != nil {
			return nil, false, diskErr
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, false, fmt.Errorf("kb: commit file upsert: %w", err)
	}

	// P1-3: Persist local version snapshot copy (<= 10 MiB) OUTSIDE PG transaction so locks are never held during disk I/O.
	if strings.TrimSpace(blobKey) == "" && sizeBytes >= 0 && sizeBytes <= maxVersionSnapshotBytes {
		s.writeLocalVersionSnapshotAsyncSafe(ctx, space, sf.ID, relPath, versionNo)
	}
	return &sf, isNewFile, nil
}

func (s *VFSService) writeLocalVersionSnapshotAsyncSafe(ctx context.Context, space spaceRecord, fileID, relPath string, versionNo int) {
	handle, hErr := s.getSpaceHandleForSpace(space)
	if hErr != nil {
		return
	}
	srcFile, oErr := handle.root.Open(relPath)
	if oErr != nil {
		return
	}
	defer srcFile.Close()

	snapDir := versionsDirName + "/" + fileID
	snapPath := fmt.Sprintf("%s/v%d", snapDir, versionNo)
	if mkErr := handle.root.MkdirAll(snapDir, 0o755); mkErr != nil {
		return
	}
	dstFile, cErr := handle.root.Create(snapPath)
	if cErr != nil {
		return
	}
	_, cpErr := io.Copy(dstFile, srcFile)
	clErr := dstFile.Close()
	if cpErr == nil && clErr == nil {
		_, _ = s.pool.Exec(ctx, `
			UPDATE space_file_versions
			SET snapshot_path = $3
			WHERE file_id = $1::uuid AND version_no = $2
		`, fileID, versionNo, snapPath)
	} else {
		_ = handle.root.Remove(snapPath)
	}
}

func (s *VFSService) lookupFileMeta(ctx context.Context, space spaceRecord, relPath string) (active *SpaceFile, deletedOnly bool, err error) {
	if space.ID == "" {
		return nil, false, nil
	}
	hasCloud := s.hasCloudAssetColumns(ctx)
	hasBlob := s.hasBlobKeyColumn(ctx)

	var sf *SpaceFile
	switch {
	case hasCloud && hasBlob:
		var out SpaceFile
		var refinedAt, deletedAt sql.NullTime
		err = s.pool.QueryRow(ctx, `
			SELECT id::text, space_id::text, rel_path, size_bytes, mime_type, COALESCE(sha256, ''),
			       refinery_tier, refinery_status, COALESCE(refinery_cache_sha256, ''),
			       refined_at, COALESCE(updated_by::text, ''), updated_at, created_at, deleted_at,
			       COALESCE(storage_id::text, ''), COALESCE(external_id, ''), COALESCE(external_rev, ''),
			       COALESCE(cache_state, ''), COALESCE(blob_key, '')
			FROM space_files
			WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
			LIMIT 1
		`, space.ID, relPath).Scan(
			&out.ID, &out.SpaceID, &out.RelPath, &out.SizeBytes, &out.MimeType, &out.SHA256,
			&out.RefineryTier, &out.RefineryStatus, &out.RefineryCacheSHA256,
			&refinedAt, &out.UpdatedBy, &out.UpdatedAt, &out.CreatedAt, &deletedAt,
			&out.StorageID, &out.ExternalID, &out.ExternalRev, &out.CacheState, &out.BlobKey,
		)
		if err == nil {
			out.SpaceSlug = space.Slug
			if refinedAt.Valid {
				t := refinedAt.Time.UTC()
				out.RefinedAt = &t
			}
			if deletedAt.Valid {
				t := deletedAt.Time.UTC()
				out.DeletedAt = &t
			}
			out.UpdatedAt = out.UpdatedAt.UTC()
			out.CreatedAt = out.CreatedAt.UTC()
			sf = &out
		}
	case hasCloud:
		sf, err = scanSpaceFileWithCloudRow(s.pool.QueryRow(ctx, `
			SELECT id::text, space_id::text, rel_path, size_bytes, mime_type, COALESCE(sha256, ''),
			       refinery_tier, refinery_status, COALESCE(refinery_cache_sha256, ''),
			       refined_at, COALESCE(updated_by::text, ''), updated_at, created_at, deleted_at,
			       COALESCE(storage_id::text, ''), COALESCE(external_id, ''), COALESCE(external_rev, ''),
			       COALESCE(cache_state, '')
			FROM space_files
			WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
			LIMIT 1
		`, space.ID, relPath), space.Slug)
	case hasBlob:
		var out SpaceFile
		var refinedAt, deletedAt sql.NullTime
		err = s.pool.QueryRow(ctx, `
			SELECT id::text, space_id::text, rel_path, size_bytes, mime_type, COALESCE(sha256, ''),
			       refinery_tier, refinery_status, COALESCE(refinery_cache_sha256, ''),
			       refined_at, COALESCE(updated_by::text, ''), updated_at, created_at, deleted_at,
			       COALESCE(blob_key, '')
			FROM space_files
			WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
			LIMIT 1
		`, space.ID, relPath).Scan(
			&out.ID, &out.SpaceID, &out.RelPath, &out.SizeBytes, &out.MimeType, &out.SHA256,
			&out.RefineryTier, &out.RefineryStatus, &out.RefineryCacheSHA256,
			&refinedAt, &out.UpdatedBy, &out.UpdatedAt, &out.CreatedAt, &deletedAt,
			&out.BlobKey,
		)
		if err == nil {
			out.SpaceSlug = space.Slug
			if refinedAt.Valid {
				t := refinedAt.Time.UTC()
				out.RefinedAt = &t
			}
			if deletedAt.Valid {
				t := deletedAt.Time.UTC()
				out.DeletedAt = &t
			}
			out.UpdatedAt = out.UpdatedAt.UTC()
			out.CreatedAt = out.CreatedAt.UTC()
			sf = &out
		}
	default:
		sf, err = scanSpaceFileRow(s.pool.QueryRow(ctx, `
			SELECT id::text, space_id::text, rel_path, size_bytes, mime_type, COALESCE(sha256, ''),
			       refinery_tier, refinery_status, COALESCE(refinery_cache_sha256, ''),
			       refined_at, COALESCE(updated_by::text, ''), updated_at, created_at, deleted_at
			FROM space_files
			WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
			LIMIT 1
		`, space.ID, relPath), space.Slug)
	}
	if err == nil {
		return sf, false, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return nil, false, fmt.Errorf("kb: lookup space_files: %w", err)
	}

	var hasDeleted bool
	if err := s.pool.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM space_files
			WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NOT NULL
		)
	`, space.ID, relPath).Scan(&hasDeleted); err != nil {
		return nil, false, fmt.Errorf("kb: check deleted status: %w", err)
	}
	return nil, hasDeleted, nil
}

func (s *VFSService) hasBlobKeyColumn(ctx context.Context) bool {
	if s == nil || s.pool == nil {
		return false
	}
	s.blobColMu.RLock()
	if !s.blobColChecked.IsZero() && (s.hasBlobKeyCol || time.Since(s.blobColChecked) < 30*time.Second) {
		val := s.hasBlobKeyCol
		s.blobColMu.RUnlock()
		return val
	}
	s.blobColMu.RUnlock()

	var exists bool
	err := s.pool.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1
			FROM information_schema.columns
			WHERE table_schema = current_schema()
			  AND table_name = 'space_files'
			  AND column_name = 'blob_key'
		)
	`).Scan(&exists)
	if err != nil {
		return false
	}
	s.blobColMu.Lock()
	s.hasBlobKeyCol = exists
	s.blobColChecked = time.Now()
	s.blobColMu.Unlock()
	return exists
}

func (s *VFSService) fetchBlobStoreBytes(ctx context.Context, blobKey string) ([]byte, error) {
	if s == nil || s.blobStore == nil || strings.TrimSpace(blobKey) == "" {
		return nil, ErrFileNotFound
	}
	cacheKey := s.assetCache.CacheKey("blobstore", blobKey, "")
	if data, ok, err := s.assetCache.Get(cacheKey); err == nil && ok {
		return data, nil
	}
	rc, info, err := s.blobStore.Get(ctx, blobKey)
	if err != nil {
		if errors.Is(err, drivers.ErrBlobNotFound) {
			return nil, fmt.Errorf("%w: %s", ErrFileNotFound, blobKey)
		}
		return nil, fmt.Errorf("kb: read blob %s: %w", blobKey, err)
	}
	defer rc.Close()

	// Stream into bounded AssetCache first when size fits, then read once, avoiding double growth;
	// for blobs exceeding AssetCache maxBytes, read directly using pre-sized buffer.
	var buf bytes.Buffer
	if info.SizeBytes > 0 && info.SizeBytes <= 64<<20 {
		buf.Grow(int(info.SizeBytes))
	}
	copyBufPtr := vfsCopyBufPool.Get().(*[]byte)
	_, copyErr := io.CopyBuffer(&buf, rc, *copyBufPtr)
	vfsCopyBufPool.Put(copyBufPtr)
	if copyErr != nil {
		return nil, fmt.Errorf("kb: stream blob %s: %w", blobKey, copyErr)
	}
	data := buf.Bytes()
	_, _, _ = s.assetCache.Put(cacheKey, data)
	return data, nil
}

// openBlobStoreAsset hydrates a BlobStore object to a seekable local *os.File strictly via
// streaming io.CopyBuffer (never io.ReadAll into Go heap). When the blob fits inside AssetCache,
// it streams into the O(1) LRU cache; otherwise it streams into a self-cleaning temp file.
func (s *VFSService) openBlobStoreAsset(ctx context.Context, blobKey string) (*os.File, os.FileInfo, func(), error) {
	if s == nil || s.blobStore == nil || strings.TrimSpace(blobKey) == "" {
		return nil, nil, nil, ErrFileNotFound
	}
	cacheKey := s.assetCache.CacheKey("blobstore", blobKey, "")
	if f, info, ok, err := s.assetCache.Open(cacheKey); err == nil && ok {
		return f, info, func() { _ = f.Close() }, nil
	}
	rc, info, err := s.blobStore.Get(ctx, blobKey)
	if err != nil {
		if errors.Is(err, drivers.ErrBlobNotFound) {
			return nil, nil, nil, fmt.Errorf("%w: %s", ErrFileNotFound, blobKey)
		}
		return nil, nil, nil, fmt.Errorf("kb: open blob %s: %w", blobKey, err)
	}

	if s.assetCache != nil && (info.SizeBytes <= 0 || info.SizeBytes <= s.assetCache.MaxBytes()) {
		stored, _, _, putErr := s.assetCache.PutStream(cacheKey, rc, info.SizeBytes)
		_ = rc.Close()
		if putErr != nil {
			return nil, nil, nil, putErr
		}
		if stored {
			if f, fi, ok, openErr := s.assetCache.Open(cacheKey); openErr == nil && ok {
				return f, fi, func() { _ = f.Close() }, nil
			}
		}
		// Blob exceeded cache maxBytes during streaming; reopen stream to a self-cleaning temp file.
		rc, _, err = s.blobStore.Get(ctx, blobKey)
		if err != nil {
			return nil, nil, nil, fmt.Errorf("kb: reopen oversized blob %s: %w", blobKey, err)
		}
	}
	defer rc.Close()

	tmpFile, err := os.CreateTemp("", "fdbase-blob-*")
	if err != nil {
		return nil, nil, nil, fmt.Errorf("kb: create streaming blob temp: %w", err)
	}
	tmpPath := tmpFile.Name()
	copyBufPtr := vfsCopyBufPool.Get().(*[]byte)
	_, copyErr := io.CopyBuffer(tmpFile, rc, *copyBufPtr)
	vfsCopyBufPool.Put(copyBufPtr)
	if copyErr != nil {
		_ = tmpFile.Close()
		_ = os.Remove(tmpPath)
		return nil, nil, nil, fmt.Errorf("kb: stream oversized blob %s: %w", blobKey, copyErr)
	}
	if _, seekErr := tmpFile.Seek(0, io.SeekStart); seekErr != nil {
		_ = tmpFile.Close()
		_ = os.Remove(tmpPath)
		return nil, nil, nil, seekErr
	}
	fi, statErr := tmpFile.Stat()
	if statErr != nil {
		_ = tmpFile.Close()
		_ = os.Remove(tmpPath)
		return nil, nil, nil, statErr
	}
	cleanup := func() {
		_ = tmpFile.Close()
		_ = os.Remove(tmpPath)
	}
	return tmpFile, fi, cleanup, nil
}

func (s *VFSService) fetchCloudAssetBytes(ctx context.Context, meta *SpaceFile) ([]byte, error) {
	if meta == nil || meta.StorageID == "" || meta.ExternalID == "" {
		return nil, ErrFileNotFound
	}
	key := s.assetCache.CacheKey(meta.StorageID, meta.ExternalID, meta.ExternalRev)
	if data, ok, err := s.assetCache.Get(key); err == nil && ok {
		return data, nil
	}
	fetcher := s.resolveCloudAssetFetcher()
	if fetcher == nil {
		return nil, fmt.Errorf("%w: cloud asset fetcher unavailable for %s", ErrFileNotFound, meta.RelPath)
	}
	data, err := fetcher.FetchAsset(ctx, meta.StorageID, meta.ExternalID)
	if err != nil {
		return nil, fmt.Errorf("kb: fetch cloud asset %s: %w", meta.RelPath, err)
	}
	if stored, _, putErr := s.assetCache.Put(key, data); putErr == nil && stored {
		s.markCloudAssetCached(ctx, meta)
	}
	return data, nil
}

func (s *VFSService) openCloudAsset(ctx context.Context, meta *SpaceFile) (*os.File, os.FileInfo, []byte, error) {
	if meta == nil || meta.StorageID == "" || meta.ExternalID == "" {
		return nil, nil, nil, ErrFileNotFound
	}
	key := s.assetCache.CacheKey(meta.StorageID, meta.ExternalID, meta.ExternalRev)
	if f, info, ok, err := s.assetCache.Open(key); err == nil && ok {
		return f, info, nil, nil
	}
	fetcher := s.resolveCloudAssetFetcher()
	if fetcher == nil {
		return nil, nil, nil, fmt.Errorf("%w: cloud asset fetcher unavailable for %s", ErrFileNotFound, meta.RelPath)
	}
	data, err := fetcher.FetchAsset(ctx, meta.StorageID, meta.ExternalID)
	if err != nil {
		return nil, nil, nil, fmt.Errorf("kb: fetch cloud asset %s: %w", meta.RelPath, err)
	}
	if stored, _, putErr := s.assetCache.Put(key, data); putErr == nil && stored {
		s.markCloudAssetCached(ctx, meta)
		if f, info, ok, openErr := s.assetCache.Open(key); openErr == nil && ok {
			return f, info, nil, nil
		}
	}
	return nil, nil, data, nil
}

func (s *VFSService) markCloudAssetCached(ctx context.Context, meta *SpaceFile) {
	if s == nil || s.pool == nil || meta == nil || meta.ID == "" {
		return
	}
	if meta.CacheState == "full" || meta.CacheState == "pinned" {
		return
	}
	if !s.hasCloudAssetColumns(ctx) {
		return
	}
	_, _ = s.pool.Exec(ctx, `
		UPDATE space_files
		SET cache_state = 'full', last_verified_at = now()
		WHERE id = $1::uuid AND deleted_at IS NULL AND cache_state <> 'pinned'
	`, meta.ID)
	meta.CacheState = "full"
}

func (s *VFSService) publishFileEvent(ctx context.Context, evtType string, space spaceRecord, sf *SpaceFile, actorID string) {
	s.publishFileEventWithLinks(ctx, evtType, space, sf, actorID, nil)
}

func (s *VFSService) publishFileEventWithLinks(ctx context.Context, evtType string, space spaceRecord, sf *SpaceFile, actorID string, extractedURIs []string) {
	if s.eventBus == nil || sf == nil {
		return
	}
	payload := map[string]any{
		"file_id":    sf.ID,
		"space_id":   space.ID,
		"space_slug": space.Slug,
		"rel_path":   sf.RelPath,
		"path":       sf.RelPath,
		"filename":   path.Base(sf.RelPath),
		"kind":       "file",
		"size_bytes": sf.SizeBytes,
		"mime_type":  sf.MimeType,
		"sha256":     sf.SHA256,
		"version_no": sf.VersionNo,
		"actor_id":   actorID,
	}
	if extractedURIs != nil {
		payload["extracted_uris"] = extractedURIs
	}
	data, err := json.Marshal(payload)
	if err != nil {
		return
	}
	_ = s.eventBus.Publish(ctx, drivers.Event{
		SpecVersion: drivers.CloudEventsSpecVersion,
		ID:          uuid.NewString(),
		Type:        evtType,
		Source:      "/core/kb/vfs",
		OrgID:       space.OrgID,
		SpaceID:     space.ID,
		SubjectURI:  BuildFileSourceURI(space.Slug, sf.ID),
		Time:        time.Now().UTC(),
		Data:        data,
	})
}
