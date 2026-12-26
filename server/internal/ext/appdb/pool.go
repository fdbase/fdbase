// Package appdb implements the kernel-managed shared AppPlanePool (`MaxConns = 8`) for
// out-of-process Tier 2/3 L2 application plugins accessing PostgreSQL 17 via `host.db.*`
// over ext/wire v2 UDS/WS.
//
// Security invariants:
//   - Hard connection budget (`DefaultMaxConns = 8`) prevents N sidecars from exhausting PG17
//     `max_connections` (eliminating 17x independent pgxpools).
//   - Every query, exec, and tx_batch runs inside an explicit transaction preceded by the
//     unforgeable kernel preamble:
//       SET LOCAL ROLE role_app_<slug>;
//       SET LOCAL search_path = app_<slug>;
//       SELECT set_config('fdbase.org_id', $1, true), set_config('fdbase.space_id', $2, true);
//   - Plugin SQL is pre-checked against role-escalation / session-mutation / cross-schema escape
//     patterns as defense-in-depth alongside PG17 `NOBYPASSRLS` and `FORCE ROW LEVEL SECURITY`.
package appdb

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/ext/overlay"
)

const (
	// DefaultMaxConns caps the shared AppPlanePool at 8 connections across all L2 plugins.
	DefaultMaxConns int32 = 8
	// DefaultMinConns keeps 1 warm pooled connection.
	DefaultMinConns int32 = 1
	// DefaultQueryTimeout bounds each plugin host.db.* RPC transaction.
	DefaultQueryTimeout = 15 * time.Second
	// DefaultMaxResultRows caps rows returned in a single host.db.query frame.
	DefaultMaxResultRows = 2000
	// DefaultMaxTxBatchStatements caps statements in a single host.db.tx_batch RPC.
	DefaultMaxTxBatchStatements = 64
)

// Sentinel errors returned by AppPlanePool.
var (
	ErrPoolUnavailable  = errors.New("appdb: app plane pool is not configured")
	ErrInvalidScope     = errors.New("appdb: plugin slug, org_id, and space_id are required")
	ErrForbiddenSQL     = errors.New("appdb: forbidden SQL statement in plugin sandbox")
	ErrRowLimitExceeded = errors.New("appdb: query exceeded maximum returned rows")
)

// Statement represents a single parameterized SQL statement for Query, Exec, or TxBatch.
type Statement struct {
	SQL  string `json:"sql"`
	Args []any  `json:"args,omitempty"`
}

// QueryResult holds columnar rows returned by host.db.query.
type QueryResult struct {
	Columns   []string         `json:"columns"`
	Rows      []map[string]any `json:"rows"`
	RowCount  int              `json:"row_count"`
	Truncated bool             `json:"truncated,omitempty"`
}

// ExecResult holds affected row count returned by host.db.exec.
type ExecResult struct {
	RowsAffected int64  `json:"rows_affected"`
	CommandTag   string `json:"command_tag,omitempty"`
}

// TxBatchResult holds per-statement execution results inside a single atomic transaction.
type TxBatchResult struct {
	Results []ExecResult `json:"results"`
}

// TxHandle abstracts a PostgreSQL transaction for production pgx.Tx and deterministic unit tests.
type TxHandle interface {
	ExecSQL(ctx context.Context, sql string, args ...any) (rowsAffected int64, tag string, err error)
	QuerySQL(ctx context.Context, sql string, maxRows int, args ...any) (*QueryResult, error)
	Commit(ctx context.Context) error
	Rollback(ctx context.Context) error
}

// TxBeginner abstracts starting a transaction (backed by *pgxpool.Pool in production).
type TxBeginner interface {
	BeginTx(ctx context.Context) (TxHandle, error)
	Close()
}

type pgxTxBeginner struct {
	pool      *pgxpool.Pool
	ownedPool bool
}

func (b *pgxTxBeginner) BeginTx(ctx context.Context) (TxHandle, error) {
	tx, err := b.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return nil, err
	}
	return &pgxTxHandle{tx: tx}, nil
}

func (b *pgxTxBeginner) Close() {
	if b.ownedPool && b.pool != nil {
		b.pool.Close()
	}
}

type pgxTxHandle struct {
	tx pgx.Tx
}

func (h *pgxTxHandle) ExecSQL(ctx context.Context, sql string, args ...any) (int64, string, error) {
	tag, err := h.tx.Exec(ctx, sql, args...)
	if err != nil {
		return 0, "", err
	}
	return tag.RowsAffected(), tag.String(), nil
}

