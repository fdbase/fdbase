package devstudio

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/fdbase/fdbase/server/internal/ext/manifest"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestAppsLifecycleDeleteReleasesAndServiceHelpers(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()

	svc, err := NewService(ServiceConfig{
		Pool:       fx.pool,
		DirectPool: fx.pool,
		Vault:      fx.vault,
		EventBus:   fx.bus,
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}

	// Nil & non-nil accessors
	var nilSvc *Service
	if nilSvc.Vault() != nil {
		t.Fatal("nil Service accessors must return zero values")
	}
	if svc.Vault() != fx.vault {
		t.Fatal("Service accessors mismatch")
	}

	// Register app, publish 2 releases, verify ListAppReleases newest-first order
	app, err := svc.RegisterApp(ctx, RegisterAppInput{
		OrgID:   fx.orgID,
		SpaceID: fx.spaceID,
		Slug:    "sales-micro",
		Name:    "Sales Micro",
		Kind:    AppKindStaticMicroapp,
	})
	if err != nil {
		t.Fatalf("RegisterApp: %v", err)
	}
	if _, err := svc.PublishRelease(ctx, app.ID, "v1.0.0", map[string]any{"entry": "v1"}); err != nil {
		t.Fatalf("PublishRelease v1: %v", err)
	}
	if _, err := svc.PublishRelease(ctx, app.ID, "v2.0.0", map[string]any{"entry": "v2"}); err != nil {
		t.Fatalf("PublishRelease v2: %v", err)
	}

	activeVer, releases, err := svc.ListAppReleases(ctx, fx.orgID, app.ID)
	if err != nil {
		t.Fatalf("ListAppReleases: %v", err)
	}
	if activeVer != "v2.0.0" || len(releases) != 2 || releases[0].Version != "v2.0.0" || releases[1].Version != "v1.0.0" {
		t.Fatalf("unexpected ListAppReleases: active=%q releases=%+v", activeVer, releases)
	}

	// ListApps filters: SpaceID, Kind, EnabledOnly
	filtered, err := svc.ListApps(ctx, ListAppsFilter{
		OrgID:       fx.orgID,
		SpaceID:     fx.spaceID,
		Kind:        AppKindStaticMicroapp,
		EnabledOnly: true,
		Limit:       999,
	})
	if err != nil || len(filtered) != 1 || filtered[0].ID != app.ID {
		t.Fatalf("ListApps filtered mismatch: %+v err=%v", filtered, err)
	}

	// DeleteApp removes DB record
	if err := svc.DeleteApp(ctx, fx.orgID, app.ID); err != nil {
		t.Fatalf("DeleteApp: %v", err)
	}
	if _, err := svc.GetApp(ctx, fx.orgID, app.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("GetApp after DeleteApp expected ErrNotFound, got %v", err)
	}
	if err := svc.DeleteApp(ctx, fx.orgID, app.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("second DeleteApp expected ErrNotFound, got %v", err)
	}
}

