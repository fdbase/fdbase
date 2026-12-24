package storage

import (
	"fmt"
	"regexp"
	"strings"
)

// MigrationLintViolation describes an Expand-and-Contract violation in an embedded SQL migration.
type MigrationLintViolation struct {
	File    string
	Rule    string
	Message string
	Snippet string
}

func (v MigrationLintViolation) String() string {
	return fmt.Sprintf("%s [%s]: %s (%s)", v.File, v.Rule, v.Message, v.Snippet)
}

var (
	reDropTable            = regexp.MustCompile(`(?i)\bDROP\s+TABLE\b`)
	reDropColumn           = regexp.MustCompile(`(?i)\bDROP\s+COLUMN\b`)
	reAlterColumnType      = regexp.MustCompile(`(?i)\bALTER\s+(?:COLUMN\s+)?(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)\s+(?:SET\s+DATA\s+)?TYPE\b`)
	reTruncate             = regexp.MustCompile(`(?i)\bTRUNCATE\b(?:\s+TABLE\b|\s+(?:ONLY\s+)?(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*))`)
	reAddColumnStart       = regexp.MustCompile(`(?i)\bADD\s+COLUMN\b`)
	reNotNull              = regexp.MustCompile(`(?i)\bNOT\s+NULL\b`)
	reDefault              = regexp.MustCompile(`(?i)\bDEFAULT\b`)
	reGeneratedAlways = regexp.MustCompile(`(?i)\bGENERATED\s+(?:ALWAYS|BY\s+DEFAULT)\b`)
	reConcurrently    = regexp.MustCompile(`(?i)\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\b`)
)

// LintMigrationSQL validates a PostgreSQL migration SQL file against FDBase's
// Expand-and-Contract safety rules:
//
// Unless the file explicitly declares `-- fdbase:risk=breaking`, the following destructive or
// lock-heavy operations are rejected:
//   - DROP TABLE
//   - DROP COLUMN
//   - ALTER COLUMN ... [SET DATA] TYPE
//   - TRUNCATE
//   - ADD COLUMN ... NOT NULL without DEFAULT (or GENERATED)
//
// Additionally, CREATE [UNIQUE] INDEX CONCURRENTLY always requires `-- fdbase:no-tx` so the
// runner executes it outside an explicit transaction block.
func LintMigrationSQL(filename, sql string) []MigrationLintViolation {
	directives := ParseMigrationDirectives(sql)
	isBreaking := strings.EqualFold(directives.Risk, "breaking")
	cleaned := stripSQLCommentsAndLiterals(sql)

	var violations []MigrationLintViolation

	// Rule: CREATE [UNIQUE] INDEX CONCURRENTLY must declare -- fdbase:no-tx.
	if m := reConcurrently.FindString(cleaned); m != "" && !directives.NoTx {
		violations = append(violations, MigrationLintViolation{
			File:    filename,
			Rule:    "CONCURRENTLY_REQUIRES_NO_TX",
			Message: "CREATE INDEX CONCURRENTLY cannot run inside a transaction block; add '-- fdbase:no-tx' header directive",
			Snippet: collapseSpaces(m),
		})
	}

	if isBreaking {
		return violations
	}

	for _, stmt := range SplitSQLStatements(cleaned) {
		norm := collapseSpaces(stmt)

		if loc := reDropTable.FindStringIndex(stmt); loc != nil {
			violations = append(violations, MigrationLintViolation{
				File:    filename,
				Rule:    "FORBIDDEN_DROP_TABLE",
				Message: "DROP TABLE violates Expand-and-Contract unless annotated with '-- fdbase:risk=breaking'",
				Snippet: snippetAround(norm, 120),
			})
		}

		if loc := reDropColumn.FindStringIndex(stmt); loc != nil {
			violations = append(violations, MigrationLintViolation{
				File:    filename,
				Rule:    "FORBIDDEN_DROP_COLUMN",
				Message: "DROP COLUMN violates Expand-and-Contract unless annotated with '-- fdbase:risk=breaking'",
				Snippet: snippetAround(norm, 120),
			})
		}

		if loc := reAlterColumnType.FindStringIndex(stmt); loc != nil {
			violations = append(violations, MigrationLintViolation{
				File:    filename,
				Rule:    "FORBIDDEN_ALTER_COLUMN_TYPE",
				Message: "ALTER COLUMN ... TYPE rewrites table / breaks older binaries unless annotated with '-- fdbase:risk=breaking'",
				Snippet: snippetAround(norm, 120),
			})
		}

		if hasDestructiveTruncate(stmt) {
			violations = append(violations, MigrationLintViolation{
				File:    filename,
				Rule:    "FORBIDDEN_TRUNCATE",
				Message: "TRUNCATE is destructive and forbidden unless annotated with '-- fdbase:risk=breaking'",
				Snippet: snippetAround(norm, 120),
			})
		}

		// Inspect each ADD COLUMN clause within ALTER TABLE statements for NOT NULL without DEFAULT.
		for _, clause := range extractAddColumnClauses(stmt) {
			if reNotNull.MatchString(clause) && !reDefault.MatchString(clause) && !reGeneratedAlways.MatchString(clause) {
				violations = append(violations, MigrationLintViolation{
					File:    filename,
					Rule:    "ADD_COLUMN_NOT_NULL_WITHOUT_DEFAULT",
					Message: "ADD COLUMN ... NOT NULL must specify a DEFAULT value (or annotate '-- fdbase:risk=breaking')",
					Snippet: snippetAround(collapseSpaces(clause), 120),
				})
			}
		}
	}

	return violations
}