func (h *pgxTxHandle) QuerySQL(ctx context.Context, sql string, maxRows int, args ...any) (*QueryResult, error) {
	rows, err := h.tx.Query(ctx, sql, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	descs := rows.FieldDescriptions()
	cols := make([]string, len(descs))
	for i, d := range descs {
		cols[i] = string(d.Name)
	}
	outRows := make([]map[string]any, 0)
	truncated := false
	for rows.Next() {
		if maxRows > 0 && len(outRows) >= maxRows {
			truncated = true
			break
		}
		vals, err := rows.Values()
		if err != nil {
			return nil, err
		}
		row := make(map[string]any, len(cols))
		for i, c := range cols {
			if i < len(vals) {
				row[c] = vals[i]
			}
		}
		outRows = append(outRows, row)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return &QueryResult{
		Columns:   cols,
		Rows:      outRows,
		RowCount:  len(outRows),
		Truncated: truncated,
	}, nil
}

func (h *pgxTxHandle) Commit(ctx context.Context) error   { return h.tx.Commit(ctx) }
func (h *pgxTxHandle) Rollback(ctx context.Context) error { return h.tx.Rollback(ctx) }

// Config configures an AppPlanePool.
type Config struct {
	MaxConns        int32
	QueryTimeout    time.Duration
	MaxResultRows   int
	MaxTxStatements int
}

// AppPlanePool executes plugin-scoped SQL transactions over a shared bounded PG17 pool
// with mandatory `SET LOCAL ROLE role_app_<slug>`, `SET LOCAL search_path = app_<slug>`,
// and RLS tenant/space GUC injection (`fdbase.org_id`, `fdbase.space_id`).
type AppPlanePool struct {
	beginner        TxBeginner
	maxConns        int32
	sem             chan struct{}
	queryTimeout    time.Duration
	maxResultRows   int
	maxTxStatements int
}

// NewFromDSN opens a dedicated bounded pgxpool.Pool (`MaxConns = 8` by default) for the App Plane.
func NewFromDSN(ctx context.Context, dsn string, cfg Config) (*AppPlanePool, error) {
	dsn = strings.TrimSpace(dsn)
	if dsn == "" {
		return nil, ErrPoolUnavailable
	}
	poolCfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return nil, fmt.Errorf("appdb: parse dsn: %w", err)
	}
	maxConns := cfg.MaxConns
	if maxConns <= 0 || maxConns > DefaultMaxConns {
		maxConns = DefaultMaxConns
	}
	poolCfg.MaxConns = maxConns
	poolCfg.MinConns = DefaultMinConns
	pool, err := pgxpool.NewWithConfig(ctx, poolCfg)
	if err != nil {
		return nil, fmt.Errorf("appdb: open pool: %w", err)
	}
	return newWithBeginner(&pgxTxBeginner{pool: pool, ownedPool: true}, maxConns, cfg), nil
}

// NewFromPool wraps an existing *pgxpool.Pool (non-owned) as an AppPlanePool.
func NewFromPool(pool *pgxpool.Pool, cfg Config) *AppPlanePool {
	if pool == nil {
		return nil
	}
	maxConns := cfg.MaxConns
	if maxConns <= 0 || maxConns > DefaultMaxConns {
		maxConns = DefaultMaxConns
	}
	return newWithBeginner(&pgxTxBeginner{pool: pool, ownedPool: false}, maxConns, cfg)
}

// NewWithBeginner constructs an AppPlanePool with a custom TxBeginner (for unit tests).
func NewWithBeginner(beginner TxBeginner, cfg Config) *AppPlanePool {
	if beginner == nil {
		return nil
	}
	maxConns := cfg.MaxConns
	if maxConns <= 0 || maxConns > DefaultMaxConns {
		maxConns = DefaultMaxConns
	}
	return newWithBeginner(beginner, maxConns, cfg)
}

func newWithBeginner(beginner TxBeginner, maxConns int32, cfg Config) *AppPlanePool {
	timeout := cfg.QueryTimeout
	if timeout <= 0 {
		timeout = DefaultQueryTimeout
	}
	maxRows := cfg.MaxResultRows
	if maxRows <= 0 {
		maxRows = DefaultMaxResultRows
	}
	maxStmts := cfg.MaxTxStatements
	if maxStmts <= 0 {
		maxStmts = DefaultMaxTxBatchStatements
	}
	return &AppPlanePool{
		beginner:        beginner,
		maxConns:        maxConns,
		sem:             make(chan struct{}, maxConns),
		queryTimeout:    timeout,
		maxResultRows:   maxRows,
		maxTxStatements: maxStmts,
	}
}

// MaxConns returns the configured connection cap (<= 8).
func (p *AppPlanePool) MaxConns() int32 {
	if p == nil {
		return 0
	}
	return p.maxConns
}

// Close releases any owned pgxpool.Pool resources.
func (p *AppPlanePool) Close() {
	if p != nil && p.beginner != nil {
		p.beginner.Close()
	}
}

// BuildKernelPreamble constructs the unforgeable transaction-local SQL isolation statements
// for a plugin slug. Identifiers are strictly derived via overlay.AppSchemaNameForSlug.
func BuildKernelPreamble(pluginSlug string) (schemaName, roleName, setRoleSQL, setSearchPathSQL, setConfigSQL string, err error) {
	schemaName, err = overlay.AppSchemaNameForSlug(strings.TrimSpace(pluginSlug))
	if err != nil {
		return "", "", "", "", "", fmt.Errorf("%w: invalid plugin slug %q: %v", ErrInvalidScope, pluginSlug, err)
	}
	roleName = "role_" + schemaName
	setRoleSQL = fmt.Sprintf("SET LOCAL ROLE %s", roleName)
	setSearchPathSQL = fmt.Sprintf("SET LOCAL search_path = %s", schemaName)
	setConfigSQL = "SELECT set_config('fdbase.org_id', $1, true), set_config('fdbase.space_id', $2, true)"
	return schemaName, roleName, setRoleSQL, setSearchPathSQL, setConfigSQL, nil
}

var forbiddenSQLPatterns = []*regexp.Regexp{
	// Block all top-level SET and RESET statements (prevents SET LOCAL fdbase.org_id, RESET ALL, SET ROLE, etc.)
	regexp.MustCompile(`(?i)^\s*(?:SET|RESET)\b`),
	// Block role/session/search_path/reset escapes even inside CTEs or subqueries
	regexp.MustCompile(`(?i)\b(?:SET|RESET)\s+(?:LOCAL\s+|SESSION\s+)?(?:ROLE|SESSION\s+AUTHORIZATION|SEARCH_PATH|ALL)\b`),
	regexp.MustCompile(`(?i)\bRESET\s+ALL\b`),
	// Unconditionally block ALL set_config(...) calls regardless of arguments or schema qualification
	regexp.MustCompile(`(?i)\bSET_CONFIG\b`),
	regexp.MustCompile(`(?i)\b(?:CREATE|ALTER|DROP)\s+(?:ROLE|USER|DATABASE|EXTENSION|TABLESPACE)\b`),
	regexp.MustCompile(`(?i)\bCOPY\b.*\bPROGRAM\b`),
	regexp.MustCompile(`(?i)\b(?:public|pg_catalog\.pg_authid|pg_shadow)\b`),
}

// ValidatePluginSQL applies defense-in-depth static checks rejecting comments-smuggled escapes,
// dollar-quoting, any set_config/SET/RESET tenant GUC tampering, role escapes, and multi-statement smuggling.
func ValidatePluginSQL(sql string) error {
	trimmed := strings.TrimSpace(sql)
	if trimmed == "" {
		return fmt.Errorf("%w: empty SQL statement", ErrForbiddenSQL)
	}
	if strings.ContainsRune(trimmed, '\x00') {
		return fmt.Errorf("%w: NUL byte in SQL", ErrForbiddenSQL)
	}
	normalized, err := stripSQLCommentsAndCheckTokens(trimmed)
	if err != nil {
		return err
	}
	noTrail := strings.TrimRight(normalized, " \t\r\n;")
	if noTrail == "" {
		return fmt.Errorf("%w: empty SQL statement", ErrForbiddenSQL)
	}
	if hasUnquotedSemicolon(noTrail) {
		return fmt.Errorf("%w: multi-statement SQL is forbidden; use host.db.tx_batch", ErrForbiddenSQL)
	}
	for _, pat := range forbiddenSQLPatterns {
		if pat.MatchString(noTrail) {
			return fmt.Errorf("%w: statement violates AppPlanePool isolation guardrail", ErrForbiddenSQL)
		}
	}
	return nil
}

// stripSQLCommentsAndCheckTokens strips SQL `--` and nested `/* ... */` comments outside quoted literals
// (replacing each comment with a single space so tokens cannot be spliced) and rejects dollar-quoted
// strings (`$$` / `$tag$`) and unterminated quotes/comments.
func stripSQLCommentsAndCheckTokens(s string) (string, error) {
	var b strings.Builder
	b.Grow(len(s))
	inSingle := false
	inDouble := false
	n := len(s)
	for i := 0; i < n; i++ {
		c := s[i]
		if inSingle {
			b.WriteByte(c)
			if c == '\'' {
				if i+1 < n && s[i+1] == '\'' {
					i++
					b.WriteByte(s[i])
				} else {
					inSingle = false
				}
			}
			continue
		}
		if inDouble {
			b.WriteByte(c)
			if c == '"' {
				if i+1 < n && s[i+1] == '"' {
					i++
					b.WriteByte(s[i])
				} else {
					inDouble = false
				}
			}
			continue
		}
		if c == '\'' {
			inSingle = true
			b.WriteByte(c)
			continue
		}
		if c == '"' {
			inDouble = true
			b.WriteByte(c)
			continue
		}
		// Reject PostgreSQL dollar-quoting ($$ or $tag$) outside quotes.
		if c == '$' && isDollarQuoteStart(s, i) {
			return "", fmt.Errorf("%w: dollar-quoted SQL literals are forbidden", ErrForbiddenSQL)
		}
		// Strip single-line comment `-- ...`
		if c == '-' && i+1 < n && s[i+1] == '-' {
			b.WriteByte(' ')
			i += 2
			for i < n && s[i] != '\n' {
				i++
			}
			continue
		}
		// Strip nested block comment `/* ... */`
		if c == '/' && i+1 < n && s[i+1] == '*' {
			depth := 1
			i += 2
			for i < n && depth > 0 {
				if s[i] == '/' && i+1 < n && s[i+1] == '*' {
					depth++
					i += 2
					continue
				}
				if s[i] == '*' && i+1 < n && s[i+1] == '/' {
					depth--
					i += 2
					continue
				}
				i++
			}
			if depth != 0 {
				return "", fmt.Errorf("%w: unterminated SQL block comment", ErrForbiddenSQL)
			}
			b.WriteByte(' ')
			i-- // loop increments i
			continue
		}
		b.WriteByte(c)
	}
	if inSingle || inDouble {
		return "", fmt.Errorf("%w: unterminated SQL quoted literal", ErrForbiddenSQL)
	}
	return b.String(), nil
}

func isDollarQuoteStart(s string, pos int) bool {
	if pos >= len(s) || s[pos] != '$' {
		return false
	}
	if pos+1 < len(s) && s[pos+1] == '$' {
		return true
	}
	// Positional parameters like $1, $2 are allowed; $tag$ starts with [A-Za-z_] and ends with $.
	if pos+1 < len(s) && ((s[pos+1] >= 'a' && s[pos+1] <= 'z') || (s[pos+1] >= 'A' && s[pos+1] <= 'Z') || s[pos+1] == '_') {
		for j := pos + 2; j < len(s); j++ {
			ch := s[j]
			if ch == '$' {
				return true
			}
			if !((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '_') {
				return false
			}
		}
	}
	return false
}

func hasUnquotedSemicolon(s string) bool {
	inSingle := false
	inDouble := false
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c == '\'' && !inDouble {
			if inSingle && i+1 < len(s) && s[i+1] == '\'' {
				i++
				continue
			}
			inSingle = !inSingle
		} else if c == '"' && !inSingle {
			inDouble = !inDouble
		} else if c == ';' && !inSingle && !inDouble {
			return true
		}
	}
	return false
}

func (p *AppPlanePool) beginIsolatedTx(ctx context.Context, pluginSlug, orgID, spaceID string) (context.Context, TxHandle, func(), error) {
	if p == nil || p.beginner == nil {
		return nil, nil, nil, ErrPoolUnavailable
	}
	orgID = strings.TrimSpace(orgID)
	spaceID = strings.TrimSpace(spaceID)
	if strings.TrimSpace(pluginSlug) == "" || orgID == "" {
		return nil, nil, nil, ErrInvalidScope
	}
	_, _, setRoleSQL, setSearchPathSQL, setConfigSQL, err := BuildKernelPreamble(pluginSlug)
	if err != nil {
		return nil, nil, nil, err
	}

	if ctx == nil {
		ctx = context.Background()
	}
	txCtx, cancel := context.WithTimeout(ctx, p.queryTimeout)

	// Bound concurrent AppPlanePool transactions to p.maxConns even when sharing a parent pool.
	if p.sem != nil {
		select {
		case p.sem <- struct{}{}:
		case <-txCtx.Done():
			cancel()
			return nil, nil, nil, fmt.Errorf("appdb: acquire pool slot: %w", txCtx.Err())
		}
	}
	release := func() {
		cancel()
		if p.sem != nil {
			<-p.sem
		}
	}

	tx, err := p.beginner.BeginTx(txCtx)
	if err != nil {
		release()
		return nil, nil, nil, fmt.Errorf("appdb: begin tx: %w", err)
	}
	for _, stmt := range []struct {
		sql  string
		args []any
	}{
		{sql: setRoleSQL},
		{sql: setSearchPathSQL},
		{sql: setConfigSQL, args: []any{orgID, spaceID}},
	} {
		if _, _, err := tx.ExecSQL(txCtx, stmt.sql, stmt.args...); err != nil {
			rbCtx, rbCancel := context.WithTimeout(context.Background(), 2*time.Second)
			_ = tx.Rollback(rbCtx)
			rbCancel()
			release()
			return nil, nil, nil, fmt.Errorf("appdb: kernel preamble failed: %w", err)
		}
	}
	return txCtx, tx, release, nil
}

func rollbackTxSafely(tx TxHandle) {
	rbCtx, rbCancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer rbCancel()
	_ = tx.Rollback(rbCtx)
}

// Query executes a single read/returning SQL query inside an isolated transaction.
func (p *AppPlanePool) Query(ctx context.Context, pluginSlug, orgID, spaceID string, stmt Statement) (*QueryResult, error) {
	if err := ValidatePluginSQL(stmt.SQL); err != nil {
		return nil, err
	}
	txCtx, tx, release, err := p.beginIsolatedTx(ctx, pluginSlug, orgID, spaceID)
	if err != nil {
		return nil, err
	}
	defer release()

	res, err := tx.QuerySQL(txCtx, stmt.SQL, p.maxResultRows, stmt.Args...)
	if err != nil {
		rollbackTxSafely(tx)
		return nil, err
	}
	if err := tx.Commit(txCtx); err != nil {
		return nil, err
	}
	return res, nil
}

// Exec executes a single DML/DDL SQL statement inside an isolated transaction.
func (p *AppPlanePool) Exec(ctx context.Context, pluginSlug, orgID, spaceID string, stmt Statement) (*ExecResult, error) {
	if err := ValidatePluginSQL(stmt.SQL); err != nil {
		return nil, err
	}
	txCtx, tx, release, err := p.beginIsolatedTx(ctx, pluginSlug, orgID, spaceID)
	if err != nil {
		return nil, err
	}
	defer release()

	affected, tag, err := tx.ExecSQL(txCtx, stmt.SQL, stmt.Args...)
	if err != nil {
		rollbackTxSafely(tx)
		return nil, err
	}
	if err := tx.Commit(txCtx); err != nil {
		return nil, err
	}
	return &ExecResult{RowsAffected: affected, CommandTag: tag}, nil
}

// TxBatch executes multiple SQL statements atomically inside a single isolated transaction.
func (p *AppPlanePool) TxBatch(ctx context.Context, pluginSlug, orgID, spaceID string, stmts []Statement) (*TxBatchResult, error) {
	if len(stmts) == 0 {
		return &TxBatchResult{Results: []ExecResult{}}, nil
	}
	if len(stmts) > p.maxTxStatements {
		return nil, fmt.Errorf("%w: tx_batch exceeds max %d statements", ErrForbiddenSQL, p.maxTxStatements)
	}
	for i, s := range stmts {
		if err := ValidatePluginSQL(s.SQL); err != nil {
			return nil, fmt.Errorf("statements[%d]: %w", i, err)
		}
	}
	txCtx, tx, release, err := p.beginIsolatedTx(ctx, pluginSlug, orgID, spaceID)
	if err != nil {
		return nil, err
	}
	defer release()

	out := make([]ExecResult, 0, len(stmts))
	for _, s := range stmts {
		affected, tag, err := tx.ExecSQL(txCtx, s.SQL, s.Args...)
		if err != nil {
			rollbackTxSafely(tx)
			return nil, err
		}
		out = append(out, ExecResult{RowsAffected: affected, CommandTag: tag})
	}
	if err := tx.Commit(txCtx); err != nil {
		return nil, err
	}
	return &TxBatchResult{Results: out}, nil
}
