package extensions

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"

	extmanifest "github.com/realchendahuang/fdbase/server/internal/ext/manifest"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// ExtensionCatalogSidecarItem describes a non-channel Tier C sidecar plugin discovered from plugins/.
type ExtensionCatalogSidecarItem struct {
	Manifest     *extsdk.Manifest
	SecretFields []string
}

type discoveredPluginCatalog struct {
	channels []ExtensionCatalogChannelItem
	packs    []ExtensionCatalogPackItem
	sidecars []ExtensionCatalogSidecarItem
}

var (
	catalogCacheMu sync.RWMutex
	catalogCache   *discoveredPluginCatalog
)

func loadDiscoveredPluginCatalog() discoveredPluginCatalog {
	catalogCacheMu.RLock()
	cached := catalogCache
	catalogCacheMu.RUnlock()
	if cached != nil {
		return *cached
	}

	loaded := scanPluginsCatalog(discoverPluginsDir())
	catalogCacheMu.Lock()
	catalogCache = &loaded
	catalogCacheMu.Unlock()
	return loaded
}

func loadOfficialChannelCatalog() []ExtensionCatalogChannelItem {
	cat := loadDiscoveredPluginCatalog()
	out := make([]ExtensionCatalogChannelItem, len(cat.channels))
	copy(out, cat.channels)
	return out
}

func loadOfficialPackCatalog() []ExtensionCatalogPackItem {
	cat := loadDiscoveredPluginCatalog()
	out := make([]ExtensionCatalogPackItem, len(cat.packs))
	copy(out, cat.packs)
	return out
}

func loadOfficialSidecarCatalog() []ExtensionCatalogSidecarItem {
	cat := loadDiscoveredPluginCatalog()
	out := make([]ExtensionCatalogSidecarItem, len(cat.sidecars))
	copy(out, cat.sidecars)
	return out
}

func scanPluginsCatalog(pluginsDir string) discoveredPluginCatalog {
	var cat discoveredPluginCatalog
	if pluginsDir == "" {
		return cat
	}

	var manifestPaths []string
	// Top-level plugins/<dir>/fdbase-extension.json
	if entries, err := os.ReadDir(pluginsDir); err == nil {
		for _, e := range entries {
			if !e.IsDir() || strings.HasPrefix(e.Name(), ".") {
				continue
			}
			p := filepath.Join(pluginsDir, e.Name(), "fdbase-extension.json")
			if _, err := os.Stat(p); err == nil {
				manifestPaths = append(manifestPaths, p)
			}
		}
	}
	// Declarative starter packs under plugins/packs/<dir>/fdbase-extension.json
	packsDir := filepath.Join(pluginsDir, "packs")
	if entries, err := os.ReadDir(packsDir); err == nil {
		for _, e := range entries {
			if !e.IsDir() || strings.HasPrefix(e.Name(), ".") {
				continue
			}
			p := filepath.Join(packsDir, e.Name(), "fdbase-extension.json")
			if _, err := os.Stat(p); err == nil {
				manifestPaths = append(manifestPaths, p)
			}
		}
	}
	sort.Strings(manifestPaths)

	for _, path := range manifestPaths {
		raw, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		m, err := parseAnyManifestV1Projection(raw)
		if err != nil || m == nil {
			continue
		}
		rawSecrets := extmanifest.ExtractSecretFields(m.ConfigSchema)
		secretPaths := make([]string, 0, len(rawSecrets))
		for _, sf := range rawSecrets {
			secretPaths = append(secretPaths, sf.Path)
		}

		switch {
		case len(m.Contributes.Channels) > 0:
			ch := m.Contributes.Channels[0]
			cardTier, badge := deriveChannelCardTierAndBadge(ch)
			cat.channels = append(cat.channels, ExtensionCatalogChannelItem{
				Manifest:     m,
				Provider:     ch.Driver,
				CardTier:     cardTier,
				Badge:        badge,
				SecretFields: secretPaths,
			})
		case m.Runtime.Tier == extsdk.TierDeclarative:
			cat.packs = append(cat.packs, ExtensionCatalogPackItem{
				Manifest:       m,
				InstallKitSlug: m.Slug,
				Category:       "starter_pack",
				Highlights:     extractPackHighlights(m),
			})
		default:
			cat.sidecars = append(cat.sidecars, ExtensionCatalogSidecarItem{
				Manifest:     m,
				SecretFields: secretPaths,
			})
		}
	}
	return cat
}

func deriveChannelCardTierAndBadge(ch extsdk.ChannelContribution) (cardTier, badge string) {
	switch {
	case ch.SupportsCards:
		return "native", "Native Card"
	case ch.SupportsButtons:
		return "inline", "Inline Buttons"
	default:
		return "degraded", "Plaintext + PWA"
	}
}

func extractPackHighlights(m *extsdk.Manifest) []string {
	var out []string
	for _, sl := range m.Contributes.Tools {
		if sl.Protocol != "" {
			out = append(out, sl.Protocol)
		}
	}
	if m.Contributes.UI != nil {
		for _, blk := range m.Contributes.UI.Blocks {
			if blk.Kind != "" {
				out = append(out, blk.Kind)
			}
		}
	}
	return out
}

func parseAnyManifestV1Projection(raw []byte) (*extsdk.Manifest, error) {
	var probe struct {
		SchemaVersion string `json:"schemaVersion"`
	}
	if err := json.Unmarshal(raw, &probe); err != nil {
		return nil, err
	}
	if probe.SchemaVersion == extsdk.SchemaVersionV2 {
		m2, err := extsdk.ParseManifestV2(raw)
		if err != nil {
			return nil, err
		}
		return m2.ToManifestV1(), nil
	}
	return extmanifest.ValidateBytes(raw)
}

func discoverPluginsDir() string {
	if envDir := strings.TrimSpace(os.Getenv("FDBASE_PLUGINS_DIR")); envDir != "" {
		if info, err := os.Stat(envDir); err == nil && info.IsDir() {
			return envDir
		}
	}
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
	if info, err := os.Stat("/app/plugins"); err == nil && info.IsDir() {
		return "/app/plugins"
	}
	if _, file, _, ok := runtime.Caller(0); ok {
		cand := filepath.Clean(filepath.Join(filepath.Dir(file), "..", "..", "..", "..", "plugins"))
		if info, err := os.Stat(cand); err == nil && info.IsDir() {
			return cand
		}
	}
	return ""
}
