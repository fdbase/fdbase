package devstudio

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"time"
	"unicode"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/realchendahuang/fdbase/server/internal/platform/crypto"
)

// RegisterERPConnectorInput defines parameters for creating a read-only external ERP connector.
type RegisterERPConnectorInput struct {
	OrgID         string   `json:"org_id"`
	Slug          string   `json:"slug"`
	Name          string   `json:"name,omitempty"`
	Driver        string   `json:"driver,omitempty"` // postgres | mysql
	DSN           string   `json:"dsn"`
	AllowedTables []string `json:"allowed_tables"`
	RowLimit      int      `json:"row_limit,omitempty"`
	TimeoutMS     int      `json:"timeout_ms,omitempty"`
	Enabled       *bool    `json:"enabled,omitempty"`
}

// UpdateERPConnectorInput defines mutable fields for updating a read-only external ERP connector.
type UpdateERPConnectorInput struct {
	Name          *string   `json:"name,omitempty"`
	DSN           *string   `json:"dsn,omitempty"`
	AllowedTables *[]string `json:"allowed_tables,omitempty"`
	RowLimit      *int      `json:"row_limit,omitempty"`
	TimeoutMS     *int      `json:"timeout_ms,omitempty"`
	Enabled       *bool     `json:"enabled,omitempty"`
}

// ERPTestResult reports the live connectivity check result for an external ERP connector.
type ERPTestResult struct {
	ConnectorID   string    `json:"connector_id"`
	Slug          string    `json:"slug"`
	Driver        string    `json:"driver"`
	OK            bool      `json:"ok"`
	LatencyMS     int64     `json:"latency_ms"`
	ServerVersion string    `json:"server_version,omitempty"`
	Error         string    `json:"error,omitempty"`
	CheckedAt     time.Time `json:"checked_at"`
}

// ERPTableColumn describes a single column on a whitelisted external ERP table.
type ERPTableColumn struct {
	Name     string `json:"name"`
	DataType string `json:"data_type"`
	Nullable bool   `json:"nullable"`
}

// ERPTableSchema describes one whitelisted external ERP table's introspected columns.
type ERPTableSchema struct {
	Table   string           `json:"table"`
	Columns []ERPTableColumn `json:"columns"`
}

// ERPSchemaResult returns column metadata for all allowed_tables on an ERP connector.
type ERPSchemaResult struct {
	ConnectorID string           `json:"connector_id"`
	Slug        string           `json:"slug"`
	Tables      []ERPTableSchema `json:"tables"`
}