// extractAddColumnClauses splits an ALTER TABLE statement into top-level comma-separated
// clauses and returns every clause containing `ADD COLUMN`.
func extractAddColumnClauses(stmt string) []string {
	if !reAddColumnStart.MatchString(stmt) {
		return nil
	}
	parts := splitTopLevelCommas(stmt)
	var out []string
	for _, p := range parts {
		if idx := reAddColumnStart.FindStringIndex(p); idx != nil {
			clause := strings.TrimSpace(p[idx[0]:])
			if clause != "" {
				out = append(out, clause)
			}
		}
	}
	return out
}

func splitTopLevelCommas(s string) []string {
	var parts []string
	var cur strings.Builder
	depth := 0
	for i := 0; i < len(s); i++ {
		ch := s[i]
		switch ch {
		case '(':
			depth++
			cur.WriteByte(ch)
		case ')':
			if depth > 0 {
				depth--
			}
			cur.WriteByte(ch)
		case ',':
			if depth == 0 {
				parts = append(parts, cur.String())
				cur.Reset()
				continue
			}
			cur.WriteByte(ch)
		default:
			cur.WriteByte(ch)
		}
	}
	if cur.Len() > 0 {
		parts = append(parts, cur.String())
	}
	return parts
}

// stripSQLCommentsAndLiterals removes `--` comments and `/* ... */` block comments and
// replaces single-quoted and benign dollar-quoted string constants with empty `''` literals so
// keywords inside comments or string constants never trigger false-positive lint matches.
// Executable DO [LANGUAGE <lang>] $tag$...$tag$ and EXECUTE $tag$...$tag$ blocks are
// recursively unwrapped and stripped so destructive DDL hidden inside anonymous code blocks
// is still inspected by LintMigrationSQL and core migration purity checks.
func stripSQLCommentsAndLiterals(sql string) string {
	var b strings.Builder
	b.Grow(len(sql))
	n := len(sql)
	i := 0

	for i < n {
		ch := sql[i]

		// Line comment.
		if ch == '-' && i+1 < n && sql[i+1] == '-' {
			i += 2
			for i < n && sql[i] != '\n' {
				i++
			}
			b.WriteByte(' ')
			continue
		}

		// Block comment (nested).
		if ch == '/' && i+1 < n && sql[i+1] == '*' {
			depth := 1
			i += 2
			for i < n && depth > 0 {
				if sql[i] == '/' && i+1 < n && sql[i+1] == '*' {
					depth++
					i += 2
					continue
				}
				if sql[i] == '*' && i+1 < n && sql[i+1] == '/' {
					depth--
					i += 2
					continue
				}
				i++
			}
			b.WriteByte(' ')
			continue
		}

		// Single-quoted literal -> ''
		if ch == '\'' {
			i++
			for i < n {
				if sql[i] == '\'' {
					if i+1 < n && sql[i+1] == '\'' {
						i += 2
						continue
					}
					i++
					break
				}
				i++
			}
			b.WriteString("''")
			continue
		}

		// Double-quoted identifier: keep verbatim so column/table names stay intact.
		if ch == '"' {
			start := i
			i++
			for i < n {
				if sql[i] == '"' {
					if i+1 < n && sql[i+1] == '"' {
						i += 2
						continue
					}
					i++
					break
				}
				i++
			}
			b.WriteString(sql[start:i])
			continue
		}

		// Dollar-quoted block: unwrap executable DO / EXECUTE blocks so destructive DDL
		// inside them is inspected; replace benign string literals (e.g. DEFAULT $$...$$) with ''.
		if ch == '$' {
			if tag, ok := matchDollarTag(sql[i:]); ok {
				bodyStart := i + len(tag)
				endIdx := strings.Index(sql[bodyStart:], tag)
				var body string
				if endIdx < 0 {
					body = sql[bodyStart:]
					i = n
				} else {
					body = sql[bodyStart : bodyStart+endIdx]
					i = bodyStart + endIdx + len(tag)
				}
				if isExecutableDollarQuote(b.String()) {
					b.WriteByte(' ')
					b.WriteString(stripSQLCommentsAndLiterals(body))
					b.WriteByte(' ')
				} else {
					b.WriteString("''")
				}
				continue
			}
		}

		b.WriteByte(ch)
		i++
	}
	return b.String()
}

