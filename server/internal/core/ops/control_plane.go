package ops

import (
	"context"
	"crypto/sha256"
	"encoding/csv"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/platform/memory"
)

// AuditChainGenesisHash is the deterministic prev_hash for the first chained audit entry of an org.
const AuditChainGenesisHash = "0000000000000000000000000000000000000000000000000000000000000000"

var auditWriteFailures atomic.Int64

// AuditWriteFailureCount returns the cumulative count of failed audit_logs writes since process start.
func AuditWriteFailureCount() int64 {
	return auditWriteFailures.Load()
}

// AuditWriteInput describes a control-plane security/configuration audit event to persist in audit_logs.
type AuditWriteInput struct {
	OrgID         string
	SpaceID       string
	ActorType     string // "user" | "system" | "agent"
	ActorID       string
	Action        string
	TargetType    string
	TargetID      string
	ImpactMetrics map[string]any
	Detail        map[string]any
	IPAddr        string
}

// AuditLogEntry represents a single sanitized row from partitioned audit_logs.
type AuditLogEntry struct {
	ID            int64          `json:"id"`
	CreatedAt     time.Time      `json:"created_at"`
	OrgID         string         `json:"org_id"`
	SpaceID       string         `json:"space_id,omitempty"`
	ActorType     string         `json:"actor_type"`
	ActorID       string         `json:"actor_id"`
	ActorName     string         `json:"actor_name,omitempty"`
	ActorUsername string         `json:"actor_username,omitempty"`
	Action        string         `json:"action"`
	TargetType    string         `json:"target_type,omitempty"`
	TargetID      string         `json:"target_id,omitempty"`
	ImpactMetrics map[string]any `json:"impact_metrics,omitempty"`
	Detail        map[string]any `json:"detail,omitempty"`
	IPAddr        string         `json:"ip_addr,omitempty"`
	ChainSeq      int64          `json:"chain_seq,omitempty"`
	PrevHash      string         `json:"prev_hash,omitempty"`
	EntryHash     string         `json:"entry_hash,omitempty"`
}

// AuditChainVerification reports the integrity verification outcome for an org's audit_logs hash chain.
type AuditChainVerification struct {
	OrgID           string `json:"org_id"`
	Valid           bool   `json:"valid"`
	CheckedEntries  int64  `json:"checked_entries"`
	LegacyUnchained int64  `json:"legacy_unchained"`
	LastChainSeq    int64  `json:"last_chain_seq"`
	LastEntryHash   string `json:"last_entry_hash,omitempty"`
	BrokenEntryID   int64  `json:"broken_entry_id,omitempty"`
	BrokenChainSeq  int64  `json:"broken_chain_seq,omitempty"`
	BrokenReason    string `json:"broken_reason,omitempty"`
}

// AuditListFilter specifies query parameters for paginated org-scoped audit_logs search.
type AuditListFilter struct {
	OrgID      string
	From       *time.Time
	To         *time.Time
	ActorID    string
	ActorType  string
	Action     string // exact or prefix match (e.g. "user." or "gateway.")
	TargetType string
	Query      string // keyword across action, actor_id, target_id, target_type, detail
	Limit      int
	Cursor     string // "<unix_nano>_<id>"
}

// AuditListResult holds a page of sanitized audit entries plus keyset pagination metadata.
type AuditListResult struct {
	Items         []AuditLogEntry `json:"items"`
	NextCursor    string          `json:"next_cursor,omitempty"`
	HasMore       bool            `json:"has_more"`
	TotalEstimate int64           `json:"total_estimate"`
	ActionFacets  []string        `json:"action_facets"`
}

var auditSensitiveKeyFragments = []string{
	"secret",
	"password",
	"passwd",
	"token",
	"api_key",
	"apikey",
	"auth_key",
	"private_key",
	"credential",
	"authorization",
	"cookie",
	"master_key",
	"dsn",
}