// RegisterERPConnector stores an encrypted external database connector with strict table whitelist.
func (s *Service) RegisterERPConnector(ctx context.Context, in RegisterERPConnectorInput) (*ERPConnector, error) {
	if s.vault == nil {
		return nil, ErrVaultRequired
	}
	orgID := strings.TrimSpace(in.OrgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	slug := strings.TrimSpace(in.Slug)
	if err := validateResourceSlug(slug); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}

	driver := strings.ToLower(strings.TrimSpace(in.Driver))
	if driver == "" {
		driver = ERPDriverPostgres
	}
	if driver != ERPDriverPostgres {
		return nil, fmt.Errorf("%w: only PostgreSQL ('postgres') ERP connectors are supported (got %q)", ErrUnsupportedDriver, driver)
	}

	dsn := strings.TrimSpace(in.DSN)
	if dsn == "" {
		return nil, fmt.Errorf("%w: dsn is required", ErrInvalidInput)
	}
	if err := s.validateExternalERPDSN(dsn); err != nil {
		return nil, err
	}

	allowed, err := normalizeAllowedTables(in.AllowedTables)
	if err != nil {
		return nil, err
	}
	if len(allowed) == 0 {
		return nil, fmt.Errorf("%w: allowed_tables must contain at least one whitelisted table", ErrInvalidInput)
	}

	rowLimit := in.RowLimit
	if rowLimit <= 0 {
		rowLimit = DefaultERPRowLimit
	}
	if rowLimit > MaxERPRowLimit {
		rowLimit = MaxERPRowLimit
	}

	timeoutMS := in.TimeoutMS
	if timeoutMS <= 0 {
		timeoutMS = DefaultERPTimeout
	}
	if timeoutMS < MinERPTimeout {
		timeoutMS = MinERPTimeout
	}
	if timeoutMS > MaxERPTimeout {
		timeoutMS = MaxERPTimeout
	}

	name := strings.TrimSpace(in.Name)
	if name == "" {
		name = slug
	}
	enabled := true
	if in.Enabled != nil {
		enabled = *in.Enabled
	}

	connID := uuid.NewString()
	dsnEnc, err := s.vault.EncryptSecret([]byte(dsn), crypto.RowAAD("external_db_connectors", connID, "dsn_enc"))
	if err != nil {
		return nil, fmt.Errorf("devstudio: encrypt erp dsn: %w", err)
	}

	allowedJSON, err := json.Marshal(allowed)
	if err != nil {
		return nil, fmt.Errorf("devstudio: marshal allowed_tables: %w", err)
	}

	row := s.pool.QueryRow(ctx, `
		INSERT INTO external_db_connectors (
			id, org_id, slug, name, driver, dsn_enc, allowed_tables, row_limit, timeout_ms, enabled
		) VALUES (
			$1::uuid, $2::uuid, $3, $4, $5, $6, $7::jsonb, $8, $9, $10
		)
		RETURNING id::text, org_id::text, slug, name, driver, dsn_enc, allowed_tables, row_limit, timeout_ms, enabled, created_at, updated_at
	`, connID, orgID, slug, name, driver, dsnEnc, string(allowedJSON), rowLimit, timeoutMS, enabled)

	conn, err := scanERPConnector(row)
	if err != nil {
		return nil, mapPGError(err, "external_db_connector")
	}
	return conn, nil
}

// ListERPConnectors lists registered read-only ERP connectors for an organization.
func (s *Service) ListERPConnectors(ctx context.Context, orgID string) ([]ERPConnector, error) {
	args := make([]any, 0, 1)
	where := "1=1"
	if trimmed := strings.TrimSpace(orgID); trimmed != "" {
		args = append(args, trimmed)
		where = "org_id = $1::uuid"
	}

	rows, err := s.pool.Query(ctx, `
		SELECT id::text, org_id::text, slug, name, driver, dsn_enc, allowed_tables, row_limit, timeout_ms, enabled, created_at, updated_at
		FROM external_db_connectors
		WHERE `+where+`
		ORDER BY updated_at DESC, created_at DESC
		LIMIT 200
	`, args...)
	if err != nil {
		return nil, fmt.Errorf("devstudio: list external_db_connectors: %w", err)
	}
	defer rows.Close()

	out := make([]ERPConnector, 0)
	for rows.Next() {
		conn, err := scanERPConnector(rows)
		if err != nil {
			return nil, fmt.Errorf("devstudio: scan external_db_connector: %w", err)
		}
		out = append(out, *conn)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("devstudio: iterate external_db_connectors: %w", err)
	}
	return out, nil
}

