package kb

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

const (
	// assetCacheSubdir stores on-demand hydrated external cloud asset payloads under <DataDir>.
	assetCacheSubdir = "cache/assets"
	// DefaultAssetCacheMaxBytes caps the local LRU asset cache at 512 MiB by default.
	DefaultAssetCacheMaxBytes int64 = 512 << 20
)

// CloudAssetFetcher retrieves raw bytes for an externally mounted cloud asset
// (e.g. from mod-cloud-assets) without core/kb importing internal/modules/*.
type CloudAssetFetcher interface {
	FetchAsset(ctx context.Context, storageID, externalID string) ([]byte, error)
}

// AssetCacheStats reports the current footprint and budget of AssetCache.
type AssetCacheStats struct {
	Entries    int   `json:"entries"`
	TotalBytes int64 `json:"total_bytes"`
	MaxBytes   int64 `json:"max_bytes"`
}

// AssetCache provides an os.Root-confined, bounded on-disk LRU cache under <DataDir>/cache/assets.
// Each entry is keyed by SHA-256(storageID, externalID, externalRev) so remote revisions
// automatically bust stale cache entries without path traversal risks.
type AssetCache struct {
	dir      string
	root     *os.Root
	maxBytes int64
	nowFn    func() time.Time

	mu sync.Mutex
}

// NewAssetCache initializes an os.Root-confined LRU cache rooted at cacheDir.
func NewAssetCache(cacheDir string, maxBytes int64, nowFn func() time.Time) (*AssetCache, error) {
	if strings.TrimSpace(cacheDir) == "" {
		return nil, fmt.Errorf("%w: asset cache dir is required", ErrInvalidInput)
	}
	if maxBytes <= 0 {
		maxBytes = DefaultAssetCacheMaxBytes
	}
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	if err := os.MkdirAll(cacheDir, 0o755); err != nil {
		return nil, fmt.Errorf("kb: ensure asset cache dir: %w", err)
	}
	root, err := os.OpenRoot(cacheDir)
	if err != nil {
		return nil, fmt.Errorf("kb: open asset cache os.Root: %w", err)
	}
	return &AssetCache{
		dir:      cacheDir,
		root:     root,
		maxBytes: maxBytes,
		nowFn:    nowFn,
	}, nil
}

// Close releases the underlying os.Root handle.
func (c *AssetCache) Close() error {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.root == nil {
		return nil
	}
	err := c.root.Close()
	c.root = nil
	return err
}

// CacheKey computes a collision-resistant, path-safe filename for a cloud asset revision.
func (c *AssetCache) CacheKey(storageID, externalID, externalRev string) string {
	h := sha256.New()
	_, _ = h.Write([]byte(strings.TrimSpace(storageID)))
	_, _ = h.Write([]byte{0})
	_, _ = h.Write([]byte(strings.TrimSpace(externalID)))
	_, _ = h.Write([]byte{0})
	_, _ = h.Write([]byte(strings.TrimSpace(externalRev)))
	return hex.EncodeToString(h.Sum(nil))
}

// Get returns cached bytes for key and refreshes its LRU timestamp on hit.
func (c *AssetCache) Get(key string) ([]byte, bool, error) {
	if c == nil || !isValidCacheKey(key) {
		return nil, false, nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.root == nil {
		return nil, false, nil
	}
	data, err := c.root.ReadFile(key)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil, false, nil
		}
		return nil, false, err
	}
	c.touchLocked(key)
	return data, true, nil
}

// Open returns an open *os.File handle and metadata for streaming Range downloads or sheet previews,
// refreshing its LRU timestamp on hit. Caller must close the returned *os.File.
func (c *AssetCache) Open(key string) (*os.File, os.FileInfo, bool, error) {
	if c == nil || !isValidCacheKey(key) {
		return nil, nil, false, nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.root == nil {
		return nil, nil, false, nil
	}
	f, err := c.root.Open(key)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil, nil, false, nil
		}
		return nil, nil, false, err
	}
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, nil, false, err
	}
	if info.IsDir() {
		_ = f.Close()
		return nil, nil, false, nil
	}
	c.touchLocked(key)
	return f, info, true, nil
}