func isSensitiveAuditKey(k string) bool {
	lower := strings.ToLower(strings.TrimSpace(k))
	for _, frag := range auditSensitiveKeyFragments {
		if strings.Contains(lower, frag) {
			return true
		}
	}
	return false
}

// SanitizeAuditMap recursively strips or redacts sensitive keys and values before persistence or export.
func SanitizeAuditMap(in map[string]any) map[string]any {
	if len(in) == 0 {
		return nil
	}
	out := make(map[string]any, len(in))
	for k, v := range in {
		if isSensitiveAuditKey(k) {
			out[k] = "[REDACTED]"
			continue
		}
		out[k] = sanitizeAuditValue(v)
	}
	return out
}

func sanitizeAuditValue(v any) any {
	switch val := v.(type) {
	case string:
		return RedactSensitiveText(val)
	case map[string]any:
		return SanitizeAuditMap(val)
	case []any:
		out := make([]any, len(val))
		for i, elem := range val {
			out[i] = sanitizeAuditValue(elem)
		}
		return out
	default:
		return v
	}
}

// NormalizeAuditIP extracts a clean PostgreSQL INET-compatible IP address string from raw
// client IP inputs (stripping host:port, [ipv6]:port, IPv4-mapped IPv6 prefixes, and XFF lists).
// Returns nil when raw is empty or malformed so an invalid client IP never drops an audit log row.
func NormalizeAuditIP(raw string) *string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil
	}
	if comma := strings.IndexByte(s, ','); comma >= 0 {
		s = strings.TrimSpace(s[:comma])
	}
	if ap, err := netip.ParseAddrPort(s); err == nil {
		clean := ap.Addr().Unmap().String()
		return &clean
	}
	if addr, err := netip.ParseAddr(s); err == nil {
		clean := addr.Unmap().String()
		return &clean
	}
	if host, _, err := net.SplitHostPort(s); err == nil {
		if addr, parseErr := netip.ParseAddr(strings.TrimSpace(host)); parseErr == nil {
			clean := addr.Unmap().String()
			return &clean
		}
	}
	return nil
}

// RecordAudit writes a sanitized event to the partitioned audit_logs table, normalizing IPAddr
// via netip, logging & counting failures, and returning any write or validation error.
func RecordAudit(ctx context.Context, pool *pgxpool.Pool, in AuditWriteInput) error {
	if pool == nil {
		auditWriteFailures.Add(1)
		slog.Error("ops: audit_logs write failed: nil database pool", "action", strings.TrimSpace(in.Action))
		return ErrDatabaseRequired
	}
	orgID := strings.TrimSpace(in.OrgID)
	if _, err := uuid.Parse(orgID); err != nil {
		auditWriteFailures.Add(1)
		slog.Error("ops: audit_logs write rejected: invalid org_id", "org_id", orgID, "action", strings.TrimSpace(in.Action))
		return fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
	}
	action := strings.TrimSpace(in.Action)
	if action == "" {
		auditWriteFailures.Add(1)
		slog.Error("ops: audit_logs write rejected: empty action", "org_id", orgID)
		return fmt.Errorf("%w: action is required", ErrInvalidInput)
	}
	actorType := strings.TrimSpace(in.ActorType)
	if actorType == "" {
		actorType = "user"
	}
	actorID := strings.TrimSpace(in.ActorID)
	if actorID == "" {
		actorID = "system"
	}

	var spaceArg any
	if sp := strings.TrimSpace(in.SpaceID); sp != "" {
		if _, err := uuid.Parse(sp); err == nil {
			spaceArg = sp
		}
	}
	var targetTypeArg any
	if tt := strings.TrimSpace(in.TargetType); tt != "" {
		targetTypeArg = tt
	}
	var targetIDArg any
	if ti := strings.TrimSpace(in.TargetID); ti != "" {
		targetIDArg = ti
	}
	var impactJSON []byte
	if len(in.ImpactMetrics) > 0 {
		if b, err := json.Marshal(SanitizeAuditMap(in.ImpactMetrics)); err == nil {
			impactJSON = b
		}
	}
	var detailJSON []byte
	if len(in.Detail) > 0 {
		if b, err := json.Marshal(SanitizeAuditMap(in.Detail)); err == nil {
			detailJSON = b
		}
	}
	ipArg := NormalizeAuditIP(in.IPAddr)

	writeCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()

	if _, err := pool.Exec(writeCtx, `
		INSERT INTO audit_logs (
			created_at, org_id, space_id, actor_type, actor_id,
			action, target_type, target_id, impact_metrics, detail, ip_addr
		) VALUES (
			now(), $1::uuid, $2::uuid, $3, $4,
			$5, $6, $7, $8::jsonb, $9::jsonb, $10::inet
		)
	`, orgID, spaceArg, actorType, actorID, action, targetTypeArg, targetIDArg, nullableJSONArg(impactJSON), nullableJSONArg(detailJSON), ipArg); err != nil {
		auditWriteFailures.Add(1)
		slog.Error("ops: failed to insert audit_logs entry",
			"org_id", orgID,
			"action", action,
			"actor_type", actorType,
			"actor_id", actorID,
			"error", RedactSensitiveText(err.Error()),
		)
		return fmt.Errorf("ops: insert audit_logs: %w", err)
	}
	return nil
}

