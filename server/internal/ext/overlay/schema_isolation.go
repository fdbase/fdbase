package overlay

import (
	"context"
	"fmt"
	"regexp"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var (
	// AppSchemaNamePattern enforces the mandatory app_<slug> PostgreSQL schema naming contract.
	AppSchemaNamePattern = regexp.MustCompile(`^app_[a-z][a-z0-9_]{1,48}$`)
	fitoutSlugPattern    = regexp.MustCompile(`^[a-z][a-z0-9_-]{1,47}$`)
	pgRoleNamePattern    = regexp.MustCompile(`^[a-z][a-z0-9_]{1,62}$`)
)

// SchemaIsolationResult describes the provisioned isolated PostgreSQL schema and least-privilege role.
type SchemaIsolationResult struct {
	SchemaName string `json:"schema_name"`
	RoleName   string `json:"role_name"`
	SearchPath string `json:"search_path"`
}

// ValidateFitoutSlug validates a Fit-Out bundle slug.
func ValidateFitoutSlug(slug string) error {
	s := strings.TrimSpace(slug)
	if !fitoutSlugPattern.MatchString(s) {
		return fmt.Errorf("%w: %q must match %s", ErrInvalidSlug, slug, fitoutSlugPattern.String())
	}
	return nil
}

// ValidateAppSchemaName validates that name strictly matches ^app_[a-z][a-z0-9_]{1,48}$.
func ValidateAppSchemaName(name string) error {
	if !AppSchemaNamePattern.MatchString(name) {
		return fmt.Errorf("%w: %q must match %s", ErrInvalidSchemaName, name, AppSchemaNamePattern.String())
	}
	return nil
}

// AppSchemaNameForSlug derives and validates the canonical app_<slug> schema name.
// If slug already begins with "app_", it is validated directly; otherwise "app_" is prepended
// and hyphens are normalized to underscores.
func AppSchemaNameForSlug(slug string) (string, error) {
	s := strings.ToLower(strings.TrimSpace(slug))
	s = strings.ReplaceAll(s, "-", "_")
	if !strings.HasPrefix(s, "app_") {
		s = "app_" + s
	}
	if err := ValidateAppSchemaName(s); err != nil {
		return "", err
	}
	return s, nil
}

// EnsureAppSchemaIsolation provisions an isolated PostgreSQL schema `app_<slug>` and a
// dedicated least-privilege role `role_app_<slug>` with schema-scoped search_path and
// explicit REVOKE on `public` schema and core tables (`users`, `audit_logs`).
func EnsureAppSchemaIsolation(ctx context.Context, pool *pgxpool.Pool, slug string) (*SchemaIsolationResult, error) {
	if pool == nil {
		return nil, fmt.Errorf("%w: pgx pool is nil", ErrInvalidInput)
	}
	schemaName, err := AppSchemaNameForSlug(slug)
	if err != nil {
		return nil, err
	}
	roleName := "role_" + schemaName
	if !pgRoleNamePattern.MatchString(roleName) {
		return nil, fmt.Errorf("%w: derived role name %q is invalid", ErrInvalidSchemaName, roleName)
	}

	schemaIdent := pgx.Identifier{schemaName}.Sanitize()
	roleIdent := pgx.Identifier{roleName}.Sanitize()

	// 1. Create dedicated schema app_<slug>.
	if _, err := pool.Exec(ctx, fmt.Sprintf(`CREATE SCHEMA IF NOT EXISTS %s`, schemaIdent)); err != nil {
		return nil, fmt.Errorf("overlay: create schema %s: %w", schemaName, err)
	}

	// 2. Create dedicated least-privilege NOLOGIN role if absent.
	var roleExists bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)`, roleName).Scan(&roleExists); err != nil {
		return nil, fmt.Errorf("overlay: check role %s: %w", roleName, err)
	}
	if !roleExists {
		createRoleSQL := fmt.Sprintf(`CREATE ROLE %s NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT`, roleIdent)
		if _, err := pool.Exec(ctx, createRoleSQL); err != nil {
			// Guard against concurrent creation race.
			var nowExists bool
			if err2 := pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)`, roleName).Scan(&nowExists); err2 != nil || !nowExists {
				return nil, fmt.Errorf("overlay: create role %s: %w", roleName, err)
			}
		}
	}

	// 3. Enforce schema-scoped search_path and explicit REVOKE on public & core tables.
	stmts := []string{
		fmt.Sprintf(`ALTER ROLE %s SET search_path = %s`, roleIdent, schemaIdent),
		fmt.Sprintf(`REVOKE ALL ON SCHEMA public FROM %s`, roleIdent),
		fmt.Sprintf(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %s`, roleIdent),
		fmt.Sprintf(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %s`, roleIdent),
		fmt.Sprintf(`REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM %s`, roleIdent),
		fmt.Sprintf(`GRANT USAGE, CREATE ON SCHEMA %s TO %s`, schemaIdent, roleIdent),
		fmt.Sprintf(`GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA %s TO %s`, schemaIdent, roleIdent),
		fmt.Sprintf(`GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA %s TO %s`, schemaIdent, roleIdent),
		fmt.Sprintf(`ALTER DEFAULT PRIVILEGES IN SCHEMA %s GRANT ALL ON TABLES TO %s`, schemaIdent, roleIdent),
		fmt.Sprintf(`ALTER DEFAULT PRIVILEGES IN SCHEMA %s GRANT ALL ON SEQUENCES TO %s`, schemaIdent, roleIdent),
	}
	for _, stmt := range stmts {
		if _, err := pool.Exec(ctx, stmt); err != nil {
			return nil, fmt.Errorf("overlay: apply isolation statement %q: %w", stmt, err)
		}
	}

	// Explicitly revoke core tables from PUBLIC and role_app_<slug> using an idempotent
	// to_regclass-guarded DO block so bare DBs without optional tables never error.
	revokeCoreDO := fmt.Sprintf(`
		DO $fdbase_iso$
		DECLARE
			tbl TEXT;
		BEGIN
			FOREACH tbl IN ARRAY ARRAY[
				'users',
				'audit_logs',
				'spaces',
				'organizations',
				'fitout_bundles',
				'fitout_tenant_overlays',
				'fitout_releases'
			] LOOP
				IF to_regclass('public.' || quote_ident(tbl)) IS NOT NULL THEN
					EXECUTE format('REVOKE ALL ON TABLE public.%%I FROM PUBLIC', tbl);
					EXECUTE format('REVOKE ALL ON TABLE public.%%I FROM %s', tbl);
				END IF;
			END LOOP;
		END
		$fdbase_iso$;
	`, roleIdent)
	if _, err := pool.Exec(ctx, revokeCoreDO); err != nil {
		return nil, fmt.Errorf("overlay: revoke core tables from PUBLIC and %s: %w", roleName, err)
	}

	return &SchemaIsolationResult{
		SchemaName: schemaName,
		RoleName:   roleName,
		SearchPath: schemaName,
	}, nil
}