// Put atomically writes data under key and evicts least-recently-used entries if the cache
// exceeds maxBytes. Payloads larger than maxBytes are skipped cleanly (stored=false) so a
// single huge file never thrashes the entire hot cache.
func (c *AssetCache) Put(key string, data []byte) (stored bool, evicted int, err error) {
	if c == nil || !isValidCacheKey(key) {
		return false, 0, nil
	}
	if int64(len(data)) > c.maxBytes {
		return false, 0, nil
	}

	c.mu.Lock()
	defer c.mu.Unlock()
	if c.root == nil {
		return false, 0, nil
	}

	var rnd [8]byte
	if _, err := rand.Read(rnd[:]); err != nil {
		return false, 0, fmt.Errorf("kb: asset cache temp name: %w", err)
	}
	tmpName := ".fdbase-tmp-" + hex.EncodeToString(rnd[:])

	f, err := c.root.OpenFile(tmpName, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if err != nil {
		return false, 0, fmt.Errorf("kb: asset cache open temp: %w", err)
	}
	cleanup := func() {
		_ = f.Close()
		_ = c.root.Remove(tmpName)
	}
	if _, err := f.Write(data); err != nil {
		cleanup()
		return false, 0, fmt.Errorf("kb: asset cache write: %w", err)
	}
	if err := f.Close(); err != nil {
		_ = c.root.Remove(tmpName)
		return false, 0, fmt.Errorf("kb: asset cache close: %w", err)
	}
	if err := c.root.Rename(tmpName, key); err != nil {
		_ = c.root.Remove(tmpName)
		return false, 0, fmt.Errorf("kb: asset cache rename: %w", err)
	}
	c.touchLocked(key)

	evicted = c.evictLocked(key)
	return true, evicted, nil
}

// Delete removes a cached entry if present.
func (c *AssetCache) Delete(key string) error {
	if c == nil || !isValidCacheKey(key) {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.root == nil {
		return nil
	}
	if err := c.root.Remove(key); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}

// Stats returns the current cached file count and total bytes on disk.
func (c *AssetCache) Stats() (AssetCacheStats, error) {
	if c == nil {
		return AssetCacheStats{}, nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.root == nil {
		return AssetCacheStats{MaxBytes: c.maxBytes}, nil
	}
	entries, total, err := c.scanLocked()
	if err != nil {
		return AssetCacheStats{}, err
	}
	return AssetCacheStats{
		Entries:    len(entries),
		TotalBytes: total,
		MaxBytes:   c.maxBytes,
	}, nil
}

type cacheEntry struct {
	name    string
	size    int64
	modTime time.Time
}

func (c *AssetCache) scanLocked() ([]cacheEntry, int64, error) {
	dirFile, err := c.root.Open(".")
	if err != nil {
		return nil, 0, err
	}
	defer dirFile.Close()

	des, err := dirFile.ReadDir(-1)
	if err != nil {
		return nil, 0, err
	}
	entries := make([]cacheEntry, 0, len(des))
	var total int64
	for _, de := range des {
		name := de.Name()
		if de.IsDir() || strings.HasPrefix(name, ".fdbase-tmp-") || !isValidCacheKey(name) {
			continue
		}
		info, statErr := de.Info()
		if statErr != nil {
			continue
		}
		entries = append(entries, cacheEntry{
			name:    name,
			size:    info.Size(),
			modTime: info.ModTime(),
		})
		total += info.Size()
	}
	return entries, total, nil
}

func (c *AssetCache) evictLocked(protectKey string) int {
	entries, total, err := c.scanLocked()
	if err != nil || total <= c.maxBytes {
		return 0
	}
	// Oldest ModTime first (least recently accessed).
	sort.Slice(entries, func(i, j int) bool {
		if !entries[i].modTime.Equal(entries[j].modTime) {
			return entries[i].modTime.Before(entries[j].modTime)
		}
		return entries[i].name < entries[j].name
	})

	evicted := 0
	for _, e := range entries {
		if total <= c.maxBytes {
			break
		}
		if e.name == protectKey {
			continue
		}
		if err := c.root.Remove(e.name); err == nil || errors.Is(err, fs.ErrNotExist) {
			total -= e.size
			evicted++
		}
	}
	return evicted
}

func (c *AssetCache) touchLocked(key string) {
	now := c.nowFn()
	// os.Root does not expose Chtimes; key is strictly validated 64-char lowercase hex.
	_ = os.Chtimes(filepath.Join(c.dir, key), now, now)
}

func isValidCacheKey(key string) bool {
	if len(key) != 64 {
		return false
	}
	for i := 0; i < len(key); i++ {
		ch := key[i]
		if !((ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'f')) {
			return false
		}
	}
	return true
}