func sha256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func computeAuditEntryHash(
	chainSeq int64,
	prevHash string,
	id int64,
	createdAtUTC string,
	orgID string,
	spaceID string,
	actorType string,
	actorID string,
	action string,
	targetType string,
	targetID string,
	impactMetricsText string,
	detailText string,
	ipAddrHost string,
) string {
	payload := fmt.Sprintf(
		"v1|%d|%s|%d|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s",
		chainSeq,
		prevHash,
		id,
		createdAtUTC,
		orgID,
		spaceID,
		sha256Hex(actorType),
		sha256Hex(actorID),
		sha256Hex(action),
		sha256Hex(targetType),
		sha256Hex(targetID),
		sha256Hex(impactMetricsText),
		sha256Hex(detailText),
		ipAddrHost,
	)
	return sha256Hex(payload)
}

// VerifyAuditChain walks every chained audit_logs entry for orgID in chain_seq order,
// verifying sequence continuity, prev_hash linkage, per-row SHA-256 integrity, and
// alignment with audit_log_chain_heads (detecting tail deletion or in-place tampering).
func VerifyAuditChain(ctx context.Context, pool *pgxpool.Pool, orgID string) (AuditChainVerification, error) {
	orgID = strings.TrimSpace(orgID)
	res := AuditChainVerification{
		OrgID: orgID,
		Valid: true,
	}
	if pool == nil {
		res.Valid = false
		return res, ErrDatabaseRequired
	}
	if _, err := uuid.Parse(orgID); err != nil {
		res.Valid = false
		return res, fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
	}

	if err := pool.QueryRow(ctx, `
		SELECT COUNT(*)::bigint
		FROM audit_logs
		WHERE org_id = $1::uuid AND chain_seq = 0
	`, orgID).Scan(&res.LegacyUnchained); err != nil {
		res.Valid = false
		return res, fmt.Errorf("ops: count legacy unchained audit rows: %w", err)
	}

	rows, err := pool.Query(ctx, `
		SELECT
			id,
			to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
			org_id::text,
			COALESCE(space_id::text, ''),
			actor_type,
			actor_id,
			action,
			COALESCE(target_type, ''),
			COALESCE(target_id, ''),
			COALESCE(impact_metrics::text, ''),
			COALESCE(detail::text, ''),
			COALESCE(host(ip_addr), ''),
			chain_seq,
			prev_hash,
			entry_hash
		FROM audit_logs
		WHERE org_id = $1::uuid AND chain_seq > 0
		ORDER BY chain_seq ASC, id ASC
	`, orgID)
	if err != nil {
		res.Valid = false
		return res, fmt.Errorf("ops: query audit chain: %w", err)
	}
	defer rows.Close()

	expectedSeq := int64(1)
	expectedPrev := AuditChainGenesisHash

	for rows.Next() {
		var (
			id           int64
			createdAtUTC string
			rowOrgID     string
			spaceID      string
			actorType    string
			actorID      string
			action       string
			targetType   string
			targetID     string
			impactText   string
			detailText   string
			ipHost       string
			chainSeq     int64
			prevHash     string
			entryHash    string
		)
		if err := rows.Scan(
			&id, &createdAtUTC, &rowOrgID, &spaceID,
			&actorType, &actorID, &action,
			&targetType, &targetID, &impactText, &detailText, &ipHost,
			&chainSeq, &prevHash, &entryHash,
		); err != nil {
			res.Valid = false
			return res, fmt.Errorf("ops: scan audit chain row: %w", err)
		}

		res.CheckedEntries++
		if chainSeq != expectedSeq {
			res.Valid = false
			res.BrokenEntryID = id
			res.BrokenChainSeq = chainSeq
			res.BrokenReason = fmt.Sprintf("sequence gap or duplicate: got chain_seq=%d, want %d", chainSeq, expectedSeq)
			return res, nil
		}
		if prevHash != expectedPrev {
			res.Valid = false
			res.BrokenEntryID = id
			res.BrokenChainSeq = chainSeq
			res.BrokenReason = fmt.Sprintf("prev_hash mismatch at chain_seq=%d", chainSeq)
			return res, nil
		}
		wantHash := computeAuditEntryHash(
			chainSeq, prevHash, id, createdAtUTC, rowOrgID, spaceID,
			actorType, actorID, action, targetType, targetID, impactText, detailText, ipHost,
		)
		if entryHash != wantHash {
			res.Valid = false
			res.BrokenEntryID = id
			res.BrokenChainSeq = chainSeq
			res.BrokenReason = fmt.Sprintf("entry_hash mismatch (row payload tampered) at id=%d chain_seq=%d", id, chainSeq)
			return res, nil
		}

		res.LastChainSeq = chainSeq
		res.LastEntryHash = entryHash
		expectedSeq = chainSeq + 1
		expectedPrev = entryHash
	}
	if err := rows.Err(); err != nil {
		res.Valid = false
		return res, fmt.Errorf("ops: iterate audit chain: %w", err)
	}

	var headSeq int64
	var headHash string
	headErr := pool.QueryRow(ctx, `
		SELECT last_seq, last_entry_hash
		FROM audit_log_chain_heads
		WHERE org_id = $1::uuid
	`, orgID).Scan(&headSeq, &headHash)
	if headErr != nil && !errors.Is(headErr, pgx.ErrNoRows) {
		res.Valid = false
		return res, fmt.Errorf("ops: query audit chain head: %w", headErr)
	}
	if headErr == nil && (headSeq != res.LastChainSeq || headHash != res.LastEntryHash) {
		res.Valid = false
		res.BrokenChainSeq = headSeq
		res.BrokenReason = fmt.Sprintf("chain head mismatch (tail truncated): head_seq=%d actual_seq=%d", headSeq, res.LastChainSeq)
		return res, nil
	}
	if errors.Is(headErr, pgx.ErrNoRows) && res.CheckedEntries > 0 {
		res.Valid = false
		res.BrokenChainSeq = res.LastChainSeq
		res.BrokenReason = "missing audit_log_chain_heads record for non-empty chain"
		return res, nil
	}

	return res, nil
}