// UpdateERPConnector patches an external ERP connector owned by orgID.
func (s *Service) UpdateERPConnector(ctx context.Context, orgID, connectorID string, in UpdateERPConnectorInput) (*ERPConnector, error) {
	orgID = strings.TrimSpace(orgID)
	connectorID = strings.TrimSpace(connectorID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	if _, err := uuid.Parse(connectorID); err != nil {
		return nil, fmt.Errorf("%w: valid connector_id is required", ErrInvalidInput)
	}

	var cur ERPConnector
	var curDSNEnc string
	var allowedRaw []byte
	if err := s.pool.QueryRow(ctx, `
		SELECT id::text, org_id::text, slug, name, driver, dsn_enc, allowed_tables, row_limit, timeout_ms, enabled, created_at, updated_at
		FROM external_db_connectors
		WHERE id = $1::uuid AND org_id = $2::uuid
	`, connectorID, orgID).Scan(
		&cur.ID, &cur.OrgID, &cur.Slug, &cur.Name, &cur.Driver, &curDSNEnc, &allowedRaw,
		&cur.RowLimit, &cur.TimeoutMS, &cur.Enabled, &cur.CreatedAt, &cur.UpdatedAt,
	); err != nil {
		return nil, mapPGError(err, "external_db_connector")
	}
	_ = json.Unmarshal(allowedRaw, &cur.AllowedTables)

	name := cur.Name
	if in.Name != nil && strings.TrimSpace(*in.Name) != "" {
		name = strings.TrimSpace(*in.Name)
	}
	dsnEnc := curDSNEnc
	if in.DSN != nil && strings.TrimSpace(*in.DSN) != "" {
		if s.vault == nil {
			return nil, ErrVaultRequired
		}
		dsn := strings.TrimSpace(*in.DSN)
		if err := s.validateExternalERPDSN(dsn); err != nil {
			return nil, err
		}
		enc, err := s.vault.EncryptSecret([]byte(dsn), crypto.RowAAD("external_db_connectors", cur.ID, "dsn_enc"))
		if err != nil {
			return nil, fmt.Errorf("devstudio: encrypt erp dsn: %w", err)
		}
		dsnEnc = enc
	}
	allowed := cur.AllowedTables
	if in.AllowedTables != nil {
		norm, err := normalizeAllowedTables(*in.AllowedTables)
		if err != nil {
			return nil, err
		}
		if len(norm) == 0 {
			return nil, fmt.Errorf("%w: allowed_tables must contain at least one table", ErrInvalidInput)
		}
		allowed = norm
	}
	allowedJSON, err := json.Marshal(allowed)
	if err != nil {
		return nil, fmt.Errorf("devstudio: marshal allowed_tables: %w", err)
	}
	rowLimit := cur.RowLimit
	if in.RowLimit != nil {
		rowLimit = *in.RowLimit
		if rowLimit <= 0 {
			rowLimit = DefaultERPRowLimit
		}
		if rowLimit > MaxERPRowLimit {
			rowLimit = MaxERPRowLimit
		}
	}
	timeoutMS := cur.TimeoutMS
	if in.TimeoutMS != nil {
		timeoutMS = *in.TimeoutMS
		if timeoutMS < MinERPTimeout {
			timeoutMS = MinERPTimeout
		}
		if timeoutMS > MaxERPTimeout {
			timeoutMS = MaxERPTimeout
		}
	}
	enabled := cur.Enabled
	if in.Enabled != nil {
		enabled = *in.Enabled
	}

	row := s.pool.QueryRow(ctx, `
		UPDATE external_db_connectors
		SET name = $3, dsn_enc = $4, allowed_tables = $5::jsonb, row_limit = $6, timeout_ms = $7, enabled = $8, updated_at = now()
		WHERE id = $1::uuid AND org_id = $2::uuid
		RETURNING id::text, org_id::text, slug, name, driver, dsn_enc, allowed_tables, row_limit, timeout_ms, enabled, created_at, updated_at
	`, connectorID, orgID, name, dsnEnc, string(allowedJSON), rowLimit, timeoutMS, enabled)
	return scanERPConnector(row)
}

// DeleteERPConnector deletes an external ERP connector owned by orgID.
func (s *Service) DeleteERPConnector(ctx context.Context, orgID, connectorID string) error {
	tag, err := s.pool.Exec(ctx, `DELETE FROM external_db_connectors WHERE id = $1::uuid AND org_id = $2::uuid`,
		strings.TrimSpace(connectorID), strings.TrimSpace(orgID))
	if err != nil {
		return fmt.Errorf("devstudio: delete external_db_connector: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// TestERPConnector opens a short-lived read-only connection and executes `SELECT version()` to verify connectivity.
func (s *Service) TestERPConnector(ctx context.Context, orgID, connectorID string) (*ERPTestResult, error) {
	if s.vault == nil {
		return nil, ErrVaultRequired
	}
	var id, slug, driver, dsnEnc string
	var timeoutMS int
	if err := s.pool.QueryRow(ctx, `
		SELECT id::text, slug, driver, dsn_enc, timeout_ms
		FROM external_db_connectors
		WHERE id = $1::uuid AND org_id = $2::uuid
	`, strings.TrimSpace(connectorID), strings.TrimSpace(orgID)).Scan(&id, &slug, &driver, &dsnEnc, &timeoutMS); err != nil {
		return nil, mapPGError(err, "external_db_connector")
	}
	res := &ERPTestResult{
		ConnectorID: id,
		Slug:        slug,
		Driver:      driver,
		CheckedAt:   time.Now().UTC(),
	}
	if driver != ERPDriverPostgres {
		res.Error = fmt.Sprintf("unsupported driver %q", driver)
		return res, nil
	}
	dsnBytes, err := s.vault.DecryptSecret(dsnEnc, crypto.RowAAD("external_db_connectors", id, "dsn_enc"))
	if err != nil {
		res.Error = err.Error()
		return res, nil
	}
	if err := s.validateExternalERPDSN(string(dsnBytes)); err != nil {
		res.Error = err.Error()
		return res, nil
	}
	if timeoutMS < MinERPTimeout || timeoutMS > MaxERPTimeout {
		timeoutMS = DefaultERPTimeout
	}
	start := time.Now()
	probeCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutMS)*time.Millisecond)
	defer cancel()
	pgConn, err := pgx.Connect(probeCtx, string(dsnBytes))
	if err != nil {
		res.LatencyMS = time.Since(start).Milliseconds()
		res.Error = err.Error()
		return res, nil
	}
	defer func() {
		cCtx, cCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cCancel()
		_ = pgConn.Close(cCtx)
	}()
	var ver string
	if err := pgConn.QueryRow(probeCtx, "SELECT version()").Scan(&ver); err != nil {
		res.LatencyMS = time.Since(start).Milliseconds()
		res.Error = err.Error()
		return res, nil
	}
	res.OK = true
	res.ServerVersion = ver
	res.LatencyMS = time.Since(start).Milliseconds()
	return res, nil
}

// InspectERPSchema introspects column names and types strictly for the connector's allowed_tables whitelist.
func (s *Service) InspectERPSchema(ctx context.Context, orgID, connectorID string) (*ERPSchemaResult, error) {
	if s.vault == nil {
		return nil, ErrVaultRequired
	}
	var id, slug, driver, dsnEnc string
	var allowedRaw []byte
	var timeoutMS int
	if err := s.pool.QueryRow(ctx, `
		SELECT id::text, slug, driver, dsn_enc, allowed_tables, timeout_ms
		FROM external_db_connectors
		WHERE id = $1::uuid AND org_id = $2::uuid
	`, strings.TrimSpace(connectorID), strings.TrimSpace(orgID)).Scan(&id, &slug, &driver, &dsnEnc, &allowedRaw, &timeoutMS); err != nil {
		return nil, mapPGError(err, "external_db_connector")
	}
	var allowedTables []string
	_ = json.Unmarshal(allowedRaw, &allowedTables)
	if driver != ERPDriverPostgres {
		return nil, fmt.Errorf("%w: only postgres supported", ErrUnsupportedDriver)
	}
	dsnBytes, err := s.vault.DecryptSecret(dsnEnc, crypto.RowAAD("external_db_connectors", id, "dsn_enc"))
	if err != nil {
		return nil, err
	}
	if err := s.validateExternalERPDSN(string(dsnBytes)); err != nil {
		return nil, err
	}
	if timeoutMS < MinERPTimeout || timeoutMS > MaxERPTimeout {
		timeoutMS = DefaultERPTimeout
	}
	qCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutMS)*time.Millisecond)
	defer cancel()
	pgConn, err := pgx.Connect(qCtx, string(dsnBytes))
	if err != nil {
		return nil, fmt.Errorf("devstudio: connect external postgres: %w", err)
	}
	defer func() {
		cCtx, cCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cCancel()
		_ = pgConn.Close(cCtx)
	}()

	tx, err := pgConn.BeginTx(qCtx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, err
	}
	defer func() {
		rbCtx, rbCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer rbCancel()
		_ = tx.Rollback(rbCtx)
	}()

	out := &ERPSchemaResult{
		ConnectorID: id,
		Slug:        slug,
		Tables:      make([]ERPTableSchema, 0, len(allowedTables)),
	}
	for _, tbl := range allowedTables {
		schemaName := "public"
		tableName := tbl
		if parts := strings.SplitN(tbl, ".", 2); len(parts) == 2 {
			schemaName = parts[0]
			tableName = parts[1]
		}
		rows, err := tx.Query(qCtx, `
			SELECT column_name, data_type, (is_nullable = 'YES')
			FROM information_schema.columns
			WHERE table_schema = $1 AND table_name = $2
			ORDER BY ordinal_position ASC
		`, schemaName, tableName)
		if err != nil {
			continue
		}
		cols := make([]ERPTableColumn, 0)
		for rows.Next() {
			var c ERPTableColumn
			if rows.Scan(&c.Name, &c.DataType, &c.Nullable) == nil {
				cols = append(cols, c)
			}
		}
		rows.Close()
		out.Tables = append(out.Tables, ERPTableSchema{
			Table:   tbl,
			Columns: cols,
		})
	}
	return out, nil
}

