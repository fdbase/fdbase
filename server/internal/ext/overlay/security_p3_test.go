package overlay_test

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/ext/overlay"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func buildDeepNestedMap(depth int) map[string]any {
	cur := map[string]any{"leaf": "v"}
	for i := 0; i < depth; i++ {
		cur = map[string]any{"n": cur}
	}
	return cur
}

func TestMergeMaxRecursionDepth_P3(t *testing.T) {
	// Depth within limit succeeds.
	okMap := buildDeepNestedMap(overlay.MaxMergeDepth - 2)
	if _, err := overlay.NormalizeJSONMap(okMap); err != nil {
		t.Fatalf("expected depth %d to succeed, got %v", overlay.MaxMergeDepth-2, err)
	}

	// Depth exceeding MaxMergeDepth MUST fail closed in NormalizeJSONMap.
	tooDeep := buildDeepNestedMap(overlay.MaxMergeDepth + 5)
	if _, err := overlay.NormalizeJSONMap(tooDeep); !errors.Is(err, overlay.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for nesting depth > %d, got %v", overlay.MaxMergeDepth, err)
	}

	// Direct MergePatch / ComposeThreeLayer / ComputeOverriddenKeys must remain bounded and panic-free even for extreme depth.
	extreme := buildDeepNestedMap(overlay.MaxMergeDepth + 50)
	merged := overlay.MergePatch(extreme, extreme)
	if merged == nil {
		t.Fatal("MergePatch returned nil")
	}
	res := overlay.ComposeThreeLayer(extreme, extreme, extreme)
	if !res.OverlayActive {
		t.Fatal("expected OverlayActive=true")
	}
	for _, k := range res.OverriddenKeys {
		if strings.Count(k, ".") > overlay.MaxMergeDepth+1 {
			t.Fatalf("ComputeOverriddenKeys exceeded MaxMergeDepth: %q", k)
		}
	}
}

func TestBuildSCRAMSHA256Verifier_P3(t *testing.T) {
	v, err := overlay.BuildSCRAMSHA256Verifier("my-secret-password-hex")
	if err != nil {
		t.Fatalf("BuildSCRAMSHA256Verifier: %v", err)
	}
	if !strings.HasPrefix(v, "SCRAM-SHA-256$4096:") {
		t.Fatalf("unexpected SCRAM-SHA-256 prefix: %q", v)
	}
	if strings.Contains(v, "my-secret-password-hex") {
		t.Fatal("SCRAM verifier must never contain plaintext password")
	}
}

func TestSchemaIsolation_PublicRevokeAndSCRAMLogin_PG17_P3(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	// Create a dummy function in public schema to verify REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC.
	if _, err := tk.Pool.Exec(ctx, `CREATE OR REPLACE FUNCTION public.test_p3_dummy_fn() RETURNS integer LANGUAGE sql AS $$ SELECT 42 $$`); err != nil {
		t.Fatalf("create dummy public fn: %v", err)
	}

	const slug = "scram-iso-p3"
	creds, err := overlay.ProvisionAppSchemaCredentials(ctx, tk.Pool, tk.DSN, slug)
	if err != nil {
		t.Fatalf("ProvisionAppSchemaCredentials: %v", err)
	}

	// 1. Verify PUBLIC no longer has USAGE on schema public.
	var publicUsage bool
	if err := tk.Pool.QueryRow(ctx, `SELECT has_schema_privilege('public', 'public', 'USAGE')`).Scan(&publicUsage); err != nil {
		t.Fatalf("check PUBLIC schema usage: %v", err)
	}
	if publicUsage {
		t.Fatal("PUBLIC must NOT retain USAGE privilege on schema public")
	}

	// 2. Verify PUBLIC no longer has EXECUTE on public.test_p3_dummy_fn().
	var publicExec bool
	if err := tk.Pool.QueryRow(ctx, `SELECT has_function_privilege('public', 'public.test_p3_dummy_fn()', 'EXECUTE')`).Scan(&publicExec); err != nil {
		t.Fatalf("check PUBLIC function execute: %v", err)
	}
	if publicExec {
		t.Fatal("PUBLIC must NOT retain EXECUTE privilege on functions in schema public")
	}

	// 3. Verify main app connection role STILL has USAGE on public.
	var appUsage bool
	if err := tk.Pool.QueryRow(ctx, `SELECT has_schema_privilege(current_user, 'public', 'USAGE')`).Scan(&appUsage); err != nil {
		t.Fatalf("check current_user schema usage: %v", err)
	}
	if !appUsage {
		t.Fatal("current_user must retain USAGE privilege on schema public")
	}

	// 4. Connect with the provisioned ScopedDatabaseURL (proving precomputed SCRAM-SHA-256 verifier authenticates cleanly!).
	scopedPool, err := pgxpool.New(ctx, creds.ScopedDatabaseURL)
	if err != nil {
		t.Fatalf("pgxpool.New scoped: %v", err)
	}
	defer scopedPool.Close()

	var whoami string
	if err := scopedPool.QueryRow(ctx, `SELECT current_user`).Scan(&whoami); err != nil {
		t.Fatalf("scoped role SCRAM-SHA-256 login failed: %v", err)
	}
	if whoami != creds.RoleName {
		t.Fatalf("scoped current_user = %q, want %q", whoami, creds.RoleName)
	}

	// 5. Verify scoped role CANNOT invoke public.test_p3_dummy_fn()!
	var dummy int
	if err := scopedPool.QueryRow(ctx, `SELECT public.test_p3_dummy_fn()`).Scan(&dummy); err == nil {
		t.Fatalf("SECURITY VIOLATION: isolated role %s was able to execute public.test_p3_dummy_fn() = %d", creds.RoleName, dummy)
	}

	// 6. Verify scoped role CAN still create/query tables inside its own app_<slug> schema.
	if _, err := scopedPool.Exec(ctx, `CREATE TABLE IF NOT EXISTS local_items (id INT PRIMARY KEY)`); err != nil {
		t.Fatalf("scoped role failed creating table in own schema: %v", err)
	}
	scopedPool.Close()

	// 7. Verify Store.RevokeSchemaLogin revokes LOGIN while preserving app_<slug>.local_items!
	ovStore := overlay.NewStore(tk.Pool)
	if err := ovStore.RevokeSchemaLogin(ctx, slug); err != nil {
		t.Fatalf("Store.RevokeSchemaLogin: %v", err)
	}
	postPool, err := pgxpool.New(ctx, creds.ScopedDatabaseURL)
	if err == nil {
		defer postPool.Close()
		if pingErr := postPool.Ping(ctx); pingErr == nil {
			t.Fatalf("SECURITY VIOLATION: %s was still able to login after Store.RevokeSchemaLogin", creds.RoleName)
		}
	}
	var regclass *string
	if err := tk.Pool.QueryRow(ctx, `SELECT to_regclass('app_scram_iso_p3.local_items')::text`).Scan(&regclass); err != nil || regclass == nil {
		t.Fatalf("expected app_scram_iso_p3.local_items to remain intact after RevokeSchemaLogin, got (%v, %v)", regclass, err)
	}
}