func nullableJSONArg(b []byte) any {
	if len(b) == 0 {
		return nil
	}
	return string(b)
}

func parseAuditCursor(raw string) (time.Time, int64, bool) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return time.Time{}, 0, false
	}
	parts := strings.SplitN(raw, "_", 2)
	if len(parts) != 2 {
		return time.Time{}, 0, false
	}
	ns, err1 := strconv.ParseInt(parts[0], 10, 64)
	id, err2 := strconv.ParseInt(parts[1], 10, 64)
	if err1 != nil || err2 != nil || ns <= 0 || id <= 0 {
		return time.Time{}, 0, false
	}
	return time.Unix(0, ns).UTC(), id, true
}

func formatAuditCursor(ts time.Time, id int64) string {
	return fmt.Sprintf("%d_%d", ts.UTC().UnixNano(), id)
}

// ListAuditLogs queries partitioned audit_logs strictly scoped to filter.OrgID with keyset pagination
// and recursive redaction on detail/impact_metrics JSON.
func ListAuditLogs(ctx context.Context, pool *pgxpool.Pool, filter AuditListFilter) (AuditListResult, error) {
	res := AuditListResult{
		Items:        make([]AuditLogEntry, 0),
		ActionFacets: make([]string, 0),
	}
	if pool == nil {
		return res, ErrDatabaseRequired
	}
	orgID := strings.TrimSpace(filter.OrgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return res, fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
	}
	limit := filter.Limit
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}

	conds := []string{"a.org_id = $1::uuid"}
	args := []any{orgID}
	argN := 2

	if filter.From != nil && !filter.From.IsZero() {
		conds = append(conds, fmt.Sprintf("a.created_at >= $%d", argN))
		args = append(args, filter.From.UTC())
		argN++
	}
	if filter.To != nil && !filter.To.IsZero() {
		conds = append(conds, fmt.Sprintf("a.created_at <= $%d", argN))
		args = append(args, filter.To.UTC())
		argN++
	}
	if v := strings.TrimSpace(filter.ActorID); v != "" {
		conds = append(conds, fmt.Sprintf("a.actor_id = $%d", argN))
		args = append(args, v)
		argN++
	}
	if v := strings.TrimSpace(filter.ActorType); v != "" {
		conds = append(conds, fmt.Sprintf("a.actor_type = $%d", argN))
		args = append(args, v)
		argN++
	}
	if v := strings.TrimSpace(filter.Action); v != "" {
		if strings.HasSuffix(v, ".") || strings.HasSuffix(v, "*") {
			prefix := strings.TrimSuffix(v, "*")
			conds = append(conds, fmt.Sprintf("a.action LIKE $%d", argN))
			args = append(args, prefix+"%")
		} else {
			conds = append(conds, fmt.Sprintf("(a.action = $%d OR a.action LIKE $%d)", argN, argN+1))
			args = append(args, v, v+".%")
			argN++
		}
		argN++
	}
	if v := strings.TrimSpace(filter.TargetType); v != "" {
		conds = append(conds, fmt.Sprintf("a.target_type = $%d", argN))
		args = append(args, v)
		argN++
	}
	if q := strings.TrimSpace(filter.Query); q != "" {
		like := "%" + q + "%"
		conds = append(conds, fmt.Sprintf(
			"(a.action ILIKE $%d OR a.actor_id ILIKE $%d OR COALESCE(a.target_type, '') ILIKE $%d OR COALESCE(a.target_id, '') ILIKE $%d OR COALESCE(a.detail::text, '') ILIKE $%d OR COALESCE(u.username, '') ILIKE $%d OR COALESCE(u.display_name, '') ILIKE $%d)",
			argN, argN, argN, argN, argN, argN, argN,
		))
		args = append(args, like)
		argN++
	}

	baseWhere := strings.Join(conds, " AND ")

	// Count estimate for current filter (ignoring cursor)
	_ = pool.QueryRow(ctx, `
		SELECT COUNT(*)::bigint
		FROM audit_logs a
		LEFT JOIN users u ON a.actor_type = 'user' AND a.actor_id = u.id::text
		WHERE `+baseWhere,
		args...,
	).Scan(&res.TotalEstimate)

	// Distinct action facets for current org (capped)
	if facetRows, fErr := pool.Query(ctx, `
		SELECT DISTINCT action
		FROM audit_logs
		WHERE org_id = $1::uuid
		ORDER BY action ASC
		LIMIT 60
	`, orgID); fErr == nil {
		for facetRows.Next() {
			var act string
			if err := facetRows.Scan(&act); err == nil && act != "" {
				res.ActionFacets = append(res.ActionFacets, act)
			}
		}
		facetRows.Close()
	}

	pageConds := append([]string{}, conds...)
	pageArgs := append([]any{}, args...)
	pageArgN := argN
	if cursorTS, cursorID, ok := parseAuditCursor(filter.Cursor); ok {
		pageConds = append(pageConds, fmt.Sprintf("(a.created_at, a.id) < ($%d, $%d)", pageArgN, pageArgN+1))
		pageArgs = append(pageArgs, cursorTS, cursorID)
		pageArgN += 2
	}
	pageArgs = append(pageArgs, limit+1)

	rows, err := pool.Query(ctx, fmt.Sprintf(`
		SELECT
			a.id, a.created_at, a.org_id::text, COALESCE(a.space_id::text, ''),
			a.actor_type, a.actor_id,
			COALESCE(u.display_name, ''), COALESCE(u.username, ''),
			a.action, COALESCE(a.target_type, ''), COALESCE(a.target_id, ''),
			a.impact_metrics, a.detail, COALESCE(host(a.ip_addr), ''),
			a.chain_seq, a.prev_hash, a.entry_hash
		FROM audit_logs a
		LEFT JOIN users u ON a.actor_type = 'user' AND a.actor_id = u.id::text
		WHERE %s
		ORDER BY a.created_at DESC, a.id DESC
		LIMIT $%d
	`, strings.Join(pageConds, " AND "), pageArgN), pageArgs...)
	if err != nil {
		return res, fmt.Errorf("ops: list audit logs: %w", err)
	}
	defer rows.Close()

	for rows.Next() {
		var (
			item        AuditLogEntry
			impactBytes []byte
			detailBytes []byte
		)
		if err := rows.Scan(
			&item.ID, &item.CreatedAt, &item.OrgID, &item.SpaceID,
			&item.ActorType, &item.ActorID,
			&item.ActorName, &item.ActorUsername,
			&item.Action, &item.TargetType, &item.TargetID,
			&impactBytes, &detailBytes, &item.IPAddr,
			&item.ChainSeq, &item.PrevHash, &item.EntryHash,
		); err != nil {
			return res, fmt.Errorf("ops: scan audit log: %w", err)
		}
		if len(impactBytes) > 0 {
			var m map[string]any
			if json.Unmarshal(impactBytes, &m) == nil {
				item.ImpactMetrics = SanitizeAuditMap(m)
			}
		}
		if len(detailBytes) > 0 {
			var m map[string]any
			if json.Unmarshal(detailBytes, &m) == nil {
				item.Detail = SanitizeAuditMap(m)
			}
		}
		res.Items = append(res.Items, item)
	}
	if err := rows.Err(); err != nil {
		return res, err
	}

	if len(res.Items) > limit {
		res.HasMore = true
		res.Items = res.Items[:limit]
		last := res.Items[len(res.Items)-1]
		res.NextCursor = formatAuditCursor(last.CreatedAt, last.ID)
	}
	return res, nil
}

