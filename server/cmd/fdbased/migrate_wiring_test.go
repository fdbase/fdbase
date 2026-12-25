package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/internal/bootstrap"
	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/core/brand"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
)

func TestKnownBuiltinModuleMigrations_AllRetainedModulesRegistered(t *testing.T) {
	mods := bootstrap.KnownBuiltinModuleMigrations()
	expected := []string{
		"kb",
		"tables",
		"channels",
		"rag-pgvector",
		"collab",
		"connectors",
		"dev-studio",
		"git-kb",
		"kb-connectors",
		"ontology",
		"workflows",
	}
	if len(mods) != len(expected) {
		t.Fatalf("expected %d built-in modules, got %d (%+v)", len(expected), len(mods), mods)
	}
	for _, slug := range expected {
		files, ok := mods[slug]
		if !ok {
			t.Fatalf("missing module %q in knownBuiltinModuleMigrations", slug)
		}
		if len(files) == 0 {
			t.Fatalf("expected embedded migrations for module %q, got none", slug)
		}
	}
	for _, excised := range []string{"agent-rooms", "cloud-assets", "conversations", "meetings", "mod-calendar", "projects"} {
		if _, ok := mods[excised]; ok {
			t.Fatalf("Stage 3A/3B excised module %q must not be registered in knownBuiltinModuleMigrations", excised)
		}
	}
}

func TestAdminCLI_HelpListsSchemaStatusAndPreflight(t *testing.T) {
	var out, errBuf bytes.Buffer
	code := runAdminCLI(context.Background(), []string{"help"}, nil, &out, &errBuf)
	if code != 0 {
		t.Fatalf("expected exit 0 for help, got %d (stderr=%s)", code, errBuf.String())
	}
	if !strings.Contains(out.String(), "schema-status") || !strings.Contains(out.String(), "preflight") {
		t.Fatalf("expected schema-status and preflight in admin usage, got:\n%s", out.String())
	}
}

func TestMigrateCLI_RequiresDatabaseURL(t *testing.T) {
	cfg := config.Config{}
	var out, errBuf bytes.Buffer
	if code := bootstrap.RunMigrateCheckCLI(context.Background(), cfg, &out, &errBuf); code == 0 {
		t.Fatalf("expected non-zero exit when DB URL missing for --migrate-check")
	}
	errBuf.Reset()
	if code := bootstrap.RunMigrateOnlyCLI(context.Background(), cfg, &out, &errBuf); code == 0 {
		t.Fatalf("expected non-zero exit when DB URL missing for --migrate-only")
	}
}

func TestBuildControlPlaneRouter_WiresUpdateServiceAndMetrics(t *testing.T) {
	dataDir := t.TempDir()
	cfg := config.Config{
		DataDir:            dataDir,
		DeployMode:         config.DeployModeDocker,
		OfflineMode:        true,
		UpdateCheckEnabled: true,
		UpdateChannel:      "stable",
		ExternalDBBackup:   true,
	}
	updateSvc, err := coreops.NewUpdateService(coreops.UpdateServiceConfig{
		DataDir:            dataDir,
		CurrentVersion:     "0.3.0",
		DeployMode:         cfg.DeployMode,
		OfflineMode:        cfg.OfflineMode,
		UpdateCheckEnabled: cfg.EffectiveUpdateCheckEnabled(),
		Channel:            cfg.UpdateChannel,
		ExternalDBBackup:   cfg.ExternalDBBackup,
	})
	if err != nil {
		t.Fatalf("NewUpdateService: %v", err)
	}
	defer updateSvc.Stop()

	metrics := coreops.NewMetricsCollector(coreops.MetricsConfig{
		DataDir:       dataDir,
		UpdateMetrics: updateSvc,
	})
	router, _ := bootstrap.BuildControlPlaneRouter(bootstrap.ControlPlaneRuntime{
		Cfg:       cfg,
		BrandMgr:  brand.NewManager(dataDir),
		Metrics:   metrics,
		UpdateSvc: updateSvc,
	})

	// 1. /api/v1/system/update returns live status + Boot-Id header.
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/system/update", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/system/update status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec.Header().Get("X-FDBase-Boot-Id") != config.CurrentBootID() {
		t.Fatalf("missing or mismatched X-FDBase-Boot-Id header: %q", rec.Header().Get("X-FDBase-Boot-Id"))
	}
	var st map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &st); err != nil {
		t.Fatal(err)
	}
	if st["deploy_mode"] != "docker" || st["offline_mode"] != true || st["external_db_backup"] != true {
		t.Fatalf("unexpected update status payload: %+v", st)
	}

	// 2. /metrics exposes fdbase_build_info with deploy_mode="docker".
	mRec := httptest.NewRecorder()
	router.ServeHTTP(mRec, httptest.NewRequest(http.MethodGet, "/metrics", nil))
	if mRec.Code != http.StatusOK {
		t.Fatalf("GET /metrics status=%d", mRec.Code)
	}
	if !strings.Contains(mRec.Body.String(), `fdbase_build_info{`) || !strings.Contains(mRec.Body.String(), `deploy_mode="docker"`) {
		t.Fatalf("expected fdbase_build_info with deploy_mode=docker in /metrics, got:\n%s", mRec.Body.String())
	}
}
