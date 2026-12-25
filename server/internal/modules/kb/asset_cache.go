package kb

import (
	"container/list"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
)

const (
	// assetCacheSubdir stores on-demand hydrated external cloud asset payloads under <DataDir>.
	assetCacheSubdir = "cache/assets"
	// DefaultAssetCacheMaxBytes caps the local LRU asset cache at 512 MiB by default.
	DefaultAssetCacheMaxBytes int64 = 512 << 20

	assetCacheChtimesInterval = 60 * time.Second
)

var assetCopyBufPool = sync.Pool{
	New: func() any {
		b := make([]byte, 32<<10)
		return &b
	},
}

// CloudAssetFetcher retrieves raw bytes for an externally mounted cloud asset
// (e.g. from mod-cloud-assets) without core/kb importing internal/modules/*.
type CloudAssetFetcher = contracts.CloudAssetFetcher

// AssetCacheStats reports the current footprint and budget of AssetCache.
type AssetCacheStats struct {
	Entries    int   `json:"entries"`
	TotalBytes int64 `json:"total_bytes"`
	MaxBytes   int64 `json:"max_bytes"`
}

type assetLRUEntry struct {
	key          string
	size         int64
	modTime      time.Time
	lastDiskSync time.Time
}

// AssetCache provides an os.Root-confined, bounded on-disk LRU cache under <DataDir>/cache/assets
// backed by an O(1) in-memory container/list + map index populated once from disk on initialization.
// Each entry is keyed by SHA-256(storageID, externalID, externalRev) so remote revisions
// automatically bust stale cache entries without path traversal risks.
type AssetCache struct {
	dir      string
	root     *os.Root
	maxBytes int64
	nowFn    func() time.Time

	mu         sync.Mutex
	indexInit  bool
	lru        *list.List
	entries    map[string]*list.Element
	totalBytes int64
}

// NewAssetCache initializes an os.Root-confined O(1) LRU cache rooted at cacheDir.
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
	c := &AssetCache{
		dir:      cacheDir,
		root:     root,
		maxBytes: maxBytes,
		nowFn:    nowFn,
		lru:      list.New(),
		entries:  make(map[string]*list.Element),
	}
	// Populate the in-memory O(1) LRU index once on boot from any pre-existing files on disk.
	_ = c.ensureIndexLocked()
	return c, nil
}

// MaxBytes returns the configured byte budget for the local asset cache.
func (c *AssetCache) MaxBytes() int64 {
	if c == nil {
		return 0
	}
	return c.maxBytes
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

// Get returns cached bytes for key and refreshes its LRU position in O(1) on hit.
func (c *AssetCache) Get(key string) ([]byte, bool, error) {
	if c == nil || !isValidCacheKey(key) {
		return nil, false, nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.root == nil {
		return nil, false, nil
	}
	_ = c.ensureIndexLocked()
	data, err := c.root.ReadFile(key)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			c.removeEntryIndexLocked(key)
			return nil, false, nil
		}
		return nil, false, err
	}
	c.recordHitLocked(key, int64(len(data)))
	return data, true, nil
}

// Open returns an open *os.File handle and metadata for streaming Range downloads or sheet previews,
// refreshing its LRU position in O(1) on hit. Caller must close the returned *os.File.
func (c *AssetCache) Open(key string) (*os.File, os.FileInfo, bool, error) {
	if c == nil || !isValidCacheKey(key) {
		return nil, nil, false, nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.root == nil {
		return nil, nil, false, nil
	}
	_ = c.ensureIndexLocked()
	f, err := c.root.Open(key)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			c.removeEntryIndexLocked(key)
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
	c.recordHitLocked(key, info.Size())
	return f, info, true, nil
}

// Put atomically writes data under key and evicts least-recently-used entries in O(1) if the cache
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
	_ = c.ensureIndexLocked()

	tmpName, err := randomAssetTempName()
	if err != nil {
		return false, 0, err
	}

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
	now := c.nowFn()
	c.upsertIndexLocked(key, int64(len(data)), now)
	evicted = c.evictLocked(key)
	return true, evicted, nil
}

