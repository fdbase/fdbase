package isolation

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
)

const (
	// MinPasswordLength prevents trivially weak passwords for isolated app roles.
	MinPasswordLength = 12
	// MaxConnLimit caps per-app connection pools so an L2/L3 app cannot starve PG17.
	MaxConnLimit = 100
	// MaxStmtTimeoutSec caps query execution duration for isolated app roles.
	MaxStmtTimeoutSec = 300
	// MaxPGIdentifierLen is PostgreSQL NAMEDATALEN - 1.
	MaxPGIdentifierLen = 63
)

// ProvisionPlan holds the deterministic, idempotent SQL plan to isolate an L2/L3 app
// into its own restricted PostgreSQL role (`fdbase_app_<slug>`) and schema (`app_<slug>`).
type ProvisionPlan struct {
	Slug           string   `json:"slug"`
	NormalizedSlug string   `json:"normalized_slug"`
	RoleName       string   `json:"role_name"`
	SchemaName     string   `json:"schema_name"`
	ConnLimit      int      `json:"conn_limit"`
	StmtTimeoutSec int      `json:"stmt_timeout_sec"`
	Statements     []string `json:"statements"`
}

// reStrictSlug only permits lowercase ASCII letters, digits, single hyphens, or underscores,
// starting with a letter and ending with an alphanumeric character.
var reStrictSlug = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,38}[a-z0-9]$|^[a-z]$`)

// reservedSlugs prevents colliding with PostgreSQL or FDBase system identifiers.
var reservedSlugs = map[string]bool{
	"public":             true,
	"postgres":           true,
	"fdbase":              true,
	"pg_catalog":         true,
	"information_schema": true,
	"template0":          true,
	"template1":          true,
	"admin":              true,
	"root":               true,
	"system":             true,
}

// ValidateAndNormalizeSlug strictly validates an app slug against SQL injection and
// returns its safe PostgreSQL identifier suffix (hyphens normalized to underscores).
func ValidateAndNormalizeSlug(slug string) (string, error) {
	if !reStrictSlug.MatchString(slug) {
		return "", fmt.Errorf("invalid app slug %q: must match lowercase [a-z][a-z0-9_-]* without special characters", slug)
	}
	if strings.Contains(slug, "--") || strings.Contains(slug, "__") {
		return "", fmt.Errorf("invalid app slug %q: repeated separators are not allowed", slug)
	}

	norm := strings.ReplaceAll(slug, "-", "_")
	if strings.HasPrefix(norm, "pg_") || reservedSlugs[norm] {
		return "", fmt.Errorf("app slug %q is reserved", slug)
	}

	roleName := "fdbase_app_" + norm
	if len(roleName) > MaxPGIdentifierLen {
		return "", fmt.Errorf("derived role name %q exceeds PostgreSQL %d-byte identifier limit", roleName, MaxPGIdentifierLen)
	}
	return norm, nil
}

// BuildProvisionPlan generates an idempotent, least-privilege PostgreSQL provisioning plan
// for an L2/L3 extension/app.
//
// Security invariants enforced:
//   - Strict slug validation against SQL injection and reserved names;
//   - Role `fdbase_app_<slug>` created with NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
//   - No SUPERUSER and no CREATE EXTENSION privileges are ever granted;
//   - `REVOKE ALL ON SCHEMA public FROM fdbase_app_<slug>` isolates the app from core microkernel tables;
//   - Role search_path pinned to `app_<slug>`, with explicit CONNECTION LIMIT and statement_timeout.
func BuildProvisionPlan(slug, password string, connLimit, stmtTimeoutSec int) (*ProvisionPlan, error) {
	norm, err := ValidateAndNormalizeSlug(slug)
	if err != nil {
		return nil, err
	}
	if err := validatePassword(password); err != nil {
		return nil, err
	}
	if connLimit <= 0 || connLimit > MaxConnLimit {
		return nil, fmt.Errorf("connLimit %d must be between 1 and %d", connLimit, MaxConnLimit)
	}
	if stmtTimeoutSec <= 0 || stmtTimeoutSec > MaxStmtTimeoutSec {
		return nil, fmt.Errorf("stmtTimeoutSec %d must be between 1 and %d", stmtTimeoutSec, MaxStmtTimeoutSec)
	}

	roleName := "fdbase_app_" + norm
	schemaName := "app_" + norm

	// Choose a dollar-quote tag guaranteed not to appear inside password so the DO block
	// is 100% immune to dollar-quote breakout attacks.
	doTag := safeDollarTag(password)
	escapedPwd := escapeSQLLiteral(password)

	roleBlock := fmt.Sprintf(
		`DO %s
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '%s') THEN
        CREATE ROLE %s WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS CONNECTION LIMIT %d PASSWORD '%s';
    ELSE
        ALTER ROLE %s WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS CONNECTION LIMIT %d PASSWORD '%s';
    END IF;