// ExecuteReadOnlyQuery executes a whitelisted read-only SQL query against connectorID.
// Prefer ExecuteReadOnlyQueryForOrg in HTTP handlers to enforce strict organization ownership.
func (s *Service) ExecuteReadOnlyQuery(ctx context.Context, connectorID, sqlQuery string) (*ERPQueryResult, error) {
	return s.executeReadOnlyQuery(ctx, "", connectorID, sqlQuery, false)
}

// ExecuteReadOnlyQueryForOrg enforces strict organization ownership (`org_id = orgID`),
// rejects non-PostgreSQL or self-DB targets, validates `sqlQuery` against the strict read-only
// AST/lexical whitelist, enforces `allowed_tables` + hard `LIMIT <= 200`, and runs inside
// a PostgreSQL READ ONLY transaction with `statement_timeout`.
func (s *Service) ExecuteReadOnlyQueryForOrg(ctx context.Context, orgID, connectorID, sqlQuery string) (*ERPQueryResult, error) {
	orgID = strings.TrimSpace(orgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	return s.executeReadOnlyQuery(ctx, orgID, connectorID, sqlQuery, true)
}

func (s *Service) executeReadOnlyQuery(ctx context.Context, orgID, connectorID, sqlQuery string, requireOrg bool) (*ERPQueryResult, error) {
	if s.vault == nil {
		return nil, ErrVaultRequired
	}
	connectorID = strings.TrimSpace(connectorID)
	if connectorID == "" {
		return nil, fmt.Errorf("%w: connectorID is required", ErrInvalidInput)
	}

	where := "slug = $1"
	if _, err := uuid.Parse(connectorID); err == nil {
		where = "id = $1::uuid"
	}
	args := []any{connectorID}
	if requireOrg {
		where += " AND org_id = $2::uuid"
		args = append(args, orgID)
	}

	var (
		id         string
		driver     string
		dsnEnc     string
		allowedRaw []byte
		rowLimit   int
		timeoutMS  int
		enabled    bool
	)
	if err := s.pool.QueryRow(ctx, `
		SELECT id::text, driver, dsn_enc, allowed_tables, row_limit, timeout_ms, enabled
		FROM external_db_connectors
		WHERE `+where, args...).Scan(&id, &driver, &dsnEnc, &allowedRaw, &rowLimit, &timeoutMS, &enabled); err != nil {
		return nil, mapPGError(err, "external_db_connector")
	}
	if !enabled {
		return nil, fmt.Errorf("%w: connector %q is disabled", ErrInvalidInput, connectorID)
	}

	var allowedTables []string
	if len(allowedRaw) > 0 {
		_ = json.Unmarshal(allowedRaw, &allowedTables)
	}
	if rowLimit <= 0 || rowLimit > MaxERPRowLimit {
		rowLimit = MaxERPRowLimit
	}
	if timeoutMS < MinERPTimeout || timeoutMS > MaxERPTimeout {
		timeoutMS = DefaultERPTimeout
	}

	// Enforce strict read-only lexical/structural validation BEFORE connecting.
	wrappedSQL, refTables, err := ValidateReadOnlySQL(sqlQuery, allowedTables, rowLimit)
	if err != nil {
		return nil, err
	}

	dsnBytes, err := s.vault.DecryptSecret(dsnEnc, crypto.RowAAD("external_db_connectors", id, "dsn_enc"))
	if err != nil {
		return nil, fmt.Errorf("devstudio: decrypt erp connector dsn: %w", err)
	}

	if driver != ERPDriverPostgres {
		return nil, fmt.Errorf("%w: only PostgreSQL ('postgres') ERP connectors are supported (got %q)", ErrUnsupportedDriver, driver)
	}
	if err := s.validateExternalERPDSN(string(dsnBytes)); err != nil {
		return nil, err
	}

	start := time.Now()
	queryCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutMS)*time.Millisecond)
	defer cancel()

	pgConn, err := pgx.Connect(queryCtx, string(dsnBytes))
	if err != nil {
		return nil, fmt.Errorf("devstudio: connect external postgres: %w", err)
	}
	defer func() {
		closeCtx, closeCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer closeCancel()
		_ = pgConn.Close(closeCtx)
	}()

	tx, err := pgConn.BeginTx(queryCtx, pgx.TxOptions{AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, fmt.Errorf("devstudio: begin read-only tx: %w", err)
	}
	defer func() {
		rbCtx, rbCancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer rbCancel()
		_ = tx.Rollback(rbCtx)
	}()

	if _, err := tx.Exec(queryCtx, fmt.Sprintf("SET LOCAL statement_timeout = '%dms'", timeoutMS)); err != nil {
		return nil, fmt.Errorf("devstudio: set statement_timeout: %w", err)
	}

	rows, err := tx.Query(queryCtx, wrappedSQL)
	if err != nil {
		return nil, fmt.Errorf("devstudio: execute read-only query: %w", err)
	}
	defer rows.Close()

	fds := rows.FieldDescriptions()
	cols := make([]string, len(fds))
	for i, fd := range fds {
		cols[i] = string(fd.Name)
	}

	resultRows := make([]map[string]any, 0)
	for rows.Next() {
		vals, err := rows.Values()
		if err != nil {
			return nil, fmt.Errorf("devstudio: scan query row: %w", err)
		}
		record := make(map[string]any, len(cols))
		for i, col := range cols {
			if i < len(vals) {
				record[col] = normalizePGValue(vals[i])
			} else {
				record[col] = nil
			}
		}
		resultRows = append(resultRows, record)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("devstudio: iterate query rows: %w", err)
	}

	return &ERPQueryResult{
		ConnectorID:      id,
		Columns:          cols,
		Rows:             resultRows,
		RowCount:         len(resultRows),
		RowLimit:         rowLimit,
		ReferencedTables: refTables,
		ExecutedSQL:      wrappedSQL,
		DurationMS:       time.Since(start).Milliseconds(),
	}, nil
}

