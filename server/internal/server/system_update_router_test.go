package server

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/config"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	"github.com/realchendahuang/fdbase/server/internal/platform/updater"
)

type staticFetcher struct {
	manifestBytes []byte
	sigBytes      []byte
}

func (f staticFetcher) Fetch(_ context.Context, _ string) (*updater.FetchResult, error) {
	return &updater.FetchResult{
		ManifestBytes: f.manifestBytes,
		SigBytes:      f.sigBytes,
		ETag:          `"v1"`,
		SourceURL:     "https://test.local/manifest.json",
		FetchedAt:     time.Now().UTC(),
	}, nil
}

func signTestManifestForRouter(t *testing.T, m updater.Manifest) ([]byte, []byte, []updater.RootKey) {
	t.Helper()
	rootPub, rootPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	relPub, relPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	cert := updater.ReleaseKeyCert{
		KeyID:     "rel-2026-test",
		PublicKey: hex.EncodeToString(relPub),
		NotBefore: now.Add(-time.Hour),
		NotAfter:  now.Add(24 * time.Hour),
		RootKeyID: "root-test",
	}
	cert, err = updater.SignKeyCert("root-test", rootPriv, cert)
	if err != nil {
		t.Fatal(err)
	}
	mBytes, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	sigBytes, err := updater.SignManifest(mBytes, relPriv, cert, now)
	if err != nil {
		t.Fatal(err)
	}
	return mBytes, sigBytes, []updater.RootKey{{ID: "root-test", PublicKey: rootPub}}
}

func TestRouter_BootIDHeaderAndEnrichedSystemInfoAndCapabilities(t *testing.T) {
	dataDir := t.TempDir()
	desktopDir := filepath.Join(dataDir, "cache", "updates", "desktop")
	if err := os.MkdirAll(desktopDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(desktopDir, "latest-mac.yml"), []byte("version: 0.4.0\n"), 0o640); err != nil {
		t.Fatal(err)
	}

	now := time.Now().UTC()
	mBytes, sigBytes, rootKeys := signTestManifestForRouter(t, updater.Manifest{
		SchemaVersion: updater.ManifestSchemaVersionV1,
		Seq:           5,
		PublishedAt:   now,
		ExpiresAt:     now.Add(24 * time.Hour),
		Channels: map[string]updater.ChannelInfo{
			"stable": {Latest: "0.4.0"},
		},
		Releases: map[string]updater.ReleaseInfo{
			strings.TrimPrefix(config.Version, "v"): {
				Version:           strings.TrimPrefix(config.Version, "v"),
				MinDesktopVersion: "0.3.5",
				HardBlockBelow:    "0.2.9",
			},
			"0.4.0": {
				Version:           "0.4.0",
				MinDesktopVersion: "0.4.0",
				HardBlockBelow:    "0.3.0",
			},
		},
	})

	updateSvc, err := coreops.NewUpdateService(coreops.UpdateServiceConfig{
		DataDir:            dataDir,
		CurrentVersion:     config.Version,
		DeployMode:         config.DeployModeSystemd,
		OfflineMode:        false,
		UpdateCheckEnabled: true,
		Channel:            "stable",
		ExternalDBBackup:   true,
		Fetcher:            staticFetcher{manifestBytes: mBytes, sigBytes: sigBytes},
		RootKeys:           rootKeys,
	})
	if err != nil {
		t.Fatalf("NewUpdateService: %v", err)
	}
	if _, err := updateSvc.CheckNow(context.Background()); err != nil {
		t.Fatalf("CheckNow: %v", err)
	}

	router, _ := NewRouter(ShellConfig{
		Config: config.Config{
			DataDir:            dataDir,
			PublicURL:          "https://fdbase.corp.local",
			DeployMode:         config.DeployModeSystemd,
			OfflineMode:        false,
			UpdateCheckEnabled: true,
			UpdateChannel:      "stable",
			ExternalDBBackup:   true,
		},
		Updates: updateSvc,
	})

	// 1. X-FDBase-Boot-Id injected on /api/v1/healthz, /api/v1/readyz, /api/v1/capabilities, /api/v1/system/info.
	for _, p := range []string{"/api/v1/healthz", "/api/v1/readyz", "/api/v1/capabilities", "/api/v1/system/info"} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, p, nil)
		req.Host = "fdbase.corp.local"
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s status=%d body=%s", p, rec.Code, rec.Body.String())
		}
		if got := rec.Header().Get("X-FDBase-Boot-Id"); got != config.CurrentBootID() {
			t.Fatalf("GET %s expected X-FDBase-Boot-Id=%q, got %q", p, config.CurrentBootID(), got)
		}
		if p == "/api/v1/readyz" {
			var rBody map[string]any
			if err := json.Unmarshal(rec.Body.Bytes(), &rBody); err != nil {
				t.Fatalf("decode /api/v1/readyz: %v", err)
			}
			if rBody["version"] != config.Version || rBody["boot_id"] != config.CurrentBootID() {
				t.Fatalf("expected /api/v1/readyz version=%q boot_id=%q, got %+v", config.Version, config.CurrentBootID(), rBody)
			}
		}
	}

	// 2. /api/v1/system/info carries all enriched build/update metadata fields.
	infoRec := httptest.NewRecorder()
	router.ServeHTTP(infoRec, httptest.NewRequest(http.MethodGet, "/api/v1/system/info", nil))
	var info map[string]any
	if err := json.Unmarshal(infoRec.Body.Bytes(), &info); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{
		"commit", "build_time", "image_variant", "deploy_mode", "offline_mode",
		"boot_id", "update_check_enabled", "update_channel", "external_db_backup",
	} {
		if _, ok := info[key]; !ok {
			t.Fatalf("expected /api/v1/system/info to include %q, got %+v", key, info)
		}
	}
	if info["deploy_mode"] != "systemd" || info["boot_id"] != config.CurrentBootID() ||
		info["update_check_enabled"] != true || info["update_channel"] != "stable" ||
		info["external_db_backup"] != true {
		t.Fatalf("unexpected enriched /api/v1/system/info values: %+v", info)
	}

	// 3. /api/v1/capabilities reflects dynamic DesktopCompat, cached desktop_update_feed_url, and system_updates feature.
	capRec := httptest.NewRecorder()
	capReq := httptest.NewRequest(http.MethodGet, "/api/v1/capabilities", nil)
	capReq.Host = "fdbase.corp.local"
	router.ServeHTTP(capRec, capReq)
	var capBody struct {
		MinDesktopVersion    string   `json:"min_desktop_version"`
		HardBlockBelow       string   `json:"hard_block_below"`
		DesktopUpdateFeedURL string   `json:"desktop_update_feed_url"`
		Features             []string `json:"features"`
	}
	if err := json.Unmarshal(capRec.Body.Bytes(), &capBody); err != nil {
		t.Fatal(err)
	}
	if capBody.MinDesktopVersion != "0.3.5" || capBody.HardBlockBelow != "0.2.9" {
		t.Fatalf("expected dynamic compat 0.3.5 / 0.2.9, got %+v", capBody)
	}
	if capBody.DesktopUpdateFeedURL != "https://fdbase.corp.local/api/v1/desktop/releases" {
		t.Fatalf("unexpected desktop_update_feed_url: %q", capBody.DesktopUpdateFeedURL)
	}
	hasFeature := false
	for _, f := range capBody.Features {
		if f == "system_updates" {
			hasFeature = true
			break
		}
	}
	if !hasFeature {
		t.Fatalf("expected system_updates in capabilities.features, got %+v", capBody.Features)
	}
}

