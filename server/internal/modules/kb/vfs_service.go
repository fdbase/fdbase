package kb

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"mime"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	platformjobs "github.com/fdbase/fdbase/server/internal/platform/jobs"
	"github.com/fdbase/fdbase/server/internal/platform/memory"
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
	// JobPool optionally wires PG17 background job queue for debounced Knowledge Gardener scans.
	JobPool *platformjobs.WorkerPool
	// MarkdownExtractor optionally injects Refinery deterministic Markdown extraction via L2 contract.
	MarkdownExtractor contracts.MarkdownExtractor
	// TableWashWriter optionally injects native tables bulk creation via L2 contract.
	TableWashWriter contracts.TableWashWriter
	// WashLLMRunner optionally injects bounded LLM completion via L2 contract (nil => deterministic fallback).
	WashLLMRunner contracts.WashLLMRunner
	// ConnectorDocReader optionally injects mirrored external connector docs via L2 contract for Gardener P1.
	ConnectorDocReader contracts.ConnectorDocReader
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
	Name              string
	Description       string
	Kind              string
	MountPath         string
	StorageQuotaBytes *int64
}

type uploadLockEntry struct {
	mu   sync.Mutex
	refs int
}

// VFSService implements the production FDBase Space VFS backed by Go os.Root
// (via drivers.LocalRootStorage), 5MB resumable uploads, host disk watermark &
// space quota guards, safe Range downloads, soft delete/restore, and streaming
// excelize/v2 sheet preview.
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

	cloudFetcherMu   sync.RWMutex
	cloudFetcher     CloudAssetFetcher
	blobStore        drivers.BlobStore
	blobColMu        sync.RWMutex
	blobColChecked   time.Time
	hasBlobKeyCol    bool
	govTablesMu                 sync.RWMutex
	govTablesChecked            time.Time
	hasGovTables                bool
	proposalsTableReady         atomic.Bool
	proposalEvidencesTableReady atomic.Bool
	aclCache                    *aclPolicyCache
	gardenerCoalesce            sync.Map // map[string]time.Time (key: spaceID + ":" + folder)
	assetCache                  *AssetCache
	approvals        *approvals.Service
	auth             *coreauth.Service
	jobPool          *platformjobs.WorkerPool
	washMu             sync.RWMutex
	mdExtractor        contracts.MarkdownExtractor
	tableWashWriter    contracts.TableWashWriter
	washLLMRunner      contracts.WashLLMRunner
	connectorDocReader contracts.ConnectorDocReader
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
		blobStore:       cfg.BlobStore,
		aclCache:        newACLPolicyCache(),
		assetCache:      assetCache,
		approvals:       cfg.Approvals,
		auth:            cfg.Auth,
		jobPool:         cfg.JobPool,
		mdExtractor:        cfg.MarkdownExtractor,
		tableWashWriter:    cfg.TableWashWriter,
		washLLMRunner:      cfg.WashLLMRunner,
		connectorDocReader: cfg.ConnectorDocReader,
		nowFn:           nowFn,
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

// SetJobPool attaches (or detaches when nil) the PG17 job pool for Knowledge Gardener debouncing.
func (s *VFSService) SetJobPool(jp *platformjobs.WorkerPool) {
	if s == nil {
		return
	}
	s.washMu.Lock()
	s.jobPool = jp
	s.washMu.Unlock()
}

func (s *VFSService) resolveJobPool() *platformjobs.WorkerPool {
	if s == nil {
		return nil
	}
	s.washMu.RLock()
	jp := s.jobPool
	s.washMu.RUnlock()
	return jp
}

// SetMarkdownExtractor attaches (or detaches when nil) the L2 MarkdownExtractor bridge.
func (s *VFSService) SetMarkdownExtractor(ext contracts.MarkdownExtractor) {
	if s == nil {
		return
	}
	s.washMu.Lock()
	s.mdExtractor = ext
	s.washMu.Unlock()
}

func (s *VFSService) resolveMarkdownExtractor() contracts.MarkdownExtractor {
	if s == nil {
		return nil
	}
	s.washMu.RLock()
	ext := s.mdExtractor
	s.washMu.RUnlock()
	return ext
}

// SetTableWashWriter attaches (or detaches when nil) the L2 TableWashWriter bridge.
func (s *VFSService) SetTableWashWriter(w contracts.TableWashWriter) {
	if s == nil {
		return
	}
	s.washMu.Lock()
	s.tableWashWriter = w
	s.washMu.Unlock()
}

func (s *VFSService) resolveTableWashWriter() contracts.TableWashWriter {
	if s == nil {
		return nil
	}
	s.washMu.RLock()
	w := s.tableWashWriter
	s.washMu.RUnlock()
	return w
}

// SetConnectorDocReader attaches (or detaches when nil) the L2 ConnectorDocReader bridge for Gardener P1.
func (s *VFSService) SetConnectorDocReader(r contracts.ConnectorDocReader) {
	if s == nil {
		return
	}
	s.washMu.Lock()
	s.connectorDocReader = r
	s.washMu.Unlock()
}

func (s *VFSService) resolveConnectorDocReader() contracts.ConnectorDocReader {
	if s == nil {
		return nil
	}
	s.washMu.RLock()
	r := s.connectorDocReader
	s.washMu.RUnlock()
	return r
}

// SetWashLLMRunner attaches (or detaches when nil) the L2 WashLLMRunner bridge.
func (s *VFSService) SetWashLLMRunner(r contracts.WashLLMRunner) {
	if s == nil {
		return
	}
	s.washMu.Lock()
	s.washLLMRunner = r
	s.washMu.Unlock()
}

func (s *VFSService) resolveWashLLMRunner() contracts.WashLLMRunner {
	if s == nil {
		return nil
	}
	s.washMu.RLock()
	r := s.washLLMRunner
	s.washMu.RUnlock()
	return r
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
			SELECT id::text, org_id::text, slug, COALESCE(name, ''), COALESCE(description, ''), COALESCE(kind, ''), COALESCE(mount_path, ''), storage_quota_bytes
			FROM spaces
			WHERE org_id = $1::uuid AND slug = $2
			LIMIT 1
		`, orgID, spaceSlug).Scan(&rec.ID, &rec.OrgID, &rec.Slug, &rec.Name, &rec.Description, &rec.Kind, &rec.MountPath, &quota)
	} else {
		err = s.pool.QueryRow(ctx, `
			SELECT id::text, org_id::text, slug, COALESCE(name, ''), COALESCE(description, ''), COALESCE(kind, ''), COALESCE(mount_path, ''), storage_quota_bytes
			FROM spaces
			WHERE slug = $1
			ORDER BY (org_id = '00000000-0000-0000-0000-000000000010'::uuid) DESC, created_at ASC
			LIMIT 1
		`, spaceSlug).Scan(&rec.ID, &rec.OrgID, &rec.Slug, &rec.Name, &rec.Description, &rec.Kind, &rec.MountPath, &quota)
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
		SELECT id::text, org_id::text, slug, COALESCE(name, ''), COALESCE(description, ''), COALESCE(kind, ''), COALESCE(mount_path, ''), storage_quota_bytes
		FROM spaces
		WHERE id = $1::uuid
		LIMIT 1
	`, spaceID).Scan(&rec.ID, &rec.OrgID, &rec.Slug, &rec.Name, &rec.Description, &rec.Kind, &rec.MountPath, &quota)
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
