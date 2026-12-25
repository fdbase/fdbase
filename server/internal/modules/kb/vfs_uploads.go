package kb

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
)

// InitUpload creates a new 5MB-chunked resumable upload session after validating
// path safety, host disk watermark (< 95%), and space storage_quota_bytes.
func (s *VFSService) InitUpload(ctx context.Context, spaceSlug, relPath string, totalSize int64, mimeType string) (*UploadSession, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	cleanPath, err := sanitizeRelPath(relPath, false)
	if err != nil {
		return nil, err
	}
	if totalSize < 0 {
		return nil, fmt.Errorf("%w: negative totalSize %d", ErrInvalidInput, totalSize)
	}

	wm, err := s.checkDiskForWrite(ctx)
	if err != nil {
		return nil, err
	}

	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}
	if err := s.checkSpaceQuota(ctx, space, cleanPath, totalSize); err != nil {
		return nil, err
	}

	if strings.TrimSpace(mimeType) == "" {
		mimeType = detectMimeType(cleanPath)
	}

	totalParts := 1
	if totalSize > 0 {
		totalParts = int((totalSize + s.partSizeBytes - 1) / s.partSizeBytes)
	}

	now := time.Now().UTC()
	sess := &UploadSession{
		UploadID:      uuid.NewString(),
		SpaceID:       space.ID,
		SpaceSlug:     space.Slug,
		RelPath:       cleanPath,
		TotalSize:     totalSize,
		PartSizeBytes: s.partSizeBytes,
		TotalParts:    totalParts,
		MimeType:      mimeType,
		Parts:         make(map[int]UploadedPart),
		DiskWarning:   wm.Warning,
		CreatedAt:     now,
		UpdatedAt:     now,
	}

	uploadDir := s.uploadDirPath(sess.UploadID)
	if err := os.MkdirAll(uploadDir, 0o755); err != nil {
		return nil, fmt.Errorf("kb: create upload staging dir: %w", err)
	}
	if err := s.persistUploadMeta(sess); err != nil {
		_ = os.RemoveAll(uploadDir)
		return nil, err
	}

	s.uploadsMu.Lock()
	s.uploads[sess.UploadID] = cloneUploadSession(sess)
	s.uploadsMu.Unlock()

	return cloneUploadSession(sess), nil
}

// GetUploadSession retrieves an active resumable upload session (from memory or disk meta.json).
func (s *VFSService) GetUploadSession(ctx context.Context, uploadID string) (*UploadSession, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := validateUploadID(uploadID); err != nil {
		return nil, err
	}

	unlock := s.acquireUploadLock(uploadID)
	defer unlock()

	sess, err := s.loadUploadSessionLocked(uploadID)
	if err != nil {
		return nil, err
	}
	return cloneUploadSession(sess), nil
}

