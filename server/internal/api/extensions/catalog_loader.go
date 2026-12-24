package extensions

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/fdbase/fdbase/server/internal/ext/imcard"
	extmanifest "github.com/fdbase/fdbase/server/internal/ext/manifest"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	defaultCatalogCacheTTL   = 5 * time.Minute
	defaultRegistryTimeout   = 5 * time.Second
	maxRegistryIndexBodySize = 4 << 20 // 4 MiB hard ceiling
)

// ExtensionCatalogSidecarItem describes a non-channel Tier C sidecar plugin discovered from plugins/ or registry.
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
	catalogCacheMu      sync.RWMutex
	catalogCache        *discoveredPluginCatalog
	catalogCacheAt      time.Time
	catalogCacheEnvKey  string
	catalogCacheTTL     = defaultCatalogCacheTTL
	catalogNetsecPolicy = netsec.Policy{DisableProxy: true}
	catalogNowFn        = time.Now
)

// ResetCatalogCacheForTest clears the in-memory extension catalog cache (intended for tests).
func ResetCatalogCacheForTest() {
	catalogCacheMu.Lock()
	catalogCache = nil
	catalogCacheAt = time.Time{}
	catalogCacheEnvKey = ""
	catalogCacheMu.Unlock()
}

func currentCatalogEnvKey() string {
	return strings.TrimSpace(os.Getenv("FDBASE_PLUGINS_DIR")) + "|" +
		strings.TrimSpace(os.Getenv("FDBASE_REGISTRY_INDEX_URL")) + "|" +
		strings.TrimSpace(os.Getenv("FDBASE_REGISTRY_OFFLINE"))
}

func isRegistryOffline() bool {
	v := strings.ToLower(strings.TrimSpace(os.Getenv("FDBASE_REGISTRY_OFFLINE")))
	return v == "1" || v == "true" || v == "yes"
}

