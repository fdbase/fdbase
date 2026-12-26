package devstudio

import (
	"strings"
	"testing"
)

func TestBuildAppProvisionPlanValidAndSecure(t *testing.T) {
	plan, err := BuildAppProvisionPlan("omni-crm", "Sup3r$ecret!Pass'2026", 15, 30)
	if err != nil {
		t.Fatalf("BuildAppProvisionPlan failed: %v", err)
	}

	if plan.NormalizedSlug != "omni_crm" {
		t.Fatalf("NormalizedSlug = %q, want omni_crm", plan.NormalizedSlug)
	}
	if plan.RoleName != "role_app_omni_crm" {
		t.Fatalf("RoleName = %q, want role_app_omni_crm", plan.RoleName)
	}
	if plan.SchemaName != "app_omni_crm" {
		t.Fatalf("SchemaName = %q, want app_omni_crm", plan.SchemaName)
	}

	joined := strings.Join(plan.Statements, "\n")
	requiredFragments := []string{
		"CREATE ROLE role_app_omni_crm WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 15",
		"ALTER ROLE role_app_omni_crm WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 15",
		"PASSWORD 'Sup3r$ecret!Pass''2026'",
		"CREATE SCHEMA IF NOT EXISTS app_omni_crm AUTHORIZATION role_app_omni_crm;",
		"REVOKE USAGE ON SCHEMA public FROM PUBLIC;",
		"REVOKE ALL ON SCHEMA public FROM role_app_omni_crm;",
		"ALTER ROLE role_app_omni_crm SET search_path = app_omni_crm;",
		"ALTER ROLE role_app_omni_crm SET statement_timeout = '30s';",
	}
	for _, frag := range requiredFragments {
		if !strings.Contains(joined, frag) {
			t.Fatalf("missing required SQL fragment %q in:\n%s", frag, joined)
		}
	}

	upper := strings.ToUpper(joined)
	if strings.Contains(upper, "CREATE EXTENSION") {
		t.Fatalf("generated SQL must never grant CREATE EXTENSION:\n%s", joined)
	}
	withoutNoSuper := strings.ReplaceAll(upper, "NOSUPERUSER", "")
	if strings.Contains(withoutNoSuper, "SUPERUSER") {
		t.Fatalf("generated SQL must never grant SUPERUSER:\n%s", joined)
	}
}

func TestBuildAppProvisionPlanDollarQuoteBreakoutDefense(t *testing.T) {
	trickyPwd := "abc$fdbase_iso_0$; GRANT SUPERUSER TO role_app_crm; --"
	plan, err := BuildAppProvisionPlan("crm", trickyPwd, 10, 15)
	if err != nil {
		t.Fatalf("BuildAppProvisionPlan failed: %v", err)
	}
	if strings.Contains(plan.Statements[0], "DO $fdbase_iso_0$") {
		t.Fatalf("expected dollar-quote tag to rotate away from conflicting tag in password")
	}
	if !strings.Contains(plan.Statements[0], "DO $fdbase_iso_1$") {
		t.Fatalf("expected rotated dollar-quote tag $fdbase_iso_1$, got:\n%s", plan.Statements[0])
	}
}

func TestBuildAppProvisionPlanRejectsSQLInjectionAndInvalidInputs(t *testing.T) {
	badSlugs := []string{
		"",
		"crm; DROP TABLE users;--",
		"crm' OR '1'='1",
		"../etc",
		"UpperCase",
		"public",
		"postgres",
		"pg_temp",
		"pg_catalog",
		"fdbase",
		"-leading",
		"trailing-",
		"double--dash",
		strings.Repeat("a", 55),
	}
	for _, slug := range badSlugs {
		if _, err := BuildAppProvisionPlan(slug, "ValidStrongPassword!123", 10, 30); err == nil {
			t.Fatalf("expected slug %q to be rejected", slug)
		}
	}

	if _, err := BuildAppProvisionPlan("crm", "short", 10, 30); err == nil {
		t.Fatal("expected short password to be rejected")
	}
	if _, err := BuildAppProvisionPlan("crm", "ValidPass\x00123456", 10, 30); err == nil {
		t.Fatal("expected NUL byte in password to be rejected")
	}
	if _, err := BuildAppProvisionPlan("crm", "ValidPass\n123456", 10, 30); err == nil {
		t.Fatal("expected newline in password to be rejected")
	}
	if _, err := BuildAppProvisionPlan("crm", "ValidStrongPassword!123", 0, 30); err == nil {
		t.Fatal("expected connLimit=0 to be rejected")
	}
	if _, err := BuildAppProvisionPlan("crm", "ValidStrongPassword!123", -1, 30); err == nil {
		t.Fatal("expected connLimit=-1 to be rejected")
	}
	if _, err := BuildAppProvisionPlan("crm", "ValidStrongPassword!123", 500, 30); err == nil {
		t.Fatal("expected connLimit=500 to be rejected")
	}
	if _, err := BuildAppProvisionPlan("crm", "ValidStrongPassword!123", 10, 0); err == nil {
		t.Fatal("expected stmtTimeoutSec=0 to be rejected")
	}
	if _, err := BuildAppProvisionPlan("crm", "ValidStrongPassword!123", 10, 999); err == nil {
		t.Fatal("expected stmtTimeoutSec=999 to be rejected")
	}
}

func TestBuildAppDisableRoleSQL(t *testing.T) {
	sql, err := BuildAppDisableRoleSQL("git-kb")
	if err != nil {
		t.Fatalf("BuildAppDisableRoleSQL failed: %v", err)
	}
	if !strings.Contains(sql, "ALTER ROLE role_app_git_kb WITH NOLOGIN CONNECTION LIMIT 0") {
		t.Fatalf("unexpected disable role SQL: %s", sql)
	}
	if _, err := BuildAppDisableRoleSQL("bad;sql"); err == nil {
		t.Fatal("expected invalid slug rejected")
	}
}
