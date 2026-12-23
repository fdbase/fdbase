package storage

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

func openIsolatedPG17StorageDB(t *testing.T) *pgxpool.Pool {
	t.Helper()
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 storage coverage test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect admin PG17: %v", err)
	}
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_stcov_" + hex.EncodeToString(rnd[:])
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, tempDB)); err != nil {
		adminPool.Close()
		t.Fatalf("CREATE DATABASE %s: %v", tempDB, err)
	}
	t.Cleanup(func() {
		defer adminPool.Close()
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanCancel()
		_, _ = adminPool.Exec(cleanCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, tempDB))
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse base DSN: %v", err)
	}
	u.Path = "/" + tempDB
	pool, err := pgxpool.New(ctx, u.String())
	if err != nil {
		t.Fatalf("connect temp DB %s: %v", tempDB, err)
	}
	t.Cleanup(pool.Close)
	return pool
}

func TestPureUnitHelpers_StorageGuardLintAndNilReceivers(t *testing.T) {
	// ValidateSlug edge cases.
	for _, bad := range []string{"", "a", "Upper", "bad_slug", "../escape", strings.Repeat("a", 50)} {
		if err := ValidateSlug(bad); !errors.Is(err, ErrInvalid) {
			t.Fatalf("ValidateSlug(%q) expected ErrInvalid, got %v", bad, err)
		}
	}
	if err := ValidateSlug("eng-team-01"); err != nil {
		t.Fatalf("ValidateSlug valid: %v", err)
	}

	// MigrationLintViolation.String()
	v := MigrationLintViolation{File: "0001.sql", Rule: "no_concurrent", Message: "bad", Snippet: "CREATE INDEX"}
	if s := v.String(); !strings.Contains(s, "0001.sql") || !strings.Contains(s, "no_concurrent") {
		t.Fatalf("unexpected LintViolation.String: %q", s)
	}

	// MigrateCheckReport.Err() and HasPGVector()
	if (MigrateCheckReport{OK: true}).Err() != nil {
		t.Fatalf("OK MigrateCheckReport.Err must be nil")
	}
	if err := (MigrateCheckReport{OK: false}).Err(); err == nil {
		t.Fatalf("non-OK MigrateCheckReport without errors must return fallback error")
	}
	if err := (MigrateCheckReport{OK: false, Errors: []string{"e1", "e2"}}).Err(); err == nil || !strings.Contains(err.Error(), "e1; e2") {
		t.Fatalf("expected joined errors, got %v", err)
	}
	if !(MigrateCheckReport{Capabilities: DatabaseCapabilities{PGVector: true}}).HasPGVector() {
		t.Fatalf("expected HasPGVector true from Capabilities")
	}

	// Nil pool guards.
	if caps := DetectCapabilities(context.Background(), nil); caps.PGVector || caps.PGVectorAvailable {
		t.Fatalf("nil pool DetectCapabilities must return zero caps")
	}
	if HasPGVector(context.Background(), nil) {
		t.Fatalf("nil pool HasPGVector must return false")
	}
	if _, err := SchemaStatus(context.Background(), nil); err == nil {
		t.Fatalf("nil pool SchemaStatus must fail")
	}
	if _, err := MigrateCheck(context.Background(), nil); err == nil {
		t.Fatalf("nil pool MigrateCheck must fail")
	}
	if err := RecordServerSchemaMetadata(context.Background(), nil, "1.0.0", "1.0.0"); err == nil {
		t.Fatalf("nil pool RecordServerSchemaMetadata must fail")
	}

	// Nil PostgresStore receiver guards.
	var nilStore *PostgresStore
	nilStore.RegisterSpaceInUseGuard("g", func(context.Context, string) (bool, error) { return false, nil })()
	nilStore.RegisterSpaceDeleteHook("h", func(context.Context, string, string) error { return nil })()
	if nilStore.RegisteredSpaceInUseGuards() != nil || nilStore.RegisteredSpaceDeleteHooks() != nil {
		t.Fatalf("nil store registered hooks must be nil")
	}
	if _, err := nilStore.GetSpaceDetail(context.Background(), uuid.NewString()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("nil store GetSpaceDetail expected ErrNotFound, got %v", err)
	}
	if _, err := nilStore.UpdateSpace(context.Background(), uuid.NewString(), UpdateSpaceInput{}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("nil store UpdateSpace expected ErrNotFound, got %v", err)
	}
	if err := nilStore.DeleteSpace(context.Background(), uuid.NewString(), uuid.NewString()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("nil store DeleteSpace expected ErrNotFound, got %v", err)
	}
	if pol, err := nilStore.GetSpaceModelPolicy(context.Background(), uuid.NewString()); err != nil || pol != "any" {
		t.Fatalf("nil store GetSpaceModelPolicy = (%q, %v)", pol, err)
	}
	if list, err := nilStore.ListAccessibleSpaces(context.Background(), uuid.NewString(), uuid.NewString(), nil, false, 1); err != nil || len(list) != 0 {
		t.Fatalf("nil store ListAccessibleSpaces = (%v, %v)", list, err)
	}
	nilStore.ReconcilePlaceholderPersonalSpace(context.Background(), uuid.NewString())

	// SemVer & maxSemVer & nonEmptyOrDefault edge cases.
	for _, bad := range []string{"1.2", "x.1.2", "1.x.2", "1.2.x", "-1.0.0"} {
		if _, err := parseSemVer(bad); err == nil {
			t.Fatalf("expected parseSemVer error for %q", bad)
		}
	}
	for _, tc := range []struct {
		a, b string
		want int
	}{
		{"v1.0.0+meta", "1.0.0", 0},
		{"0.3.0-dev.1", "0.3.0", 0},
		{"1.0.0-alpha", "1.0.0", -1},
		{"1.0.0", "1.0.0-alpha", 1},
		{"1.0.0-alpha", "1.0.0-beta", -1},
		{"1.0.0-beta", "1.0.0-alpha", 1},
		{"2.0.0", "1.0.0", 1},
		{"1.2.0", "1.1.0", 1},
		{"1.0.2", "1.0.1", 1},
		{"1.0.1", "1.0.2", -1},
	} {
		got, err := CompareSemVer(tc.a, tc.b)
		if err != nil || got != tc.want {
			t.Fatalf("CompareSemVer(%q, %q) = (%d, %v), want %d", tc.a, tc.b, got, err, tc.want)
		}
	}
	if maxSemVer("", "1.0.0") != "1.0.0" || maxSemVer("1.0.0", "") != "1.0.0" || maxSemVer("1.0.0", "1.2.0") != "1.2.0" || maxSemVer("1.5.0", "1.2.0") != "1.5.0" {
		t.Fatalf("unexpected maxSemVer result")
	}
	if nonEmptyOrDefault("  ", "fallback") != "fallback" || nonEmptyOrDefault(" ok ", "fallback") != "ok" {
		t.Fatalf("unexpected nonEmptyOrDefault result")
	}
}

