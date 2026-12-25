package connectors

import (
	"bytes"
	"context"
	"fmt"
	"net"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

var (
	rePGSQLIdent        = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]{0,62}$`)
	rePGNumericValue    = regexp.MustCompile(`^-?[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?$`)
	rePGAllowedDMLStart = regexp.MustCompile(`(?i)^\s*(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+`)
	rePGForbiddenSQL    = regexp.MustCompile(`(?i)\b(DROP|ALTER|TRUNCATE|GRANT|REVOKE|CREATE|COPY|DO|CALL|RESET|EXECUTE|PREPARE|DEALLOCATE|VACUUM|ANALYZE|CLUSTER|LOCK|LISTEN|NOTIFY|LOAD|DISCARD|DBLINK|LO_IMPORT|LO_EXPORT|PG_[A-Z0-9_]+|SET\s+(?:ROLE|SESSION|LOCAL|TRANSACTION|CONSTRAINTS|SEARCH_PATH|TIME))\b`)
)

// PostgresDriver connects to an external PostgreSQL database using pgx with netsec.SafeDialContext
// SSRF protection, executes READ ONLY incremental cursor SELECTs, and supports optional
// pre-configured parameterized DML writeback templates.
type PostgresDriver struct {
	policy              netsec.Policy
	introspectQueryOverride string // test-only hook to simulate catalog introspection PG errors
}

type pgQueryer interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

type pgExecer interface {
	Exec(ctx context.Context, sql string, arguments ...any) (pgconn.CommandTag, error)
}

var (
	_ SessionDriver          = (*PostgresDriver)(nil)
	_ WritebackSessionDriver = (*PostgresDriver)(nil)
)

// NewPostgresDriver creates an SSRF-protected external PostgreSQL connector driver.
func NewPostgresDriver(policy netsec.Policy) *PostgresDriver {
	return &PostgresDriver{policy: policy}
}

func (d *PostgresDriver) Kind() extsdk.ConnectorDriverKind {
	return extsdk.ConnectorDriverPostgres
}

// validatePostgresHostPort enforces egress_domains, rejects Unix sockets and multi-host syntax,
// and applies platform/netsec metadata & IP/port SSRF validation.
func validatePostgresHostPort(host string, port int, policy netsec.Policy, egressDomains []string) error {
	h := strings.TrimSpace(host)
	if h == "" {
		return fmt.Errorf("%w: postgres host is required", ErrInvalidInput)
	}
	if strings.HasPrefix(h, "/") {
		return fmt.Errorf("%w: postgres unix domain socket host %q is forbidden", ErrSSRFBlocked, h)
	}
	if strings.Contains(h, ",") {
		return fmt.Errorf("%w: multi-host postgres host %q is forbidden", ErrSSRFBlocked, h)
	}
	if port <= 0 || port > 65535 {
		port = 5432
	}
	if err := ValidateEgressDomain(h, egressDomains); err != nil {
		return err
	}
	if netsec.IsBlockedMetadataHost(h) {
		return fmt.Errorf("%w: postgres metadata host %q is blocked", ErrSSRFBlocked, h)
	}
	if addr, ok := netsec.ParseIPOrObfuscated(h); ok {
		if err := policy.ValidateIPPort(addr, port); err != nil {
			return fmt.Errorf("%w: %v", ErrSSRFBlocked, err)
		}
	}
	return nil
}

// validatePostgresConnConfig validates a parsed pgx.ConnConfig and strictly forbids
// multi-host Fallback failover entries that could bypass egress_domains or SSRF policy.
func validatePostgresConnConfig(connCfg *pgx.ConnConfig, policy netsec.Policy, egressDomains []string) error {
	if connCfg == nil {
		return fmt.Errorf("%w: nil postgres config", ErrInvalidInput)
	}
	if len(connCfg.Fallbacks) > 0 {
		return fmt.Errorf("%w: multi-host postgres DSN fallbacks are forbidden", ErrSSRFBlocked)
	}
	return validatePostgresHostPort(connCfg.Host, int(connCfg.Port), policy, egressDomains)
}

// validatePostgresWritebackTemplates enforces strict single-statement parameterized DML rules
// on writeback_templates both at CreateSource/UpdateSource time and before runtime execution.
func validatePostgresWritebackTemplates(cfg map[string]any) error {
	if cfg == nil {
		return nil
	}
	rawTemplates, exists := cfg["writeback_templates"]
	if !exists || rawTemplates == nil {
		return nil
	}
	templates, ok := rawTemplates.(map[string]any)
	if !ok {
		return fmt.Errorf("%w: writeback_templates must be an object", ErrInvalidInput)
	}
	for op, rawTpl := range templates {
		if !extsdk.IsValidOntologyIdent(op) {
			return fmt.Errorf("%w: invalid writeback_templates operation key %q", ErrInvalidInput, op)
		}
		tpl, ok := rawTpl.(map[string]any)
		if !ok || tpl == nil {
			return fmt.Errorf("%w: writeback_templates[%q] must be an object", ErrInvalidInput, op)
		}
		sqlStmt, _ := tpl["sql"].(string)
		if err := validateSingleDMLTemplateSQL(op, sqlStmt); err != nil {
			return err
		}
		if rawKeys, hasKeys := tpl["param_keys"]; hasKeys && rawKeys != nil {
			keys, ok := rawKeys.([]any)
			if !ok {
				return fmt.Errorf("%w: writeback_templates[%q].param_keys must be an array", ErrInvalidInput, op)
			}
			for i, k := range keys {
				ks, isStr := k.(string)
				if !isStr || !reFilterFieldKey.MatchString(strings.TrimSpace(ks)) {
					return fmt.Errorf("%w: writeback_templates[%q].param_keys[%d] is invalid", ErrInvalidInput, op, i)
				}
			}
		}
	}
	return nil
}

func validateSingleDMLTemplateSQL(op, sqlStmt string) error {
	trimmed := strings.TrimSpace(sqlStmt)
	if trimmed == "" {
		return fmt.Errorf("%w: empty writeback sql template for %q", ErrInvalidInput, op)
	}
	if len(trimmed) > 4096 {
		return fmt.Errorf("%w: writeback sql template for %q exceeds 4096 bytes", ErrInvalidInput, op)
	}
	if strings.Contains(trimmed, ";") {
		return fmt.Errorf("%w: multi-statement sql template forbidden for %q", ErrInvalidInput, op)
	}
	if strings.Contains(trimmed, "--") || strings.Contains(trimmed, "/*") || strings.Contains(trimmed, "*/") {
		return fmt.Errorf("%w: sql comments forbidden in writeback template for %q", ErrInvalidInput, op)
	}
	if !rePGAllowedDMLStart.MatchString(trimmed) {
		return fmt.Errorf("%w: writeback template for %q must be a single INSERT, UPDATE, or DELETE DML statement", ErrInvalidInput, op)
	}
	if match := rePGForbiddenSQL.FindString(trimmed); match != "" {
		return fmt.Errorf("%w: forbidden SQL keyword/function %q in writeback template for %q", ErrInvalidInput, match, op)
	}
	return nil
}

func (d *PostgresDriver) resolveDSN(src *ConnectorSource, secrets map[string]string) (string, error) {
	dsn := strings.TrimSpace(secrets["dsn"])
	if dsn == "" {
		var err error
		dsn, err = buildPostgresDSNFromParts(src.Config, secrets)
		if err != nil {
			return "", err
		}
	}
	if dsn == "" {
		return "", &DriverError{Retryable: false, Err: fmt.Errorf("%w: postgres driver requires vault secret 'dsn' or connection credentials", ErrInvalidInput)}
	}
	return dsn, nil
}

func (d *PostgresDriver) parseValidatedConnConfig(src *ConnectorSource, secrets map[string]string) (*pgx.ConnConfig, error) {
	dsn, err := d.resolveDSN(src, secrets)
	if err != nil {
		return nil, err
	}
	connCfg, err := pgx.ParseConfig(dsn)
	if err != nil {
		return nil, &DriverError{Retryable: false, Err: fmt.Errorf("%w: invalid postgres dsn", ErrInvalidInput)}
	}
	if err := validatePostgresConnConfig(connCfg, d.policy, src.EgressDomains); err != nil {
		return nil, err
	}
	// Enforce SSRF & DNS-rebinding protection at the actual TCP socket dial layer.
	connCfg.DialFunc = netsec.SafeDialContext(d.policy)
	if connCfg.ConnectTimeout <= 0 {
		connCfg.ConnectTimeout = 10 * time.Second
	}
	return connCfg, nil
}

func (d *PostgresDriver) connect(ctx context.Context, src *ConnectorSource, secrets map[string]string) (*pgx.Conn, error) {
	connCfg, err := d.parseValidatedConnConfig(src, secrets)
	if err != nil {
		return nil, err
	}
	conn, err := pgx.ConnectConfig(ctx, connCfg)
	if err != nil {
		if netsec.IsSSRFBlocked(err) {
			return nil, fmt.Errorf("%w: %v", ErrSSRFBlocked, err)
		}
		return nil, &DriverError{Retryable: true, Message: fmt.Sprintf("external postgres connect failed: %v", err), Err: err}
	}
	return conn, nil
}

type postgresWritebackSession struct {
	driver *PostgresDriver
	src    *ConnectorSource
	pool   *pgxpool.Pool
}

// OpenWritebackSession opens a bounded reusable *pgxpool.Pool for a batch of concurrent
// writeback statements against one external PostgreSQL connector.
func (d *PostgresDriver) OpenWritebackSession(
	ctx context.Context,
	src *ConnectorSource,
	secrets map[string]string,
) (WritebackSession, error) {
	if src == nil {
		return nil, fmt.Errorf("%w: connector source is nil", ErrInvalidInput)
	}
	dsn, err := d.resolveDSN(src, secrets)
	if err != nil {
		return nil, err
	}
	poolCfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return nil, &DriverError{Retryable: false, Err: fmt.Errorf("%w: invalid postgres dsn", ErrInvalidInput)}
	}
	if err := validatePostgresConnConfig(poolCfg.ConnConfig, d.policy, src.EgressDomains); err != nil {
		return nil, err
	}
	poolCfg.ConnConfig.DialFunc = netsec.SafeDialContext(d.policy)
	if poolCfg.ConnConfig.ConnectTimeout <= 0 {
		poolCfg.ConnConfig.ConnectTimeout = 10 * time.Second
	}
	poolCfg.MaxConns = int32(defaultWritebackConcurrency)
	poolCfg.MinConns = 1
	pool, err := pgxpool.NewWithConfig(ctx, poolCfg)
	if err != nil {
		if netsec.IsSSRFBlocked(err) {
			return nil, fmt.Errorf("%w: %v", ErrSSRFBlocked, err)
		}
		return nil, &DriverError{Retryable: true, Message: fmt.Sprintf("external postgres writeback pool failed: %v", err), Err: err}
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		if netsec.IsSSRFBlocked(err) {
			return nil, fmt.Errorf("%w: %v", ErrSSRFBlocked, err)
		}
		return nil, &DriverError{Retryable: true, Message: fmt.Sprintf("external postgres connect failed: %v", err), Err: err}
	}
	return &postgresWritebackSession{
		driver: d,
		src:    src,
		pool:   pool,
	}, nil
}

func (s *postgresWritebackSession) Writeback(ctx context.Context, _ extsdk.Principal, req extsdk.WritebackRequest) (*extsdk.WritebackResponse, error) {
	return s.driver.writebackWithExec(ctx, s.pool, s.src, req)
}

func (s *postgresWritebackSession) Close(_ context.Context) error {
	if s != nil && s.pool != nil {
		s.pool.Close()
		s.pool = nil
	}
	return nil
}

type pgColumnTypeMeta struct {
	oid       uint32
	sqlType   string
	supported bool
	notNull   bool
}

type postgresSyncSession struct {
	driver   *PostgresDriver
	src      *ConnectorSource
	secrets  map[string]string
	conn     *pgx.Conn
	colTypes map[string]pgColumnTypeMeta
}

// OpenSyncSession dials a single reusable external PostgreSQL connection and caches
// introspected cursor/PK column types across all batches in a TriggerSync run.
func (d *PostgresDriver) OpenSyncSession(
	ctx context.Context,
	src *ConnectorSource,
	secrets map[string]string,
	_ extsdk.Principal,
) (SyncSession, error) {
	if src == nil {
		return nil, fmt.Errorf("%w: connector source is nil", ErrInvalidInput)
	}
	if _, _, _, err := resolvePGDriverColumns(src); err != nil {
		return nil, err
	}
	conn, err := d.connect(ctx, src, secrets)
	if err != nil {
		return nil, err
	}
	return &postgresSyncSession{
		driver:   d,
		src:      src,
		secrets:  secrets,
		conn:     conn,
		colTypes: make(map[string]pgColumnTypeMeta, 4),
	}, nil
}

func (s *postgresSyncSession) SyncBatch(ctx context.Context, req extsdk.SyncBatchRequest) (*extsdk.SyncBatchResponse, error) {
	if s.conn == nil || s.conn.IsClosed() {
		conn, err := s.driver.connect(ctx, s.src, s.secrets)
		if err != nil {
			return nil, err
		}
		s.conn = conn
	}
	return s.driver.syncBatchWithConn(ctx, s.conn, s.colTypes, s.src, req)
}

func (s *postgresSyncSession) Close(ctx context.Context) error {
	if s == nil || s.conn == nil {
		return nil
	}
	conn := s.conn
	s.conn = nil
	return conn.Close(ctx)
}

func resolvePGDriverColumns(src *ConnectorSource) (pkCol, cursorCol, deletedCol string, err error) {
	pkCol = configString(src.Config, "pk_column")
	if pkCol == "" {
		pkCol = "id"
	}
	if !rePGSQLIdent.MatchString(pkCol) {
		return "", "", "", fmt.Errorf("%w: invalid pk_column %q", ErrInvalidInput, pkCol)
	}
	cursorCol = src.CursorColumn
	if cursorCol == "" {
		cursorCol = configString(src.Config, "cursor_column")
	}
	if cursorCol != "" && !rePGSQLIdent.MatchString(cursorCol) {
		return "", "", "", fmt.Errorf("%w: invalid cursor_column %q", ErrInvalidInput, cursorCol)
	}
	deletedCol = configString(src.Config, "deleted_column")
	if deletedCol != "" && !rePGSQLIdent.MatchString(deletedCol) {
		return "", "", "", fmt.Errorf("%w: invalid deleted_column %q", ErrInvalidInput, deletedCol)
	}
	return pkCol, cursorCol, deletedCol, nil
}

func pgOIDToNativeSQLType(oid uint32) (string, bool) {
	switch oid {
	case pgtype.Int2OID:
		return "int2", true
	case pgtype.Int4OID:
		return "int4", true
	case pgtype.Int8OID:
		return "int8", true
	case pgtype.NumericOID:
		return "numeric", true
	case pgtype.TextOID, pgtype.VarcharOID:
		return "text", true
	case pgtype.UUIDOID:
		return "uuid", true
	case pgtype.DateOID:
		return "date", true
	case pgtype.TimestampOID:
		return "timestamp", true
	case pgtype.TimestamptzOID:
		return "timestamptz", true
	default:
		return "", false
	}
}

func isValidPGCursorValueForType(val, sqlType string) bool {
	if val == "" {
		return false
	}
	switch sqlType {
	case "int2":
		_, err := strconv.ParseInt(val, 10, 16)
		return err == nil
	case "int4":
		_, err := strconv.ParseInt(val, 10, 32)
		return err == nil
	case "int8":
		_, err := strconv.ParseInt(val, 10, 64)
		return err == nil
	case "uuid":
		_, err := uuid.Parse(val)
		return err == nil
	case "numeric":
		return rePGNumericValue.MatchString(val)
	case "date":
		_, err := time.Parse("2006-01-02", val)
		return err == nil
	case "timestamp", "timestamptz":
		return isValidPGTimestampString(val)
	case "text":
		return true
	default:
		return false
	}
}

var pgTimestampLayouts = []string{
	time.RFC3339Nano,
	"2006-01-02 15:04:05.999999999-07:00",
	"2006-01-02 15:04:05.999999999-07",
	"2006-01-02 15:04:05.999999999-07:00:00",
	"2006-01-02 15:04:05.999999999Z07:00",
	"2006-01-02 15:04:05.999999999",
	"2006-01-02T15:04:05.999999999",
	"2006-01-02",
}

func isValidPGTimestampString(val string) bool {
	for _, layout := range pgTimestampLayouts {
		if _, err := time.Parse(layout, val); err == nil {
			return true
		}
	}
	return false
}

// introspectPGColumnTypes resolves PG column OIDs once per (table, column) using pg_catalog.pg_attribute
// so keyset cursors can use native B-Tree index scans instead of ::text casts.
// MUST be called on conn outside of any open transaction so a catalog permission/SQL error
// never leaves a read-only sync transaction in SQLSTATE 25P02 (aborted) state.
func introspectPGColumnTypes(
	ctx context.Context,
	q pgQueryer,
	querySQL string,
	tableIdent string,
	cols []string,
	cache map[string]pgColumnTypeMeta,
) map[string]pgColumnTypeMeta {
	result := make(map[string]pgColumnTypeMeta, len(cols))
	missing := make([]string, 0, len(cols))
	for _, col := range cols {
		if col == "" {
			continue
		}
		cacheKey := tableIdent + "|" + col
		if cache != nil {
			if meta, ok := cache[cacheKey]; ok {
				result[col] = meta
				continue
			}
		}
		missing = append(missing, col)
	}
	if len(missing) == 0 {
		return result
	}

	if querySQL == "" {
		querySQL = `
			SELECT a.attname, a.atttypid::oid, a.attnotnull
			FROM pg_catalog.pg_attribute a
			WHERE a.attrelid = to_regclass($1)
			  AND a.attnum > 0
			  AND NOT a.attisdropped
			  AND a.attname = ANY($2::text[])
		`
	}
	rows, err := q.Query(ctx, querySQL, tableIdent, missing)
	if err != nil {
		// Safe fallback to legacy ::text comparison if catalog introspection fails.
		// Cache unsupported fallback within the session (unless ctx canceled) to avoid repeated failing probes.
		if ctx.Err() == nil && cache != nil {
			for _, col := range missing {
				cache[tableIdent+"|"+col] = pgColumnTypeMeta{}
			}
		}
		return result
	}
	defer rows.Close()

	found := make(map[string]pgColumnTypeMeta, len(missing))
	for rows.Next() {
		var (
			attname string
			typOID  uint32
			notNull bool
		)
		if scanErr := rows.Scan(&attname, &typOID, &notNull); scanErr != nil {
			return result
		}
		sqlType, ok := pgOIDToNativeSQLType(typOID)
		found[attname] = pgColumnTypeMeta{
			oid:       typOID,
			sqlType:   sqlType,
			supported: ok,
			notNull:   notNull,
		}
	}
	if rows.Err() != nil {
		return result
	}

	for _, col := range missing {
		meta := found[col]
		result[col] = meta
		if cache != nil {
			cache[tableIdent+"|"+col] = meta
		}
	}
	return result
}

func buildPGSyncQuery(
	tableIdent string,
	pkCol string,
	cursorCol string,
	deletedCol string,
	colTypes map[string]pgColumnTypeMeta,
	req extsdk.SyncBatchRequest,
	batchSize int,
) (query string, args []any, usedTypedCursor bool) {
	qPK := pgx.Identifier{pkCol}.Sanitize()
	pkTextExpr := fmt.Sprintf("(t.%s)::text", qPK)
	pkNativeExpr := fmt.Sprintf("t.%s", qPK)
	pkMeta := colTypes[pkCol]

	cursorSelectExpr := `''::text`
	var qCur, curTextExpr, curNativeExpr string
	var curMeta pgColumnTypeMeta
	if cursorCol != "" {
		qCur = pgx.Identifier{cursorCol}.Sanitize()
		curTextExpr = fmt.Sprintf("COALESCE((t.%s)::text, '')", qCur)
		curNativeExpr = fmt.Sprintf("t.%s", qCur)
		cursorSelectExpr = curTextExpr
		curMeta = colTypes[cursorCol]
	}

	deletedSelectExpr := "FALSE"
	if deletedCol != "" {
		qDel := pgx.Identifier{deletedCol}.Sanitize()
		deletedSelectExpr = fmt.Sprintf("(t.%s IS NOT NULL)", qDel)
	}

	hasCursor := req.SyncMode == extsdk.SyncModeIncrementalCursor &&
		cursorCol != "" &&
		req.Cursor != nil &&
		strings.TrimSpace(req.Cursor.Value) != ""

	// Prefer native typed keyset comparison & ORDER BY so upstream PG B-Tree indexes are used.
	// Fall back safely to legacy ::text comparison if column type is unsupported or cursor value is incompatible.
	if cursorCol != "" {
		if curMeta.supported && pkMeta.supported {
			typedOrderExpr := fmt.Sprintf("%s ASC, %s ASC", curNativeExpr, pkNativeExpr)
			if !hasCursor {
				query = fmt.Sprintf(
					"SELECT %s, %s, %s, row_to_json(t) FROM %s AS t ORDER BY %s LIMIT $1",
					pkTextExpr, cursorSelectExpr, deletedSelectExpr, tableIdent, typedOrderExpr,
				)
				return query, []any{batchSize + 1}, true
			}
			curVal := strings.TrimSpace(req.Cursor.Value)
			lastPK := strings.TrimSpace(req.Cursor.OpaqueToken)
			if isValidPGCursorValueForType(curVal, curMeta.sqlType) {
				if lastPK != "" && isValidPGCursorValueForType(lastPK, pkMeta.sqlType) {
					query = fmt.Sprintf(
						"SELECT %s, %s, %s, row_to_json(t) FROM %s AS t WHERE (%s, %s) > ($1::%s, $2::%s) ORDER BY %s LIMIT $3",
						pkTextExpr, cursorSelectExpr, deletedSelectExpr, tableIdent,
						curNativeExpr, pkNativeExpr, curMeta.sqlType, pkMeta.sqlType, typedOrderExpr,
					)
					return query, []any{curVal, lastPK, batchSize + 1}, true
				}
				if lastPK == "" {
					query = fmt.Sprintf(
						"SELECT %s, %s, %s, row_to_json(t) FROM %s AS t WHERE %s > $1::%s ORDER BY %s LIMIT $2",
						pkTextExpr, cursorSelectExpr, deletedSelectExpr, tableIdent,
						curNativeExpr, curMeta.sqlType, typedOrderExpr,
					)
					return query, []any{curVal, batchSize + 1}, true
				}
			}
		}

		// Legacy text-cast fallback for unsupported/ambiguous types or legacy cursor values.
		orderExpr := fmt.Sprintf("%s ASC, %s ASC", curTextExpr, pkTextExpr)
		if hasCursor {
			curVal := strings.TrimSpace(req.Cursor.Value)
			lastPK := strings.TrimSpace(req.Cursor.OpaqueToken)
			if lastPK != "" {
				query = fmt.Sprintf(
					"SELECT %s, %s, %s, row_to_json(t) FROM %s AS t WHERE (%s, %s) > ($1, $2) ORDER BY %s LIMIT $3",
					pkTextExpr, cursorSelectExpr, deletedSelectExpr, tableIdent, curTextExpr, pkTextExpr, orderExpr,
				)
				return query, []any{curVal, lastPK, batchSize + 1}, false
			}
			query = fmt.Sprintf(
				"SELECT %s, %s, %s, row_to_json(t) FROM %s AS t WHERE %s > $1 ORDER BY %s LIMIT $2",
				pkTextExpr, cursorSelectExpr, deletedSelectExpr, tableIdent, curTextExpr, orderExpr,
			)
			return query, []any{curVal, batchSize + 1}, false
		}
		query = fmt.Sprintf(
			"SELECT %s, %s, %s, row_to_json(t) FROM %s AS t ORDER BY %s LIMIT $1",
			pkTextExpr, cursorSelectExpr, deletedSelectExpr, tableIdent, orderExpr,
		)
		return query, []any{batchSize + 1}, false
	}

	// No cursor column configured: order by native PK when supported to leverage PK B-Tree.
	if pkMeta.supported {
		query = fmt.Sprintf(
			"SELECT %s, %s, %s, row_to_json(t) FROM %s AS t ORDER BY %s ASC LIMIT $1",
			pkTextExpr, cursorSelectExpr, deletedSelectExpr, tableIdent, pkNativeExpr,
		)
		return query, []any{batchSize + 1}, true
	}
	query = fmt.Sprintf(
		"SELECT %s, %s, %s, row_to_json(t) FROM %s AS t ORDER BY %s ASC LIMIT $1",
		pkTextExpr, cursorSelectExpr, deletedSelectExpr, tableIdent, pkTextExpr,
	)
	return query, []any{batchSize + 1}, false
}

func (d *PostgresDriver) SyncBatch(
	ctx context.Context,
	src *ConnectorSource,
	secrets map[string]string,
	_ extsdk.Principal,
	req extsdk.SyncBatchRequest,
) (*extsdk.SyncBatchResponse, error) {
	if src == nil {
		return nil, fmt.Errorf("%w: connector source is nil", ErrInvalidInput)
	}
	if _, _, _, err := resolvePGDriverColumns(src); err != nil {
		return nil, err
	}
	conn, err := d.connect(ctx, src, secrets)
	if err != nil {
		return nil, err
	}
	defer func() { _ = conn.Close(ctx) }()
	return d.syncBatchWithConn(ctx, conn, nil, src, req)
}

func (d *PostgresDriver) syncBatchWithConn(
	ctx context.Context,
	conn *pgx.Conn,
	colTypeCache map[string]pgColumnTypeMeta,
	src *ConnectorSource,
	req extsdk.SyncBatchRequest,
) (*extsdk.SyncBatchResponse, error) {
	if src == nil {
		return nil, fmt.Errorf("%w: connector source is nil", ErrInvalidInput)
	}
	tableIdent, err := sanitizePGTableIdent(req.SourceTable)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	pkCol, cursorCol, deletedCol, err := resolvePGDriverColumns(src)
	if err != nil {
		return nil, err
	}

	batchSize := req.BatchSize
	if batchSize <= 0 || batchSize > extsdk.MaxConnectorBatchSize {
		batchSize = 500
	}

	// Introspect column OIDs on conn BEFORE opening the read-only transaction so any
	// catalog permission/SQL error cannot leave tx in SQLSTATE 25P02 (aborted) state.
	colsToInspect := []string{pkCol}
	if cursorCol != "" && cursorCol != pkCol {
		colsToInspect = append(colsToInspect, cursorCol)
	}
	colTypes := introspectPGColumnTypes(ctx, conn, d.introspectQueryOverride, tableIdent, colsToInspect, colTypeCache)
	query, args, _ := buildPGSyncQuery(tableIdent, pkCol, cursorCol, deletedCol, colTypes, req, batchSize)

	tx, err := conn.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, &DriverError{Retryable: true, Message: fmt.Sprintf("begin read-only tx: %v", err), Err: err}
	}
	defer func() { _ = tx.Rollback(ctx) }()

	rows, err := tx.Query(ctx, query, args...)
	if err != nil {
		return nil, &DriverError{Retryable: true, Message: fmt.Sprintf("external postgres query failed: %v", err), Err: err}
	}
	defer rows.Close()

	now := time.Now().UTC()
	sourceSystem := "postgres:" + src.Slug
	records := make([]extsdk.ProjectedRecord, 0, batchSize)
	deletedCount := 0
	lastCursor := ""
	lastPK := ""
	hasMore := false

	for rows.Next() {
		var (
			pkVal      string
			curVal     string
			deleted    bool
			rawPayload []byte
		)
		if err := rows.Scan(&pkVal, &curVal, &deleted, &rawPayload); err != nil {
			return nil, &DriverError{Retryable: false, Message: fmt.Sprintf("scan external postgres row: %v", err), Err: err}
		}
		if len(records) >= batchSize {
			hasMore = true
			break
		}
		trimmed := bytes.TrimSpace(rawPayload)
		var rawJSON []byte
		if len(trimmed) == 0 {
			rawJSON = []byte(`{}`)
		} else {
			rawJSON = bytes.Clone(trimmed)
		}
		if deleted {
			deletedCount++
		}
		records = append(records, extsdk.ProjectedRecord{
			SourcePK: pkVal,
			RawJSON:  rawJSON,
			Deleted:  deleted,
			Lineage: extsdk.RecordLineage{
				SourceSystem:   sourceSystem,
				SourceTable:    req.SourceTable,
				SourcePK:       pkVal,
				SyncedAt:       now,
				SourceChecksum: ComputeRecordChecksumRaw(rawJSON, deleted),
			},
		})
		if curVal != "" {
			lastCursor = curVal
			lastPK = pkVal
		}
	}
	if err := rows.Err(); err != nil {
		return nil, &DriverError{Retryable: true, Err: err}
	}

	var nextCursor *extsdk.SyncCursor
	if lastCursor != "" {
		nextCursor = &extsdk.SyncCursor{
			Column:      cursorCol,
			Value:       lastCursor,
			OpaqueToken: lastPK,
			UpdatedAt:   now,
		}
	}
	return &extsdk.SyncBatchResponse{
		Records:    records,
		NextCursor: nextCursor,
		HasMore:    hasMore,
		Stats: &extsdk.SyncBatchStats{
			Fetched: len(records),
			Deleted: deletedCount,
		},
	}, nil
}

func (d *PostgresDriver) Writeback(
	ctx context.Context,
	src *ConnectorSource,
	secrets map[string]string,
	_ extsdk.Principal,
	req extsdk.WritebackRequest,
) (*extsdk.WritebackResponse, error) {
	sqlStmt, args, err := preparePostgresWritebackDML(src, req)
	if err != nil {
		return nil, err
	}
	conn, err := d.connect(ctx, src, secrets)
	if err != nil {
		return nil, err
	}
	defer func() { _ = conn.Close(ctx) }()
	return execPostgresWritebackDML(ctx, conn, req, sqlStmt, args)
}

func (d *PostgresDriver) writebackWithExec(
	ctx context.Context,
	execer pgExecer,
	src *ConnectorSource,
	req extsdk.WritebackRequest,
) (*extsdk.WritebackResponse, error) {
	sqlStmt, args, err := preparePostgresWritebackDML(src, req)
	if err != nil {
		return nil, err
	}
	return execPostgresWritebackDML(ctx, execer, req, sqlStmt, args)
}

func preparePostgresWritebackDML(src *ConnectorSource, req extsdk.WritebackRequest) (string, []any, error) {
	if src == nil {
		return "", nil, fmt.Errorf("%w: connector source is nil", ErrInvalidInput)
	}
	if err := req.Validate(); err != nil {
		return "", nil, &DriverError{Retryable: false, Err: fmt.Errorf("%w: %v", ErrInvalidInput, err)}
	}

	templates, _ := src.Config["writeback_templates"].(map[string]any)
	tplRaw, ok := templates[req.Operation].(map[string]any)
	if !ok || tplRaw == nil {
		return "", nil, &DriverError{
			Retryable: false,
			Err:       fmt.Errorf("%w: postgres driver has no writeback_template for operation %q", ErrWritebackUnsupported, req.Operation),
		}
	}
	sqlStmt, _ := tplRaw["sql"].(string)
	if err := validateSingleDMLTemplateSQL(req.Operation, sqlStmt); err != nil {
		return "", nil, &DriverError{Retryable: false, Err: err}
	}

	var args []any
	if rawKeys, ok := tplRaw["param_keys"].([]any); ok {
		args = make([]any, 0, len(rawKeys))
		for _, k := range rawKeys {
			key := strings.TrimSpace(fmt.Sprintf("%v", k))
			val, present := req.Payload[key]
			if !present {
				return "", nil, &DriverError{
					Retryable: false,
					Err:       fmt.Errorf("%w: writeback payload missing required parameter %q", ErrInvalidInput, key),
				}
			}
			args = append(args, val)
		}
	}
	return strings.TrimSpace(sqlStmt), args, nil
}

func execPostgresWritebackDML(
	ctx context.Context,
	execer pgExecer,
	req extsdk.WritebackRequest,
	sqlStmt string,
	args []any,
) (*extsdk.WritebackResponse, error) {
	tag, err := execer.Exec(ctx, sqlStmt, args...)
	if err != nil {
		return nil, &DriverError{Retryable: true, Message: fmt.Sprintf("postgres writeback failed: %v", err), Err: err}
	}
	return &extsdk.WritebackResponse{
		RequestID:   req.RequestID,
		Status:      extsdk.WritebackStatusSucceeded,
		ExternalRef: fmt.Sprintf("pg:%s:%d", req.Operation, tag.RowsAffected()),
		Result:      map[string]any{"rows_affected": tag.RowsAffected()},
		CompletedAt: time.Now().UTC(),
	}, nil
}

func sanitizePGTableIdent(table string) (string, error) {
	parts := strings.Split(strings.TrimSpace(table), ".")
	if len(parts) == 0 || len(parts) > 2 {
		return "", fmt.Errorf("invalid postgres table identifier %q", table)
	}
	ident := make(pgx.Identifier, 0, len(parts))
	for _, p := range parts {
		if !rePGSQLIdent.MatchString(p) {
			return "", fmt.Errorf("invalid postgres identifier segment %q", p)
		}
		ident = append(ident, p)
	}
	return ident.Sanitize(), nil
}

func buildPostgresDSNFromParts(cfg map[string]any, secrets map[string]string) (string, error) {
	host := configString(cfg, "host")
	if host == "" {
		host = strings.TrimSpace(secrets["host"])
	}
	if host == "" {
		return "", nil
	}
	if strings.HasPrefix(host, "/") || strings.Contains(host, ",") {
		return "", fmt.Errorf("%w: postgres host %q is forbidden", ErrSSRFBlocked, host)
	}
	port := configInt(cfg, "port", 5432)
	if port <= 0 || port > 65535 {
		return "", fmt.Errorf("%w: invalid postgres port %d", ErrInvalidInput, port)
	}
	dbName := configString(cfg, "database")
	if dbName == "" {
		dbName = strings.TrimSpace(secrets["database"])
	}
	user := strings.TrimSpace(secrets["username"])
	if user == "" {
		user = configString(cfg, "username")
	}
	pass := secrets["password"]
	sslmode := configString(cfg, "sslmode")
	if sslmode == "" {
		sslmode = "prefer"
	}
	u := &url.URL{
		Scheme: "postgres",
		Host:   net.JoinHostPort(host, strconv.Itoa(port)),
		Path:   "/" + dbName,
	}
	if user != "" {
		if pass != "" {
			u.User = url.UserPassword(user, pass)
		} else {
			u.User = url.User(user)
		}
	}
	q := url.Values{}
	q.Set("sslmode", sslmode)
	u.RawQuery = q.Encode()
	return u.String(), nil
}
