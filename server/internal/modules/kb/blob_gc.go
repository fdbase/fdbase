package kb

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
)

const (
	// DefaultBlobOrphanGracePeriod enforces a mandatory 24-hour grace window before any
	// unreferenced BlobStore object can be swept, protecting in-flight uploads between
	// BlobStore.Put and PostgreSQL metadata commit as well as recent PITR snapshot windows.
	DefaultBlobOrphanGracePeriod = 24 * time.Hour

	// maxBlobGCCheckBatch bounds each PostgreSQL reference lookup batch.
	maxBlobGCCheckBatch = 500
)

// BlobObjectLister is an optional enumeration capability that a drivers.BlobStore may implement
// to support server-side orphan Mark-and-Sweep garbage collection (e.g. S3 ListObjectsV2 or custom stores).
type BlobObjectLister interface {
	ListBlobs(ctx context.Context, prefix string) ([]drivers.BlobInfo, error)
}

var _ BlobObjectLister = (*drivers.S3BlobStore)(nil)

// ExternalBlobRefChecker allows sibling modules (e.g. mod-kb-connectors) to report active
// blob_key references in their own isolated tables without cross-module SQL penetration.
type ExternalBlobRefChecker func(ctx context.Context, keys []string) (map[string]struct{}, error)

var vfsExternalBlobRefCheckers sync.Map // map[*VFSService]ExternalBlobRefChecker

// SetExternalBlobRefChecker attaches an optional external blob reference checker for orphan GC.
func (s *VFSService) SetExternalBlobRefChecker(fn ExternalBlobRefChecker) {
	if s == nil {
		return
	}
	if fn == nil {
		vfsExternalBlobRefCheckers.Delete(s)
		return
	}
	vfsExternalBlobRefCheckers.Store(s, fn)
}

// HasReferencedBlobKey reports whether blobKey is actively referenced by space_files or space_file_versions.
func (s *VFSService) HasReferencedBlobKey(ctx context.Context, blobKey string) (bool, error) {
	if s == nil || s.pool == nil || strings.TrimSpace(blobKey) == "" {
		return false, nil
	}
	refs, err := s.queryReferencedBlobKeys(ctx, []string{strings.TrimSpace(blobKey)})
	if err != nil {
		return false, err
	}
	_, ok := refs[strings.TrimSpace(blobKey)]
	return ok, nil
}

// BlobGCReport summarizes one Mark-and-Sweep orphan BlobStore garbage-collection pass.
type BlobGCReport struct {
	ScannedObjects       int   `json:"scanned_objects"`
	SkippedWithinGrace   int   `json:"skipped_within_grace"`
	SkippedPluginScoped  int   `json:"skipped_plugin_scoped"`
	RetainedReferenced   int   `json:"retained_referenced"`
	DeletedOrphanObjects int   `json:"deleted_orphan_objects"`
	ReclaimedBytes       int64 `json:"reclaimed_bytes"`
}

// SweepOrphanBlobs performs a fail-closed Mark-and-Sweep garbage collection over core Space VFS
// CAS objects (`blobs/<org>/<shard>/<sha256>`) older than gracePeriod (minimum/default 24h when <= 0),
// retaining any object still referenced by `space_files.blob_key`, `space_file_versions.blob_key`,
// or `kb_connector_documents.blob_key`, and skipping plugin-isolated `blobs/<org>/ext/...` namespaces.
//
// For LocalCASBlobStore (which does not expose ListBlobs on drivers.BlobStore), use
// SweepOrphanLocalCASBlobs with the local CAS root directory, or implement BlobObjectLister.
func (s *VFSService) SweepOrphanBlobs(ctx context.Context, gracePeriod time.Duration) (BlobGCReport, error) {
	if s == nil || s.blobStore == nil {
		return BlobGCReport{}, nil
	}
	if s.pool == nil {
		return BlobGCReport{}, fmt.Errorf("kb: database pool is required for fail-closed orphan blob GC")
	}
	lister, ok := s.blobStore.(BlobObjectLister)
	if !ok {
		return BlobGCReport{}, nil
	}
	candidates, err := lister.ListBlobs(ctx, "blobs/")
	if err != nil {
		return BlobGCReport{}, fmt.Errorf("kb: list blobs for GC: %w", err)
	}
	return s.sweepBlobCandidates(ctx, candidates, gracePeriod, s.blobStore.Delete)
}