func TestRouter_DesktopReleasesProxySecurityAndServing(t *testing.T) {
	dataDir := t.TempDir()
	desktopDir := filepath.Join(dataDir, "cache", "updates", "desktop")
	if err := os.MkdirAll(desktopDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(desktopDir, "latest-mac.yml"), []byte("version: 0.4.0\nsha512: abc\n"), 0o640); err != nil {
		t.Fatal(err)
	}
	secretFile := filepath.Join(dataDir, "secret.txt")
	if err := os.WriteFile(secretFile, []byte("top-secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(secretFile, filepath.Join(desktopDir, "symlink.yml")); err != nil {
		t.Fatal(err)
	}

	router, _ := NewRouter(ShellConfig{
		Config: config.Config{DataDir: dataDir},
	})

	// 1. Serves cached regular file with Boot-Id and nosniff header.
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/desktop/releases/latest-mac.yml", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "version: 0.4.0") {
		t.Fatalf("expected 200 serving latest-mac.yml, got %d body=%q", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("X-Content-Type-Options") != "nosniff" {
		t.Fatalf("expected X-Content-Type-Options: nosniff")
	}
	if rec.Header().Get("X-FDBase-Boot-Id") != config.CurrentBootID() {
		t.Fatalf("expected X-FDBase-Boot-Id on desktop release proxy")
	}

	// 2. Missing file returns 404 JSON.
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/desktop/releases/nonexistent.dmg", nil))
	if rec.Code != http.StatusNotFound || !strings.Contains(rec.Header().Get("Content-Type"), "application/json") {
		t.Fatalf("expected 404 JSON for missing artifact, got %d ct=%q body=%q", rec.Code, rec.Header().Get("Content-Type"), rec.Body.String())
	}

	// 3. Symlink rejected (never follows symlink outside desktop cache).
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/desktop/releases/symlink.yml", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for symlink escape attempt, got %d body=%q", rec.Code, rec.Body.String())
	}

	// 4. Encoded path traversal & hidden dotfiles rejected.
	for _, bad := range []string{
		"/api/v1/desktop/releases/%2e%2e%2fsecret.txt",
		"/api/v1/desktop/releases/.hidden",
		"/api/v1/desktop/releases/..secret",
	} {
		rec = httptest.NewRecorder()
		router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, bad, nil))
		if rec.Code != http.StatusBadRequest && rec.Code != http.StatusNotFound {
			t.Fatalf("expected 400/404 for %s, got %d body=%q", bad, rec.Code, rec.Body.String())
		}
		if strings.Contains(rec.Body.String(), "top-secret") {
			t.Fatalf("path traversal leaked secret on %s", bad)
		}
	}
}
