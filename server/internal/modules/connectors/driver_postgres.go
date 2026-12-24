package connectors

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

var (
	rePGSQLIdent        = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]{0,62}$`)
	rePGAllowedDMLStart = regexp.MustCompile(`(?i)^\s*(INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+`)
	rePGForbiddenSQL = regexp.MustCompile(`(?i)\b(DROP|ALTER|TRUNCATE|GRANT|REVOKE|CREATE|COPY|DO|CALL|RESET|EXECUTE|PREPARE|DEALLOCATE|VACUUM|ANALYZE|CLUSTER|LOCK|LISTEN|NOTIFY|LOAD|DISCARD|DBLINK|LO_IMPORT|LO_EXPORT|PG_[A-Z0-9_]+|SET\s+(?:ROLE|SESSION|LOCAL|TRANSACTION|CONSTRAINTS|SEARCH_PATH|TIME))\b`)
)

// PostgresDriver connects to an external PostgreSQL database using pgx with netsec.SafeDialContext
// SSRF protection, executes READ ONLY incremental cursor SELECTs, and supports optional
// pre-configured parameterized DML writeback templates.
type PostgresDriver struct {
	policy netsec.Policy
}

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

func (d *PostgresDriver) connect(ctx context.Context, src *ConnectorSource, secrets map[string]string) (*pgx.Conn, error) {
	dsn := strings.TrimSpace(secrets["dsn"])
	if dsn == "" {
		var err error
		dsn, err = buildPostgresDSNFromParts(src.Config, secrets)
		if err != nil {
			return nil, err
		}
	}
	if dsn == "" {
		return nil, &DriverError{Retryable: false, Err: fmt.Errorf("%w: postgres driver requires vault secret 'dsn' or connection credentials", ErrInvalidInput)}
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
	conn, err := pgx.ConnectConfig(ctx, connCfg)
	if err != nil {
		if netsec.IsSSRFBlocked(err) {
			return nil, fmt.Errorf("%w: %v", ErrSSRFBlocked, err)
		}
		return nil, &DriverError{Retryable: true, Message: fmt.Sprintf("external postgres connect failed: %v", err), Err: err}
	}
	return conn, nil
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
	tableIdent, err := sanitizePGTableIdent(req.SourceTable)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	pkCol := configString(src.Config, "pk_column")
	if pkCol == "" {
		pkCol = "id"
	}
	if !rePGSQLIdent.MatchString(pkCol) {
		return nil, fmt.Errorf("%w: invalid pk_column %q", ErrInvalidInput, pkCol)
	}
	cursorCol := src.CursorColumn
	if cursorCol == "" {
		cursorCol = configString(src.Config, "cursor_column")
	}
	if cursorCol != "" && !rePGSQLIdent.MatchString(cursorCol) {
		return nil, fmt.Errorf("%w: invalid cursor_column %q", ErrInvalidInput, cursorCol)
	}
	deletedCol := configString(src.Config, "deleted_column")
	if deletedCol != "" && !rePGSQLIdent.MatchString(deletedCol) {
		return nil, fmt.Errorf("%w: invalid deleted_column %q", ErrInvalidInput, deletedCol)
	}

	batchSize := req.BatchSize
	if batchSize <= 0 || batchSize > extsdk.MaxConnectorBatchSize {
		batchSize = 500
	}

	conn, err := d.connect(ctx, src, secrets)
	if err != nil {
		return nil, err
	}
	defer func() { _ = conn.Close(ctx) }()

	tx, err := conn.BeginTx(ctx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, &DriverError{Retryable: true, Message: fmt.Sprintf("begin read-only tx: %v", err), Err: err}
	}
	defer func() { _ = tx.Rollback(ctx) }()

	qPK := pgx.Identifier{pkCol}.Sanitize()
	pkTextExpr := fmt.Sprintf("(t.%s)::text", qPK)

	var (
		query string
		args  []any
	)

	cursorSelectExpr := `''::text`
	orderExpr := pkTextExpr + " ASC"
	if cursorCol != "" {
		qCur := pgx.Identifier{cursorCol}.Sanitize()
		curTextExpr := fmt.Sprintf("COALESCE((t.%s)::text, '')", qCur)
		cursorSelectExpr = curTextExpr
		// Consistent text-cast composite keyset ordering prevents both numeric-vs-text loop drift
		// and dropped rows when multiple rows share identical cursor timestamps across batches.
		orderExpr = fmt.Sprintf("%s ASC, %s ASC", curTextExpr, pkTextExpr)
	}
	deletedSelectExpr := "FALSE"
	if deletedCol != "" {
		qDel := pgx.Identifier{deletedCol}.Sanitize()
		deletedSelectExpr = fmt.Sprintf("(t.%s IS NOT NULL)", qDel)
	}

	if req.SyncMode == extsdk.SyncModeIncrementalCursor && cursorCol != "" && req.Cursor != nil && strings.TrimSpace(req.Cursor.Value) != "" {
		qCur := pgx.Identifier{cursorCol}.Sanitize()
		curTextExpr := fmt.Sprintf("COALESCE((t.%s)::text, '')", qCur)
		curVal := strings.TrimSpace(req.Cursor.Value)
		lastPK := strings.TrimSpace(req.Cursor.OpaqueToken)
		if lastPK != "" {
			query = fmt.Sprintf(
				"SELECT %s, %s, %s, row_to_json(t)::jsonb FROM %s AS t WHERE (%s, %s) > ($1, $2) ORDER BY %s LIMIT $3",
				pkTextExpr, cursorSelectExpr, deletedSelectExpr, tableIdent, curTextExpr, pkTextExpr, orderExpr,
			)
			args = []any{curVal, lastPK, batchSize + 1}
		} else {
			query = fmt.Sprintf(
				"SELECT %s, %s, %s, row_to_json(t)::jsonb FROM %s AS t WHERE %s > $1 ORDER BY %s LIMIT $2",
				pkTextExpr, cursorSelectExpr, deletedSelectExpr, tableIdent, curTextExpr, orderExpr,
			)
			args = []any{curVal, batchSize + 1}
		}
	} else {
		query = fmt.Sprintf(
			"SELECT %s, %s, %s, row_to_json(t)::jsonb FROM %s AS t ORDER BY %s LIMIT $1",
			pkTextExpr, cursorSelectExpr, deletedSelectExpr, tableIdent, orderExpr,
		)
		args = []any{batchSize + 1}
	}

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
		var data map[string]any
		if len(rawPayload) > 0 {
			if err := json.Unmarshal(rawPayload, &data); err != nil {
				return nil, &DriverError{Retryable: false, Err: err}
			}
		}
		if data == nil {
			data = map[string]any{}
		}
		if deleted {
			deletedCount++
		}
		records = append(records, extsdk.ProjectedRecord{
			SourcePK: pkVal,
			Data:     data,
			Deleted:  deleted,
			Lineage: extsdk.RecordLineage{
				SourceSystem:   sourceSystem,
				SourceTable:    req.SourceTable,
				SourcePK:       pkVal,
				SyncedAt:       now,
				SourceChecksum: ComputeRecordChecksum(data, deleted),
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
	if src == nil {
		return nil, fmt.Errorf("%w: connector source is nil", ErrInvalidInput)
	}
	if err := req.Validate(); err != nil {
		return nil, &DriverError{Retryable: false, Err: fmt.Errorf("%w: %v", ErrInvalidInput, err)}
	}

	templates, _ := src.Config["writeback_templates"].(map[string]any)
	tplRaw, ok := templates[req.Operation].(map[string]any)
	if !ok || tplRaw == nil {
		return nil, &DriverError{
			Retryable: false,
			Err:       fmt.Errorf("%w: postgres driver has no writeback_template for operation %q", ErrWritebackUnsupported, req.Operation),
		}
	}
	sqlStmt, _ := tplRaw["sql"].(string)
	if err := validateSingleDMLTemplateSQL(req.Operation, sqlStmt); err != nil {
		return nil, &DriverError{Retryable: false, Err: err}
	}

	var args []any
	if rawKeys, ok := tplRaw["param_keys"].([]any); ok {
		args = make([]any, 0, len(rawKeys))
		for _, k := range rawKeys {
			key := strings.TrimSpace(fmt.Sprintf("%v", k))
			val, present := req.Payload[key]
			if !present {
				return nil, &DriverError{
					Retryable: false,
					Err:       fmt.Errorf("%w: writeback payload missing required parameter %q", ErrInvalidInput, key),
				}
			}
			args = append(args, val)
		}
	}

	conn, err := d.connect(ctx, src, secrets)
	if err != nil {
		return nil, err
	}
	defer func() { _ = conn.Close(ctx) }()

	tag, err := conn.Exec(ctx, strings.TrimSpace(sqlStmt), args...)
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