END
%s;`,
		doTag,
		roleName,
		roleName, connLimit, escapedPwd,
		roleName, connLimit, escapedPwd,
		doTag,
	)

	stmts := []string{
		roleBlock,
		fmt.Sprintf("CREATE SCHEMA IF NOT EXISTS %s AUTHORIZATION %s;", schemaName, roleName),
		fmt.Sprintf("REVOKE ALL ON SCHEMA public FROM %s;", roleName),
		fmt.Sprintf("REVOKE CREATE ON SCHEMA public FROM %s;", roleName),
		fmt.Sprintf("GRANT USAGE, CREATE ON SCHEMA %s TO %s;", schemaName, roleName),
		fmt.Sprintf("GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %s TO %s;", schemaName, roleName),
		fmt.Sprintf("GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA %s TO %s;", schemaName, roleName),
		fmt.Sprintf("ALTER DEFAULT PRIVILEGES IN SCHEMA %s GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %s;", schemaName, roleName),
		fmt.Sprintf("ALTER DEFAULT PRIVILEGES IN SCHEMA %s GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO %s;", schemaName, roleName),
		fmt.Sprintf("ALTER ROLE %s SET search_path = %s;", roleName, schemaName),
		fmt.Sprintf("ALTER ROLE %s SET statement_timeout = '%ds';", roleName, stmtTimeoutSec),
		fmt.Sprintf("ALTER ROLE %s SET lock_timeout = '5s';", roleName),
	}

	return &ProvisionPlan{
		Slug:           slug,
		NormalizedSlug: norm,
		RoleName:       roleName,
		SchemaName:     schemaName,
		ConnLimit:      connLimit,
		StmtTimeoutSec: stmtTimeoutSec,
		Statements:     stmts,
	}, nil
}

// BuildDisableRoleSQL generates an idempotent SQL statement that revokes LOGIN capability
// from an app's isolated role without dropping its schema data.
func BuildDisableRoleSQL(slug string) (string, error) {
	norm, err := ValidateAndNormalizeSlug(slug)
	if err != nil {
		return "", err
	}
	roleName := "fdbase_app_" + norm
	return fmt.Sprintf(
		"DO $fdbase_disable$ BEGIN IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '%s') THEN ALTER ROLE %s WITH NOLOGIN CONNECTION LIMIT 0; END IF; END $fdbase_disable$;",
		roleName, roleName,
	), nil
}

func validatePassword(password string) error {
	if len(password) < MinPasswordLength {
		return fmt.Errorf("password length %d is below minimum required %d characters", len(password), MinPasswordLength)
	}
	if strings.ContainsRune(password, '\x00') {
		return errors.New("password must not contain NUL bytes")
	}
	if strings.ContainsAny(password, "\r\n") {
		return errors.New("password must not contain newline characters")
	}
	return nil
}

func escapeSQLLiteral(s string) string {
	return strings.ReplaceAll(s, "'", "''")
}

func safeDollarTag(payload string) string {
	for i := 0; ; i++ {
		tag := fmt.Sprintf("$fdbase_iso_%d$", i)
		if !strings.Contains(payload, tag) {
			return tag
		}
	}
}