// SanitizeCSVCell neutralizes spreadsheet formula injection (CWE-1236) on exported CSV fields.
func SanitizeCSVCell(s string) string {
	n := len(s)
	if n == 0 {
		return s
	}
	if s[0] == '\t' || s[0] == '\r' {
		return "'" + s
	}
	i := 0
	for i < n && (s[i] == ' ' || s[i] == '\t' || s[i] == '\r' || s[i] == '\n') {
		i++
	}
	if i < n {
		switch s[i] {
		case '=', '+', '-', '@':
			return "'" + s
		}
	}
	return s
}

// WriteAuditLogsCSV streams sanitized audit log rows as UTF-8 BOM CSV safe for Excel/Numbers.
func WriteAuditLogsCSV(w io.Writer, items []AuditLogEntry) error {
	// UTF-8 BOM for clean CJK display in desktop spreadsheet apps
	if _, err := w.Write([]byte{0xEF, 0xBB, 0xBF}); err != nil {
		return err
	}
	cw := csv.NewWriter(w)
	if err := cw.Write([]string{
		"id", "created_at", "actor_type", "actor_id", "actor_username", "actor_name",
		"action", "target_type", "target_id", "space_id", "ip_addr", "detail",
	}); err != nil {
		return err
	}
	for _, item := range items {
		detailStr := ""
		if len(item.Detail) > 0 {
			if b, err := json.Marshal(item.Detail); err == nil {
				detailStr = string(b)
			}
		}
		row := []string{
			strconv.FormatInt(item.ID, 10),
			item.CreatedAt.UTC().Format(time.RFC3339),
			SanitizeCSVCell(item.ActorType),
			SanitizeCSVCell(item.ActorID),
			SanitizeCSVCell(item.ActorUsername),
			SanitizeCSVCell(item.ActorName),
			SanitizeCSVCell(item.Action),
			SanitizeCSVCell(item.TargetType),
			SanitizeCSVCell(item.TargetID),
			SanitizeCSVCell(item.SpaceID),
			SanitizeCSVCell(item.IPAddr),
			SanitizeCSVCell(detailStr),
		}
		if err := cw.Write(row); err != nil {
			return err
		}
	}
	cw.Flush()
	return cw.Error()
}