// UploadPart streams one chunk (0-indexed) into the upload staging directory via os.Root,
// computing SHA-256 on the fly and persisting resumable progress to meta.json.
func (s *VFSService) UploadPart(ctx context.Context, uploadID string, partIndex int, reader io.Reader) (*UploadedPart, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := validateUploadID(uploadID); err != nil {
		return nil, err
	}
	if reader == nil {
		return nil, fmt.Errorf("%w: nil part reader", ErrInvalidInput)
	}
	if _, err := s.checkDiskForWrite(ctx); err != nil {
		return nil, err
	}

	unlock := s.acquireUploadLock(uploadID)
	defer unlock()

	sess, err := s.loadUploadSessionLocked(uploadID)
	if err != nil {
		return nil, err
	}
	if partIndex < 0 || partIndex >= sess.TotalParts {
		return nil, fmt.Errorf("%w: part %d outside [0,%d)", ErrInvalidPartIndex, partIndex, sess.TotalParts)
	}

	uploadRoot, err := os.OpenRoot(s.uploadDirPath(uploadID))
	if err != nil {
		if os.IsNotExist(err) {
			return nil, fmt.Errorf("%w: %s", ErrUploadNotFound, uploadID)
		}
		return nil, fmt.Errorf("kb: open upload root: %w", err)
	}
	defer uploadRoot.Close()

	partName := partFileName(partIndex)
	tmpName, err := randomTempName()
	if err != nil {
		return nil, err
	}

	tmpFile, err := uploadRoot.OpenFile(tmpName, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if err != nil {
		return nil, fmt.Errorf("kb: create temp part file: %w", err)
	}
	cleanupTmp := func() {
		_ = tmpFile.Close()
		_ = uploadRoot.Remove(tmpName)
	}

	hasher := sha256.New()
	limited := io.LimitReader(reader, sess.PartSizeBytes+1)
	written, err := io.Copy(io.MultiWriter(tmpFile, hasher), limited)
	if err != nil {
		cleanupTmp()
		return nil, fmt.Errorf("kb: write upload part %d: %w", partIndex, err)
	}
	if written > sess.PartSizeBytes {
		cleanupTmp()
		return nil, fmt.Errorf("%w: part %d > %d bytes", ErrPartTooLarge, partIndex, sess.PartSizeBytes)
	}
	if err := tmpFile.Sync(); err != nil {
		cleanupTmp()
		return nil, fmt.Errorf("kb: sync part %d: %w", partIndex, err)
	}
	if err := tmpFile.Close(); err != nil {
		_ = uploadRoot.Remove(tmpName)
		return nil, fmt.Errorf("kb: close part %d: %w", partIndex, err)
	}
	if err := uploadRoot.Rename(tmpName, partName); err != nil {
		_ = uploadRoot.Remove(tmpName)
		return nil, fmt.Errorf("kb: finalize part %d: %w", partIndex, err)
	}

	part := UploadedPart{
		PartIndex:  partIndex,
		SizeBytes:  written,
		SHA256:     hex.EncodeToString(hasher.Sum(nil)),
		UploadedAt: time.Now().UTC(),
	}
	if sess.Parts == nil {
		sess.Parts = make(map[int]UploadedPart)
	}
	sess.Parts[partIndex] = part
	sess.UpdatedAt = part.UploadedAt

	if err := s.persistUploadMeta(sess); err != nil {
		return nil, err
	}
	s.uploadsMu.Lock()
	s.uploads[uploadID] = cloneUploadSession(sess)
	s.uploadsMu.Unlock()

	return &part, nil
}

// CompleteUpload merges all uploaded parts sequentially into the target Space VFS via os.Root,
// computes the full-file SHA-256 on the fly, atomically renames into place, persists
// space_files & space_file_versions, and emits a vfs.file.upserted CloudEvent.
func (s *VFSService) CompleteUpload(ctx context.Context, uploadID string, actorID string) (*SpaceFile, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := validateUploadID(uploadID); err != nil {
		return nil, err
	}

	wm, err := s.checkDiskForWrite(ctx)
	if err != nil {
		return nil, err
	}

	unlock := s.acquireUploadLock(uploadID)
	defer unlock()

	sess, err := s.loadUploadSessionLocked(uploadID)
	if err != nil {
		return nil, err
	}

	var missing []int
	var declaredPartsSum int64
	for i := 0; i < sess.TotalParts; i++ {
		p, ok := sess.Parts[i]
		if !ok {
			missing = append(missing, i)
			continue
		}
		declaredPartsSum += p.SizeBytes
	}
	if len(missing) > 0 {
		return nil, fmt.Errorf("%w: missing part indices %v", ErrUploadIncomplete, missing)
	}
	if declaredPartsSum != sess.TotalSize {
		return nil, fmt.Errorf("%w: sum=%d expected=%d", ErrUploadSizeMismatch, declaredPartsSum, sess.TotalSize)
	}

	var space spaceRecord
	if strings.TrimSpace(sess.SpaceID) != "" {
		space, err = s.lookupSpaceByID(ctx, sess.SpaceID)
	} else {
		space, err = s.lookupSpace(ctx, sess.SpaceSlug)
	}
	if err != nil {
		return nil, err
	}
	if err := s.checkSpaceQuota(ctx, space, sess.RelPath, sess.TotalSize); err != nil {
		return nil, err
	}

	handle, err := s.getSpaceHandleForSpace(space)
	if err != nil {
		return nil, err
	}

	uploadRoot, err := os.OpenRoot(s.uploadDirPath(uploadID))
	if err != nil {
		return nil, fmt.Errorf("kb: open upload root for merge: %w", err)
	}
	defer uploadRoot.Close()

	parent := path.Dir(sess.RelPath)
	if parent != "." && parent != "" {
		if err := handle.root.MkdirAll(parent, 0o755); err != nil {
			return nil, fmt.Errorf("kb: create parent directories: %w", err)
		}
	}
	if info, err := handle.root.Lstat(sess.RelPath); err == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return nil, fmt.Errorf("%w: symlink target rejected", drivers.ErrSymlinkRejected)
		}
	}

	tmpBase, err := randomTempName()
	if err != nil {
		return nil, err
	}
	tmpPath := tmpBase
	if parent != "." && parent != "" {
		tmpPath = parent + "/" + tmpBase
	}

	dstFile, err := handle.root.OpenFile(tmpPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if err != nil {
		return nil, fmt.Errorf("kb: create atomic merge temp file: %w", err)
	}
	cleanupDst := func() {
		_ = dstFile.Close()
		_ = handle.root.Remove(tmpPath)
	}

	hasher := sha256.New()
	mw := io.MultiWriter(dstFile, hasher)
	var totalWritten int64

	for i := 0; i < sess.TotalParts; i++ {
		if err := ctx.Err(); err != nil {
			cleanupDst()
			return nil, err
		}
		pf, err := uploadRoot.Open(partFileName(i))
		if err != nil {
			cleanupDst()
			return nil, fmt.Errorf("kb: open part %d: %w", i, err)
		}
		n, copyErr := io.Copy(mw, pf)
		closeErr := pf.Close()
		if copyErr != nil {
			cleanupDst()
			return nil, fmt.Errorf("kb: merge part %d: %w", i, copyErr)
		}
		if closeErr != nil {
			cleanupDst()
			return nil, fmt.Errorf("kb: close part %d: %w", i, closeErr)
		}
		totalWritten += n
	}

	if totalWritten != sess.TotalSize {
		cleanupDst()
		return nil, fmt.Errorf("%w: merged=%d expected=%d", ErrUploadSizeMismatch, totalWritten, sess.TotalSize)
	}
	if err := dstFile.Sync(); err != nil {
		cleanupDst()
		return nil, fmt.Errorf("kb: fsync merged file: %w", err)
	}
	if err := dstFile.Close(); err != nil {
		_ = handle.root.Remove(tmpPath)
		return nil, fmt.Errorf("kb: close merged file: %w", err)
	}
	if err := handle.root.Rename(tmpPath, sess.RelPath); err != nil {
		_ = handle.root.Remove(tmpPath)
		return nil, fmt.Errorf("kb: atomic rename merged file: %w", err)
	}

	digest := hex.EncodeToString(hasher.Sum(nil))
	var blobKey string
	if s.blobStore != nil {
		blobKey = drivers.CASBlobKey(space.OrgID, digest)
		if rf, oErr := handle.root.Open(sess.RelPath); oErr == nil {
			_, putErr := s.blobStore.Put(ctx, blobKey, rf, totalWritten, sess.MimeType)
			_ = rf.Close()
			if putErr != nil {
				return nil, fmt.Errorf("kb: store merged blob %s: %w", blobKey, putErr)
			}
		} else {
			return nil, fmt.Errorf("kb: reopen merged file for blob store: %w", oErr)
		}
	}

	sf, isNewFile, err := s.recordFileUpsert(ctx, space, sess.RelPath, totalWritten, sess.MimeType, digest, blobKey, actorID, "chunked_upload")
	if err != nil {
		return nil, err
	}
	sf.DiskWarning = wm.Warning || sess.DiskWarning

	var ftsPreview []byte
	if totalWritten <= MaxTextPreviewBytes {
		if raw, _, rErr := s.ReadFile(ctx, space.Slug, sess.RelPath); rErr == nil {
			ftsPreview = raw
		}
	}
	s.syncGovernanceOnFileUpsert(ctx, space, sf, ftsPreview, actorID, isNewFile)

	// Clean up upload staging directory and memory cache.
	_ = uploadRoot.Close()
	_ = os.RemoveAll(s.uploadDirPath(uploadID))
	s.uploadsMu.Lock()
	delete(s.uploads, uploadID)
	s.uploadsMu.Unlock()

	var extractedURIs []string
	if IsMarkdownFile(sess.RelPath, sess.MimeType) && totalWritten <= MaxTextPreviewBytes {
		if rf, oErr := handle.root.Open(sess.RelPath); oErr == nil {
			if raw, rErr := io.ReadAll(io.LimitReader(rf, MaxTextPreviewBytes+1)); rErr == nil && int64(len(raw)) <= MaxTextPreviewBytes {
				extractedURIs = ExtractMarkdownLinks(string(raw), space.Slug)
			}
			_ = rf.Close()
		}
	}

	s.publishFileEventWithLinks(ctx, "vfs.file.upserted", space, sf, actorID, extractedURIs)
	return sf, nil
}