// PutStream streams r directly into an atomic temp file under os.Root using a 32 KiB pooled
// buffer (zero full-file heap buffering) and evicts LRU entries in O(1). Streams larger than
// maxBytes are aborted cleanly without thrashing the cache (stored=false).
func (c *AssetCache) PutStream(key string, r io.Reader, expectedSize int64) (stored bool, evicted int, written int64, err error) {
	if c == nil || r == nil || !isValidCacheKey(key) {
		return false, 0, 0, nil
	}
	if expectedSize > c.maxBytes {
		return false, 0, 0, nil
	}

	c.mu.Lock()
	defer c.mu.Unlock()
	if c.root == nil {
		return false, 0, 0, nil
	}
	_ = c.ensureIndexLocked()

	tmpName, err := randomAssetTempName()
	if err != nil {
		return false, 0, 0, err
	}
	f, err := c.root.OpenFile(tmpName, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
	if err != nil {
		return false, 0, 0, fmt.Errorf("kb: asset cache open stream temp: %w", err)
	}
	cleanup := func() {
		_ = f.Close()
		_ = c.root.Remove(tmpName)
	}

	bufPtr := assetCopyBufPool.Get().(*[]byte)
	n, copyErr := io.CopyBuffer(f, io.LimitReader(r, c.maxBytes+1), *bufPtr)
	assetCopyBufPool.Put(bufPtr)
	if copyErr != nil {
		cleanup()
		return false, 0, n, fmt.Errorf("kb: asset cache stream write: %w", copyErr)
	}
	if n > c.maxBytes {
		cleanup()
		return false, 0, n, nil
	}
	if err := f.Close(); err != nil {
		_ = c.root.Remove(tmpName)
		return false, 0, n, fmt.Errorf("kb: asset cache stream close: %w", err)
	}
	if err := c.root.Rename(tmpName, key); err != nil {
		_ = c.root.Remove(tmpName)
		return false, 0, n, fmt.Errorf("kb: asset cache stream rename: %w", err)
	}
	now := c.nowFn()
	c.upsertIndexLocked(key, n, now)
	evicted = c.evictLocked(key)
	return true, evicted, n, nil
}

// Delete removes a cached entry from disk and the O(1) LRU index if present.
func (c *AssetCache) Delete(key string) error {
	if c == nil || !isValidCacheKey(key) {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.root == nil {
		return nil
	}
	_ = c.ensureIndexLocked()
	if err := c.root.Remove(key); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	c.removeEntryIndexLocked(key)
	return nil
}

// Stats returns the current cached file count and total bytes in O(1).
func (c *AssetCache) Stats() (AssetCacheStats, error) {
	if c == nil {
		return AssetCacheStats{}, nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.root == nil {
		return AssetCacheStats{MaxBytes: c.maxBytes}, nil
	}
	if err := c.ensureIndexLocked(); err != nil {
		return AssetCacheStats{}, err
	}
	return AssetCacheStats{
		Entries:    len(c.entries),
		TotalBytes: c.totalBytes,
		MaxBytes:   c.maxBytes,
	}, nil
}

type cacheEntry struct {
	name    string
	size    int64
	modTime time.Time
}

func (c *AssetCache) ensureIndexLocked() error {
	if c.indexInit {
		return nil
	}
	if c.lru == nil {
		c.lru = list.New()
	}
	if c.entries == nil {
		c.entries = make(map[string]*list.Element)
	}
	entries, total, err := c.scanLocked()
	if err != nil {
		return err
	}
	// Newest ModTime at front of LRU list, oldest at back for O(1) tail eviction.
	sort.Slice(entries, func(i, j int) bool {
		if !entries[i].modTime.Equal(entries[j].modTime) {
			return entries[i].modTime.After(entries[j].modTime)
		}
		return entries[i].name < entries[j].name
	})
	c.lru.Init()
	clear(c.entries)
	for _, e := range entries {
		item := &assetLRUEntry{
			key:          e.name,
			size:         e.size,
			modTime:      e.modTime,
			lastDiskSync: e.modTime,
		}
		el := c.lru.PushBack(item)
		c.entries[e.name] = el
	}
	c.totalBytes = total
	c.indexInit = true
	return nil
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

func (c *AssetCache) recordHitLocked(key string, size int64) {
	now := c.nowFn()
	if el, ok := c.entries[key]; ok {
		item := el.Value.(*assetLRUEntry)
		if item.size != size {
			c.totalBytes += size - item.size
			item.size = size
		}
		item.modTime = now
		c.lru.MoveToFront(el)
		if now.Sub(item.lastDiskSync) >= assetCacheChtimesInterval {
			_ = os.Chtimes(filepath.Join(c.dir, key), now, now)
			item.lastDiskSync = now
		}
		return
	}
	// File existed on disk outside the index; adopt it into the O(1) LRU at front.
	item := &assetLRUEntry{
		key:          key,
		size:         size,
		modTime:      now,
		lastDiskSync: now,
	}
	el := c.lru.PushFront(item)
	c.entries[key] = el
	c.totalBytes += size
}

func (c *AssetCache) upsertIndexLocked(key string, size int64, now time.Time) {
	if el, ok := c.entries[key]; ok {
		item := el.Value.(*assetLRUEntry)
		c.totalBytes += size - item.size
		item.size = size
		item.modTime = now
		item.lastDiskSync = now
		c.lru.MoveToFront(el)
		return
	}
	item := &assetLRUEntry{
		key:          key,
		size:         size,
		modTime:      now,
		lastDiskSync: now,
	}
	el := c.lru.PushFront(item)
	c.entries[key] = el
	c.totalBytes += size
}

func (c *AssetCache) removeEntryIndexLocked(key string) {
	if el, ok := c.entries[key]; ok {
		item := el.Value.(*assetLRUEntry)
		c.lru.Remove(el)
		delete(c.entries, key)
		c.totalBytes -= item.size
		if c.totalBytes < 0 {
			c.totalBytes = 0
		}
	}
}

// evictLocked evicts least-recently-used entries from the tail of the in-memory LRU in O(1)
// per evicted file (zero ReadDir / stat / sort).
func (c *AssetCache) evictLocked(protectKey string) int {
	if c.totalBytes <= c.maxBytes {
		return 0
	}
	evicted := 0
	for c.totalBytes > c.maxBytes {
		victim := c.lru.Back()
		if victim == nil {
			break
		}
		item := victim.Value.(*assetLRUEntry)
		if item.key == protectKey {
			prev := victim.Prev()
			if prev == nil {
				break
			}
			victim = prev
			item = victim.Value.(*assetLRUEntry)
		}
		if err := c.root.Remove(item.key); err == nil || errors.Is(err, fs.ErrNotExist) {
			c.lru.Remove(victim)
			delete(c.entries, item.key)
			c.totalBytes -= item.size
			if c.totalBytes < 0 {
				c.totalBytes = 0
			}
			evicted++
		} else {
			break
		}
	}
	return evicted
}

func randomAssetTempName() (string, error) {
	var rnd [8]byte
	if _, err := rand.Read(rnd[:]); err != nil {
		return "", fmt.Errorf("kb: asset cache temp name: %w", err)
	}
	return ".fdbase-tmp-" + hex.EncodeToString(rnd[:]), nil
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
