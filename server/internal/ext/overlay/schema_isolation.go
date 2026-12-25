package overlay

import (
	"context"
	"crypto/hmac"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

type pgExecQueryer interface {
	Exec(ctx context.Context, sql string, arguments ...any) (pgconn.CommandTag, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

// DefaultAppSchemaConnectionLimit caps concurrent PostgreSQL connections per isolated app_<slug> role.
const DefaultAppSchemaConnectionLimit = 20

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

// AppSchemaCredentials describes a kernel-enforced least-privilege PostgreSQL LOGIN
// credential scoped strictly to app_<slug>. Password / ScopedDatabaseURL must never be logged.
type AppSchemaCredentials struct {
	SchemaName        string    `json:"schema_name"`
	RoleName          string    `json:"role_name"`
	SearchPath        string    `json:"search_path"`
	ScopedDatabaseURL string    `json:"scoped_database_url"`
	ConnectionLimit   int       `json:"connection_limit"`
	RotatedAt         time.Time `json:"rotated_at"`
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

// BuildScopedDatabaseURL derives a least-privilege PostgreSQL DSN from baseDatabaseURL
// by replacing its userinfo with roleName and password while preserving host, port,
// database path, and query parameters. Never leaks the original owner credentials.
func BuildScopedDatabaseURL(baseDatabaseURL, roleName, password string) (string, error) {
	raw := strings.TrimSpace(baseDatabaseURL)
	if raw == "" {
		return "", fmt.Errorf("%w: base database URL is empty", ErrInvalidInput)
	}
	u, err := url.Parse(raw)
	if err != nil {
		return "", fmt.Errorf("%w: invalid base database URL", ErrInvalidInput)
	}
	scheme := strings.ToLower(strings.TrimSpace(u.Scheme))
	if scheme != "postgres" && scheme != "postgresql" {
		return "", fmt.Errorf("%w: unsupported database URL scheme %q", ErrInvalidInput, u.Scheme)
	}
	if strings.TrimSpace(u.Host) == "" || strings.TrimSpace(u.Hostname()) == "" {
		return "", fmt.Errorf("%w: base database URL host is empty", ErrInvalidInput)
	}
	roleName = strings.TrimSpace(roleName)
	if !pgRoleNamePattern.MatchString(roleName) {
		return "", fmt.Errorf("%w: invalid role name %q", ErrInvalidSchemaName, roleName)
	}
	if password == "" {
		return "", fmt.Errorf("%w: role password is empty", ErrInvalidInput)
	}
	u.User = url.UserPassword(roleName, password)
	return u.String(), nil
}

// EnsureAppSchemaIsolation provisions an isolated PostgreSQL schema `app_<slug>` and a
// dedicated least-privilege role `role_app_<slug>` with schema-scoped search_path and
// explicit REVOKE on `public` schema and core tables (`users`, `audit_logs`).
func EnsureAppSchemaIsolation(ctx context.Context, pool *pgxpool.Pool, slug string) (*SchemaIsolationResult, error) {
	if pool == nil {
		return nil, fmt.Errorf("%w: pgx pool is nil", ErrInvalidInput)
	}
	return ensureAppSchemaIsolationExec(ctx, pool, slug)
}

func ensureAppSchemaIsolationExec(ctx context.Context, exec pgExecQueryer, slug string) (*SchemaIsolationResult, error) {
	if exec == nil {
		return nil, fmt.Errorf("%w: pg executor is nil", ErrInvalidInput)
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
	if _, err := exec.Exec(ctx, fmt.Sprintf(`CREATE SCHEMA IF NOT EXISTS %s`, schemaIdent)); err != nil {
		return nil, fmt.Errorf("overlay: create schema %s: %w", schemaName, err)
	}

	// 2. Create dedicated least-privilege NOLOGIN role if absent (transaction-safe against duplicate races).
	createRoleDO := fmt.Sprintf(`
		DO $fdbase_role$
		BEGIN
			IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '%s') THEN
				CREATE ROLE %s NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
			END IF;
		EXCEPTION WHEN duplicate_object THEN
			NULL;
		END
		$fdbase_role$;
	`, roleName, roleIdent)
	if _, err := exec.Exec(ctx, createRoleDO); err != nil {
		return nil, fmt.Errorf("overlay: create role %s: %w", roleName, err)
	}

	// 3. Enforce schema-scoped search_path and explicit REVOKE on public & core tables.
	// Preserve USAGE on schema public and EXECUTE on public functions for the main application
	// connection role (current_user) before revoking them from PUBLIC so isolated app roles
	// cannot enumerate or invoke objects in public while the host application stays unaffected.
	stmts := []string{
		fmt.Sprintf(`
			DO $fdbase_sp$
			BEGIN
				IF NOT EXISTS (
					SELECT 1 FROM pg_roles
					WHERE rolname = '%s'
					  AND rolconfig IS NOT NULL
					  AND (
						('search_path=' || '%s') = ANY(rolconfig)
						OR ('search_path="' || '%s' || '"') = ANY(rolconfig)
					  )
				) THEN
					ALTER ROLE %s SET search_path = %s;
				END IF;
			EXCEPTION WHEN internal_error THEN
				IF NOT EXISTS (
					SELECT 1 FROM pg_roles
					WHERE rolname = '%s'
					  AND rolconfig IS NOT NULL
					  AND (
						('search_path=' || '%s') = ANY(rolconfig)
						OR ('search_path="' || '%s' || '"') = ANY(rolconfig)
					  )
				) THEN
					RAISE;
				END IF;
			END
			$fdbase_sp$;
		`, roleName, schemaName, schemaName, roleIdent, schemaIdent, roleName, schemaName, schemaName),
		`DO $fdbase_pub_keep$ BEGIN EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', current_user); EXECUTE format('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO %I', current_user); END $fdbase_pub_keep$`,
		`REVOKE USAGE, CREATE ON SCHEMA public FROM PUBLIC`,
		`REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC`,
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
		if _, err := exec.Exec(ctx, stmt); err != nil {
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
				'fitout_releases',
				'api_tokens',
				'sessions',
				'auth_sessions',
				'model_providers',
				'model_aliases',
				'approval_requests',
				'agent_runs',
				'im_channels'
			] LOOP
				IF to_regclass('public.' || quote_ident(tbl)) IS NOT NULL THEN
					EXECUTE format('REVOKE ALL ON TABLE public.%%I FROM PUBLIC', tbl);
					EXECUTE format('REVOKE ALL ON TABLE public.%%I FROM %s', tbl);
				END IF;
			END LOOP;
		END
		$fdbase_iso$;
	`, roleIdent)
	if _, err := exec.Exec(ctx, revokeCoreDO); err != nil {
		return nil, fmt.Errorf("overlay: revoke core tables from PUBLIC and %s: %w", roleName, err)
	}

	return &SchemaIsolationResult{
		SchemaName: schemaName,
		RoleName:   roleName,
		SearchPath: schemaName,
	}, nil
}

// BuildSCRAMSHA256Verifier precomputes a PostgreSQL-compatible SCRAM-SHA-256 password verifier
// (RFC 7677, 4096 iterations, 128-bit random salt) so plaintext role passwords never appear in
// ALTER ROLE DDL statements, PostgreSQL query logs, or pg_stat_statements.
func BuildSCRAMSHA256Verifier(password string) (string, error) {
	if password == "" {
		return "", fmt.Errorf("%w: role password is empty", ErrInvalidInput)
	}
	const iterations = 4096
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return "", fmt.Errorf("overlay: generate scram salt: %w", err)
	}
	saltedPassword, err := pbkdf2.Key(sha256.New, password, salt, iterations, 32)
	if err != nil {
		return "", fmt.Errorf("overlay: derive scram salted password: %w", err)
	}
	clientMAC := hmac.New(sha256.New, saltedPassword)
	_, _ = clientMAC.Write([]byte("Client Key"))
	clientKey := clientMAC.Sum(nil)
	storedKey := sha256.Sum256(clientKey)

	serverMAC := hmac.New(sha256.New, saltedPassword)
	_, _ = serverMAC.Write([]byte("Server Key"))
	serverKey := serverMAC.Sum(nil)

	return fmt.Sprintf(
		"SCRAM-SHA-256$%d:%s$%s:%s",
		iterations,
		base64.StdEncoding.EncodeToString(salt),
		base64.StdEncoding.EncodeToString(storedKey[:]),
		base64.StdEncoding.EncodeToString(serverKey),
	), nil
}

// ProvisionAppSchemaCredentials ensures app_<slug> schema isolation and provisions or rotates
// a kernel-enforced PostgreSQL LOGIN password for role_app_<slug> with CONNECTION LIMIT 20.
// The returned ScopedDatabaseURL must never be logged.
func ProvisionAppSchemaCredentials(ctx context.Context, pool *pgxpool.Pool, baseDatabaseURL, slug string) (*AppSchemaCredentials, error) {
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

	// 1. Validate baseDatabaseURL BEFORE mutating the role password (fail-closed).
	if _, err := BuildScopedDatabaseURL(baseDatabaseURL, roleName, "validation-placeholder"); err != nil {
		return nil, err
	}

	// 2. Idempotently ensure schema, role, search_path, and REVOKE/GRANT isolation.
	iso, err := EnsureAppSchemaIsolation(ctx, pool, slug)
	if err != nil {
		return nil, err
	}

	// 3. Generate a 256-bit cryptographically random hex password (64 [0-9a-f] chars).
	var rawSecret [32]byte
	if _, err := rand.Read(rawSecret[:]); err != nil {
		return nil, fmt.Errorf("overlay: generate schema role password: %w", err)
	}
	hexPassword := hex.EncodeToString(rawSecret[:])

	scopedURL, err := BuildScopedDatabaseURL(baseDatabaseURL, iso.RoleName, hexPassword)
	if err != nil {
		return nil, err
	}

	// 4. Grant kernel-enforced LOGIN with precomputed SCRAM-SHA-256 verifier (never sends plaintext
	//    password in DDL text), least-privilege flags, and connection limit.
	scramVerifier, err := BuildSCRAMSHA256Verifier(hexPassword)
	if err != nil {
		return nil, fmt.Errorf("overlay: build scram verifier for %s: %w", iso.RoleName, err)
	}
	roleIdent := pgx.Identifier{iso.RoleName}.Sanitize()
	alterSQL := fmt.Sprintf(
		`ALTER ROLE %s WITH LOGIN PASSWORD '%s' NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS CONNECTION LIMIT %d`,
		roleIdent,
		scramVerifier,
		DefaultAppSchemaConnectionLimit,
	)
	if _, err := pool.Exec(ctx, alterSQL); err != nil {
		return nil, fmt.Errorf("overlay: alter role %s login credentials: %w", iso.RoleName, err)
	}

	// Terminate any pre-existing sessions using the previous password so rotation takes effect immediately.
	_, _ = pool.Exec(ctx, `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1 AND pid <> pg_backend_pid()`, iso.RoleName)

	return &AppSchemaCredentials{
		SchemaName:        iso.SchemaName,
		RoleName:          iso.RoleName,
		SearchPath:        iso.SearchPath,
		ScopedDatabaseURL: scopedURL,
		ConnectionLimit:   DefaultAppSchemaConnectionLimit,
		RotatedAt:         time.Now().UTC(),
	}, nil
}

// RevokeAppSchemaLogin revokes LOGIN privileges (NOLOGIN + CONNECTION LIMIT 0) and terminates
// active sessions for role_app_<slug> when a Fit-Out bundle is uninstalled, while preserving
// app_<slug> schema data for future reinstall or rollback.
func RevokeAppSchemaLogin(ctx context.Context, pool *pgxpool.Pool, slug string) error {
	if pool == nil {
		return fmt.Errorf("%w: pgx pool is nil", ErrInvalidInput)
	}
	schemaName, err := AppSchemaNameForSlug(slug)
	if err != nil {
		return err
	}
	roleName := "role_" + schemaName
	if !pgRoleNamePattern.MatchString(roleName) {
		return fmt.Errorf("%w: derived role name %q is invalid", ErrInvalidSchemaName, roleName)
	}
	var exists bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)`, roleName).Scan(&exists); err != nil {
		return fmt.Errorf("overlay: check role %s: %w", roleName, err)
	}
	if !exists {
		return nil
	}
	roleIdent := pgx.Identifier{roleName}.Sanitize()
	if _, err := pool.Exec(ctx, fmt.Sprintf(`ALTER ROLE %s WITH NOLOGIN CONNECTION LIMIT 0`, roleIdent)); err != nil {
		return fmt.Errorf("overlay: revoke login on %s: %w", roleName, err)
	}
	_, _ = pool.Exec(ctx, `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1 AND pid <> pg_backend_pid()`, roleName)
	return nil
}

// ProvisionSchemaCredentials provisions or rotates kernel-enforced LOGIN credentials for
// role_app_<slug> using the store's underlying PostgreSQL pool.
func (s *Store) ProvisionSchemaCredentials(ctx context.Context, baseDatabaseURL, slug string) (*AppSchemaCredentials, error) {
	if s == nil || s.pool == nil {
		return nil, fmt.Errorf("%w: overlay store not initialized", ErrInvalidInput)
	}
	return ProvisionAppSchemaCredentials(ctx, s.pool, baseDatabaseURL, slug)
}

// RevokeSchemaLogin revokes PostgreSQL LOGIN privileges (NOLOGIN + CONNECTION LIMIT 0) for
// role_app_<slug> while preserving all app_<slug> schema data (never executes DROP TABLE/SCHEMA).
func (s *Store) RevokeSchemaLogin(ctx context.Context, slug string) error {
	if s == nil || s.pool == nil {
		return fmt.Errorf("%w: overlay store not initialized", ErrInvalidInput)
	}
	return RevokeAppSchemaLogin(ctx, s.pool, slug)
}