// AbortUpload cancels an in-progress upload session and deletes all staged parts.
func (s *VFSService) AbortUpload(ctx context.Context, uploadID string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := validateUploadID(uploadID); err != nil {
		return err
	}
	unlock := s.acquireUploadLock(uploadID)
	defer unlock()

	_ = os.RemoveAll(s.uploadDirPath(uploadID))
	s.uploadsMu.Lock()
	delete(s.uploads, uploadID)
	s.uploadsMu.Unlock()
	return nil
}

func (s *VFSService) uploadDirPath(uploadID string) string {
	return filepath.Join(s.dataDir, uploadsSubdir, uploadID)
}

// acquireUploadLock acquires a reference-counted per-uploadID mutex so concurrent operations
// on the same uploadID always serialize on the exact same lock instance, and the map entry is
// evicted only after the final holder/waiter unlocks.
func (s *VFSService) acquireUploadLock(uploadID string) func() {
	s.uploadsMu.Lock()
	entry, ok := s.uploadLocks[uploadID]
	if !ok {
		entry = &uploadLockEntry{}
		s.uploadLocks[uploadID] = entry
	}
	entry.refs++
	s.uploadsMu.Unlock()

	entry.mu.Lock()
	var once sync.Once
	return func() {
		once.Do(func() {
			entry.mu.Unlock()
			s.uploadsMu.Lock()
			entry.refs--
			if entry.refs == 0 && s.uploadLocks[uploadID] == entry {
				delete(s.uploadLocks, uploadID)
			}
			s.uploadsMu.Unlock()
		})
	}
}