// --- Real-Time Control Plane Health Overview & Storage Watermark ---

type HealthDatabaseStatus struct {
	Configured    bool   `json:"configured"`
	Connected     bool   `json:"connected"`
	LatencyMS     int64  `json:"latency_ms"`
	PGVersion     string `json:"pg_version,omitempty"`
	AcquiredConns int32  `json:"acquired_conns"`
	IdleConns     int32  `json:"idle_conns"`
	MaxConns      int32  `json:"max_conns"`
	Error         string `json:"error,omitempty"`
}

type HealthStorageStatus struct {
	DataDir      string  `json:"data_dir,omitempty"`
	TotalBytes   uint64  `json:"total_bytes"`
	UsedBytes    uint64  `json:"used_bytes"`
	FreeBytes    uint64  `json:"free_bytes"`
	UsedPercent  float64 `json:"used_percent"`
	Status       string  `json:"status"` // "ok" | "warning" | "critical" | "unknown"
	BackupsBytes int64   `json:"backups_bytes"`
	BackupsCount int     `json:"backups_count"`
	Error        string  `json:"error,omitempty"`
}

type HealthRuntimeStatus struct {
	Version        string  `json:"version"`
	GoVersion      string  `json:"go_version"`
	Goroutines     int     `json:"goroutines"`
	HeapAllocMB    float64 `json:"heap_alloc_mb"`
	SysMB          float64 `json:"sys_mb"`
	NumGC          uint32  `json:"num_gc"`
	MemoryBudgetMB int64   `json:"memory_budget_mb,omitempty"`
	MemoryUsedMB   int64   `json:"memory_used_mb,omitempty"`
}

