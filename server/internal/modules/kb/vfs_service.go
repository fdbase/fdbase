package kb

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/xuri/excelize/v2"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/platform/memory"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	trashDirName            = ".trash"
	versionsDirName         = ".versions"
	maxVersionSnapshotBytes = 10 << 20 // 10 MiB per historical snapshot copy
	uploadsSubdir           = "runtime/uploads"
	uploadMetaFilename      = "meta.json"
)

var spaceSlugPattern = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$`)

// VFSConfig configures the production Space VFS service.
type VFSConfig struct {
	DataDir       string
	Pool          *pgxpool.Pool
	EventBus      drivers.EventBus
	Admission     *memory.Admission
	PartSizeBytes int64
	DiskWarnPct   float64
	DiskBlockPct  float64
	// DiskStatFn optionally overrides CheckDiskWatermark (primarily for deterministic testing).
	DiskStatFn func(dataDir string) (DiskWatermark, error)
	// ChunkIndex optionally injects the first-party RAG chunk store (ext-rag-pgvector).
	// When nil and no RAG plugin is active, VFS operates with zero RAG SQL.
	ChunkIndex contracts.ChunkIndexStore
	// AssetCacheMaxBytes caps the on-disk LRU cache under <DataDir>/cache/assets (default 512 MiB).
	AssetCacheMaxBytes int64
	// CloudFetcher optionally resolves externally mounted cloud asset bytes (e.g. mod-cloud-assets).
	CloudFetcher CloudAssetFetcher
	// BlobStore optionally backs file payloads and version snapshots with a protocol-neutral
	// object store (ADR-0001: S3/RustFS or LocalCASBlobStore). When nil, VFS uses local os.Root only.
	BlobStore drivers.BlobStore
	// Approvals optionally wires L1 core/approvals for HITL kb:doc_publish / kb:doc_deprecate workflows.
	Approvals *approvals.Service
	// Auth optionally wires L1 core/auth for strict intersection ACL evaluation.
	Auth *coreauth.Service
	// Now optionally overrides wall-clock time (primarily for deterministic TTL/LRU/SLA testing).
	Now func() time.Time
}

type spaceHandle struct {
	storage *drivers.LocalRootStorage
	root    *os.Root
}

func (h *spaceHandle) close() error {
	if h.storage != nil {
		return h.storage.Close()
	}
	return nil
}

type spaceRecord struct {
	ID                string
	OrgID             string
	Slug              string
	Kind              string
	MountPath         string
	StorageQuotaBytes *int64
}

// VFSService implements the production FDBase Space VFS backed by Go os.Root
// (via drivers.LocalRootStorage), 5MB resumable uploads, host disk watermark &
// space quota guards, safe Range downloads, soft delete/restore, and streaming
// excelize/v2 sheet preview.
type uploadLockEntry struct {
	mu   sync.Mutex
	refs int
}

type VFSService struct {
	dataDir       string
	pool          *pgxpool.Pool
	eventBus      drivers.EventBus
	admission     *memory.Admission
	partSizeBytes int64
	diskWarnPct   float64
	diskBlockPct  float64
	diskStatFn    func(dataDir string) (DiskWatermark, error)

	handlesMu sync.RWMutex
	handles   map[string]*spaceHandle

	uploadsMu   sync.Mutex
	uploadLocks map[string]*uploadLockEntry
	uploads     map[string]*UploadSession

	cloudColsMu        sync.RWMutex
	cloudColsCheckedAt time.Time
	hasCloudCols       bool

	chunkMu       sync.RWMutex
	chunkIndex    contracts.ChunkIndexStore
	chunkIndexSet bool

	cloudFetcherMu sync.RWMutex
	cloudFetcher   CloudAssetFetcher
	blobStore      drivers.BlobStore
	blobColMu        sync.RWMutex
	blobColChecked   time.Time
	hasBlobKeyCol    bool
	govTablesMu      sync.RWMutex
	govTablesChecked time.Time
	hasGovTables     bool
	assetCache       *AssetCache
	approvals        *approvals.Service
	auth             *coreauth.Service
	nowMu            sync.RWMutex
	nowFn            func() time.Time
}

// NewVFSService constructs a production Space VFS service rooted at cfg.DataDir.
func NewVFSService(cfg VFSConfig) (*VFSService, error) {
	dataDir := strings.TrimSpace(cfg.DataDir)
	if dataDir == "" {
		return nil, fmt.Errorf("%w: dataDir is required", ErrInvalidInput)
	}
	absDataDir, err := filepath.Abs(dataDir)
	if err != nil {
		return nil, fmt.Errorf("kb: resolve dataDir: %w", err)
	}
	if err := os.MkdirAll(filepath.Join(absDataDir, "spaces"), 0o770); err != nil {
		return nil, fmt.Errorf("kb: ensure spaces dir: %w", err)
	}
	if err := os.MkdirAll(filepath.Join(absDataDir, uploadsSubdir), 0o750); err != nil {
		return nil, fmt.Errorf("kb: ensure uploads dir: %w", err)
	}

	partSize := cfg.PartSizeBytes
	if partSize <= 0 {
		partSize = DefaultPartSizeBytes
	}
	warnPct := cfg.DiskWarnPct
	if warnPct <= 0 {
		warnPct = DefaultDiskWarnPercent
	}
	blockPct := cfg.DiskBlockPct
	if blockPct <= 0 {
		blockPct = DefaultDiskBlockPercent
	}
	statFn := cfg.DiskStatFn
	if statFn == nil {
		statFn = CheckDiskWatermark
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	assetCache, err := NewAssetCache(filepath.Join(absDataDir, assetCacheSubdir), cfg.AssetCacheMaxBytes, nowFn)
	if err != nil {
		return nil, err
	}

	return &VFSService{
		dataDir:       absDataDir,
		pool:          cfg.Pool,
		eventBus:      cfg.EventBus,
		admission:     cfg.Admission,
		partSizeBytes: partSize,
		diskWarnPct:   warnPct,
		diskBlockPct:  blockPct,
		diskStatFn:    statFn,
		handles:       make(map[string]*spaceHandle),
		uploadLocks:   make(map[string]*uploadLockEntry),
		uploads:       make(map[string]*UploadSession),
		chunkIndex:    cfg.ChunkIndex,
		chunkIndexSet: cfg.ChunkIndex != nil,
		cloudFetcher:  cfg.CloudFetcher,
		blobStore:     cfg.BlobStore,
		assetCache:    assetCache,
		approvals:     cfg.Approvals,
		auth:          cfg.Auth,
		nowFn:         nowFn,
	}, nil
}

// SetChunkIndex attaches (or detaches when nil) an optional ChunkIndexStore backend.
func (s *VFSService) SetChunkIndex(store contracts.ChunkIndexStore) {
	if s == nil {
		return
	}
	s.chunkMu.Lock()
	s.chunkIndex = store
	s.chunkIndexSet = true
	s.chunkMu.Unlock()
}

func (s *VFSService) resolveChunkIndex() contracts.ChunkIndexStore {
	if s == nil {
		return nil
	}
	s.chunkMu.RLock()
	ci := s.chunkIndex
	s.chunkMu.RUnlock()
	return ci
}

// DataDir returns the resolved FDBase data directory root.
func (s *VFSService) DataDir() string { return s.dataDir }

// PartSizeBytes returns the configured chunk size for resumable uploads.
func (s *VFSService) PartSizeBytes() int64 { return s.partSizeBytes }

// Pool returns the underlying PG17 pool when configured.
func (s *VFSService) Pool() *pgxpool.Pool {
	if s == nil {
		return nil
	}
	return s.pool
}

// SetCloudAssetFetcher attaches (or detaches when nil) an external cloud asset fetcher
// (such as mod-cloud-assets) for transparent read-through hydration and LRU caching.
func (s *VFSService) SetCloudAssetFetcher(fetcher CloudAssetFetcher) {
	if s == nil {
		return
	}
	s.cloudFetcherMu.Lock()
	s.cloudFetcher = fetcher
	s.cloudFetcherMu.Unlock()
}

func (s *VFSService) resolveCloudAssetFetcher() CloudAssetFetcher {
	if s == nil {
		return nil
	}
	s.cloudFetcherMu.RLock()
	f := s.cloudFetcher
	s.cloudFetcherMu.RUnlock()
	return f
}

// AssetCache returns the local on-disk LRU cache rooted at <DataDir>/cache/assets.
func (s *VFSService) AssetCache() *AssetCache {
	if s == nil {
		return nil
	}
	return s.assetCache
}

// BlobStore returns the configured protocol-neutral BlobStore (nil when running local POSIX only).
func (s *VFSService) BlobStore() drivers.BlobStore {
	if s == nil {
		return nil
	}
	return s.blobStore
}

// SetApprovals attaches (or detaches when nil) the L1 HITL approvals service.
func (s *VFSService) SetApprovals(svc *approvals.Service) {
	if s == nil {
		return
	}
	s.approvals = svc
}

// SetAuth attaches (or detaches when nil) the L1 auth service for intersection ACL checks.
func (s *VFSService) SetAuth(svc *coreauth.Service) {
	if s == nil {
		return
	}
	s.auth = svc
}

// SetNow overrides the wall-clock provider (intended for deterministic SLA testing).
func (s *VFSService) SetNow(fn func() time.Time) {
	if s == nil {
		return
	}
	s.nowMu.Lock()
	if fn == nil {
		s.nowFn = func() time.Time { return time.Now().UTC() }
	} else {
		s.nowFn = fn
	}
	s.nowMu.Unlock()
}

func (s *VFSService) now() time.Time {
	if s == nil {
		return time.Now().UTC()
	}
	s.nowMu.RLock()
	fn := s.nowFn
	s.nowMu.RUnlock()
	if fn != nil {
		return fn().UTC()
	}
	return time.Now().UTC()
}

// Close releases all cached os.Root handles and the local asset cache handle.
func (s *VFSService) Close() error {
	s.handlesMu.Lock()
	defer s.handlesMu.Unlock()
	var firstErr error
	for slug, h := range s.handles {
		if err := h.close(); err != nil && firstErr == nil {
			firstErr = err
		}
		delete(s.handles, slug)
	}
	if s.assetCache != nil {
		if err := s.assetCache.Close(); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

// DiskWatermark checks current host disk utilization against the service's warning/block thresholds.
func (s *VFSService) DiskWatermark() (DiskWatermark, error) {
	wm, err := s.diskStatFn(s.dataDir)
	if err != nil {
		return DiskWatermark{}, err
	}
	wm.Warning = wm.UsedPercent >= s.diskWarnPct
	wm.Blocked = wm.UsedPercent >= s.diskBlockPct
	switch {
	case wm.Blocked:
		wm.Status = "blocked"
	case wm.Warning:
		wm.Status = "warning"
	default:
		wm.Status = "ok"
	}
	return wm, nil
}

func (s *VFSService) checkDiskForWrite(ctx context.Context) (DiskWatermark, error) {
	wm, err := s.DiskWatermark()
	if err != nil {
		return DiskWatermark{}, err
	}
	if wm.Blocked {
		return wm, fmt.Errorf("%w (%.1f%% used >= %.0f%%)", ErrDiskFull, wm.UsedPercent, s.diskBlockPct)
	}
	if wm.Warning && s.eventBus != nil {
		payload, _ := json.Marshal(wm)
		_ = s.eventBus.Publish(ctx, drivers.Event{
			Type:   "vfs.disk.watermark_warning",
			Source: "/core/kb/vfs",
			Data:   payload,
		})
	}
	return wm, nil
}

// EnsureSpace opens (creating if needed) the os.Root-confined LocalRootStorage for spaceSlug.
func (s *VFSService) EnsureSpace(spaceSlug string) (*drivers.LocalRootStorage, error) {
	h, err := s.getSpaceHandle(spaceSlug)
	if err != nil {
		return nil, err
	}
	return h.storage, nil
}

func (s *VFSService) getSpaceHandle(spaceSlug string) (*spaceHandle, error) {
	if err := validateSpaceSlug(spaceSlug); err != nil {
		return nil, err
	}
	spaceDir, err := SpaceDir(s.dataDir, spaceSlug)
	if err != nil {
		return nil, err
	}
	return s.openSpaceHandleDir(spaceDir, spaceSlug)
}

func (s *VFSService) getSpaceHandleForSpace(space spaceRecord) (*spaceHandle, error) {
	spaceDir, err := SpaceDirForMount(s.dataDir, space.MountPath, space.OrgID, space.ID, space.Slug)
	if err != nil {
		return nil, err
	}
	return s.openSpaceHandleDir(spaceDir, space.Slug)
}

func (s *VFSService) getSpaceHandleForContext(ctx context.Context, spaceSlug string) (*spaceHandle, error) {
	if s.pool != nil {
		space, err := s.lookupSpace(ctx, spaceSlug)
		if err != nil {
			return nil, err
		}
		return s.getSpaceHandleForSpace(space)
	}
	return s.getSpaceHandle(spaceSlug)
}

func (s *VFSService) openSpaceHandleDir(spaceDir, label string) (*spaceHandle, error) {
	s.handlesMu.RLock()
	if h, ok := s.handles[spaceDir]; ok {
		s.handlesMu.RUnlock()
		return h, nil
	}
	s.handlesMu.RUnlock()

	s.handlesMu.Lock()
	defer s.handlesMu.Unlock()
	if h, ok := s.handles[spaceDir]; ok {
		return h, nil
	}

	st, err := drivers.NewLocalRootStorage(spaceDir)
	if err != nil {
		return nil, fmt.Errorf("kb: open LocalRootStorage for %s: %w", label, err)
	}
	h := &spaceHandle{storage: st, root: st.Root()}
	s.handles[spaceDir] = h
	return h, nil
}

func (s *VFSService) lookupSpace(ctx context.Context, spaceSlug string) (spaceRecord, error) {
	if err := validateSpaceSlug(spaceSlug); err != nil {
		return spaceRecord{}, err
	}
	var rec spaceRecord
	var quota sql.NullInt64
	var err error
	if orgID := orgIDFromContext(ctx); orgID != "" {
		err = s.pool.QueryRow(ctx, `
			SELECT id::text, org_id::text, slug, COALESCE(kind, ''), COALESCE(mount_path, ''), storage_quota_bytes
			FROM spaces
			WHERE org_id = $1::uuid AND slug = $2
			LIMIT 1
		`, orgID, spaceSlug).Scan(&rec.ID, &rec.OrgID, &rec.Slug, &rec.Kind, &rec.MountPath, &quota)
	} else {
		err = s.pool.QueryRow(ctx, `
			SELECT id::text, org_id::text, slug, COALESCE(kind, ''), COALESCE(mount_path, ''), storage_quota_bytes
			FROM spaces
			WHERE slug = $1
			ORDER BY (org_id = '00000000-0000-0000-0000-000000000010'::uuid) DESC, created_at ASC
			LIMIT 1
		`, spaceSlug).Scan(&rec.ID, &rec.OrgID, &rec.Slug, &rec.Kind, &rec.MountPath, &quota)
	}
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return spaceRecord{}, fmt.Errorf("%w: %s", ErrSpaceNotFound, spaceSlug)
		}
		return spaceRecord{}, fmt.Errorf("kb: lookup space %s: %w", spaceSlug, err)
	}
	if quota.Valid {
		v := quota.Int64
		rec.StorageQuotaBytes = &v
	}
	return rec, nil
}

func (s *VFSService) lookupSpaceByID(ctx context.Context, spaceID string) (spaceRecord, error) {
	spaceID = strings.TrimSpace(spaceID)
	if _, err := uuid.Parse(spaceID); err != nil {
		return spaceRecord{}, fmt.Errorf("%w: invalid space_id", ErrInvalidInput)
	}
	var rec spaceRecord
	var quota sql.NullInt64
	err := s.pool.QueryRow(ctx, `
		SELECT id::text, org_id::text, slug, COALESCE(kind, ''), COALESCE(mount_path, ''), storage_quota_bytes
		FROM spaces
		WHERE id = $1::uuid
		LIMIT 1
	`, spaceID).Scan(&rec.ID, &rec.OrgID, &rec.Slug, &rec.Kind, &rec.MountPath, &quota)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return spaceRecord{}, fmt.Errorf("%w: %s", ErrSpaceNotFound, spaceID)
		}
		return spaceRecord{}, fmt.Errorf("kb: lookup space by id %s: %w", spaceID, err)
	}
	if quota.Valid {
		v := quota.Int64
		rec.StorageQuotaBytes = &v
	}
	return rec, nil
}

func (s *VFSService) checkSpaceQuota(ctx context.Context, space spaceRecord, relPath string, incomingSize int64) error {
	if space.StorageQuotaBytes == nil || *space.StorageQuotaBytes <= 0 {
		return nil
	}
	var used int64
	err := s.pool.QueryRow(ctx, `
		SELECT COALESCE(SUM(size_bytes), 0)
		FROM space_files
		WHERE space_id = $1::uuid AND deleted_at IS NULL AND rel_path <> $2
	`, space.ID, relPath).Scan(&used)
	if err != nil {
		return fmt.Errorf("kb: check space quota: %w", err)
	}
	if used+incomingSize > *space.StorageQuotaBytes {
		return fmt.Errorf("%w: used=%d + incoming=%d > quota=%d", ErrQuotaExceeded, used, incomingSize, *space.StorageQuotaBytes)
	}
	return nil
}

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

	if expected := normalizeExpectedSHA256(expectedSHA256); expected != "" {
		currentSHA, exists, err := s.currentFileSHA256(ctx, space, handle, cleanPath)
		if err != nil {
			return nil, err
		}
		if exists && currentSHA != "" && !strings.EqualFold(currentSHA, expected) {
			return nil, fmt.Errorf("%w: expected=%s actual=%s", ErrVersionConflict, expected, currentSHA)
		}
	}

	if err := handle.storage.WriteAtomic(ctx, cleanPath, data, 0o644); err != nil {
		return nil, fmt.Errorf("kb: atomic write %s/%s: %w", spaceSlug, cleanPath, err)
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

	sf, isNewFile, err := s.recordFileUpsert(ctx, space, cleanPath, sizeBytes, mimeType, digest, blobKey, actorID, "direct_write")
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
	var (
		contentReader io.ReadSeeker
		modTime       time.Time
		closeFn       func()
	)

	f, err := handle.root.Open(cleanPath)
	if err != nil {
		if os.IsNotExist(err) && meta != nil && meta.BlobKey != "" && s.blobStore != nil {
			bf, bfInfo, memData, bErr := s.openBlobStoreAsset(ctx, meta.BlobKey)
			if bErr != nil {
				return bErr
			}
			if bf != nil {
				contentReader = bf
				modTime = bfInfo.ModTime()
				closeFn = func() { _ = bf.Close() }
			} else {
				contentReader = bytes.NewReader(memData)
				modTime = meta.UpdatedAt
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

	baseName := path.Base(cleanPath)
	mimeType := ""
	if meta != nil && strings.TrimSpace(meta.MimeType) != "" {
		mimeType = meta.MimeType
	} else {
		mimeType = detectMimeType(cleanPath)
	}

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

	http.ServeContent(w, r, baseName, modTime, contentReader)
	return nil
}

// SoftDeleteFile marks the active space_files row deleted_at = now() (allowing immediate
// re-upload at the same rel_path via partial unique index uq_space_files_path), purges any
// optional RAG index entries, and moves the physical payload into .trash/<file_id> via os.Root.
func (s *VFSService) SoftDeleteFile(ctx context.Context, spaceSlug, relPath string, actorID string) (*SpaceFile, error) {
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

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("kb: begin soft delete tx: %w", err)
	}
	defer tx.Rollback(ctx)

	batchID := uuid.NewString()
	sf, err := scanSpaceFileRow(tx.QueryRow(ctx, `
		UPDATE space_files
		SET deleted_at = now(),
		    trash_batch_id = $4::uuid,
		    updated_by = COALESCE($3::uuid, updated_by),
		    updated_at = now()
		WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
		RETURNING id::text, space_id::text, rel_path, size_bytes, mime_type, COALESCE(sha256, ''),
		          refinery_tier, refinery_status, COALESCE(refinery_cache_sha256, ''),
		          refined_at, COALESCE(updated_by::text, ''), updated_at, created_at, deleted_at
	`, space.ID, cleanPath, nullableUUID(actorID), batchID), space.Slug)
	if err == nil && sf != nil {
		sf.TrashBatchID = batchID
	}
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("%w: %s", ErrFileNotFound, cleanPath)
		}
		return nil, fmt.Errorf("kb: soft delete space_files: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("kb: commit soft delete: %w", err)
	}

	if ci := s.resolveChunkIndex(); ci != nil {
		sourceURI := BuildFileSourceURI(space.Slug, sf.ID)
		if _, err := ci.DeleteByURIs(ctx, space.ID, SourceProviderVFS, []string{sourceURI}); err != nil {
			return nil, fmt.Errorf("kb: purge deleted file chunks: %w", err)
		}
	}

	// Move physical file into .trash/<file_id> inside os.Root so re-uploading the same
	// rel_path never clobbers the restorable trash copy.
	handle, err := s.getSpaceHandleForSpace(space)
	if err == nil {
		if _, statErr := handle.root.Lstat(cleanPath); statErr == nil {
			if mkErr := handle.root.MkdirAll(trashDirName, 0o755); mkErr == nil {
				_ = handle.root.Rename(cleanPath, trashDirName+"/"+sf.ID)
			}
		}
	}

	s.publishFileEvent(ctx, extsdk.EventVFSFileDeleted, space, sf, actorID)
	return sf, nil
}

// RestoreFile restores a soft-deleted file by fileID (or relPath fallback to the most recent
// soft-deleted row) if no active file occupies the target rel_path.
func (s *VFSService) RestoreFile(ctx context.Context, spaceSlug, fileIDOrPath string, actorID string) (*SpaceFile, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	target := strings.TrimSpace(fileIDOrPath)
	if target == "" {
		return nil, fmt.Errorf("%w: fileID or relPath is required", ErrInvalidInput)
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("kb: begin restore tx: %w", err)
	}
	defer tx.Rollback(ctx)

	var candidateID, relPath string
	if _, parseErr := uuid.Parse(target); parseErr == nil {
		err = tx.QueryRow(ctx, `
			SELECT id::text, rel_path
			FROM space_files
			WHERE space_id = $1::uuid AND id = $2::uuid AND deleted_at IS NOT NULL
			FOR UPDATE
		`, space.ID, target).Scan(&candidateID, &relPath)
	} else {
		cleanPath, sanErr := sanitizeRelPath(target, false)
		if sanErr != nil {
			return nil, sanErr
		}
		err = tx.QueryRow(ctx, `
			SELECT id::text, rel_path
			FROM space_files
			WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NOT NULL
			ORDER BY deleted_at DESC
			LIMIT 1
			FOR UPDATE
		`, space.ID, cleanPath).Scan(&candidateID, &relPath)
	}
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("%w: %s", ErrFileNotFound, target)
		}
		return nil, fmt.Errorf("kb: lookup trashed file: %w", err)
	}

	var activeExists bool
	if err := tx.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM space_files
			WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
		)
	`, space.ID, relPath).Scan(&activeExists); err != nil {
		return nil, fmt.Errorf("kb: check restore path conflict: %w", err)
	}
	if activeExists {
		return nil, fmt.Errorf("%w: %s", ErrPathConflict, relPath)
	}

	sf, err := scanSpaceFileRow(tx.QueryRow(ctx, `
		UPDATE space_files
		SET deleted_at = NULL,
		    trash_batch_id = NULL,
		    updated_by = COALESCE($3::uuid, updated_by),
		    updated_at = now()
		WHERE space_id = $1::uuid AND id = $2::uuid AND deleted_at IS NOT NULL
		RETURNING id::text, space_id::text, rel_path, size_bytes, mime_type, COALESCE(sha256, ''),
		          refinery_tier, refinery_status, COALESCE(refinery_cache_sha256, ''),
		          refined_at, COALESCE(updated_by::text, ''), updated_at, created_at, deleted_at
	`, space.ID, candidateID, nullableUUID(actorID)), space.Slug)
	if err != nil {
		return nil, fmt.Errorf("kb: restore space_files: %w", err)
	}

	handle, err := s.getSpaceHandleForSpace(space)
	if err != nil {
		return nil, err
	}
	trashPath := trashDirName + "/" + sf.ID
	if _, statErr := handle.root.Lstat(trashPath); statErr == nil {
		parent := path.Dir(sf.RelPath)
		if parent != "." && parent != "" {
			if mkErr := handle.root.MkdirAll(parent, 0o755); mkErr != nil {
				return nil, fmt.Errorf("kb: recreate parent dir on restore: %w", mkErr)
			}
		}
		if mvErr := handle.root.Rename(trashPath, sf.RelPath); mvErr != nil {
			return nil, fmt.Errorf("kb: move file from trash: %w", mvErr)
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("kb: commit restore: %w", err)
	}

	s.publishFileEvent(ctx, "vfs.file.restored", space, sf, actorID)
	return sf, nil
}

