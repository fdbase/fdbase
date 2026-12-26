package appkit

import (
	"fmt"
	"regexp"
	"strings"
)

// MigrationLintIssue reports a single static SQL security or multi-tenant isolation violation.
type MigrationLintIssue struct {
	Rule    string `json:"rule"`
	Table   string `json:"table,omitempty"`
	Message string `json:"message"`
}

func (i MigrationLintIssue) Error() string {
	if i.Table != "" {
		return fmt.Sprintf("[%s] table %s: %s", i.Rule, i.Table, i.Message)
	}
	return fmt.Sprintf("[%s] %s", i.Rule, i.Message)
}

var (
	reCreateSchema = regexp.MustCompile(`(?is)\bCREATE\s+SCHEMA\s+IF\s+NOT\s+EXISTS\s+"?([a-z][a-z0-9_]*)"?`)
	reCreateTable  = regexp.MustCompile(`(?is)\bCREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"?([a-z][a-z0-9_]*)"?\.)?"?([a-z][a-z0-9_]*)"?\s*\(`)
	reEnableRLS    = regexp.MustCompile(`(?is)\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:"?[a-z][a-z0-9_]*"?\.)?"?([a-z][a-z0-9_]*)"?\s+ENABLE\s+ROW\s+LEVEL\s+SECURITY`)
	reForceRLS     = regexp.MustCompile(`(?is)\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:"?[a-z][a-z0-9_]*"?\.)?"?([a-z][a-z0-9_]*)"?\s+FORCE\s+ROW\s+LEVEL\s+SECURITY`)
	reCreatePolicy = regexp.MustCompile(`(?is)\bCREATE\s+POLICY\s+[^\s]+\s+ON\s+(?:"?[a-z][a-z0-9_]*"?\.)?"?([a-z][a-z0-9_]*)"?`)
	reForbiddenSQL = []*struct {
		rule string
		re   *regexp.Regexp
		msg  string
	}{
		{"sql.no_drop_table", regexp.MustCompile(`(?is)\bDROP\s+TABLE\b`), "DROP TABLE is forbidden in plugin migrations (zero-data-loss invariant)"},
		{"sql.no_truncate", regexp.MustCompile(`(?is)\bTRUNCATE\s+TABLE\b`), "TRUNCATE TABLE is forbidden in plugin migrations"},
		{"sql.no_role_change", regexp.MustCompile(`(?is)\b(SET|RESET|ALTER|CREATE|DROP)\s+(LOCAL\s+)?ROLE\b`), "role manipulation statements are forbidden in plugin migrations"},
		{"sql.no_security_definer", regexp.MustCompile(`(?is)\bSECURITY\s+DEFINER\b`), "SECURITY DEFINER functions are forbidden in plugin migrations"},
		{"sql.no_copy_program", regexp.MustCompile(`(?is)\bCOPY\b[^;]*\bPROGRAM\b`), "COPY ... PROGRAM is forbidden in plugin migrations"},
	}
	reColOrgID   = regexp.MustCompile(`(?im)(?:^|[,(\s])"?org_id"?\s+(?:text|uuid|varchar|character\s+varying)\b`)
	reColSpaceID = regexp.MustCompile(`(?im)(?:^|[,(\s])"?space_id"?\s+(?:text|uuid|varchar|character\s+varying)\b`)
)

// ExpectedAppSchema returns the canonical PostgreSQL schema name (`app_<snake_slug>`) for pluginSlug.
func ExpectedAppSchema(pluginSlug string) string {
	s := strings.ToLower(strings.TrimSpace(pluginSlug))
	s = strings.ReplaceAll(s, "-", "_")
	if strings.HasPrefix(s, "app_") {
		return s
	}
	return "app_" + s
}