// SweepOrphanLocalCASBlobs walks an os.Root-backed LocalCASBlobStore directory (`blobRootDir/blobs/...`)
// and performs the same fail-closed 24h-grace PostgreSQL Mark-and-Sweep orphan GC.
// Works both when s.blobStore is a LocalCASBlobStore AND in default local mode where s.blobStore == nil
// (opening an os.Root-confined LocalCASBlobStore over blobRootDir on demand for safe deletion).
func (s *VFSService) SweepOrphanLocalCASBlobs(ctx context.Context, blobRootDir string, gracePeriod time.Duration) (BlobGCReport, error) {
	if s == nil {
		return BlobGCReport{}, nil
	}
	if s.pool == nil {
		return BlobGCReport{}, fmt.Errorf("kb: database pool is required for fail-closed orphan blob GC")
	}
	rootDir := strings.TrimSpace(blobRootDir)
	if rootDir == "" && strings.TrimSpace(s.dataDir) != "" {
		rootDir = filepath.Join(strings.TrimSpace(s.dataDir), "blobs")
	}
	if rootDir == "" {
		return BlobGCReport{}, nil
	}
	blobsSub := filepath.Join(rootDir, "blobs")
	if _, err := os.Stat(blobsSub); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return BlobGCReport{}, nil
		}
		return BlobGCReport{}, fmt.Errorf("kb: stat local CAS blobs dir: %w", err)
	}

	var candidates []drivers.BlobInfo
	walkErr := filepath.WalkDir(blobsSub, func(absPath string, d fs.DirEntry, err error) error {
		if err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				return nil
			}
			return err
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		name := d.Name()
		if d.IsDir() {
			if name == ".cas-staging" {
				return filepath.SkipDir
			}
			return nil
		}
		if strings.HasPrefix(name, ".fdbase-tmp-") || !d.Type().IsRegular() {
			return nil
		}
		rel, rErr := filepath.Rel(rootDir, absPath)
		if rErr != nil {
			return nil
		}
		info, iErr := d.Info()
		if iErr != nil {
			return nil
		}
		candidates = append(candidates, drivers.BlobInfo{
			Key:       filepath.ToSlash(rel),
			SizeBytes: info.Size(),
			ModTime:   info.ModTime().UTC(),
		})
		return nil
	})
	if walkErr != nil {
		return BlobGCReport{}, fmt.Errorf("kb: walk local CAS blobs: %w", walkErr)
	}
	if len(candidates) == 0 {
		return BlobGCReport{}, nil
	}

	var deleteFn func(context.Context, string) error
	if s.blobStore != nil {
		deleteFn = s.blobStore.Delete
	} else {
		localStore, err := drivers.NewLocalCASBlobStore(rootDir)
		if err != nil {
			return BlobGCReport{}, fmt.Errorf("kb: open local CAS blob store for GC: %w", err)
		}
		defer localStore.Close()
		deleteFn = localStore.Delete
	}
	return s.sweepBlobCandidates(ctx, candidates, gracePeriod, deleteFn)
}