func TestPG17_PostgresStoreCRUDGrantsAndReconcile(t *testing.T) {
	pool := openIsolatedPG17StorageDB(t)
	ctx := context.Background()

	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	store := NewPostgresStore(pool)
	if store.BackendName() != "postgres" {
		t.Fatalf("unexpected BackendName: %q", store.BackendName())
	}

	// Default seeded spaces should exist.
	allSpaces, err := store.ListSpaces(ctx)
	if err != nil || len(allSpaces) < 2 {
		t.Fatalf("ListSpaces seeded: len=%d err=%v", len(allSpaces), err)
	}
	orgID := allSpaces[0].OrgID

	// Validation errors on GetSpaceBySlug & CreateSpace.
	if _, err := store.GetSpaceBySlug(ctx, " ", "org-all"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for empty orgID, got %v", err)
	}
	if _, err := store.GetSpaceBySlug(ctx, orgID, "does-not-exist"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing slug, got %v", err)
	}
	if _, err := store.CreateSpace(ctx, CreateSpaceInput{OrgID: orgID, Slug: "BAD", Name: "x"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for bad slug, got %v", err)
	}
	if _, err := store.CreateSpace(ctx, CreateSpaceInput{OrgID: orgID, Slug: "valid-slug", Name: "  "}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for empty name, got %v", err)
	}
	if _, err := store.CreateSpace(ctx, CreateSpaceInput{OrgID: "", Slug: "valid-slug", Name: "Valid"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for empty orgID, got %v", err)
	}

	// CreateSpace happy path + duplicate ErrConflict.
	sp, err := store.CreateSpace(ctx, CreateSpaceInput{
		OrgID:       orgID,
		Slug:        "rnd-lab",
		Name:        "R&D Lab",
		Description: "Engineering workspace",
	})
	if err != nil || sp.Slug != "rnd-lab" || sp.Kind != "department" {
		t.Fatalf("CreateSpace failed: (%+v, %v)", sp, err)
	}
	if _, err := store.CreateSpace(ctx, CreateSpaceInput{OrgID: orgID, Slug: "rnd-lab", Name: "Dup"}); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict for duplicate space slug, got %v", err)
	}

	// GetSpaceBySlug & GetSpaceDetail.
	bySlug, err := store.GetSpaceBySlug(ctx, orgID, "rnd-lab")
	if err != nil || bySlug.ID != sp.ID {
		t.Fatalf("GetSpaceBySlug: (%+v, %v)", bySlug, err)
	}
	detail, err := store.GetSpaceDetail(ctx, sp.ID)
	if err != nil || detail.ModelPolicy != "any" || detail.AllowCrossRef {
		t.Fatalf("GetSpaceDetail: (%+v, %v)", detail, err)
	}
	if _, err := store.GetSpaceDetail(ctx, uuid.NewString()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing space detail, got %v", err)
	}

	// UpdateSpace validation & success.
	emptyName := "   "
	badPolicy := "cloud_only"
	if _, err := store.UpdateSpace(ctx, uuid.NewString(), UpdateSpaceInput{}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound on UpdateSpace missing ID, got %v", err)
	}
	if _, err := store.UpdateSpace(ctx, sp.ID, UpdateSpaceInput{Name: &emptyName}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for blank name, got %v", err)
	}
	if _, err := store.UpdateSpace(ctx, sp.ID, UpdateSpaceInput{ModelPolicy: &badPolicy}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for bad model_policy, got %v", err)
	}
	newName := "R&D Lab Core"
	newDesc := "Strict local model policy"
	newPolicy := "local_only"
	allowXRef := true
	updated, err := store.UpdateSpace(ctx, sp.ID, UpdateSpaceInput{
		Name:          &newName,
		Description:   &newDesc,
		ModelPolicy:   &newPolicy,
		AllowCrossRef: &allowXRef,
	})
	if err != nil || updated.Name != newName || updated.ModelPolicy != "local_only" || !updated.AllowCrossRef {
		t.Fatalf("UpdateSpace failed: (%+v, %v)", updated, err)
	}

	// GetSpaceModelPolicy.
	pol, err := store.GetSpaceModelPolicy(ctx, sp.ID)
	if err != nil || pol != "local_only" {
		t.Fatalf("GetSpaceModelPolicy = (%q, %v)", pol, err)
	}
	if _, err := store.GetSpaceModelPolicy(ctx, uuid.NewString()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing space model policy, got %v", err)
	}

	// ListAccessibleSpaces: admin sees all; regular user sees only granted spaces meeting minPermRank.
	adminList, err := store.ListAccessibleSpaces(ctx, orgID, uuid.NewString(), nil, true, 1)
	if err != nil || len(adminList) < 3 {
		t.Fatalf("admin ListAccessibleSpaces: len=%d err=%v", len(adminList), err)
	}
	userID := uuid.NewString()
	deptID := uuid.NewString()
	if _, err := pool.Exec(ctx, `
		INSERT INTO space_grants (space_id, subject_type, subject_id, permission)
		VALUES ($1::uuid, 'user', $2::uuid, 'write')
	`, sp.ID, userID); err != nil {
		t.Fatalf("insert user grant: %v", err)
	}
	userWriteList, err := store.ListAccessibleSpaces(ctx, orgID, userID, &deptID, false, 2)
	if err != nil || len(userWriteList) != 1 || userWriteList[0].ID != sp.ID {
		t.Fatalf("expected user write access only to rnd-lab, got (%+v, %v)", userWriteList, err)
	}
	userAdminList, err := store.ListAccessibleSpaces(ctx, orgID, userID, &deptID, false, 3)
	if err != nil || len(userAdminList) != 0 {
		t.Fatalf("expected 0 admin-rank spaces for write-only user, got (%+v, %v)", userAdminList, err)
	}

	// ReconcilePlaceholderPersonalSpace against real PG17: blocked when guard reports in-use, deleted once unregistered.
	unregGuard := store.RegisterSpaceInUseGuard("block-placeholder", func(context.Context, string) (bool, error) {
		return true, nil
	})
	store.ReconcilePlaceholderPersonalSpace(ctx, orgID)
	if _, err := store.GetSpaceDetail(ctx, PlaceholderPersonalSpaceID); err != nil {
		t.Fatalf("placeholder space must be retained while guard reports in-use: %v", err)
	}
	unregGuard()
	store.ReconcilePlaceholderPersonalSpace(ctx, orgID)
	if _, err := store.GetSpaceDetail(ctx, PlaceholderPersonalSpaceID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("placeholder space must be reconciled once unguarded, got %v", err)
	}
	// Second call is idempotent no-op.
	store.ReconcilePlaceholderPersonalSpace(ctx, orgID)

	// DeleteSpace against real PG17: missing -> ErrNotFound; hook veto -> preserved; unhooked -> deleted.
	if err := store.DeleteSpace(ctx, uuid.NewString(), orgID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("DeleteSpace missing expected ErrNotFound, got %v", err)
	}
	unregHook := store.RegisterSpaceDeleteHook("veto-del", func(context.Context, string, string) error {
		return errors.New("active job")
	})
	if err := store.DeleteSpace(ctx, sp.ID, orgID); err == nil || !strings.Contains(err.Error(), "veto-del") {
		t.Fatalf("expected hook veto error, got %v", err)
	}
	unregHook()
	if err := store.DeleteSpace(ctx, sp.ID, orgID); err != nil {
		t.Fatalf("DeleteSpace valid: %v", err)
	}
	if _, err := store.GetSpaceDetail(ctx, sp.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("deleted space should be gone, got %v", err)
	}
}

func TestPG17_ApplyModuleMigrationsNoTxAndPreflight(t *testing.T) {
	pool := openIsolatedPG17StorageDB(t)
	ctx := context.Background()

	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("Migrate core: %v", err)
	}

	// ApplyModuleMigrations with both transactional + -- fdbase:no-tx (CREATE INDEX CONCURRENTLY) migrations.
	modFS := fstest.MapFS{
		"migrations/0001_mod_init.sql": &fstest.MapFile{
			Data: []byte(`
-- fdbase:risk=safe
-- fdbase:min-server-version=0.4.0
CREATE TABLE IF NOT EXISTS cov_mod_items (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL
);
`),
		},
		"migrations/0002_mod_concurrent_idx.sql": &fstest.MapFile{
			Data: []byte(`
-- fdbase:no-tx
-- fdbase:risk=safe
-- fdbase:min-server-version=0.5.0
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cov_mod_items_name ON cov_mod_items (name);
`),
		},
	}

	if err := ApplyModuleMigrations(ctx, pool, "ext-cov-test", modFS, "migrations"); err != nil {
		t.Fatalf("ApplyModuleMigrations: %v", err)
	}
	// Re-running must be idempotent.
	if err := ApplyModuleMigrations(ctx, pool, "ext-cov-test", modFS, "migrations"); err != nil {
		t.Fatalf("ApplyModuleMigrations idempotent re-run: %v", err)
	}
	// Exercise applyCoreMigrationNoTx directly inside this isolated temp DB (and re-run idempotency).
	coreNoTxSQL := `
-- fdbase:no-tx
-- fdbase:min-server-version=0.5.0
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_cov_mod_items_id_core ON cov_mod_items (id);
`
	coreDir := ParseMigrationDirectives(coreNoTxSQL)
	if err := applyCoreMigrationNoTx(ctx, pool, "9999_cov_core_notx.sql", coreNoTxSQL, coreDir); err != nil {
		t.Fatalf("applyCoreMigrationNoTx: %v", err)
	}
	if err := applyCoreMigrationNoTx(ctx, pool, "9999_cov_core_notx.sql", coreNoTxSQL, coreDir); err != nil {
		t.Fatalf("applyCoreMigrationNoTx idempotent: %v", err)
	}
	// Remove synthetic core migration row so subsequent MigrateCheck sees only real embedded core migrations.
	if _, err := pool.Exec(ctx, `DELETE FROM schema_migrations WHERE version = '9999_cov_core_notx.sql'`); err != nil {
		t.Fatalf("cleanup synthetic core migration row: %v", err)
	}

	// Exercise WithGlobalMigrateLock guards and concurrent contention retry.
	if err := WithGlobalMigrateLock(ctx, nil, func(context.Context) error { return nil }); err == nil {
		t.Fatalf("expected error for nil pool in WithGlobalMigrateLock")
	}
	if err := WithGlobalMigrateLock(ctx, pool, nil); err == nil {
		t.Fatalf("expected error for nil fn in WithGlobalMigrateLock")
	}
	if err := WithGlobalMigrateLock(ctx, pool, func(context.Context) error { return nil }); err != nil {
		t.Fatalf("WithGlobalMigrateLock valid: %v", err)
	}

	// Empty slug validation.
	if err := ApplyModuleMigrations(ctx, pool, "  ", modFS, "migrations"); err == nil {
		t.Fatalf("expected error for empty module slug")
	}

	// RecordServerSchemaMetadata + CheckSchemaCompatibility + SchemaStatus + MigrateCheck.
	if err := RecordServerSchemaMetadata(ctx, pool, "0.5.0", "0.5.0"); err != nil {
		t.Fatalf("RecordServerSchemaMetadata: %v", err)
	}
	// Lowering minCompatibleVersion must NOT regress stored floor (0.5.0).
	if err := RecordServerSchemaMetadata(ctx, pool, "0.5.0", "0.3.0"); err != nil {
		t.Fatalf("RecordServerSchemaMetadata non-regression: %v", err)
	}

	status, err := SchemaStatus(ctx, pool)
	if err != nil {
		t.Fatalf("SchemaStatus: %v", err)
	}
	if status.MinCompatibleServerVersion != "0.5.0" || status.LastMigratedServerVersion != "0.5.0" {
		t.Fatalf("unexpected schema metadata: min=%q last=%q", status.MinCompatibleServerVersion, status.LastMigratedServerVersion)
	}
	if status.ModuleHeads["ext-cov-test"] != "0002_mod_concurrent_idx.sql" {
		t.Fatalf("expected module head 0002_mod_concurrent_idx.sql, got %+v", status.ModuleHeads)
	}

	// DetectCapabilities + MigrateCheck with CheckPGVector & compatible version.
	_ = HasPGVector(ctx, pool)
	chkOK, err := MigrateCheck(ctx, pool, MigrateCheckOptions{
		CurrentVersion: "0.5.0",
		CheckPGVector:  true,
		KnownModuleMigrations: map[string][]string{
			"ext-cov-test": {"0001_mod_init.sql", "0002_mod_concurrent_idx.sql"},
		},
	})
	if err != nil || !chkOK.OK || chkOK.Err() != nil {
		t.Fatalf("expected MigrateCheck OK, got ok=%v errs=%v err=%v", chkOK.OK, chkOK.Errors, err)
	}

	// MigrateCheck with older incompatible server version must fail cleanly.
	chkOld, err := MigrateCheck(ctx, pool, MigrateCheckOptions{
		CurrentVersion: "0.2.0",
	})
	if err != nil || chkOld.OK || chkOld.Err() == nil {
		t.Fatalf("expected MigrateCheck incompatibility failure for 0.2.0, got ok=%v err=%v", chkOld.OK, err)
	}
}