// LintMigrationSQL statically parses and audits a plugin SQL migration script for:
//  1. Mandatory `CREATE SCHEMA IF NOT EXISTS app_<snake_slug>`
//  2. Forbidden destructive / privilege-escalation DDL (`DROP TABLE`, `SET ROLE`, `SECURITY DEFINER`, etc.)
//  3. Schema containment (no `public.*` or cross-plugin `app_*` tables)
//  4. Mandatory `org_id` & `space_id` tenant columns on every business table (excluding `schema_migrations`)
//  5. Mandatory `ENABLE ROW LEVEL SECURITY`, `FORCE ROW LEVEL SECURITY`, and `CREATE POLICY` per business table
//     bound to `current_setting('fdbase.org_id', true)` / `fdbase.space_id`.
func LintMigrationSQL(pluginSlug, sqlText string) []MigrationLintIssue {
	expectedSchema := ExpectedAppSchema(pluginSlug)
	cleaned := stripSQLComments(sqlText)
	var issues []MigrationLintIssue

	// 1. Check CREATE SCHEMA IF NOT EXISTS app_<slug>.
	schemaMatches := reCreateSchema.FindAllStringSubmatch(cleaned, -1)
	hasExpectedSchema := false
	for _, m := range schemaMatches {
		if len(m) > 1 && strings.EqualFold(m[1], expectedSchema) {
			hasExpectedSchema = true
			break
		}
	}
	if !hasExpectedSchema {
		issues = append(issues, MigrationLintIssue{
			Rule:    "sql.create_schema_required",
			Message: fmt.Sprintf("migration must include CREATE SCHEMA IF NOT EXISTS %s", expectedSchema),
		})
	}

	// 2. Check forbidden statements.
	for _, rule := range reForbiddenSQL {
		if rule.re.MatchString(cleaned) {
			issues = append(issues, MigrationLintIssue{
				Rule:    rule.rule,
				Message: rule.msg,
			})
		}
	}

	// 3. Collect RLS declarations across the migration file.
	enabledRLS := map[string]bool{}
	for _, m := range reEnableRLS.FindAllStringSubmatch(cleaned, -1) {
		enabledRLS[strings.ToLower(m[1])] = true
	}
	forcedRLS := map[string]bool{}
	for _, m := range reForceRLS.FindAllStringSubmatch(cleaned, -1) {
		forcedRLS[strings.ToLower(m[1])] = true
	}
	hasPolicy := map[string]bool{}
	for _, m := range reCreatePolicy.FindAllStringSubmatch(cleaned, -1) {
		hasPolicy[strings.ToLower(m[1])] = true
	}

	// 4. Inspect each CREATE TABLE block by balanced parentheses.
	tableLocs := reCreateTable.FindAllStringSubmatchIndex(cleaned, -1)
	businessTables := 0
	for _, loc := range tableLocs {
		schemaPart := ""
		if loc[2] >= 0 && loc[3] >= 0 {
			schemaPart = strings.ToLower(cleaned[loc[2]:loc[3]])
		}
		tableName := strings.ToLower(cleaned[loc[4]:loc[5]])
		if schemaPart != "" && schemaPart != expectedSchema {
			issues = append(issues, MigrationLintIssue{
				Rule:    "sql.schema_isolation",
				Table:   schemaPart + "." + tableName,
				Message: fmt.Sprintf("table must reside in %s, not %s", expectedSchema, schemaPart),
			})
		}
		if tableName == "schema_migrations" {
			continue
		}
		businessTables++

		// Extract balanced (...) body of CREATE TABLE.
		openIdx := loc[1] - 1
		body := extractBalancedParenBody(cleaned, openIdx)
		if !reColOrgID.MatchString(body) {
			issues = append(issues, MigrationLintIssue{
				Rule:    "sql.tenant_org_id_required",
				Table:   tableName,
				Message: "business table must declare org_id TEXT/UUID column for multi-tenant isolation",
			})
		}
		if !reColSpaceID.MatchString(body) {
			issues = append(issues, MigrationLintIssue{
				Rule:    "sql.tenant_space_id_required",
				Table:   tableName,
				Message: "business table must declare space_id TEXT/UUID column for multi-space isolation",
			})
		}
		if !enabledRLS[tableName] {
			issues = append(issues, MigrationLintIssue{
				Rule:    "sql.enable_rls_required",
				Table:   tableName,
				Message: fmt.Sprintf("business table must execute ALTER TABLE %s.%s ENABLE ROW LEVEL SECURITY", expectedSchema, tableName),
			})
		}
		if !forcedRLS[tableName] {
			issues = append(issues, MigrationLintIssue{
				Rule:    "sql.force_rls_required",
				Table:   tableName,
				Message: fmt.Sprintf("business table must execute ALTER TABLE %s.%s FORCE ROW LEVEL SECURITY", expectedSchema, tableName),
			})
		}
		if !hasPolicy[tableName] {
			issues = append(issues, MigrationLintIssue{
				Rule:    "sql.rls_policy_required",
				Table:   tableName,
				Message: fmt.Sprintf("business table must define a CREATE POLICY ON %s.%s bound to fdbase.org_id/space_id", expectedSchema, tableName),
			})
		}
	}

	if businessTables > 0 && !strings.Contains(cleaned, "fdbase.org_id") {
		issues = append(issues, MigrationLintIssue{
			Rule:    "sql.rls_setting_required",
			Message: "RLS policies must reference current_setting('fdbase.org_id', true)",
		})
	}

	return issues
}

// ValidateMigrationSQL returns a joined error if LintMigrationSQL finds any violation.
func ValidateMigrationSQL(pluginSlug, sqlText string) error {
	issues := LintMigrationSQL(pluginSlug, sqlText)
	if len(issues) == 0 {
		return nil
	}
	msgs := make([]string, len(issues))
	for i, iss := range issues {
		msgs[i] = iss.Error()
	}
	return fmt.Errorf("appkit migration lint failed (%d issues): %s", len(issues), strings.Join(msgs, "; "))
}

func stripSQLComments(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	n := len(s)
	inSingle := false
	for i := 0; i < n; i++ {
		if !inSingle && i+1 < n && s[i] == '-' && s[i+1] == '-' {
			for i < n && s[i] != '\n' {
				i++
			}
			if i < n {
				b.WriteByte('\n')
			}
			continue
		}
		if !inSingle && i+1 < n && s[i] == '/' && s[i+1] == '*' {
			i += 2
			for i+1 < n && !(s[i] == '*' && s[i+1] == '/') {
				i++
			}
			i++
			b.WriteByte(' ')
			continue
		}
		if s[i] == '\'' {
			if inSingle && i+1 < n && s[i+1] == '\'' {
				b.WriteString("''")
				i++
				continue
			}
			inSingle = !inSingle
		}
		b.WriteByte(s[i])
	}
	return b.String()
}

func extractBalancedParenBody(s string, openIdx int) string {
	if openIdx < 0 || openIdx >= len(s) || s[openIdx] != '(' {
		return ""
	}
	depth := 0
	inSingle := false
	for i := openIdx; i < len(s); i++ {
		c := s[i]
		if c == '\'' {
			if inSingle && i+1 < len(s) && s[i+1] == '\'' {
				i++
				continue
			}
			inSingle = !inSingle
			continue
		}
		if inSingle {
			continue
		}
		switch c {
		case '(':
			depth++
		case ')':
			depth--
			if depth == 0 {
				return s[openIdx+1 : i]
			}
		}
	}
	return s[openIdx+1:]
}