func TestToneBlocks_ModuleAndTypesUnitEdges(t *testing.T) {
	// Tone blocks ParseAndValidateToneBlocksIR & validatePropsFieldKeys
	if _, err := ParseAndValidateToneBlocksIR(nil); !errors.Is(err, ErrInvalidToneBlocks) {
		t.Fatalf("empty IR expected ErrInvalidToneBlocks, got %v", err)
	}
	if _, err := ParseAndValidateToneBlocksIR([]byte(`{not-json`)); !errors.Is(err, ErrInvalidToneBlocks) {
		t.Fatalf("malformed JSON expected ErrInvalidToneBlocks, got %v", err)
	}
	keys, err := validatePropsFieldKeys("blk1", map[string]any{
		"field_key":  "fld_amount",
		"field_keys": []any{"fld_a", "fld_b"},
		"nested":     []any{map[string]any{"x_field_key": "fld_date"}},
	})
	if err != nil || len(keys) != 4 {
		t.Fatalf("validatePropsFieldKeys valid failed: keys=%v err=%v", keys, err)
	}
	if _, err := validatePropsFieldKeys("blk1", map[string]any{"field_key": "bad_key"}); !errors.Is(err, ErrInvalidToneBlocks) {
		t.Fatalf("bad props field_key expected ErrInvalidToneBlocks, got %v", err)
	}
	if _, err := validatePropsFieldKeys("blk1", map[string]any{"field_keys": "not-an-array"}); !errors.Is(err, ErrInvalidToneBlocks) {
		t.Fatalf("non-array field_keys expected ErrInvalidToneBlocks, got %v", err)
	}
	if _, err := validatePropsFieldKeys("blk1", map[string]any{"field_keys": []any{"fld_ok", "bad"}}); !errors.Is(err, ErrInvalidToneBlocks) {
		t.Fatalf("bad item in field_keys expected ErrInvalidToneBlocks, got %v", err)
	}

	// Module & Migrate helpers
	migs := EmbeddedMigrations()
	if len(migs) < 3 {
		t.Fatalf("expected >= 3 embedded devstudio migrations, got %v", migs)
	}
	var nilMod *Module
	if nilMod.Service() != nil {
		t.Fatal("nil Module.Service() must be nil")
	}
	if err := nilMod.Init(context.Background(), nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("nil Module.Init expected ErrInvalidInput, got %v", err)
	}
	if err := nilMod.Start(context.Background()); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("nil Module.Start expected ErrInvalidInput, got %v", err)
	}
	if err := nilMod.Stop(context.Background()); err != nil {
		t.Fatalf("nil Module.Stop expected nil, got %v", err)
	}
	if h := nilMod.Health(context.Background()); h.Healthy || h.State != "unhealthy" {
		t.Fatalf("nil Module.Health unexpected: %+v", h)
	}

	mod, err := NewModule(ServiceConfig{})
	if err != nil {
		t.Fatalf("NewModule: %v", err)
	}
	mod.SetMigrationPool(nil)
	if mod.Service() == nil {
		t.Fatal("Module.Service() should not be nil")
	}
	if err := mod.Init(context.Background(), map[string]any{"skip_migrate": true}); err != nil {
		t.Fatalf("Module.Init(skip_migrate): %v", err)
	}
	if err := mod.OnEvent(context.Background(), &extsdk.DomainEvent{Type: extsdk.EventApprovalDecided}); err != nil {
		t.Fatalf("Module.OnEvent: %v", err)
	}

	// types.go validators & errors + apps_service.go clampLimit / mapPGError
	msErrEmpty := &MaliciousSkillError{}
	if !strings.Contains(msErrEmpty.Error(), "security scan") {
		t.Fatalf("unexpected empty MaliciousSkillError: %q", msErrEmpty.Error())
	}
	msErrWithFindings := &MaliciousSkillError{
		Report: manifest.ScanReport{
			Findings: []extsdk.SkillSecurityFinding{{RuleID: "R1", Severity: "high", Description: "shell pipe"}},
		},
	}
	if !strings.Contains(msErrWithFindings.Error(), "R1") {
		t.Fatalf("unexpected findings MaliciousSkillError: %q", msErrWithFindings.Error())
	}
	if !IsValidAppKind(AppKindViewApp) || IsValidAppKind("invalid") {
		t.Fatal("IsValidAppKind mismatch")
	}
	if !IsValidIsolationMode(IsolationModeNone) || IsValidIsolationMode("invalid") {
		t.Fatal("IsValidIsolationMode mismatch")
	}
	if !IsValidDevWorkKind(DevWorkKindViewApp) || IsValidDevWorkKind("invalid") {
		t.Fatal("IsValidDevWorkKind mismatch")
	}
	if !IsValidDevWorkStatus(DevWorkStatusDraft) || IsValidDevWorkStatus("invalid") {
		t.Fatal("IsValidDevWorkStatus mismatch")
	}
	if err := validateResourceSlug("1invalid"); err == nil {
		t.Fatal("validateResourceSlug should reject leading digit")
	}
	if clampLimit(0, 50, 200) != 50 || clampLimit(500, 50, 200) != 200 || clampLimit(25, 50, 200) != 25 {
		t.Fatal("clampLimit mismatch")
	}
	if !errors.Is(mapPGError(pgx.ErrNoRows, "app"), ErrNotFound) {
		t.Fatal("mapPGError ErrNoRows mismatch")
	}
	if !errors.Is(mapPGError(&pgconn.PgError{Code: "23505"}, "app"), ErrConflict) {
		t.Fatal("mapPGError 23505 mismatch")
	}
	if !errors.Is(mapPGError(&pgconn.PgError{Code: "23503"}, "app"), ErrInvalidInput) {
		t.Fatal("mapPGError 23503 mismatch")
	}
	if !errors.Is(mapPGError(&pgconn.PgError{Code: "23514"}, "app"), ErrInvalidInput) {
		t.Fatal("mapPGError 23514 mismatch")
	}
	otherErr := errors.New("boom")
	if !errors.Is(mapPGError(otherErr, "app"), otherErr) {
		t.Fatal("mapPGError passthrough mismatch")
	}
	if mapPGError(nil, "app") != nil {
		t.Fatal("mapPGError nil mismatch")
	}
}
