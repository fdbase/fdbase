package extensions

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestCatalogLoader_RegistryIndex_TTLCache_And_OfflineDisable(t *testing.T) {
	origPolicy := catalogNetsecPolicy
	origTTL := catalogCacheTTL
	origNow := catalogNowFn
	defer func() {
		catalogCacheMu.Lock()
		catalogNetsecPolicy = origPolicy
		catalogCacheTTL = origTTL
		catalogNowFn = origNow
		catalogCacheMu.Unlock()
		ResetCatalogCacheForTest()
	}()

	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"channels": [
				{
					"slug": "channel-feishu",
					"id": "fdbase.channel-feishu",
					"name": "Feishu",
					"name_zh": "飞书",
					"version": "1.2.0",
					"provider": "feishu",
					"card_tier": "native",
					"badge": "Native Card"
				}
			],
			"packs": [
				{
					"slug": "trade-quote-starter",
					"name": "Trade Quote Starter",
					"version": "1.0.0",
					"highlights": ["ontology", "tables"]
				}
			]
		}`))
	}))
	defer srv.Close()

	now := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	catalogCacheMu.Lock()
	catalogNetsecPolicy = netsec.Policy{AllowLoopback: true, DisableProxy: true}
	catalogCacheTTL = 5 * time.Minute
	catalogNowFn = func() time.Time { return now }
	catalogCacheMu.Unlock()
	ResetCatalogCacheForTest()

	emptyPlugins := t.TempDir()
	t.Setenv("FDBASE_PLUGINS_DIR", emptyPlugins)
	t.Setenv("FDBASE_REGISTRY_INDEX_URL", srv.URL)
	t.Setenv("FDBASE_REGISTRY_OFFLINE", "")

	// 1. First load fetches from registry.
	ch := loadOfficialChannelCatalog()
	if len(ch) != 1 || ch[0].Manifest.Slug != "channel-feishu" || ch[0].Provider != "feishu" {
		t.Fatalf("unexpected channels from registry: %+v", ch)
	}
	pk := loadOfficialPackCatalog()
	if len(pk) != 1 || pk[0].Manifest.Slug != "trade-quote-starter" {
		t.Fatalf("unexpected packs from registry: %+v", pk)
	}
	if got := hits.Load(); got != 1 {
		t.Fatalf("expected 1 HTTP fetch (cached for second call), got %d", got)
	}

	// 2. Advancing clock beyond TTL triggers refresh.
	now = now.Add(6 * time.Minute)
	_ = loadOfficialChannelCatalog()
	if got := hits.Load(); got != 2 {
		t.Fatalf("expected TTL expiry to trigger 2nd fetch, got %d", got)
	}

	// 3. Offline mode skips HTTP fetch even when URL is set.
	t.Setenv("FDBASE_REGISTRY_OFFLINE", "1")
	chOffline := loadOfficialChannelCatalog()
	if len(chOffline) != 0 {
		t.Fatalf("expected 0 remote channels in offline mode, got %d", len(chOffline))
	}
	if got := hits.Load(); got != 2 {
		t.Fatalf("expected offline mode to skip HTTP fetch, got %d total hits", got)
	}
}

func TestCatalogRoute_SurfacesLiveDBAndWireChannelsWithoutLocalPluginsDir(t *testing.T) {
	ResetCatalogCacheForTest()
	defer ResetCatalogCacheForTest()

	// Simulate post-split deployment with ZERO local plugins/channel-* manifests.
	t.Setenv("FDBASE_PLUGINS_DIR", t.TempDir())
	t.Setenv("FDBASE_REGISTRY_INDEX_URL", "")

	wireHub := extwire.NewHub(extwire.HubOptions{})
	h := &Handler{
		WireHub: wireHub,
		ListChannels: func(_ context.Context, _ string) ([]ChannelCatalogEntry, error) {
			return []ChannelCatalogEntry{
				{
					Slug:         "feishu-corp",
					Enabled:      true,
					Connected:    true,
					ManifestJSON: []byte(`{"provider":"feishu","plugin_id":"fdbase.channel-feishu","name":"Feishu Corp","card_tier":"native"}`),
				},
			}, nil
		},
	}

	r := chi.NewRouter()
	api := humachi.New(r, huma.DefaultConfig("test", "1.0.0"))
	h.RegisterHuma(api)

	req := httptest.NewRequest(http.MethodGet, "/api/v1/extensions/catalog", nil)
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/extensions/catalog status=%d body=%s", rec.Code, rec.Body.String())
	}

	var resp struct {
		Channels []ExtensionCatalogItem  `json:"channels"`
		Summary  ExtensionCatalogSummary `json:"summary"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode catalog response: %v", err)
	}
	if len(resp.Channels) != 1 {
		t.Fatalf("expected 1 dynamically synthesized channel in catalog, got %d: %+v", len(resp.Channels), resp.Channels)
	}
	got := resp.Channels[0]
	if got.Slug != "channel-feishu" || got.Provider != "feishu" || !got.Installed || !got.Connected || got.ConfiguredCount != 1 {
		t.Fatalf("unexpected channel catalog item: %+v", got)
	}
	if resp.Summary.ChannelsCount != 1 || resp.Summary.ChannelsConfigured != 1 || resp.Summary.ChannelsConnected != 1 {
		t.Fatalf("unexpected channel summary: %+v", resp.Summary)
	}
	_ = extsdk.TierSidecar
}
