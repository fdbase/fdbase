package devstudio

import (
	"fmt"
	"strings"
	"unicode"
)

// --- Read-Only SQL Lexer & Whitelist Validator ---

type sqlTokenKind int

const (
	tokWord sqlTokenKind = iota
	tokIdent
	tokString
	tokNumber
	tokPunct
)

type sqlToken struct {
	kind  sqlTokenKind
	raw   string
	upper string
}

var forbiddenSQLKeywords = map[string]bool{
	"INSERT":     true,
	"UPDATE":     true,
	"DELETE":     true,
	"DROP":       true,
	"ALTER":      true,
	"TRUNCATE":   true,
	"COPY":       true,
	"GRANT":      true,
	"REVOKE":     true,
	"CREATE":     true,
	"REPLACE":    true,
	"MERGE":      true,
	"CALL":       true,
	"EXEC":       true,
	"EXECUTE":    true,
	"PREPARE":    true,
	"DEALLOCATE": true,
	"DO":         true,
	"SET":        true,
	"RESET":      true,
	"LOCK":       true,
	"VACUUM":     true,
	"ANALYZE":    true,
	"CLUSTER":    true,
	"REINDEX":    true,
	"COMMENT":    true,
	"IMPORT":     true,
	"LOAD":       true,
	"INTO":       true,
	"LISTEN":     true,
	"NOTIFY":     true,
	"EXPLAIN":    true,
	"SHOW":       true,
	"SECURITY":   true,
}

var forbiddenSQLFunctions = map[string]bool{
	"PG_READ_FILE":              true,
	"PG_READ_BINARY_FILE":       true,
	"PG_LS_DIR":                 true,
	"PG_STAT_FILE":              true,
	"LO_IMPORT":                 true,
	"LO_EXPORT":                 true,
	"LO_GET":                    true,
	"LO_PUT":                    true,
	"DBLINK":                    true,
	"DBLINK_EXEC":               true,
	"DBLINK_CONNECT":            true,
	"PG_TERMINATE_BACKEND":      true,
	"PG_CANCEL_BACKEND":         true,
	"SET_CONFIG":                true,
	"PG_SLEEP":                  true,
	"QUERY_TO_XML":              true,
	"PG_EXECUTE_SERVER_PROGRAM": true,
	"LOAD_FILE":                 true,
}

var fromClauseTerminators = map[string]bool{
	"WHERE": true, "GROUP": true, "HAVING": true, "ORDER": true, "LIMIT": true,
	"OFFSET": true, "FETCH": true, "UNION": true, "INTERSECT": true, "EXCEPT": true,
	"WINDOW": true, "FOR": true, "JOIN": true, "INNER": true, "LEFT": true,
	"RIGHT": true, "FULL": true, "CROSS": true, "NATURAL": true, "ON": true, "USING": true,
}

var fromFunctionContextKeywords = map[string]bool{
	"EXTRACT": true, "TRIM": true, "SUBSTRING": true, "OVERLAY": true,
}

