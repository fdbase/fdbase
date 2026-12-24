package imcard

import (
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// AdapterRegistry dynamically resolves adapter route aliases and per-adapter CardCapabilities
// from live plugin registrations and discovered plugin manifests (zero hardcoded channel lists).
type AdapterRegistry struct {
	mu       sync.RWMutex
	aliases  map[string]string
	caps     map[string]CardCapability
	loadOnce sync.Once
}

var defaultAdapterRegistry = newAdapterRegistry()

func newAdapterRegistry() *AdapterRegistry {
	return &AdapterRegistry{
		aliases: map[string]string{
			"ms-teams": "teams",
			"msteams":  "teams",
		},
		caps: make(map[string]CardCapability),
	}
}

// RegisterAdapterAlias registers a spelling alias mapping to a canonical adapter route key.
func RegisterAdapterAlias(alias, canonical string) {
	a := normalizeBaseKey(alias)
	c := normalizeBaseKey(canonical)
	if a == "" || c == "" {
		return
	}
	defaultAdapterRegistry.mu.Lock()
	defaultAdapterRegistry.aliases[a] = c
	defaultAdapterRegistry.mu.Unlock()
}

// RegisterAdapterCardCapability dynamically binds a CardCapability to an adapter route key.
func RegisterAdapterCardCapability(adapter string, cap CardCapability) {
	key := NormalizeAdapterRouteKey(adapter)
	if key == "" {
		return
	}
	if cap.MaxCallbackBytes <= 0 || cap.MaxCallbackBytes > extsdk.MaxCallbackTokenBytes {
		cap.MaxCallbackBytes = extsdk.MaxCallbackTokenBytes
	}
	defaultAdapterRegistry.mu.Lock()
	defaultAdapterRegistry.caps[key] = cap
	defaultAdapterRegistry.mu.Unlock()
}

// UnregisterAdapterCardCapability removes a dynamically registered CardCapability.
func UnregisterAdapterCardCapability(adapter string) {
	key := NormalizeAdapterRouteKey(adapter)
	if key == "" {
		return
	}
	defaultAdapterRegistry.mu.Lock()
	delete(defaultAdapterRegistry.caps, key)
	defaultAdapterRegistry.mu.Unlock()
}

func normalizeBaseKey(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	s = strings.TrimPrefix(s, "channel-")
	return strings.ReplaceAll(s, "_", "-")
}

// NormalizeAdapterRouteKey normalizes a channel slug or adapter identifier into a canonical
// hyphenated route key using generic string normalization plus dynamic alias resolution.
func NormalizeAdapterRouteKey(raw string) string {
	key := normalizeBaseKey(raw)
	if key == "" {
		return ""
	}
	defaultAdapterRegistry.mu.RLock()
	if mapped, ok := defaultAdapterRegistry.aliases[key]; ok {
		key = mapped
	}
	defaultAdapterRegistry.mu.RUnlock()
	return key
}

// ResolveAdapterCardCapability returns the registered CardCapability for adapter, lazily
// seeding defaults from discovered plugin manifests (plugins/channel-*/fdbase-extension.json)
// without hardcoding vendor channel names in kernel code.
func ResolveAdapterCardCapability(adapter string) (CardCapability, bool) {
	key := NormalizeAdapterRouteKey(adapter)
	if key == "" {
		return CardCapability{}, false
	}
	defaultAdapterRegistry.ensureManifestDefaults()
	defaultAdapterRegistry.mu.RLock()
	cap, ok := defaultAdapterRegistry.caps[key]
	defaultAdapterRegistry.mu.RUnlock()
	return cap, ok
}

// CardCapabilityFromChannelContribution derives a 3-tier CardCapability directly from an
// fdbase-extension.json channel contribution manifest entry.
func CardCapabilityFromChannelContribution(ch extsdk.ChannelContribution) CardCapability {
	maxBytes := ch.MaxCallbackTokenBytes
	if maxBytes <= 0 || maxBytes > extsdk.MaxCallbackTokenBytes {
		maxBytes = extsdk.MaxCallbackTokenBytes
	}
	switch {
	case ch.SupportsCards:
		return CardCapability{
			Tier:                  TierNativeCard,
			SupportsNativeCard:    true,
			SupportsInlineButtons: ch.SupportsButtons,
			SupportsUpdate:        true,
			MaxCallbackBytes:      maxBytes,
		}
	case ch.SupportsButtons:
		return CardCapability{
			Tier:                  TierInlineButtons,
			SupportsInlineButtons: true,
			SupportsUpdate:        true,
			MaxCallbackBytes:      maxBytes,
		}
	default:
		return CardCapability{
			Tier:             TierPlaintextCommand,
			MaxCallbackBytes: maxBytes,
		}
	}
}

func (r *AdapterRegistry) ensureManifestDefaults() {
	r.loadOnce.Do(func() {
		dir := discoverPluginsDir()
		if dir == "" {
			return
		}
		entries, err := os.ReadDir(dir)
		if err != nil {
			return
		}
		r.mu.Lock()
		defer r.mu.Unlock()
		for _, entry := range entries {
			if !entry.IsDir() {
				continue
			}
			manifestPath := filepath.Join(dir, entry.Name(), "fdbase-extension.json")
			raw, err := os.ReadFile(manifestPath)
			if err != nil {
				continue
			}
			m, err := extsdk.ParseManifest(raw)
			if err != nil || len(m.Contributes.Channels) == 0 {
				continue
			}
			ch := m.Contributes.Channels[0]
			cap := CardCapabilityFromChannelContribution(ch)
			for _, candidate := range []string{m.Slug, ch.Driver} {
				k := normalizeBaseKey(candidate)
				if mapped, ok := r.aliases[k]; ok {
					k = mapped
				}
				if k != "" {
					if _, exists := r.caps[k]; !exists {
						r.caps[k] = cap
					}
				}
			}
		}
	})
}

// DiscoverPluginsDir resolves the local plugins directory from FDBASE_PLUGINS_DIR,
// upward working directory walk, /app/plugins, or source tree fallback.
func DiscoverPluginsDir() string {
	if envDir := strings.TrimSpace(os.Getenv("FDBASE_PLUGINS_DIR")); envDir != "" {
		if info, err := os.Stat(envDir); err == nil && info.IsDir() {
			return envDir
		}
	}
	// Walk upward from working directory.
	if wd, err := os.Getwd(); err == nil {
		cur := wd
		for i := 0; i < 6; i++ {
			cand := filepath.Join(cur, "plugins")
			if info, err := os.Stat(cand); err == nil && info.IsDir() {
				return cand
			}
			parent := filepath.Dir(cur)
			if parent == cur {
				break
			}
			cur = parent
		}
	}
	// Container standard path.
	if info, err := os.Stat("/app/plugins"); err == nil && info.IsDir() {
		return "/app/plugins"
	}
	// Source tree fallback relative to this file (for test binaries executed from /tmp).
	if _, file, _, ok := runtime.Caller(0); ok {
		cand := filepath.Clean(filepath.Join(filepath.Dir(file), "..", "..", "..", "..", "plugins"))
		if info, err := os.Stat(cand); err == nil && info.IsDir() {
			return cand
		}
	}
	return ""
}

func discoverPluginsDir() string {
	return DiscoverPluginsDir()
}
