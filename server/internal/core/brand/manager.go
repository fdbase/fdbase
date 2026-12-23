package brand

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

var (
	// ErrInvalidConfig indicates invalid brand configuration input.
	ErrInvalidConfig = errors.New("brand: invalid configuration")
)

// Manager loads, caches (by file mtime/size), and persists <dataDir>/brand.json.
// When brand.json is missing, Manager seamlessly falls back to the embedded FDBase V5 bilingual defaults.
type Manager struct {
	dataDir  string
	filePath string

	mu         sync.RWMutex
	loaded     bool
	fromFile   bool
	cachedMod  time.Time
	cachedSize int64
	cached     Config
}

// NewManager creates a brand Manager bound to <dataDir>/brand.json.
func NewManager(dataDir string) *Manager {
	dir := strings.TrimSpace(dataDir)
	var fp string
	if dir != "" {
		fp = filepath.Join(dir, DefaultFilename)
	}
	return &Manager{
		dataDir:  dir,
		filePath: fp,
		cached:   DefaultConfig(),
	}
}

// FilePath returns the resolved <dataDir>/brand.json path (empty if in-memory only).
func (m *Manager) FilePath() string {
	return m.filePath
}

// Current returns the active brand configuration, using an mtime/size cache to avoid
// redundant disk reads and JSON decoding on hot HTTP paths.
func (m *Manager) Current() Config {
	if m.filePath == "" {
		m.mu.RLock()
		cfg := m.cached.Clone()
		m.mu.RUnlock()
		return cfg
	}

	info, err := os.Stat(m.filePath)
	if err != nil {
		// File absent or unreadable: fall back to defaults and cache that state.
		m.mu.RLock()
		if m.loaded && !m.fromFile {
			cfg := m.cached.Clone()
			m.mu.RUnlock()
			return cfg
		}
		m.mu.RUnlock()

		def := DefaultConfig()
		m.mu.Lock()
		m.cached = def
		m.loaded = true
		m.fromFile = false
		m.cachedMod = time.Time{}
		m.cachedSize = 0
		m.mu.Unlock()
		return def.Clone()
	}

	modTime := info.ModTime()
	size := info.Size()

	// Fast path: unchanged file mtime and size.
	m.mu.RLock()
	if m.loaded && m.fromFile && m.cachedMod.Equal(modTime) && m.cachedSize == size {
		cfg := m.cached.Clone()
		m.mu.RUnlock()
		return cfg
	}
	m.mu.RUnlock()

	// Slow path: read and parse brand.json once per change.
	raw, readErr := os.ReadFile(m.filePath)
	if readErr != nil {
		m.mu.RLock()
		cfg := m.cached.Clone()
		m.mu.RUnlock()
		return cfg
	}

	var parsed Config
	if unmarshalErr := json.Unmarshal(raw, &parsed); unmarshalErr != nil {
		// Corrupt brand.json must never break the web shell: return last good or default config.
		m.mu.RLock()
		cfg := m.cached.Clone()
		m.mu.RUnlock()
		return cfg
	}

	normalized := parsed.MergeDefaults()
	m.mu.Lock()
	m.cached = normalized
	m.loaded = true
	m.fromFile = true
	m.cachedMod = modTime
	m.cachedSize = size
	m.mu.Unlock()

	return normalized.Clone()
}

// Save validates, normalizes, atomically writes <dataDir>/brand.json, and updates the cache.
func (m *Manager) Save(cfg Config) error {
	normalized := cfg.MergeDefaults()
	if strings.TrimSpace(normalized.BrandName) == "" {
		return fmt.Errorf("%w: brandName is required", ErrInvalidConfig)
	}

	if m.filePath == "" {
		m.mu.Lock()
		m.cached = normalized
		m.loaded = true
		m.fromFile = false
		m.mu.Unlock()
		return nil
	}

	if err := os.MkdirAll(m.dataDir, 0o755); err != nil {
		return fmt.Errorf("brand: create data dir: %w", err)
	}

	payload, err := json.MarshalIndent(normalized, "", "  ")
	if err != nil {
		return fmt.Errorf("brand: marshal config: %w", err)
	}
	payload = append(payload, '\n')

	tmp, err := os.CreateTemp(m.dataDir, ".brand.json.tmp.*")
	if err != nil {
		return fmt.Errorf("brand: create temp file: %w", err)
	}
	tmpPath := tmp.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpPath)
		}
	}()

	if _, err := tmp.Write(payload); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("brand: write temp file: %w", err)
	}
	if err := tmp.Chmod(0o644); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("brand: chmod temp file: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("brand: sync temp file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("brand: close temp file: %w", err)
	}
	if err := os.Rename(tmpPath, m.filePath); err != nil {
		return fmt.Errorf("brand: atomic rename: %w", err)
	}
	cleanupTmp = false

	info, statErr := os.Stat(m.filePath)
	m.mu.Lock()
	m.cached = normalized
	m.loaded = true
	m.fromFile = true
	if statErr == nil {
		m.cachedMod = info.ModTime()
		m.cachedSize = info.Size()
	} else {
		m.cachedMod = time.Time{}
		m.cachedSize = 0
	}
	m.mu.Unlock()

	return nil
}

// InjectHTML replaces <!--FDBASE_BRAND--> in indexHTML with an XSS-safe dynamic <title>,
// brand palette CSS variables, and window.__FDBASE_BRAND__ script for 0ms Zero-FOUC rendering.
func (m *Manager) InjectHTML(indexHTML []byte, locale string) []byte {
	return InjectHTML(m.Current(), indexHTML, locale)
}

// InjectHTMLWithNonce injects brand metadata with a per-request CSP nonce attribute on inline tags.
func (m *Manager) InjectHTMLWithNonce(indexHTML []byte, locale string, cspNonce string) []byte {
	return InjectHTMLWithNonce(m.Current(), indexHTML, locale, cspNonce)
}