// ValidateReadOnlySQL strictly validates a read-only ERP SQL query:
//   - Only a single SELECT or WITH ... SELECT statement is allowed;
//   - Multi-statements (semicolons followed by tokens), comments with executable directives,
//     dollar-quoting, DML/DDL/DCL keywords, row locks, and dangerous PG functions are hard-blocked;
//   - Every referenced table in FROM/JOIN clauses (including subqueries and CTE bodies)
//     must appear in `allowedTables`;
//   - Returns a wrapped SQL query enforcing `LIMIT <= rowLimit` (capped at 200).
func ValidateReadOnlySQL(sqlQuery string, allowedTables []string, rowLimit int) (string, []string, error) {
	if rowLimit <= 0 || rowLimit > MaxERPRowLimit {
		rowLimit = MaxERPRowLimit
	}
	trimmed := strings.TrimSpace(sqlQuery)
	if trimmed == "" {
		return "", nil, fmt.Errorf("%w: SQL query must not be empty", ErrUnsafeSQL)
	}

	tokens, cleanSQL, err := lexReadOnlySQL(trimmed)
	if err != nil {
		return "", nil, err
	}
	if len(tokens) == 0 {
		return "", nil, fmt.Errorf("%w: SQL query contains no executable tokens", ErrUnsafeSQL)
	}

	// Reject semicolons anywhere except a single optional trailing semicolon.
	for i, tok := range tokens {
		if tok.kind == tokPunct && tok.raw == ";" {
			if i != len(tokens)-1 {
				return "", nil, fmt.Errorf("%w: multiple SQL statements are forbidden", ErrUnsafeSQL)
			}
		}
	}
	if tokens[len(tokens)-1].kind == tokPunct && tokens[len(tokens)-1].raw == ";" {
		tokens = tokens[:len(tokens)-1]
		cleanSQL = strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(cleanSQL), ";"))
	}
	if len(tokens) == 0 {
		return "", nil, fmt.Errorf("%w: SQL query is empty", ErrUnsafeSQL)
	}

	// Top-level query MUST begin with SELECT or WITH.
	first := tokens[0]
	if first.kind != tokWord || (first.upper != "SELECT" && first.upper != "WITH") {
		return "", nil, fmt.Errorf("%w: only SELECT or WITH ... SELECT queries are allowed (got %q)", ErrUnsafeSQL, first.raw)
	}

	// Verify balanced parentheses, block forbidden keywords/functions, and check outer SELECT for WITH.
	depth := 0
	hasOuterSelect := first.upper == "SELECT"
	for i, tok := range tokens {
		if tok.kind == tokPunct {
			if tok.raw == "(" {
				depth++
			} else if tok.raw == ")" {
				depth--
				if depth < 0 {
					return "", nil, fmt.Errorf("%w: unbalanced closing parenthesis", ErrUnsafeSQL)
				}
			}
			continue
		}
		if tok.kind == tokWord {
			if forbiddenSQLKeywords[tok.upper] {
				return "", nil, fmt.Errorf("%w: forbidden keyword %q", ErrUnsafeSQL, tok.upper)
			}
			if tok.upper == "FOR" && i+1 < len(tokens) {
				next := tokens[i+1]
				if next.kind == tokWord && (next.upper == "UPDATE" || next.upper == "SHARE" || next.upper == "NO" || next.upper == "KEY") {
					return "", nil, fmt.Errorf("%w: row-locking clause FOR %s is forbidden", ErrUnsafeSQL, next.upper)
				}
			}
			if forbiddenSQLFunctions[tok.upper] {
				return "", nil, fmt.Errorf("%w: forbidden function %q", ErrUnsafeSQL, tok.raw)
			}
			if depth == 0 && tok.upper == "SELECT" {
				hasOuterSelect = true
			}
		}
		if tok.kind == tokIdent && forbiddenSQLFunctions[tok.upper] {
			return "", nil, fmt.Errorf("%w: forbidden function %q", ErrUnsafeSQL, tok.raw)
		}
	}
	if depth != 0 {
		return "", nil, fmt.Errorf("%w: unbalanced opening parenthesis", ErrUnsafeSQL)
	}
	if !hasOuterSelect {
		return "", nil, fmt.Errorf("%w: WITH query must terminate in a SELECT statement", ErrUnsafeSQL)
	}

	// Collect CTE names declared via WITH [RECURSIVE] <cte> [(...)] AS (...).
	cteNames := extractCTENames(tokens)

	// Extract all physical tables referenced in FROM / JOIN clauses across main query, CTEs, and subqueries.
	tables, err := extractReferencedTables(tokens, cteNames)
	if err != nil {
		return "", nil, err
	}

	// Enforce allowed_tables whitelist.
	allowedSet := make(map[string]bool, len(allowedTables))
	for _, t := range allowedTables {
		norm := strings.ToLower(strings.TrimSpace(t))
		if norm != "" {
			allowedSet[norm] = true
		}
	}
	for _, ref := range tables {
		if !isTableWhitelisted(ref, allowedSet) {
			return "", nil, fmt.Errorf("%w: table %q is not in allowed_tables", ErrTableNotAllowed, ref)
		}
	}

	wrappedSQL := fmt.Sprintf("SELECT * FROM (%s) AS _fdbase_erp_q LIMIT %d", cleanSQL, rowLimit)
	return wrappedSQL, tables, nil
}