type HealthSecurityStatus struct {
	AuthEnabled      bool   `json:"auth_enabled"`
	MasterKeyPresent bool   `json:"master_key_present"`
	MasterKeyMode    string `json:"master_key_mode,omitempty"`
	MasterKeySecure  bool   `json:"master_key_secure"`
	ProcessUID       int    `json:"process_uid"`
	NonRoot          bool   `json:"non_root"`
}

type HealthOverview struct {
	OverallStatus string               `json:"overall_status"` // "healthy" | "degraded" | "critical"
	CollectedAt   time.Time            `json:"collected_at"`
	Database      HealthDatabaseStatus `json:"database"`
	Storage       HealthStorageStatus  `json:"storage"`
	Runtime       HealthRuntimeStatus  `json:"runtime"`
	Security      HealthSecurityStatus `json:"security"`
}

type HealthOverviewInput struct {
	Pool            *pgxpool.Pool
	DataDir         string
	Version         string
	AuthEnabled     bool
	MemoryAdmission *memory.Admission
	Backups         *BackupManager
}

// BuildHealthOverview collects live, strictly non-secret Control Plane health & storage telemetry.
func BuildHealthOverview(ctx context.Context, in HealthOverviewInput) HealthOverview {
	out := HealthOverview{
		OverallStatus: "healthy",
		CollectedAt:   time.Now().UTC(),
		Storage: HealthStorageStatus{
			DataDir: in.DataDir,
			Status:  "unknown",
		},
		Runtime: HealthRuntimeStatus{
			Version:    in.Version,
			GoVersion:  runtime.Version(),
			Goroutines: runtime.NumGoroutine(),
		},
		Security: HealthSecurityStatus{
			AuthEnabled: in.AuthEnabled,
			ProcessUID:  os.Geteuid(),
			NonRoot:     os.Geteuid() != 0,
		},
	}

	// 1. Database health & pool metrics
	if in.Pool != nil {
		out.Database.Configured = true
		st := in.Pool.Stat()
		out.Database.AcquiredConns = st.AcquiredConns()
		out.Database.IdleConns = st.IdleConns()
		out.Database.MaxConns = st.MaxConns()

		pCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
		start := time.Now()
		var ver string
		err := in.Pool.QueryRow(pCtx, `SELECT current_setting('server_version')`).Scan(&ver)
		out.Database.LatencyMS = time.Since(start).Milliseconds()
		cancel()
		if err != nil {
			out.Database.Connected = false
			out.Database.Error = RedactSensitiveText(err.Error())
			out.OverallStatus = "critical"
		} else {
			out.Database.Connected = true
			out.Database.PGVersion = strings.TrimSpace(ver)
		}
	}

	// 2. Real storage watermark + backup archive bytes
	if strings.TrimSpace(in.DataDir) != "" {
		wm, err := drivers.CheckDiskWatermark(in.DataDir)
		if err != nil {
			out.Storage.Error = RedactSensitiveText(err.Error())
		} else {
			out.Storage.TotalBytes = wm.TotalBytes
			out.Storage.UsedBytes = wm.UsedBytes
			out.Storage.FreeBytes = wm.FreeBytes
			out.Storage.UsedPercent = wm.UsedPercent
			switch {
			case wm.UsedPercent >= 90:
				out.Storage.Status = "critical"
				out.OverallStatus = "critical"
			case wm.UsedPercent >= 80:
				out.Storage.Status = "warning"
				if out.OverallStatus == "healthy" {
					out.OverallStatus = "degraded"
				}
			default:
				out.Storage.Status = "ok"
			}
		}

		// Inspect .master.key metadata (never reads contents!)
		keyPath := filepath.Join(in.DataDir, ".master.key")
		if fi, statErr := os.Stat(keyPath); statErr == nil && !fi.IsDir() {
			out.Security.MasterKeyPresent = true
			perm := fi.Mode().Perm()
			out.Security.MasterKeyMode = fmt.Sprintf("%04o", perm)
			out.Security.MasterKeySecure = perm&0o077 == 0
			if !out.Security.MasterKeySecure && out.OverallStatus == "healthy" {
				out.OverallStatus = "degraded"
			}
		}
	}

	if in.Backups != nil {
		if recs, err := in.Backups.ListBackups(ctx); err == nil {
			out.Storage.BackupsCount = len(recs)
			var total int64
			for _, r := range recs {
				if r.SizeBytes > 0 {
					total += r.SizeBytes
				}
			}
			out.Storage.BackupsBytes = total
		}
	}

	// 3. Go runtime & memory admission budget
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	const mb = 1024 * 1024
	out.Runtime.HeapAllocMB = float64(ms.Alloc) / mb
	out.Runtime.SysMB = float64(ms.Sys) / mb
	out.Runtime.NumGC = ms.NumGC
	if in.MemoryAdmission != nil {
		snap := in.MemoryAdmission.Snapshot()
		out.Runtime.MemoryBudgetMB = int64(snap.TotalBudgetMB)
		out.Runtime.MemoryUsedMB = int64(snap.UsedMB)
	}

	return out
}