func (s *Service) validateExternalERPDSN(rawDSN string) error {
	extCfg, err := pgx.ParseConfig(strings.TrimSpace(rawDSN))
	if err != nil {
		return fmt.Errorf("%w: invalid PostgreSQL DSN: %v", ErrInvalidInput, err)
	}
	if s.allowSelfDBERP || strings.EqualFold(strings.TrimSpace(os.Getenv("FDBASE_ALLOW_SELF_DB_ERP")), "true") {
		return nil
	}
	if s.pool.Config() == nil || s.pool.Config().ConnConfig == nil {
		return nil
	}
	selfCfg := s.pool.Config().ConnConfig
	if normalizeDBHost(extCfg.Host) == normalizeDBHost(selfCfg.Host) &&
		extCfg.Port == selfCfg.Port &&
		strings.EqualFold(strings.TrimSpace(extCfg.Database), strings.TrimSpace(selfCfg.Database)) {
		return fmt.Errorf("%w: external ERP connector cannot target FDBase's own control-plane database", ErrUnsafeSQL)
	}
	return nil
}

func normalizeDBHost(h string) string {
	h = strings.ToLower(strings.TrimSpace(h))
	switch h {
	case "", "localhost", "127.0.0.1", "::1":
		return "loopback"
	default:
		return h
	}
}