func lexReadOnlySQL(src string) ([]sqlToken, string, error) {
	var (
		tokens []sqlToken
		clean  strings.Builder
		n      = len(src)
		i      = 0
	)

	for i < n {
		c := src[i]

		// Whitespace
		if c == ' ' || c == '\t' || c == '\n' || c == '\r' {
			clean.WriteByte(' ')
			i++
			continue
		}

		// Line comment -- ...
		if c == '-' && i+1 < n && src[i+1] == '-' {
			i += 2
			for i < n && src[i] != '\n' {
				i++
			}
			clean.WriteByte(' ')
			continue
		}

		// Block comment /* ... */ (reject MySQL executable comments /*! ... */ and unclosed comments)
		if c == '/' && i+1 < n && src[i+1] == '*' {
			if i+2 < n && src[i+2] == '!' {
				return nil, "", fmt.Errorf("%w: executable SQL comments (/*! ... */) are forbidden", ErrUnsafeSQL)
			}
			depth := 1
			i += 2
			for i < n && depth > 0 {
				if src[i] == '/' && i+1 < n && src[i+1] == '*' {
					depth++
					i += 2
					continue
				}
				if src[i] == '*' && i+1 < n && src[i+1] == '/' {
					depth--
					i += 2
					continue
				}
				i++
			}
			if depth != 0 {
				return nil, "", fmt.Errorf("%w: unclosed block comment", ErrUnsafeSQL)
			}
			clean.WriteByte(' ')
			continue
		}

		// Dollar-quoting ($$ or $tag$) is forbidden in read-only ERP queries.
		if c == '$' {
			return nil, "", fmt.Errorf("%w: dollar-quoted strings and positional parameters are forbidden", ErrUnsafeSQL)
		}

		// Single-quoted string literal (including E'...')
		if c == '\'' || ((c == 'E' || c == 'e') && i+1 < n && src[i+1] == '\'') {
			start := i
			escaped := false
			if c == 'E' || c == 'e' {
				escaped = true
				i++
			}
			i++ // skip opening '
			closed := false
			for i < n {
				if escaped && src[i] == '\\' && i+1 < n {
					i += 2
					continue
				}
				if src[i] == '\'' {
					if i+1 < n && src[i+1] == '\'' {
						i += 2
						continue
					}
					i++
					closed = true
					break
				}
				i++
			}
			if !closed {
				return nil, "", fmt.Errorf("%w: unterminated string literal", ErrUnsafeSQL)
			}
			raw := src[start:i]
			clean.WriteString(raw)
			tokens = append(tokens, sqlToken{kind: tokString, raw: raw})
			continue
		}

		// Double-quoted identifier
		if c == '"' {
			start := i
			i++
			var ident strings.Builder
			closed := false
			for i < n {
				if src[i] == '"' {
					if i+1 < n && src[i+1] == '"' {
						ident.WriteByte('"')
						i += 2
						continue
					}
					i++
					closed = true
					break
				}
				ident.WriteByte(src[i])
				i++
			}
			if !closed {
				return nil, "", fmt.Errorf("%w: unterminated quoted identifier", ErrUnsafeSQL)
			}
			clean.WriteString(src[start:i])
			val := ident.String()
			tokens = append(tokens, sqlToken{kind: tokIdent, raw: val, upper: strings.ToUpper(val)})
			continue
		}

		// Backtick identifier
		if c == '`' {
			start := i
			i++
			var ident strings.Builder
			closed := false
			for i < n {
				if src[i] == '`' {
					if i+1 < n && src[i+1] == '`' {
						ident.WriteByte('`')
						i += 2
						continue
					}
					i++
					closed = true
					break
				}
				ident.WriteByte(src[i])
				i++
			}
			if !closed {
				return nil, "", fmt.Errorf("%w: unterminated backtick identifier", ErrUnsafeSQL)
			}
			clean.WriteString(src[start:i])
			val := ident.String()
			tokens = append(tokens, sqlToken{kind: tokIdent, raw: val, upper: strings.ToUpper(val)})
			continue
		}

		// Word / unquoted identifier
		if unicode.IsLetter(rune(c)) || c == '_' {
			start := i
			i++
			for i < n && (unicode.IsLetter(rune(src[i])) || unicode.IsDigit(rune(src[i])) || src[i] == '_') {
				i++
			}
			raw := src[start:i]
			clean.WriteString(raw)
			tokens = append(tokens, sqlToken{kind: tokWord, raw: raw, upper: strings.ToUpper(raw)})
			continue
		}

		// Numeric literal
		if unicode.IsDigit(rune(c)) {
			start := i
			i++
			for i < n && (unicode.IsDigit(rune(src[i])) || src[i] == '.') {
				i++
			}
			raw := src[start:i]
			clean.WriteString(raw)
			tokens = append(tokens, sqlToken{kind: tokNumber, raw: raw})
			continue
		}

		// Punctuation / operator characters
		clean.WriteByte(c)
		if c == '(' || c == ')' || c == ',' || c == '.' || c == ';' {
			tokens = append(tokens, sqlToken{kind: tokPunct, raw: string(c)})
		}
		i++
	}

	return tokens, strings.TrimSpace(clean.String()), nil
}

