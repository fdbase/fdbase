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

// CardCapabilityFromManifestV2 derives a 3-tier CardCapability from a v2 channel plugin manifest's
// declared capability tokens (e.g. "channel.cards", "channel.buttons", "channel.plaintext").
func CardCapabilityFromManifestV2(m *extsdk.ManifestV2) (CardCapability, []string) {
	if m == nil {
		return CardCapability{}, nil
	}
	var (
		isChannel       bool
		supportsCards   bool
		supportsButtons bool
		drivers         []string
	)
	if strings.HasPrefix(m.Slug, "channel-") {
		isChannel = true
		drivers = append(drivers, strings.TrimPrefix(m.Slug, "channel-"))
	}
	for _, p := range m.Provides {
		lp := strings.ToLower(strings.TrimSpace(p))
		switch {
		case lp == "channel" || strings.HasPrefix(lp, "channel.") || strings.HasPrefix(lp, "cap.channel"):
			isChannel = true
		}
		switch {
		case strings.Contains(lp, "native_card") || strings.HasSuffix(lp, ".cards") || lp == "channel.card":
			supportsCards = true
			supportsButtons = true
		case strings.Contains(lp, "buttons") || strings.Contains(lp, "inline"):
			supportsButtons = true
		case strings.HasPrefix(lp, "channel.driver:"):
			if drv := strings.TrimSpace(strings.TrimPrefix(lp, "channel.driver:")); drv != "" {
				drivers = append(drivers, drv)
			}
		}
	}
	if !isChannel {
		return CardCapability{}, nil
	}
	drivers = append(drivers, m.Slug)
	switch {
	case supportsCards:
		return CardCapability{
			Tier:                  TierNativeCard,
			SupportsNativeCard:    true,
			SupportsInlineButtons: true,
			SupportsUpdate:        true,
			MaxCallbackBytes:      extsdk.MaxCallbackTokenBytes,
		}, drivers
	case supportsButtons:
		return CardCapability{
			Tier:                  TierInlineButtons,
			SupportsInlineButtons: true,
			SupportsUpdate:        true,
			MaxCallbackBytes:      extsdk.MaxCallbackTokenBytes,
		}, drivers
	default:
		return CardCapability{
			Tier:             TierPlaintextCommand,
			MaxCallbackBytes: extsdk.MaxCallbackTokenBytes,
		}, drivers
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
			m, err := extsdk.ParseManifestV2(raw)
			if err != nil {
				continue
			}
			cap, candidates := CardCapabilityFromManifestV2(m)
			if len(candidates) == 0 {
				continue
			}
			for _, candidate := range candidates {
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