func (s *VFSService) sweepBlobCandidates(ctx context.Context, candidates []drivers.BlobInfo, gracePeriod time.Duration, deleteFn func(context.Context, string) error) (BlobGCReport, error) {
	var report BlobGCReport
	if len(candidates) == 0 {
		return report, nil
	}
	if err := ctx.Err(); err != nil {
		return report, err
	}
	if deleteFn == nil {
		if s.blobStore == nil {
			return report, fmt.Errorf("kb: blob deleter is required for orphan blob GC")
		}
		deleteFn = s.blobStore.Delete
	}
	if gracePeriod <= 0 {
		gracePeriod = DefaultBlobOrphanGracePeriod
	}
	// Verify PostgreSQL connectivity upfront (fail closed: NEVER delete blobs if DB is unreachable).
	if err := s.pool.Ping(ctx); err != nil {
		return report, fmt.Errorf("kb: ping database before blob GC: %w", err)
	}

	cutoff := s.now().Add(-gracePeriod)
	eligible := make([]drivers.BlobInfo, 0, len(candidates))
	for _, obj := range candidates {
		report.ScannedObjects++
		key := strings.TrimPrefix(strings.TrimSpace(obj.Key), "/")
		if key == "" || !strings.HasPrefix(key, "blobs/") {
			continue
		}
		// Never sweep plugin-isolated CAS objects (`blobs/<org>/ext/<slug>/...`), whose reference
		// metadata lives inside plugin-private schemas rather than core space_files.
		if isPluginScopedCASKey(key) {
			report.SkippedPluginScoped++
			continue
		}
		// Fail closed on missing/zero ModTime or objects younger than the grace cutoff.
		if obj.ModTime.IsZero() || !obj.ModTime.Before(cutoff) {
			report.SkippedWithinGrace++
			continue
		}
		obj.Key = key
		eligible = append(eligible, obj)
	}

	if len(eligible) == 0 {
		return report, nil
	}

	var extChecker ExternalBlobRefChecker
	if v, ok := vfsExternalBlobRefCheckers.Load(s); ok {
		extChecker, _ = v.(ExternalBlobRefChecker)
	}

	for start := 0; start < len(eligible); start += maxBlobGCCheckBatch {
		if err := ctx.Err(); err != nil {
			return report, err
		}
		end := min(start+maxBlobGCCheckBatch, len(eligible))
		batch := eligible[start:end]
		keys := make([]string, len(batch))
		for i, b := range batch {
			keys[i] = b.Key
		}

		referenced, err := s.queryReferencedBlobKeys(ctx, keys)
		if err != nil {
			// Fail closed immediately on any PG query error: never delete when reference check fails!
			return report, err
		}
		if extChecker != nil {
			extRefs, extErr := extChecker(ctx, keys)
			if extErr != nil {
				return report, extErr
			}
			for k := range extRefs {
				referenced[k] = struct{}{}
			}
		}

		for _, obj := range batch {
			if _, ok := referenced[obj.Key]; ok {
				report.RetainedReferenced++
				continue
			}
			if delErr := deleteFn(ctx, obj.Key); delErr != nil {
				return report, fmt.Errorf("kb: delete orphan blob %s: %w", obj.Key, delErr)
			}
			if s.assetCache != nil {
				_ = s.assetCache.Delete(s.assetCache.CacheKey("blobstore", obj.Key, ""))
			}
			report.DeletedOrphanObjects++
			report.ReclaimedBytes += obj.SizeBytes
		}
	}
	return report, nil
}

func (s *VFSService) queryReferencedBlobKeys(ctx context.Context, keys []string) (map[string]struct{}, error) {
	const q = `
		SELECT blob_key FROM space_files WHERE blob_key = ANY($1::text[])
		UNION
		SELECT blob_key FROM space_file_versions WHERE blob_key = ANY($1::text[])
	`
	rows, err := s.pool.Query(ctx, q, keys)
	if err != nil {
		return nil, fmt.Errorf("kb: check referenced blob_keys: %w", err)
	}
	defer rows.Close()

	ref := make(map[string]struct{}, len(keys))
	for rows.Next() {
		var k string
		if scanErr := rows.Scan(&k); scanErr != nil {
			return nil, fmt.Errorf("kb: scan referenced blob_key: %w", scanErr)
		}
		ref[strings.TrimSpace(k)] = struct{}{}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("kb: iterate referenced blob_keys: %w", err)
	}
	return ref, nil
}

func isPluginScopedCASKey(key string) bool {
	// blobs/<orgID>/ext/<pluginSlug>/<shard>/<sha256>
	rest := strings.TrimPrefix(key, "blobs/")
	slash := strings.IndexByte(rest, '/')
	if slash <= 0 {
		return false
	}
	return strings.HasPrefix(rest[slash+1:], "ext/")
}