func loadDiscoveredPluginCatalog() discoveredPluginCatalog {
	envKey := currentCatalogEnvKey()
	now := catalogNowFn()

	catalogCacheMu.RLock()
	cached := catalogCache
	cachedAt := catalogCacheAt
	cachedKey := catalogCacheEnvKey
	ttl := catalogCacheTTL
	policy := catalogNetsecPolicy
	catalogCacheMu.RUnlock()

	if cached != nil && cachedKey == envKey && now.Sub(cachedAt) < ttl {
		return *cached
	}

	loaded := scanPluginsCatalog(imcard.DiscoverPluginsDir())
	if regURL := strings.TrimSpace(os.Getenv("FDBASE_REGISTRY_INDEX_URL")); regURL != "" && !isRegistryOffline() {
		if remote, err := fetchRegistryCatalog(regURL, policy); err == nil {
			loaded = mergeDiscoveredCatalogs(loaded, remote)
		}
	}

	catalogCacheMu.Lock()
	catalogCache = &loaded
	catalogCacheAt = now
	catalogCacheEnvKey = envKey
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

type registryIndexPayload struct {
	Items      []registryIndexEntry `json:"items"`
	Extensions []registryIndexEntry `json:"extensions"`
	Channels   []registryIndexEntry `json:"channels"`
	Packs      []registryIndexEntry `json:"packs"`
	Sidecars   []registryIndexEntry `json:"sidecars"`
}

type registryIndexEntry struct {
	Slug         string            `json:"slug"`
	ID           string            `json:"id"`
	Name         map[string]string `json:"name_i18n"`
	NameFlat     string            `json:"name"`
	NameZH       string            `json:"name_zh"`
	Description  map[string]string `json:"description_i18n"`
	DescFlat     string            `json:"description"`
	DescZH       string            `json:"description_zh"`
	Version      string            `json:"version"`
	Category     string            `json:"category"` // channel | pack | sidecar | template
	Species      string            `json:"species"`
	Tier         string            `json:"tier"`
	Transport    string            `json:"transport"`
	Provider     string            `json:"provider"`
	CardTier     string            `json:"card_tier"`
	Badge        string            `json:"badge"`
	Highlights   []string          `json:"highlights"`
	SecretFields []string          `json:"secret_fields"`
	ManifestRaw  json.RawMessage   `json:"manifest"`
}

func fetchRegistryCatalog(rawURL string, policy netsec.Policy) (discoveredPluginCatalog, error) {
	u, err := policy.ValidateURL(rawURL)
	if err != nil {
		return discoveredPluginCatalog{}, err
	}
	client := netsec.NewSafeHTTPClient(policy, defaultRegistryTimeout)
	ctx, cancel := context.WithTimeout(context.Background(), defaultRegistryTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return discoveredPluginCatalog{}, err
	}
	req.Header.Set("Accept", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return discoveredPluginCatalog{}, err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return discoveredPluginCatalog{}, http.ErrNotSupported
	}
	body, err := netsec.ReadBodyCapped(resp.Body, maxRegistryIndexBodySize)
	if err != nil {
		return discoveredPluginCatalog{}, err
	}
	return parseRegistryIndexBytes(body)
}

func parseRegistryIndexBytes(raw []byte) (discoveredPluginCatalog, error) {
	var payload registryIndexPayload
	if err := json.Unmarshal(raw, &payload); err != nil {
		return discoveredPluginCatalog{}, err
	}
	var cat discoveredPluginCatalog
	appendEntries := func(entries []registryIndexEntry, forcedCategory string) {
		for _, e := range entries {
			m := registryEntryToManifest(e, forcedCategory)
			if m == nil || strings.TrimSpace(m.Slug) == "" {
				continue
			}
			secretPaths := append([]string(nil), e.SecretFields...)
			if len(secretPaths) == 0 && len(m.ConfigSchema) > 0 {
				for _, sf := range extmanifest.ExtractSecretFields(m.ConfigSchema) {
					secretPaths = append(secretPaths, sf.Path)
				}
			}
			category := strings.ToLower(strings.TrimSpace(forcedCategory))
			if category == "" {
				category = strings.ToLower(strings.TrimSpace(e.Category))
			}
			if category == "" {
				category = strings.ToLower(strings.TrimSpace(e.Species))
			}
			switch {
			case category == "channel" || len(m.Contributes.Channels) > 0:
				provider := strings.TrimSpace(e.Provider)
				cardTier := strings.TrimSpace(e.CardTier)
				badge := strings.TrimSpace(e.Badge)
				if len(m.Contributes.Channels) > 0 {
					ch := m.Contributes.Channels[0]
					if provider == "" {
						provider = ch.Driver
					}
					if cardTier == "" || badge == "" {
						ct, bd := deriveChannelCardTierAndBadge(ch)
						if cardTier == "" {
							cardTier = ct
						}
						if badge == "" {
							badge = bd
						}
					}
				}
				if provider == "" {
					provider = strings.TrimPrefix(m.Slug, "channel-")
				}
				if cardTier == "" {
					cardTier = "degraded"
				}
				if badge == "" {
					badge = "External Plugin"
				}
				cat.channels = append(cat.channels, ExtensionCatalogChannelItem{
					Manifest:     m,
					Provider:     provider,
					CardTier:     cardTier,
					Badge:        badge,
					SecretFields: secretPaths,
				})
			case category == "pack" || category == "template" || category == "fitout" || m.Runtime.Tier == extsdk.TierDeclarative:
				highlights := append([]string(nil), e.Highlights...)
				if len(highlights) == 0 {
					highlights = extractPackHighlights(m)
				}
				cat.packs = append(cat.packs, ExtensionCatalogPackItem{
					Manifest:       m,
					InstallKitSlug: m.Slug,
					Category:       "starter_pack",
					Highlights:     highlights,
				})
			default:
				cat.sidecars = append(cat.sidecars, ExtensionCatalogSidecarItem{
					Manifest:     m,
					SecretFields: secretPaths,
				})
			}
		}
	}

	appendEntries(payload.Items, "")
	appendEntries(payload.Extensions, "")
	appendEntries(payload.Channels, "channel")
	appendEntries(payload.Packs, "pack")
	appendEntries(payload.Sidecars, "sidecar")
	return cat, nil
}

func registryEntryToManifest(e registryIndexEntry, forcedCategory string) *extsdk.Manifest {
	if len(e.ManifestRaw) > 0 && string(e.ManifestRaw) != "null" {
		if m, err := parseAnyManifestV1Projection(e.ManifestRaw); err == nil && m != nil {
			return m
		}
	}
	slug := strings.TrimSpace(e.Slug)
	if slug == "" {
		return nil
	}
	nameMap := make(map[string]string, 2)
	for k, v := range e.Name {
		if strings.TrimSpace(v) != "" {
			nameMap[k] = v
		}
	}
	if nameMap["en"] == "" && strings.TrimSpace(e.NameFlat) != "" {
		nameMap["en"] = strings.TrimSpace(e.NameFlat)
	}
	if nameMap["zh-CN"] == "" && strings.TrimSpace(e.NameZH) != "" {
		nameMap["zh-CN"] = strings.TrimSpace(e.NameZH)
	}
	if nameMap["en"] == "" {
		nameMap["en"] = slug
	}
	descMap := make(map[string]string, 2)
	for k, v := range e.Description {
		if strings.TrimSpace(v) != "" {
			descMap[k] = v
		}
	}
	if descMap["en"] == "" && strings.TrimSpace(e.DescFlat) != "" {
		descMap["en"] = strings.TrimSpace(e.DescFlat)
	}
	if descMap["zh-CN"] == "" && strings.TrimSpace(e.DescZH) != "" {
		descMap["zh-CN"] = strings.TrimSpace(e.DescZH)
	}
	tier := extsdk.RuntimeTier(strings.TrimSpace(e.Tier))
	if tier == "" {
		cat := strings.ToLower(strings.TrimSpace(forcedCategory))
		if cat == "" {
			cat = strings.ToLower(strings.TrimSpace(e.Category))
		}
		if cat == "pack" || cat == "template" || cat == "fitout" {
			tier = extsdk.TierDeclarative
		} else {
			tier = extsdk.TierSidecar
		}
	}
	id := strings.TrimSpace(e.ID)
	if id == "" {
		id = "fdbase." + slug
	}
	return &extsdk.Manifest{
		ID:          id,
		Slug:        slug,
		Name:        nameMap,
		Description: descMap,
		Version:     strings.TrimSpace(e.Version),
		Runtime: extsdk.RuntimeSpec{
			Tier:      tier,
			Transport: extsdk.TransportType(strings.TrimSpace(e.Transport)),
		},
	}
}

func mergeDiscoveredCatalogs(base, extra discoveredPluginCatalog) discoveredPluginCatalog {
	out := discoveredPluginCatalog{
		channels: append([]ExtensionCatalogChannelItem(nil), base.channels...),
		packs:    append([]ExtensionCatalogPackItem(nil), base.packs...),
		sidecars: append([]ExtensionCatalogSidecarItem(nil), base.sidecars...),
	}
	seenCh := make(map[string]bool, len(out.channels))
	for _, c := range out.channels {
		if c.Manifest != nil {
			seenCh[c.Manifest.Slug] = true
		}
	}
	for _, c := range extra.channels {
		if c.Manifest != nil && !seenCh[c.Manifest.Slug] {
			seenCh[c.Manifest.Slug] = true
			out.channels = append(out.channels, c)
		}
	}

	seenPk := make(map[string]bool, len(out.packs))
	for _, p := range out.packs {
		if p.Manifest != nil {
			seenPk[p.Manifest.Slug] = true
		}
	}
	for _, p := range extra.packs {
		if p.Manifest != nil && !seenPk[p.Manifest.Slug] {
			seenPk[p.Manifest.Slug] = true
			out.packs = append(out.packs, p)
		}
	}

	seenSc := make(map[string]bool, len(out.sidecars))
	for _, s := range out.sidecars {
		if s.Manifest != nil {
			seenSc[s.Manifest.Slug] = true
		}
	}
	for _, s := range extra.sidecars {
		if s.Manifest != nil && !seenSc[s.Manifest.Slug] {
			seenSc[s.Manifest.Slug] = true
			out.sidecars = append(out.sidecars, s)
		}
	}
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