func extractCTENames(tokens []sqlToken) map[string]bool {
	ctes := make(map[string]bool)
	for i := 0; i < len(tokens); i++ {
		if tokens[i].kind != tokWord || tokens[i].upper != "WITH" {
			continue
		}
		j := i + 1
		if j < len(tokens) && tokens[j].kind == tokWord && tokens[j].upper == "RECURSIVE" {
			j++
		}
		for j < len(tokens) {
			if tokens[j].kind != tokWord && tokens[j].kind != tokIdent {
				break
			}
			name := strings.ToLower(tokens[j].raw)
			j++
			// Optional column list: cte_name (col1, col2)
			if j < len(tokens) && tokens[j].kind == tokPunct && tokens[j].raw == "(" {
				j = skipBalancedParens(tokens, j)
			}
			if j >= len(tokens) || tokens[j].kind != tokWord || tokens[j].upper != "AS" {
				break
			}
			j++
			// Optional MATERIALIZED / NOT MATERIALIZED
			if j < len(tokens) && tokens[j].kind == tokWord && tokens[j].upper == "NOT" {
				j++
			}
			if j < len(tokens) && tokens[j].kind == tokWord && tokens[j].upper == "MATERIALIZED" {
				j++
			}
			if j >= len(tokens) || tokens[j].kind != tokPunct || tokens[j].raw != "(" {
				break
			}
			ctes[name] = true
			j = skipBalancedParens(tokens, j)
			if j < len(tokens) && tokens[j].kind == tokPunct && tokens[j].raw == "," {
				j++
				continue
			}
			break
		}
	}
	return ctes
}

func skipBalancedParens(tokens []sqlToken, openIdx int) int {
	if openIdx >= len(tokens) || tokens[openIdx].kind != tokPunct || tokens[openIdx].raw != "(" {
		return openIdx
	}
	depth := 1
	j := openIdx + 1
	for j < len(tokens) && depth > 0 {
		if tokens[j].kind == tokPunct {
			if tokens[j].raw == "(" {
				depth++
			} else if tokens[j].raw == ")" {
				depth--
			}
		}
		j++
	}
	return j
}