// FileVersion represents a recorded historical snapshot in space_file_versions.
type FileVersion struct {
	ID           string    `json:"id"`
	FileID       string    `json:"file_id"`
	RelPath      string    `json:"rel_path"`
	VersionNo    int       `json:"version_no"`
	SHA256       string    `json:"sha256"`
	ExternalRev  string    `json:"external_rev,omitempty"`
	SizeBytes    int64     `json:"size_bytes"`
	Note         string    `json:"note"`
	SnapshotPath string    `json:"snapshot_path,omitempty"`
	BlobKey      string    `json:"blob_key,omitempty"`
	CreatedBy    string    `json:"created_by,omitempty"`
	CreatedAt    time.Time `json:"created_at"`
}

// ListFileVersions lists recorded versions for a file in a space (ordered newest version first).
func (s *VFSService) ListFileVersions(ctx context.Context, spaceSlug, relPath string) ([]FileVersion, error) {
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
	rows, err := s.pool.Query(ctx, `
		SELECT v.id::text, v.file_id::text, f.rel_path, v.version_no,
		       COALESCE(v.sha256, ''), COALESCE(v.external_rev, ''),
		       v.size_bytes, COALESCE(v.note, ''), COALESCE(v.snapshot_path, ''),
		       COALESCE(v.created_by::text, ''), v.created_at
		FROM space_file_versions v
		JOIN space_files f ON f.id = v.file_id
		WHERE f.space_id = $1::uuid AND f.rel_path = $2
		ORDER BY v.version_no DESC, v.created_at DESC
		LIMIT 100
	`, space.ID, cleanPath)
	if err != nil {
		return nil, fmt.Errorf("kb: list file versions: %w", err)
	}
	defer rows.Close()

	versions := make([]FileVersion, 0)
	for rows.Next() {
		var v FileVersion
		if err := rows.Scan(
			&v.ID, &v.FileID, &v.RelPath, &v.VersionNo,
			&v.SHA256, &v.ExternalRev, &v.SizeBytes, &v.Note,
			&v.SnapshotPath, &v.CreatedBy, &v.CreatedAt,
		); err != nil {
			return nil, fmt.Errorf("kb: scan file version: %w", err)
		}
		versions = append(versions, v)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return versions, nil
}

// ListTrashedFiles lists soft-deleted files in a space ordered by most recently deleted first.
func (s *VFSService) ListTrashedFiles(ctx context.Context, spaceSlug string) ([]SpaceFile, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}
	rows, err := s.pool.Query(ctx, `
		SELECT id::text, space_id::text, rel_path, size_bytes, mime_type, COALESCE(sha256, ''),
		       refinery_tier, refinery_status, COALESCE(refinery_cache_sha256, ''),
		       refined_at, COALESCE(updated_by::text, ''), updated_at, created_at, deleted_at,
		       COALESCE(trash_batch_id::text, '')
		FROM space_files
		WHERE space_id = $1::uuid AND deleted_at IS NOT NULL
		ORDER BY deleted_at DESC
		LIMIT 200
	`, space.ID)
	if err != nil {
		return nil, fmt.Errorf("kb: list trashed files: %w", err)
	}
	defer rows.Close()

	out := make([]SpaceFile, 0)
	for rows.Next() {
		var sf SpaceFile
		var refinedAt, deletedAt sql.NullTime
		if scanErr := rows.Scan(
			&sf.ID, &sf.SpaceID, &sf.RelPath, &sf.SizeBytes, &sf.MimeType, &sf.SHA256,
			&sf.RefineryTier, &sf.RefineryStatus, &sf.RefineryCacheSHA256,
			&refinedAt, &sf.UpdatedBy, &sf.UpdatedAt, &sf.CreatedAt, &deletedAt,
			&sf.TrashBatchID,
		); scanErr != nil {
			return nil, fmt.Errorf("kb: scan trashed file: %w", scanErr)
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
		out = append(out, sf)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}

// MoveFile atomically renames or moves an active file within a space (both on disk via os.Root and in PG).
func (s *VFSService) MoveFile(ctx context.Context, spaceSlug, fromPath, toPath, actorID string) (*SpaceFile, error) {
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
	if strings.HasPrefix(dstClean, trashDirName+"/") || dstClean == trashDirName ||
		strings.HasPrefix(dstClean, versionsDirName+"/") || dstClean == versionsDirName {
		return nil, fmt.Errorf("%w: cannot move file into reserved directory", ErrInvalidPath)
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("kb: begin move tx: %w", err)
	}
	defer tx.Rollback(ctx)

	var conflict bool
	if err := tx.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM space_files
			WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
		)
	`, space.ID, dstClean).Scan(&conflict); err != nil {
		return nil, fmt.Errorf("kb: check move conflict: %w", err)
	}
	if conflict {
		return nil, fmt.Errorf("%w: %s", ErrPathConflict, dstClean)
	}

	sf, err := scanSpaceFileRow(tx.QueryRow(ctx, `
		UPDATE space_files
		SET rel_path = $3,
		    updated_by = COALESCE($4::uuid, updated_by),
		    updated_at = now()
		WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
		RETURNING id::text, space_id::text, rel_path, size_bytes, mime_type, COALESCE(sha256, ''),
		          refinery_tier, refinery_status, COALESCE(refinery_cache_sha256, ''),
		          refined_at, COALESCE(updated_by::text, ''), updated_at, created_at, deleted_at
	`, space.ID, srcClean, dstClean, nullableUUID(actorID)), space.Slug)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("%w: %s", ErrFileNotFound, srcClean)
		}
		return nil, fmt.Errorf("kb: update space_files rel_path: %w", err)
	}

	if err := s.rewriteACLPoliciesForMoveTx(ctx, tx, space.ID, srcClean, dstClean, false); err != nil {
		return nil, err
	}
	if err := s.rewriteFTSRelPathForMoveTx(ctx, tx, space.ID, srcClean, dstClean, false); err != nil {
		return nil, err
	}

	handle, err := s.getSpaceHandleForSpace(space)
	if err != nil {
		return nil, err
	}
	if _, statErr := handle.root.Lstat(srcClean); statErr == nil {
		parent := path.Dir(dstClean)
		if parent != "." && parent != "" {
			if mkErr := handle.root.MkdirAll(parent, 0o755); mkErr != nil {
				return nil, fmt.Errorf("kb: create destination dir: %w", mkErr)
			}
		}
		if mvErr := handle.root.Rename(srcClean, dstClean); mvErr != nil {
			return nil, fmt.Errorf("kb: rename physical file: %w", mvErr)
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("kb: commit move tx: %w", err)
	}

	if ci := s.resolveChunkIndex(); ci != nil {
		sourceURI := BuildFileSourceURI(space.Slug, sf.ID)
		_ = ci.RewriteRelPath(ctx, space.ID, SourceProviderVFS, sourceURI, srcClean, dstClean)
	}
	_, _, _ = s.ReprojectACLForTarget(ctx, space, ACLTargetFile, dstClean)

	s.publishFileEvent(ctx, "vfs.file.moved", space, sf, actorID)
	s.publishEntryMovedEvent(ctx, space, &MoveEntryResult{
		Moved:        true,
		FromPath:     srcClean,
		ToPath:       dstClean,
		Kind:         "file",
		UpdatedCount: 1,
	}, sf.ID, actorID)
	return sf, nil
}

// RestoreFileVersion rolls back an active (or previously deleted) file to a historical version_id
// recorded in space_file_versions by reading its snapshot from .versions/<file_id>/v<n> and writing
// it as a new current version.
func (s *VFSService) RestoreFileVersion(ctx context.Context, spaceSlug, versionID, relPathHint, actorID string) (*SpaceFile, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	vid := strings.TrimSpace(versionID)
	if _, err := uuid.Parse(vid); err != nil {
		return nil, fmt.Errorf("%w: invalid version_id %q", ErrInvalidInput, versionID)
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}

	var (
		fileID       string
		relPath      string
		mimeType     string
		currentSHA   string
		versionNo    int
		versionSHA   string
		snapshotPath string
		versionBlob  string
	)
	if s.hasBlobKeyColumn(ctx) {
		err = s.pool.QueryRow(ctx, `
			SELECT f.id::text, f.rel_path, COALESCE(f.mime_type, ''), COALESCE(f.sha256, ''),
			       v.version_no, COALESCE(v.sha256, ''), COALESCE(v.snapshot_path, ''),
			       COALESCE(v.blob_key, '')
			FROM space_file_versions v
			JOIN space_files f ON f.id = v.file_id
			WHERE v.id = $1::uuid AND f.space_id = $2::uuid
		`, vid, space.ID).Scan(&fileID, &relPath, &mimeType, &currentSHA, &versionNo, &versionSHA, &snapshotPath, &versionBlob)
	} else {
		err = s.pool.QueryRow(ctx, `
			SELECT f.id::text, f.rel_path, COALESCE(f.mime_type, ''), COALESCE(f.sha256, ''),
			       v.version_no, COALESCE(v.sha256, ''), COALESCE(v.snapshot_path, '')
			FROM space_file_versions v
			JOIN space_files f ON f.id = v.file_id
			WHERE v.id = $1::uuid AND f.space_id = $2::uuid
		`, vid, space.ID).Scan(&fileID, &relPath, &mimeType, &currentSHA, &versionNo, &versionSHA, &snapshotPath)
	}
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("%w: version %s", ErrFileNotFound, vid)
		}
		return nil, fmt.Errorf("kb: lookup file version: %w", err)
	}

	if hint := strings.TrimSpace(relPathHint); hint != "" {
		if cleanHint, hErr := sanitizeRelPath(hint, false); hErr == nil && cleanHint != relPath {
			return nil, fmt.Errorf("%w: version %s does not belong to %s", ErrInvalidInput, vid, cleanHint)
		}
	}

	handle, err := s.getSpaceHandleForSpace(space)
	if err != nil {
		return nil, err
	}

	var data []byte
	if versionBlob != "" && s.blobStore != nil {
		raw, bErr := s.fetchBlobStoreBytes(ctx, versionBlob)
		if bErr != nil {
			return nil, bErr
		}
		data = raw
	} else if snapshotPath != "" {
		f, openErr := handle.root.Open(snapshotPath)
		if openErr != nil {
			if os.IsNotExist(openErr) {
				return nil, fmt.Errorf("%w: version snapshot missing for v%d", ErrFileNotFound, versionNo)
			}
			return nil, fmt.Errorf("kb: open version snapshot: %w", openErr)
		}
		data, err = io.ReadAll(io.LimitReader(f, maxVersionSnapshotBytes+1))
		_ = f.Close()
		if err != nil {
			return nil, fmt.Errorf("kb: read version snapshot: %w", err)
		}
	} else if versionSHA != "" && versionSHA == currentSHA {
		// Legacy version matching current active content on disk: read active bytes and record rollback version.
		raw, _, rErr := s.ReadFile(ctx, spaceSlug, relPath)
		if rErr != nil {
			return nil, rErr
		}
		data = raw
	} else {
		return nil, fmt.Errorf("%w: snapshot not available for legacy version v%d", ErrFileNotFound, versionNo)
	}

	return s.WriteFile(ctx, spaceSlug, relPath, data, mimeType, actorID)
}

// PreviewSheetForView enforces dual-track snapshot isolation for Excel previews:
// read-only callers (or explicit view="published") preview the published immutable snapshot
// whenever published_version_no is set, never leaking unapproved working drafts.
func (s *VFSService) PreviewSheetForView(ctx context.Context, spaceSlug, relPath, effectivePerm, requestedView, sheetName string, offset, limit int) (*SheetPreview, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	cleanPath, err := sanitizeRelPath(relPath, false)
	if err != nil {
		return nil, err
	}
	if !isExcelExtension(cleanPath) {
		return nil, fmt.Errorf("%w: %s is not an xlsx workbook", ErrUnsupportedFormat, cleanPath)
	}
	wantPublished := strings.EqualFold(strings.TrimSpace(requestedView), "published") ||
		aclPermRank(effectivePerm) == aclPermRank(ACLPermRead)
	if wantPublished && s.pool != nil && s.hasGovernanceTables(ctx) {
		space, sErr := s.lookupSpace(ctx, spaceSlug)
		if sErr == nil {
			sf, deletedOnly, mErr := s.lookupFileMeta(ctx, space, cleanPath)
			if mErr == nil && !deletedOnly && sf != nil {
				var pubVer sql.NullInt32
				if gErr := s.pool.QueryRow(ctx, `
					SELECT published_version_no
					FROM kb_doc_governance
					WHERE file_id = $1::uuid
				`, sf.ID).Scan(&pubVer); gErr == nil && pubVer.Valid && pubVer.Int32 > 0 {
					raw, vErr := s.ReadVersionBytes(ctx, space, sf.ID, sf.RelPath, int(pubVer.Int32))
					if vErr == nil {
						if s.admission != nil {
							lease, aErr := s.admission.Acquire(ctx, memory.KindExcelize, 0)
							if aErr != nil {
								return nil, aErr
							}
							defer lease.Release()
						}
						return s.previewSheetFromReader(ctx, spaceSlug, cleanPath, sheetName, offset, limit, bytes.NewReader(raw))
					}
				}
			}
		}
	}
	return s.PreviewSheet(ctx, spaceSlug, cleanPath, sheetName, offset, limit)
}

// PreviewSheet streams an Excel workbook via os.Root + excelize/v2 Rows() (never GetRows())
// with strict ZIP/XML bomb limits and RawCellValue=true, returning paginated JSON rows.
func (s *VFSService) PreviewSheet(ctx context.Context, spaceSlug, relPath, sheetName string, offset, limit int) (*SheetPreview, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	cleanPath, err := sanitizeRelPath(relPath, false)
	if err != nil {
		return nil, err
	}
	if !isExcelExtension(cleanPath) {
		return nil, fmt.Errorf("%w: %s is not an xlsx workbook", ErrUnsupportedFormat, cleanPath)
	}

	if s.admission != nil {
		lease, err := s.admission.Acquire(ctx, memory.KindExcelize, 0)
		if err != nil {
			return nil, err
		}
		defer lease.Release()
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

	handle, err := s.getSpaceHandleForSpace(space)
	if err != nil {
		return nil, err
	}
	var workbookReader io.Reader
	f, err := handle.root.Open(cleanPath)
	if err != nil {
		if os.IsNotExist(err) && meta != nil && meta.BlobKey != "" && s.blobStore != nil {
			bf, _, memData, bErr := s.openBlobStoreAsset(ctx, meta.BlobKey)
			if bErr != nil {
				return nil, bErr
			}
			if bf != nil {
				defer bf.Close()
				workbookReader = bf
			} else {
				workbookReader = bytes.NewReader(memData)
			}
		} else if os.IsNotExist(err) && meta != nil && meta.StorageID != "" && meta.ExternalID != "" {
			cf, _, memData, cErr := s.openCloudAsset(ctx, meta)
			if cErr != nil {
				return nil, cErr
			}
			if cf != nil {
				defer cf.Close()
				workbookReader = cf
			} else {
				workbookReader = bytes.NewReader(memData)
			}
		} else {
			if os.IsNotExist(err) {
				return nil, fmt.Errorf("%w: %s", ErrFileNotFound, cleanPath)
			}
			return nil, err
		}
	} else {
		defer f.Close()
		workbookReader = f
	}

	return s.previewSheetFromReader(ctx, spaceSlug, cleanPath, sheetName, offset, limit, workbookReader)
}

func (s *VFSService) previewSheetFromReader(ctx context.Context, spaceSlug, cleanPath, sheetName string, offset, limit int, workbookReader io.Reader) (*SheetPreview, error) {
	if offset < 0 {
		offset = 0
	}
	if limit <= 0 {
		limit = DefaultSheetPreviewLimit
	}
	if limit > MaxSheetPreviewLimit {
		limit = MaxSheetPreviewLimit
	}

	wb, err := excelize.OpenReader(workbookReader, excelize.Options{
		UnzipSizeLimit:    ExcelUnzipSizeLimit,
		UnzipXMLSizeLimit: ExcelUnzipXMLSizeLimit,
		RawCellValue:      true,
	})
	if err != nil {
		return nil, fmt.Errorf("kb: open workbook %s: %w", cleanPath, err)
	}
	defer wb.Close()

	sheets := wb.GetSheetList()
	if sheets == nil {
		sheets = []string{}
	}
	if len(sheets) == 0 {
		return &SheetPreview{
			SpaceSlug: spaceSlug,
			RelPath:   cleanPath,
			SheetName: "",
			Sheets:    []string{},
			Headers:   []string{},
			Rows:      [][]string{},
			Offset:    offset,
			Limit:     limit,
			TotalRows: 0,
			HasMore:   false,
		}, nil
	}

	targetSheet := strings.TrimSpace(sheetName)
	if targetSheet == "" {
		targetSheet = sheets[0]
	} else {
		found := false
		for _, sh := range sheets {
			if sh == targetSheet {
				found = true
				break
			}
		}
		if !found {
			return nil, fmt.Errorf("%w: %s", ErrSheetNotFound, targetSheet)
		}
	}

	rowsIter, err := wb.Rows(targetSheet)
	if err != nil {
		return nil, fmt.Errorf("kb: stream rows for sheet %s: %w", targetSheet, err)
	}
	defer rowsIter.Close()

	headers := make([]string, 0)
	pageRows := make([][]string, 0, min(limit, 64))
	rowIdx := 0

	for rowsIter.Next() {
		if rowIdx%1024 == 0 {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
		}

		needCols := rowIdx == 0 || (rowIdx >= offset && len(pageRows) < limit)
		if needCols {
			cols, err := rowsIter.Columns(excelize.Options{RawCellValue: true})
			if err != nil {
				return nil, fmt.Errorf("kb: read row %d of sheet %s: %w", rowIdx, targetSheet, err)
			}
			if cols == nil {
				cols = []string{}
			}
			if rowIdx == 0 {
				headers = append([]string(nil), cols...)
			}
			if rowIdx >= offset && len(pageRows) < limit {
				pageRows = append(pageRows, cols)
			}
		}
		rowIdx++
	}
	if err := rowsIter.Error(); err != nil {
		return nil, fmt.Errorf("kb: rows iterator error: %w", err)
	}

	return &SheetPreview{
		SpaceSlug: spaceSlug,
		RelPath:   cleanPath,
		SheetName: targetSheet,
		Sheets:    sheets,
		Headers:   headers,
		Rows:      pageRows,
		Offset:    offset,
		Limit:     limit,
		TotalRows: rowIdx,
		HasMore:   offset+len(pageRows) < rowIdx,
	}, nil
}

func (s *VFSService) recordFileUpsert(ctx context.Context, space spaceRecord, relPath string, sizeBytes int64, mimeType, sha256Hex, blobKey, actorID, note string) (*SpaceFile, bool, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, false, fmt.Errorf("kb: begin upsert tx: %w", err)
	}
	defer tx.Rollback(ctx)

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

	if strings.TrimSpace(blobKey) != "" && s.hasBlobKeyColumn(ctx) {
		if _, bkErr := tx.Exec(ctx, `UPDATE space_files SET blob_key = $2 WHERE id = $1::uuid`, sf.ID, blobKey); bkErr != nil {
			return nil, false, fmt.Errorf("kb: update space_files blob_key: %w", bkErr)
		}
		if _, vkErr := tx.Exec(ctx, `UPDATE space_file_versions SET blob_key = $3 WHERE file_id = $1::uuid AND version_no = $2`, sf.ID, versionNo, blobKey); vkErr != nil {
			return nil, false, fmt.Errorf("kb: update space_file_versions blob_key: %w", vkErr)
		}
		sf.BlobKey = blobKey
	}

	// Persist an immutable local snapshot copy for files <= 10 MiB when not backed by BlobStore.
	if strings.TrimSpace(blobKey) == "" && sizeBytes >= 0 && sizeBytes <= maxVersionSnapshotBytes {
		if handle, hErr := s.getSpaceHandleForSpace(space); hErr == nil {
			if srcFile, oErr := handle.root.Open(relPath); oErr == nil {
				snapDir := versionsDirName + "/" + sf.ID
				snapPath := fmt.Sprintf("%s/v%d", snapDir, versionNo)
				if mkErr := handle.root.MkdirAll(snapDir, 0o755); mkErr == nil {
					if dstFile, cErr := handle.root.Create(snapPath); cErr == nil {
						_, cpErr := io.Copy(dstFile, srcFile)
						clErr := dstFile.Close()
						if cpErr == nil && clErr == nil {
							_, _ = tx.Exec(ctx, `
								UPDATE space_file_versions
								SET snapshot_path = $3
								WHERE file_id = $1::uuid AND version_no = $2
							`, sf.ID, versionNo, snapPath)
						} else {
							_ = handle.root.Remove(snapPath)
						}
					}
				}
				_ = srcFile.Close()
			}
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, false, fmt.Errorf("kb: commit file upsert: %w", err)
	}
	return &sf, isNewFile, nil
}

func (s *VFSService) lookupFileMeta(ctx context.Context, space spaceRecord, relPath string) (active *SpaceFile, deletedOnly bool, err error) {
	if space.ID == "" {
		return nil, false, nil
	}
	var sf *SpaceFile
	if s.hasCloudAssetColumns(ctx) {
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
	} else {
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
		if s.hasBlobKeyColumn(ctx) && sf != nil && sf.ID != "" {
			var bk string
			if bkErr := s.pool.QueryRow(ctx, `SELECT COALESCE(blob_key, '') FROM space_files WHERE id = $1::uuid`, sf.ID).Scan(&bk); bkErr == nil {
				sf.BlobKey = bk
			}
		}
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
	rc, _, err := s.blobStore.Get(ctx, blobKey)
	if err != nil {
		if errors.Is(err, drivers.ErrBlobNotFound) {
			return nil, fmt.Errorf("%w: %s", ErrFileNotFound, blobKey)
		}
		return nil, fmt.Errorf("kb: read blob %s: %w", blobKey, err)
	}
	defer rc.Close()
	data, err := io.ReadAll(rc)
	if err != nil {
		return nil, fmt.Errorf("kb: stream blob %s: %w", blobKey, err)
	}
	_, _, _ = s.assetCache.Put(cacheKey, data)
	return data, nil
}

func (s *VFSService) openBlobStoreAsset(ctx context.Context, blobKey string) (*os.File, os.FileInfo, []byte, error) {
	if s == nil || s.blobStore == nil || strings.TrimSpace(blobKey) == "" {
		return nil, nil, nil, ErrFileNotFound
	}
	cacheKey := s.assetCache.CacheKey("blobstore", blobKey, "")
	if f, info, ok, err := s.assetCache.Open(cacheKey); err == nil && ok {
		return f, info, nil, nil
	}
	data, err := s.fetchBlobStoreBytes(ctx, blobKey)
	if err != nil {
		return nil, nil, nil, err
	}
	if f, info, ok, err := s.assetCache.Open(cacheKey); err == nil && ok {
		return f, info, nil, nil
	}
	return nil, nil, data, nil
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

// BuildFileSourceURI constructs the canonical polymorphic fdb:// URI for a Space VFS file.
func BuildFileSourceURI(spaceSlug, fileID string) string {
	return fmt.Sprintf("fdb://%s/%s/%s/%s", spaceSlug, SourceProviderVFS, SourceKindFile, fileID)
}

func scanSpaceFileWithCloudRow(row pgx.Row, spaceSlug string) (*SpaceFile, error) {
	var sf SpaceFile
	var refinedAt, deletedAt sql.NullTime
	err := row.Scan(
		&sf.ID,
		&sf.SpaceID,
		&sf.RelPath,
		&sf.SizeBytes,
		&sf.MimeType,
		&sf.SHA256,
		&sf.RefineryTier,
		&sf.RefineryStatus,
		&sf.RefineryCacheSHA256,
		&refinedAt,
		&sf.UpdatedBy,
		&sf.UpdatedAt,
		&sf.CreatedAt,
		&deletedAt,
		&sf.StorageID,
		&sf.ExternalID,
		&sf.ExternalRev,
		&sf.CacheState,
	)
	if err != nil {
		return nil, err
	}
	sf.SpaceSlug = spaceSlug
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
	return &sf, nil
}

func scanSpaceFileRow(row pgx.Row, spaceSlug string) (*SpaceFile, error) {
	var sf SpaceFile
	var refinedAt, deletedAt sql.NullTime
	err := row.Scan(
		&sf.ID,
		&sf.SpaceID,
		&sf.RelPath,
		&sf.SizeBytes,
		&sf.MimeType,
		&sf.SHA256,
		&sf.RefineryTier,
		&sf.RefineryStatus,
		&sf.RefineryCacheSHA256,
		&refinedAt,
		&sf.UpdatedBy,
		&sf.UpdatedAt,
		&sf.CreatedAt,
		&deletedAt,
	)
	if err != nil {
		return nil, err
	}
	sf.SpaceSlug = spaceSlug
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
	return &sf, nil
}

func validateSpaceSlug(slug string) error {
	if !spaceSlugPattern.MatchString(slug) || strings.Contains(slug, "..") {
		return fmt.Errorf("%w: %q", ErrInvalidSpaceSlug, slug)
	}
	return nil
}

func validateUploadID(uploadID string) error {
	if _, err := uuid.Parse(strings.TrimSpace(uploadID)); err != nil {
		return fmt.Errorf("%w: %q", ErrUploadNotFound, uploadID)
	}
	return nil
}

func sanitizeRelPath(raw string, allowRoot bool) (string, error) {
	if strings.ContainsRune(raw, '\x00') {
		return "", fmt.Errorf("%w: null byte", ErrInvalidPath)
	}
	normalized := strings.ReplaceAll(strings.TrimSpace(raw), "\\", "/")
	if strings.HasPrefix(normalized, "/") {
		return "", fmt.Errorf("%w: absolute path not allowed", ErrInvalidPath)
	}
	if normalized == "" || normalized == "." {
		if allowRoot {
			return ".", nil
		}
		return "", fmt.Errorf("%w: empty path", ErrInvalidPath)
	}
	for _, seg := range strings.Split(normalized, "/") {
		if seg == ".." {
			return "", fmt.Errorf("%w: parent traversal not allowed", ErrInvalidPath)
		}
		if seg == trashDirName || seg == versionsDirName || strings.HasPrefix(seg, ".fdbase-tmp-") {
			return "", fmt.Errorf("%w: reserved internal path segment %q", ErrInvalidPath, seg)
		}
	}
	clean := path.Clean(normalized)
	if clean == "." || clean == "/" {
		if allowRoot {
			return ".", nil
		}
		return "", fmt.Errorf("%w: resolves to root", ErrInvalidPath)
	}
	if clean == ".." || strings.HasPrefix(clean, "../") {
		return "", fmt.Errorf("%w: escapes root", ErrInvalidPath)
	}
	return clean, nil
}

func partFileName(partIndex int) string {
	return fmt.Sprintf("part-%06d", partIndex)
}

func randomTempName() (string, error) {
	var rnd [8]byte
	if _, err := rand.Read(rnd[:]); err != nil {
		return "", fmt.Errorf("kb: generate temp name: %w", err)
	}
	return ".fdbase-tmp-" + hex.EncodeToString(rnd[:]), nil
}

func cloneUploadSession(src *UploadSession) *UploadSession {
	if src == nil {
		return nil
	}
	cp := *src
	cp.Parts = make(map[int]UploadedPart, len(src.Parts))
	for k, v := range src.Parts {
		cp.Parts[k] = v
	}
	return &cp
}

func nullableUUID(val string) any {
	trimmed := strings.TrimSpace(val)
	if trimmed == "" {
		return nil
	}
	if _, err := uuid.Parse(trimmed); err != nil {
		return nil
	}
	return trimmed
}

func detectMimeType(name string) string {
	ext := strings.ToLower(path.Ext(name))
	switch ext {
	case ".md", ".markdown":
		return "text/markdown; charset=utf-8"
	case ".txt", ".log":
		return "text/plain; charset=utf-8"
	case ".csv":
		return "text/csv; charset=utf-8"
	case ".tsv":
		return "text/tab-separated-values; charset=utf-8"
	case ".json":
		return "application/json; charset=utf-8"
	case ".svg":
		return "image/svg+xml"
	case ".html", ".htm":
		return "text/html; charset=utf-8"
	case ".xml", ".xhtml":
		return "application/xml; charset=utf-8"
	case ".xlsx":
		return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
	case ".docx":
		return "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
	case ".pptx":
		return "application/vnd.openxmlformats-officedocument.presentationml.presentation"
	case ".eml":
		return "message/rfc822"
	case ".pdf":
		return "application/pdf"
	}
	if m := mime.TypeByExtension(ext); m != "" {
		return m
	}
	return "application/octet-stream"
}

func isUnsafeInlineExtension(name string) bool {
	switch strings.ToLower(path.Ext(name)) {
	case ".svg", ".svgz", ".html", ".htm", ".xml", ".xhtml", ".mhtml":
		return true
	default:
		return false
	}
}

func isUnsafeInlineMime(mimeType string) bool {
	base := strings.ToLower(strings.TrimSpace(strings.Split(mimeType, ";")[0]))
	switch base {
	case "image/svg+xml", "text/html", "application/xhtml+xml", "application/xml", "text/xml":
		return true
	default:
		return false
	}
}

func isExcelExtension(name string) bool {
	switch strings.ToLower(path.Ext(name)) {
	case ".xlsx", ".xlsm", ".xltx", ".xltm":
		return true
	default:
		return false
	}
}

func formatAttachmentDisposition(filename string) string {
	var safe strings.Builder
	for _, r := range filename {
		if r >= 0x20 && r <= 0x7e && r != '"' && r != '\\' && r != ';' {
			safe.WriteRune(r)
		} else if r > 0x7e {
			safe.WriteByte('_')
		}
	}
	asciiName := safe.String()
	if asciiName == "" {
		asciiName = "download"
	}
	encoded := url.PathEscape(filename)
	return fmt.Sprintf(`attachment; filename="%s"; filename*=UTF-8''%s`, asciiName, encoded)
}