func normalizeAllowedTables(tables []string) ([]string, error) {
	seen := make(map[string]bool, len(tables))
	out := make([]string, 0, len(tables))
	for _, raw := range tables {
		t := strings.ToLower(strings.TrimSpace(raw))
		if t == "" {
			continue
		}
		parts := strings.Split(t, ".")
		if len(parts) > 2 {
			return nil, fmt.Errorf("%w: invalid allowed table name %q", ErrInvalidInput, raw)
		}
		for _, p := range parts {
			if p == "" {
				return nil, fmt.Errorf("%w: invalid allowed table name %q", ErrInvalidInput, raw)
			}
			for idx, r := range p {
				if idx == 0 && !(unicode.IsLetter(r) || r == '_') {
					return nil, fmt.Errorf("%w: invalid allowed table name %q", ErrInvalidInput, raw)
				}
				if !(unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_') {
					return nil, fmt.Errorf("%w: invalid allowed table name %q", ErrInvalidInput, raw)
				}
			}
		}
		if !seen[t] {
			seen[t] = true
			out = append(out, t)
		}
	}
	return out, nil
}

func normalizePGValue(v any) any {
	switch val := v.(type) {
	case nil:
		return nil
	case [16]byte:
		if u, err := uuid.FromBytes(val[:]); err == nil {
			return u.String()
		}
		return fmt.Sprintf("%x", val)
	case pgtype.Numeric:
		if !val.Valid {
			return nil
		}
		if f, err := val.Float64Value(); err == nil && f.Valid {
			return f.Float64
		}
		return fmt.Sprintf("%v", val.Int)
	case time.Time:
		return val.UTC().Format(time.RFC3339Nano)
	case []byte:
		return string(val)
	default:
		return val
	}
}

func scanERPConnector(r rowScanner) (*ERPConnector, error) {
	var (
		conn       ERPConnector
		dsnEnc     string
		allowedRaw []byte
	)
	if err := r.Scan(
		&conn.ID, &conn.OrgID, &conn.Slug, &conn.Name, &conn.Driver,
		&dsnEnc, &allowedRaw, &conn.RowLimit, &conn.TimeoutMS, &conn.Enabled, &conn.CreatedAt, &conn.UpdatedAt,
	); err != nil {
		return nil, err
	}
	conn.HasDSN = dsnEnc != ""
	conn.AllowedTables = make([]string, 0)
	if len(allowedRaw) > 0 {
		_ = json.Unmarshal(allowedRaw, &conn.AllowedTables)
	}
	return &conn, nil
}
