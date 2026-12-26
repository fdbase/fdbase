package devstudio

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
)

const (
	// MinAppPGPasswordLength prevents trivially weak passwords for isolated app roles.
	MinAppPGPasswordLength = 12
	// MaxAppPGConnLimit caps per-app connection pools so an L2/L3 app cannot starve PG17.
	MaxAppPGConnLimit = 100
	// MaxAppPGStmtTimeoutSec caps query execution duration for isolated app roles.
	MaxAppPGStmtTimeoutSec = 300
	// MaxPGIdentifierLen is PostgreSQL NAMEDATALEN - 1.
	MaxPGIdentifierLen = 63
)

// ProvisionPlan holds the deterministic, idempotent SQL plan to isolate an app
// into its own restricted PostgreSQL role (`role_app_<slug>`) and schema (`app_<slug>`).
type ProvisionPlan struct {
	Slug           string   `json:"slug"`
	NormalizedSlug string   `json:"normalized_slug"`
	RoleName       string   `json:"role_name"`
	SchemaName     string   `json:"schema_name"`
	ConnLimit      int      `json:"conn_limit"`
	StmtTimeoutSec int      `json:"stmt_timeout_sec"`
	Statements     []string `json:"statements"`
}

var reStrictAppSlug = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,38}[a-z0-9]$|^[a-z]$`)

var reservedAppSlugs = map[string]bool{
	"public":             true,
	"postgres":           true,
	"fdbase":             true,
	"pg_catalog":         true,
	"information_schema": true,
	"template0":          true,
	"template1":          true,
	"admin":              true,
	"root":               true,
	"system":             true,
}

// ValidateAndNormalizeAppSlug strictly validates an app slug against SQL injection and
// returns its safe PostgreSQL identifier suffix (hyphens normalized to underscores).
func ValidateAndNormalizeAppSlug(slug string) (string, error) {
	if !reStrictAppSlug.MatchString(slug) {
		return "", fmt.Errorf("invalid app slug %q: must match lowercase [a-z][a-z0-9_-]* without special characters", slug)
	}
	if strings.Contains(slug, "--") || strings.Contains(slug, "__") {
		return "", fmt.Errorf("invalid app slug %q: repeated separators are not allowed", slug)
	}

	norm := strings.ReplaceAll(slug, "-", "_")
	if strings.HasPrefix(norm, "pg_") || reservedAppSlugs[norm] {
		return "", fmt.Errorf("app slug %q is reserved", slug)
	}

	roleName := "role_app_" + norm
	if len(roleName) > MaxPGIdentifierLen {
		return "", fmt.Errorf("derived role name %q exceeds PostgreSQL %d-byte identifier limit", roleName, MaxPGIdentifierLen)
	}
	return norm, nil
}

// BuildAppProvisionPlan generates an idempotent, least-privilege PostgreSQL provisioning plan
// for an L2/L3 extension/app.
func BuildAppProvisionPlan(slug, password string, connLimit, stmtTimeoutSec int) (*ProvisionPlan, error) {
	norm, err := ValidateAndNormalizeAppSlug(slug)
	if err != nil {
		return nil, err
	}
	if err := validateAppPGPassword(password); err != nil {
		return nil, err
	}
	if connLimit <= 0 || connLimit > MaxAppPGConnLimit {
		return nil, fmt.Errorf("connLimit %d must be between 1 and %d", connLimit, MaxAppPGConnLimit)
	}
	if stmtTimeoutSec <= 0 || stmtTimeoutSec > MaxAppPGStmtTimeoutSec {
		return nil, fmt.Errorf("stmtTimeoutSec %d must be between 1 and %d", stmtTimeoutSec, MaxAppPGStmtTimeoutSec)
	}

	roleName := "role_app_" + norm
	schemaName := "app_" + norm

	doTag := safeAppDollarTag(password)
	escapedPwd := strings.ReplaceAll(password, "'", "''")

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
		"REVOKE USAGE ON SCHEMA public FROM PUBLIC;",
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

// BuildAppDisableRoleSQL generates an idempotent SQL statement that revokes LOGIN capability
// from an app's isolated role without dropping its schema data.
func BuildAppDisableRoleSQL(slug string) (string, error) {
	norm, err := ValidateAndNormalizeAppSlug(slug)
	if err != nil {
		return "", err
	}
	roleName := "role_app_" + norm
	return fmt.Sprintf(
		"DO $fdbase_disable$ BEGIN IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '%s') THEN ALTER ROLE %s WITH NOLOGIN CONNECTION LIMIT 0; END IF; END $fdbase_disable$;",
		roleName, roleName,
	), nil
}

func validateAppPGPassword(password string) error {
	if len(password) < MinAppPGPasswordLength {
		return fmt.Errorf("password length %d is below minimum required %d characters", len(password), MinAppPGPasswordLength)
	}
	if strings.ContainsRune(password, '\x00') {
		return errors.New("password must not contain NUL bytes")
	}
	if strings.ContainsAny(password, "\r\n") {
		return errors.New("password must not contain newline characters")
	}
	return nil
}

func safeAppDollarTag(payload string) string {
	for i := 0; ; i++ {
		tag := fmt.Sprintf("$fdbase_iso_%d$", i)
		if !strings.Contains(payload, tag) {
			return tag
		}
	}
}