func extractReferencedTables(tokens []sqlToken, cteNames map[string]bool) ([]string, error) {
	seen := make(map[string]bool)
	refs := make([]string, 0)
	addRef := func(name string) {
		norm := strings.ToLower(name)
		if !seen[norm] {
			seen[norm] = true
			refs = append(refs, norm)
		}
	}

	// Track whether the current paren nesting is inside EXTRACT/TRIM/SUBSTRING/OVERLAY where FROM is not a table clause.
	var funcParenStack []bool
	for i := 0; i < len(tokens); i++ {
		tok := tokens[i]
		if tok.kind == tokPunct && tok.raw == "(" {
			isFromFunc := i > 0 && tokens[i-1].kind == tokWord && fromFunctionContextKeywords[tokens[i-1].upper]
			funcParenStack = append(funcParenStack, isFromFunc)
			continue
		}
		if tok.kind == tokPunct && tok.raw == ")" {
			if len(funcParenStack) > 0 {
				funcParenStack = funcParenStack[:len(funcParenStack)-1]
			}
			continue
		}
		if tok.kind != tokWord || (tok.upper != "FROM" && tok.upper != "JOIN") {
			continue
		}
		// Skip FROM inside EXTRACT(year FROM created_at), TRIM(BOTH ' ' FROM col), etc.
		if tok.upper == "FROM" && len(funcParenStack) > 0 && funcParenStack[len(funcParenStack)-1] {
			continue
		}

		isFrom := tok.upper == "FROM"
		j := i + 1
		for j < len(tokens) {
			// Skip LATERAL / ONLY modifiers
			if tokens[j].kind == tokWord && (tokens[j].upper == "LATERAL" || tokens[j].upper == "ONLY") {
				j++
				continue
			}
			if j >= len(tokens) {
				break
			}
			// Subquery in FROM/JOIN: inner FROM/JOIN will be scanned by the outer loop.
			if tokens[j].kind == tokPunct && tokens[j].raw == "(" {
				j = skipBalancedParens(tokens, j)
				j = skipOptionalAlias(tokens, j)
			} else if tokens[j].kind == tokWord || tokens[j].kind == tokIdent {
				part1 := tokens[j].raw
				j++
				fullName := part1
				parts := 1
				for j+1 < len(tokens) && tokens[j].kind == tokPunct && tokens[j].raw == "." &&
					(tokens[j+1].kind == tokWord || tokens[j+1].kind == tokIdent) {
					parts++
					if parts > 2 {
						return nil, fmt.Errorf("%w: cross-database 3-part table reference is forbidden", ErrUnsafeSQL)
					}
					fullName = fullName + "." + tokens[j+1].raw
					j += 2
				}
				// Table-valued function call in FROM/JOIN (e.g., unnest(...))
				if j < len(tokens) && tokens[j].kind == tokPunct && tokens[j].raw == "(" {
					fnUpper := strings.ToUpper(fullName)
					if fnUpper != "UNNEST" && fnUpper != "GENERATE_SERIES" && fnUpper != "JSONB_ARRAY_ELEMENTS" && fnUpper != "JSONB_EACH" && fnUpper != "JSON_ARRAY_ELEMENTS" {
						return nil, fmt.Errorf("%w: table-valued function %q is not permitted in ERP queries", ErrUnsafeSQL, fullName)
					}
					j = skipBalancedParens(tokens, j)
					j = skipOptionalAlias(tokens, j)
				} else {
					lowerFull := strings.ToLower(fullName)
					if parts > 1 || !cteNames[lowerFull] {
						addRef(lowerFull)
					}
					j = skipOptionalAlias(tokens, j)
				}
			} else {
				break
			}

			// Comma-separated table list in FROM clause: FROM orders o, customers c
			if isFrom && j < len(tokens) && tokens[j].kind == tokPunct && tokens[j].raw == "," {
				j++
				continue
			}
			break
		}
	}

	return refs, nil
}

func skipOptionalAlias(tokens []sqlToken, j int) int {
	if j >= len(tokens) {
		return j
	}
	if tokens[j].kind == tokWord && tokens[j].upper == "AS" {
		if j+1 < len(tokens) && (tokens[j+1].kind == tokWord || tokens[j+1].kind == tokIdent) {
			return j + 2
		}
		return j + 1
	}
	if tokens[j].kind == tokIdent {
		return j + 1
	}
	if tokens[j].kind == tokWord && !fromClauseTerminators[tokens[j].upper] {
		return j + 1
	}
	return j
}

func isTableWhitelisted(ref string, allowedSet map[string]bool) bool {
	if allowedSet[ref] {
		return true
	}
	if strings.Contains(ref, ".") {
		parts := strings.SplitN(ref, ".", 2)
		if parts[0] == "public" && allowedSet[parts[1]] {
			return true
		}
		return false
	}
	return allowedSet["public."+ref]
}