func collapseSpaces(s string) string {
	return strings.Join(strings.Fields(s), " ")
}

func snippetAround(s string, maxLen int) string {
	if len(s) <= maxLen {
		return s
	}
	return s[:maxLen] + "..."
}

func isExecutableDollarQuote(prefix string) bool {
	tok1, rest1 := popTrailingSQLToken(prefix)
	if tok1 == "" {
		return false
	}
	if strings.EqualFold(tok1, "DO") || strings.EqualFold(tok1, "EXECUTE") {
		return true
	}
	tok2, rest2 := popTrailingSQLToken(rest1)
	if strings.EqualFold(tok2, "LANGUAGE") {
		tok3, _ := popTrailingSQLToken(rest2)
		if strings.EqualFold(tok3, "DO") {
			return true
		}
	}
	return false
}

func popTrailingSQLToken(s string) (string, string) {
	end := len(s)
	for end > 0 && isSQLSpace(s[end-1]) {
		end--
	}
	if end == 0 {
		return "", ""
	}
	if s[end-1] == '"' {
		start := end - 2
		for start >= 0 {
			if s[start] == '"' {
				if start > 0 && s[start-1] == '"' {
					start -= 2
					continue
				}
				return s[start:end], s[:start]
			}
			start--
		}
		return "", s[:end]
	}
	start := end
	for start > 0 && isSQLIdentByte(s[start-1]) {
		start--
	}
	if start == end {
		return "", s[:end]
	}
	return s[start:end], s[:start]
}

func isSQLSpace(b byte) bool {
	return b == ' ' || b == '\t' || b == '\n' || b == '\r' || b == '\f' || b == '\v'
}

func isSQLIdentByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '_' || b == '$'
}

func hasDestructiveTruncate(stmt string) bool {
	locs := reTruncate.FindAllStringIndex(stmt, -1)
	for _, loc := range locs {
		prev, _ := popTrailingSQLToken(stmt[:loc[0]])
		if strings.EqualFold(prev, "BEFORE") || strings.EqualFold(prev, "AFTER") ||
			strings.EqualFold(prev, "OR") || strings.EqualFold(prev, "OF") {
			continue
		}
		fields := strings.Fields(stmt[loc[0]:loc[1]])
		if len(fields) >= 2 && strings.EqualFold(fields[1], "ON") {
			continue
		}
		return true
	}
	return false
}