func (s *VFSService) loadUploadSessionLocked(uploadID string) (*UploadSession, error) {
	s.uploadsMu.Lock()
	cached, ok := s.uploads[uploadID]
	s.uploadsMu.Unlock()
	if ok && cached != nil {
		return cloneUploadSession(cached), nil
	}

	uploadRoot, err := os.OpenRoot(s.uploadDirPath(uploadID))
	if err != nil {
		if os.IsNotExist(err) {
			return nil, fmt.Errorf("%w: %s", ErrUploadNotFound, uploadID)
		}
		return nil, fmt.Errorf("kb: open upload dir: %w", err)
	}
	defer uploadRoot.Close()

	raw, err := uploadRoot.ReadFile(uploadMetaFilename)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, fmt.Errorf("%w: %s", ErrUploadNotFound, uploadID)
		}
		return nil, fmt.Errorf("kb: read upload meta: %w", err)
	}
	var sess UploadSession
	if err := json.Unmarshal(raw, &sess); err != nil {
		return nil, fmt.Errorf("kb: unmarshal upload meta: %w", err)
	}
	if sess.Parts == nil {
		sess.Parts = make(map[int]UploadedPart)
	}
	s.uploadsMu.Lock()
	s.uploads[uploadID] = cloneUploadSession(&sess)
	s.uploadsMu.Unlock()
	return &sess, nil
}

func (s *VFSService) persistUploadMeta(sess *UploadSession) error {
	raw, err := json.MarshalIndent(sess, "", "  ")
	if err != nil {
		return fmt.Errorf("kb: marshal upload meta: %w", err)
	}
	uploadRoot, err := os.OpenRoot(s.uploadDirPath(sess.UploadID))
	if err != nil {
		return fmt.Errorf("kb: open upload root for meta: %w", err)
	}
	defer uploadRoot.Close()

	tmpName, err := randomTempName()
	if err != nil {
		return err
	}
	f, err := uploadRoot.OpenFile(tmpName, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if err != nil {
		return fmt.Errorf("kb: create temp meta: %w", err)
	}
	if _, err := f.Write(raw); err != nil {
		_ = f.Close()
		_ = uploadRoot.Remove(tmpName)
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = uploadRoot.Remove(tmpName)
		return err
	}
	if err := f.Close(); err != nil {
		_ = uploadRoot.Remove(tmpName)
		return err
	}
	if err := uploadRoot.Rename(tmpName, uploadMetaFilename); err != nil {
		_ = uploadRoot.Remove(tmpName)
		return err
	}
	return nil
}
