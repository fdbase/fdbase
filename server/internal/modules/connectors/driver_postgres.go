package connectors

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

var rePGSQLIdent = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]{0,62}$`)

// PostgresDriver connects to an external PostgreSQL database using pgx with netsec.SafeDialContext
// SSRF protection, executes READ ONLY incremental cursor SELECTs, and supports optional
// pre-configured parameterized SQL writeback templates.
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

func (d *PostgresDriver) connect(ctx context.Context, src *ConnectorSource, secrets map[string]string) (*pgx.Conn, error) {
	dsn := strings.TrimSpace(secrets["dsn"])
	if dsn == "" {
		dsn = buildPostgresDSNFromParts(src.Config, secrets)
	}
	if dsn == "" {
		return nil, &DriverError{Retryable: false, Err: fmt.Errorf("%w: postgres driver requires vault secret 'dsn' or connection credentials", ErrInvalidInput)}
	}
	connCfg, err := pgx.ParseConfig(dsn)
	if err != nil {
		return nil, &DriverError{Retryable: false, Err: fmt.Errorf("%w: invalid postgres dsn", ErrInvalidInput)}
	}
	host := strings.TrimSpace(connCfg.Host)
	if host == "" {
		return nil, &DriverError{Retryable: false, Err: fmt.Errorf("%w: postgres host is required", ErrInvalidInput)}
	}
	if err := ValidateEgressDomain(host, src.EgressDomains); err != nil {
		return nil, err
	}
	if netsec.IsBlockedMetadataHost(host) {
		return nil, fmt.Errorf("%w: postgres metadata host %q is blocked", ErrSSRFBlocked, host)
	}
	if addr, ok := netsec.ParseIPOrObfuscated(host); ok {
		if err := d.policy.ValidateIPPort(addr, int(connCfg.Port)); err != nil {
			return nil, fmt.Errorf("%w: %v", ErrSSRFBlocked, err)
		}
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
	var (
		query string
		args  []any
	)

	cursorSelectExpr := `''::text`
	orderExpr := qPK + " ASC"
	if cursorCol != "" {
		qCur := pgx.Identifier{cursorCol}.Sanitize()
		cursorSelectExpr = fmt.Sprintf("COALESCE((t.%s)::text, '')", qCur)
		orderExpr = fmt.Sprintf("t.%s ASC, t.%s ASC", qCur, qPK)
	}
	deletedSelectExpr := "FALSE"
	if deletedCol != "" {
		qDel := pgx.Identifier{deletedCol}.Sanitize()
		deletedSelectExpr = fmt.Sprintf("(t.%s IS NOT NULL)", qDel)
	}

	if req.SyncMode == extsdk.SyncModeIncrementalCursor && cursorCol != "" && req.Cursor != nil && strings.TrimSpace(req.Cursor.Value) != "" {
		qCur := pgx.Identifier{cursorCol}.Sanitize()
		query = fmt.Sprintf(
			"SELECT (t.%s)::text, %s, %s, row_to_json(t)::jsonb FROM %s AS t WHERE (t.%s)::text > $1 ORDER BY %s LIMIT $2",
			qPK, cursorSelectExpr, deletedSelectExpr, tableIdent, qCur, orderExpr,
		)
		args = []any{strings.TrimSpace(req.Cursor.Value), batchSize + 1}
	} else {
		query = fmt.Sprintf(
			"SELECT (t.%s)::text, %s, %s, row_to_json(t)::jsonb FROM %s AS t ORDER BY %s LIMIT $1",
			qPK, cursorSelectExpr, deletedSelectExpr, tableIdent, orderExpr,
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
		}
	}
	if err := rows.Err(); err != nil {
		return nil, &DriverError{Retryable: true, Err: err}
	}

	var nextCursor *extsdk.SyncCursor
	if lastCursor != "" {
		nextCursor = &extsdk.SyncCursor{
			Column:    cursorCol,
			Value:     lastCursor,
			UpdatedAt: now,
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
	sqlStmt = strings.TrimSpace(sqlStmt)
	if sqlStmt == "" || strings.Contains(sqlStmt, ";") {
		return nil, &DriverError{Retryable: false, Err: fmt.Errorf("%w: invalid or multi-statement writeback sql template for %q", ErrInvalidInput, req.Operation)}
	}

	var args []any
	if rawKeys, ok := tplRaw["param_keys"].([]any); ok {
		args = make([]any, 0, len(rawKeys))
		for _, k := range rawKeys {
			key := strings.TrimSpace(fmt.Sprintf("%v", k))
			args = append(args, req.Payload[key])
		}
	}

	conn, err := d.connect(ctx, src, secrets)
	if err != nil {
		return nil, err
	}
	defer func() { _ = conn.Close(ctx) }()

	tag, err := conn.Exec(ctx, sqlStmt, args...)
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

func buildPostgresDSNFromParts(cfg map[string]any, secrets map[string]string) string {
	host := configString(cfg, "host")
	if host == "" {
		host = strings.TrimSpace(secrets["host"])
	}
	if host == "" {
		return ""
	}
	port := configInt(cfg, "port", 5432)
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
		Host:   fmt.Sprintf("%s:%d", host, port),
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
	return u.String()
}
