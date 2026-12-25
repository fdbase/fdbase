package ops

import (
	"archive/zip"
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	platformcrypto "github.com/fdbase/fdbase/server/internal/platform/crypto"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/platform/memory"
)

const (
	defaultSupportBundleAuditLimit = 100
	maxSupportBundleAuditLimit     = 500
)

// Compiled global secret redaction patterns (defense-in-depth).
var (
	rePrivateKeyBlock = regexp.MustCompile(`(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----`)
	reConnURI         = regexp.MustCompile(`(?i)\b(postgres(?:ql)?|mysql|mariadb|redis|rediss|mongodb(?:\+srv)?|amqps?)://[^\s"'` + "`" + `<>\)\}\]]+`)
	reHTTPUserInfo    = regexp.MustCompile(`(?i)\b(https?://)[^:\s/@"'` + "`" + `]+:[^@\s"'` + "`" + `]+@`)
	reEnvSecretAssign = regexp.MustCompile(`(?i)\b(FDBASE_MASTER_KEY(?:_PREV)?|FDBASE_DATABASE(?:_DIRECT)?_URL|DATABASE(?:_DIRECT)?_URL|FDBASE_S3_SECRET(?:_ACCESS)?_KEY|FDBASE_CLUSTER_SECRET|FDBASE_SETUP_TOKEN|FDBASE_BOOTSTRAP_TOKEN|FDBASE_REFINERY_API_KEY|FDBASE_ASR_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|DEEPSEEK_API_KEY|OPENROUTER_API_KEY|AWS_SECRET_ACCESS_KEY|POSTGRES_PASSWORD|PGPASSWORD|FDBASE_BOOTSTRAP_ADMIN_PASSWORD)\s*([:=])\s*("[^"]*"|'[^']*'|[^\s,;\}\]]+)`)
	reEncCiphertext   = regexp.MustCompile(`\benc:v1:[A-Za-z0-9_.:+/-]+`)
	reSKAPIKey        = regexp.MustCompile(`\bsk-[A-Za-z0-9_-]{8,}`)
	reFDBToken        = regexp.MustCompile(`\bfdb_[A-Za-z0-9_-]{6,}`)
	reGitHubToken     = regexp.MustCompile(`\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{10,}`)
	reGoogleAPIKey    = regexp.MustCompile(`\bAIza[0-9A-Za-z_-]{20,}`)
	reSlackToken      = regexp.MustCompile(`\bxox[baprs]-[0-9A-Za-z-]{10,}`)
	reBearerToken     = regexp.MustCompile(`(?i)\b(Bearer)\s+[A-Za-z0-9._~+/=-]{6,}`)
	reBasicAuth       = regexp.MustCompile(`(?i)\b(Basic)\s+[A-Za-z0-9+/=]{8,}`)
	reArgon2Hash      = regexp.MustCompile(`\$argon2(?:id|i|d)\$[^\s"'` + "`" + `<>\}\]]+`)
	reBcryptHash      = regexp.MustCompile(`\$2[aby]\$[0-9]{2}\$[./A-Za-z0-9]{53}`)
	reJWT             = regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b`)
	reJSONSecretField = regexp.MustCompile(`(?i)("(?:[^"]*(?:password|passwd|secret|api_?key|credentials?|private_?key|master_?key|access_?key|auth_?token|refresh_?token|access_?token|session_?token|run_?token|api_?token|webhook_?secret|hmac_?secret|dsn|authorization|cookie|token_?hash)[^"]*|token)"\s*:\s*)"(?:\\.|[^"\\])*"`)
	reJSONSecretObj   = regexp.MustCompile(`(?i)("(?:credentials?|secrets?)"\s*:\s*)\{[^{}]*\}`)
	reEscJSONSecret   = regexp.MustCompile(`(?i)(\\"(?:[^\\"]*(?:password|passwd|secret|api_?key|credentials?|private_?key|master_?key|access_?key|auth_?token|refresh_?token|access_?token|session_?token|run_?token|api_?token|webhook_?secret|hmac_?secret|dsn|authorization|cookie|token_?hash)[^\\"]*|token)\\"\s*:\s*)\\"(?:\\\\.|[^"\\])*\\"`)
	reUnixHomePath    = regexp.MustCompile(`/(?:Users|home)/[^/\s"'` + "`" + `<>\)\}\]]+/`)
	reWindowsHomePath = regexp.MustCompile(`[A-Za-z]:\\Users\\[^\\\s"'` + "`" + `<>\)\}\]]+\\`)
)

// RedactSensitiveText strips secrets, credentials, DSNs, ciphertexts, private keys, tokens,
// password hashes, and sensitive JSON field values from arbitrary text.
func RedactSensitiveText(s string) string {
	if s == "" {
		return s
	}
	out := s
	if strings.Contains(out, "-----BEGIN ") {
		out = rePrivateKeyBlock.ReplaceAllString(out, "[REDACTED_PRIVATE_KEY]")
	}
	if strings.Contains(out, "://") {
		out = reConnURI.ReplaceAllString(out, "$1://[REDACTED_DSN]")
		if strings.IndexByte(out, '@') >= 0 {
			out = reHTTPUserInfo.ReplaceAllString(out, "$1[REDACTED_CREDENTIALS]@")
		}
	}
	if strings.IndexByte(out, '=') >= 0 || strings.IndexByte(out, ':') >= 0 {
		out = reEnvSecretAssign.ReplaceAllString(out, "$1$2[REDACTED]")
	}
	if strings.Contains(out, "enc:v1:") {
		out = reEncCiphertext.ReplaceAllString(out, "[REDACTED_CIPHERTEXT]")
	}
	if strings.Contains(out, "sk-") {
		out = reSKAPIKey.ReplaceAllString(out, "[REDACTED_API_KEY]")
	}
	if strings.Contains(out, "fdb_") {
		out = reFDBToken.ReplaceAllString(out, "[REDACTED_FDBASE_TOKEN]")
	}
	if strings.IndexByte(out, '_') >= 0 && (strings.Contains(out, "gh") || strings.Contains(out, "github_pat_")) {
		out = reGitHubToken.ReplaceAllString(out, "[REDACTED_TOKEN]")
	}
	if strings.Contains(out, "AIza") {
		out = reGoogleAPIKey.ReplaceAllString(out, "[REDACTED_API_KEY]")
	}
	if strings.Contains(out, "xox") {
		out = reSlackToken.ReplaceAllString(out, "[REDACTED_TOKEN]")
	}
	if containsASCIIFold(out, "bearer") {
		out = reBearerToken.ReplaceAllString(out, "$1 [REDACTED]")
	}
	if containsASCIIFold(out, "basic") {
		out = reBasicAuth.ReplaceAllString(out, "$1 [REDACTED]")
	}
	if strings.IndexByte(out, '$') >= 0 {
		if strings.Contains(out, "$argon2") {
			out = reArgon2Hash.ReplaceAllString(out, "[REDACTED_HASH]")
		}
		if strings.Contains(out, "$2") {
			out = reBcryptHash.ReplaceAllString(out, "[REDACTED_HASH]")
		}
	}
	if strings.Contains(out, "eyJ") {
		out = reJWT.ReplaceAllString(out, "[REDACTED_JWT]")
	}
	if strings.IndexByte(out, ':') >= 0 && strings.IndexByte(out, '"') >= 0 {
		if strings.IndexByte(out, '{') >= 0 {
			out = reJSONSecretObj.ReplaceAllString(out, `${1}"[REDACTED]"`)
		}
		out = reJSONSecretField.ReplaceAllString(out, `${1}"[REDACTED]"`)
		if strings.Contains(out, `\"`) {
			out = reEscJSONSecret.ReplaceAllString(out, `${1}\"[REDACTED]\"`)
		}
	}
	if strings.Contains(out, "/Users/") || strings.Contains(out, "/home/") {
		out = reUnixHomePath.ReplaceAllString(out, "<HOME>/")
	}
	if strings.Contains(out, `:\Users\`) {
		out = reWindowsHomePath.ReplaceAllString(out, `<HOME>\`)
	}
	return out
}

// containsASCIIFold reports whether s contains lowerNeedle (which must be lowercase ASCII)
// using case-insensitive ASCII matching without heap allocations.
func containsASCIIFold(s, lowerNeedle string) bool {
	nLen := len(lowerNeedle)
	if nLen == 0 || len(s) < nLen {
		return false
	}
	firstLower := lowerNeedle[0]
	firstUpper := firstLower - ('a' - 'A')
	limit := len(s) - nLen
	for i := 0; i <= limit; i++ {
		c := s[i]
		if c != firstLower && c != firstUpper {
			continue
		}
		match := true
		for j := 1; j < nLen; j++ {
			sc := s[i+j]
			if sc >= 'A' && sc <= 'Z' {
				sc += 'a' - 'A'
			}
			if sc != lowerNeedle[j] {
				match = false
				break
			}
		}
		if match {
			return true
		}
	}
	return false
}

// SupportBundleSectionProvider supplies an optional diagnostic JSON payload for a named
// ZIP entry (e.g. "channels_sanitized.json" registered by mod-channels via Cordis Scope)
// without Layer 1 core/ops querying Layer 3 tables.
type SupportBundleSectionProvider func(ctx context.Context, orgID string) (any, error)

// SupportBundleConfig configures data sources for GenerateSupportBundle.
type SupportBundleConfig struct {
	Pool             *pgxpool.Pool
	Admission        *memory.Admission
	DataDir          string
	Version          string
	StartedAt        time.Time
	OrgID            string
	AuditLimit       int
	ExtraSecrets     []string
	SectionProviders map[string]SupportBundleSectionProvider
}

// SupportBundleService generates sanitized Day-2 diagnostic ZIP archives.
type SupportBundleService struct {
	cfg         SupportBundleConfig
	providersMu sync.RWMutex
	providers   map[string]SupportBundleSectionProvider
}

// NewSupportBundleService initializes a SupportBundleService with default config.
func NewSupportBundleService(cfg SupportBundleConfig) *SupportBundleService {
	svc := &SupportBundleService{
		cfg:       cfg,
		providers: make(map[string]SupportBundleSectionProvider),
	}
	for k, fn := range cfg.SectionProviders {
		if strings.TrimSpace(k) != "" && fn != nil {
			svc.providers[strings.TrimSpace(k)] = fn
		}
	}
	return svc
}

// RegisterSectionProvider attaches an optional Layer 3 diagnostic section provider
// (for example, "channels_sanitized.json") and returns an idempotent unregister callback
// suitable for Cordis Scope.Defer LIFO disposal.
func (s *SupportBundleService) RegisterSectionProvider(entryName string, fn SupportBundleSectionProvider) func() {
	entryName = strings.TrimSpace(entryName)
	if s == nil || entryName == "" || fn == nil {
		return func() {}
	}
	s.providersMu.Lock()
	if s.providers == nil {
		s.providers = make(map[string]SupportBundleSectionProvider)
	}
	s.providers[entryName] = fn
	s.providersMu.Unlock()

	var once sync.Once
	return func() {
		once.Do(func() {
			s.providersMu.Lock()
			delete(s.providers, entryName)
			s.providersMu.Unlock()
		})
	}
}

// Generate streams a sanitized diagnostic ZIP archive for orgID (optional) to w.
func (s *SupportBundleService) Generate(ctx context.Context, w io.Writer, orgID string) error {
	if s == nil {
		return fmt.Errorf("%w: support bundle service is nil", ErrInvalidInput)
	}
	cfg := s.cfg
	if strings.TrimSpace(orgID) != "" {
		cfg.OrgID = strings.TrimSpace(orgID)
	}
	s.providersMu.RLock()
	if len(s.providers) > 0 {
		merged := make(map[string]SupportBundleSectionProvider, len(s.providers))
		for k, fn := range s.providers {
			merged[k] = fn
		}
		cfg.SectionProviders = merged
	}
	s.providersMu.RUnlock()
	return GenerateSupportBundle(ctx, w, cfg)
}

// GenerateSupportBundle streams a fully sanitized diagnostic .zip archive containing:
//   - system.json
//   - db_health.json
//   - memory_admission.json
//   - disk.json
//   - channels_sanitized.json
//   - recent_audit.json
//
// Every output file passes through both structured JSON key redaction and full-text
// RedactSensitiveText + runtime secret literal scrubbing so zero plaintext secrets leak.
func GenerateSupportBundle(ctx context.Context, w io.Writer, cfg SupportBundleConfig) error {
	if w == nil {
		return fmt.Errorf("%w: nil writer", ErrInvalidInput)
	}
	if cfg.OrgID != "" {
		if _, err := uuid.Parse(strings.TrimSpace(cfg.OrgID)); err != nil {
			return fmt.Errorf("%w: invalid org_id %q", ErrInvalidInput, cfg.OrgID)
		}
	}

	auditLimit := cfg.AuditLimit
	if auditLimit <= 0 {
		auditLimit = defaultSupportBundleAuditLimit
	}
	if auditLimit > maxSupportBundleAuditLimit {
		auditLimit = maxSupportBundleAuditLimit
	}

	extraSecrets := collectRuntimeSecrets(cfg.DataDir, cfg.ExtraSecrets)
	scrub := func(s string) string {
		return redactWithSecrets(s, extraSecrets)
	}

	zw := zip.NewWriter(w)

	writeEntry := func(name string, payload any) error {
		sanitized := sanitizeJSONValue(payload, scrub)
		raw, err := json.MarshalIndent(sanitized, "", "  ")
		if err != nil {
			return fmt.Errorf("ops: marshal %s: %w", name, err)
		}
		clean := scrub(string(raw)) + "\n"
		fw, err := zw.Create(name)
		if err != nil {
			return fmt.Errorf("ops: create zip entry %s: %w", name, err)
		}
		if _, err := io.WriteString(fw, clean); err != nil {
			return fmt.Errorf("ops: write zip entry %s: %w", name, err)
		}
		return nil
	}

	// 1. system.json
	if err := writeEntry("system.json", buildSystemSnapshot(cfg)); err != nil {
		_ = zw.Close()
		return err
	}

	// 2. db_health.json
	if err := writeEntry("db_health.json", buildDBHealthSnapshot(ctx, cfg.Pool)); err != nil {
		_ = zw.Close()
		return err
	}

	// 3. memory_admission.json
	if err := writeEntry("memory_admission.json", buildMemorySnapshot(cfg.Admission)); err != nil {
		_ = zw.Close()
		return err
	}

	// 4. disk.json
	if err := writeEntry("disk.json", buildDiskSnapshot(cfg.DataDir)); err != nil {
		_ = zw.Close()
		return err
	}

	// 5. recent_audit.json
	if err := writeEntry("recent_audit.json", buildRecentAudit(ctx, cfg.Pool, cfg.OrgID, auditLimit)); err != nil {
		_ = zw.Close()
		return err
	}

	// 6. Optional Layer 3 section providers (deterministic sorted order, all values scrubbed).
	if len(cfg.SectionProviders) > 0 {
		names := make([]string, 0, len(cfg.SectionProviders))
		for name := range cfg.SectionProviders {
			if strings.TrimSpace(name) != "" {
				names = append(names, name)
			}
		}
		sort.Strings(names)
		for _, name := range names {
			provider := cfg.SectionProviders[name]
			if provider == nil {
				continue
			}
			pCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
			payload, err := provider(pCtx, cfg.OrgID)
			cancel()
			if err != nil {
				payload = map[string]any{"error": RedactSensitiveText(err.Error())}
			}
			if err := writeEntry(name, payload); err != nil {
				_ = zw.Close()
				return err
			}
		}
	}

	if err := zw.Close(); err != nil {
		return fmt.Errorf("ops: finalize support bundle zip: %w", err)
	}
	return nil
}

type systemSnapshot struct {
	GeneratedAt   time.Time         `json:"generated_at"`
	Version       string            `json:"version"`
	GoVersion     string            `json:"go_version"`
	GOOS          string            `json:"goos"`
	GOARCH        string            `json:"goarch"`
	NumCPU        int               `json:"num_cpu"`
	NumGoroutine  int               `json:"num_goroutine"`
	UptimeSeconds float64           `json:"uptime_seconds"`
	Hostname      string            `json:"hostname"`
	DataDir       string            `json:"data_dir"`
	SafeEnv       map[string]string `json:"safe_env"`
}

func buildSystemSnapshot(cfg SupportBundleConfig) systemSnapshot {
	hostname, _ := os.Hostname()
	ver := strings.TrimSpace(cfg.Version)
	if ver == "" {
		ver = "0.2.0-dev"
	}
	var uptime float64
	if !cfg.StartedAt.IsZero() {
		uptime = time.Since(cfg.StartedAt).Seconds()
		if uptime < 0 {
			uptime = 0
		}
	}

	// Only expose explicitly allowlisted non-secret FDBASE_* configuration keys.
	safeKeys := []string{
		"FDBASE_PORT",
		"FDBASE_DATA_DIR",
		"FDBASE_PUBLIC_URL",
		"FDBASE_HOST_MEMORY_LIMIT_MB",
		"FDBASE_AGENT_UID",
		"FDBASE_AGENT_GID",
	}
	safeEnv := make(map[string]string, len(safeKeys))
	for _, k := range safeKeys {
		if v := strings.TrimSpace(os.Getenv(k)); v != "" {
			safeEnv[k] = RedactSensitiveText(v)
		}
	}

	return systemSnapshot{
		GeneratedAt:   time.Now().UTC(),
		Version:       ver,
		GoVersion:     runtime.Version(),
		GOOS:          runtime.GOOS,
		GOARCH:        runtime.GOARCH,
		NumCPU:        runtime.NumCPU(),
		NumGoroutine:  runtime.NumGoroutine(),
		UptimeSeconds: uptime,
		Hostname:      hostname,
		DataDir:       cfg.DataDir,
		SafeEnv:       safeEnv,
	}
}

type migrationRecord struct {
	Version   string    `json:"version"`
	AppliedAt time.Time `json:"applied_at"`
}

type poolStatsSnapshot struct {
	TotalConns    int32 `json:"total_conns"`
	IdleConns     int32 `json:"idle_conns"`
	AcquiredConns int32 `json:"acquired_conns"`
	MaxConns      int32 `json:"max_conns"`
}

type dbHealthSnapshot struct {
	Connected       bool               `json:"connected"`
	PingLatencyMS   int64              `json:"ping_latency_ms"`
	ServerVersion   string             `json:"server_version,omitempty"`
	DatabaseName    string             `json:"database_name,omitempty"`
	TableCount      int                `json:"table_count"`
	PartitionCount  int                `json:"partition_count"`
	Partitions      []string           `json:"partitions"`
	LatestMigration string             `json:"latest_migration,omitempty"`
	Migrations      []migrationRecord  `json:"migrations"`
	PoolStats       *poolStatsSnapshot `json:"pool_stats,omitempty"`
	Error           string             `json:"error,omitempty"`
}

func buildDBHealthSnapshot(ctx context.Context, pool *pgxpool.Pool) dbHealthSnapshot {
	snap := dbHealthSnapshot{
		Partitions: make([]string, 0),
		Migrations: make([]migrationRecord, 0),
	}
	if pool == nil {
		snap.Error = "database pool not configured"
		return snap
	}

	qctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	start := time.Now()
	if err := pool.Ping(qctx); err != nil {
		snap.PingLatencyMS = time.Since(start).Milliseconds()
		snap.Error = RedactSensitiveText(err.Error())
		return snap
	}
	snap.Connected = true
	snap.PingLatencyMS = time.Since(start).Milliseconds()

	if st := pool.Stat(); st != nil {
		snap.PoolStats = &poolStatsSnapshot{
			TotalConns:    st.TotalConns(),
			IdleConns:     st.IdleConns(),
			AcquiredConns: st.AcquiredConns(),
			MaxConns:      st.MaxConns(),
		}
	}

	_ = pool.QueryRow(qctx, `SHOW server_version`).Scan(&snap.ServerVersion)
	_ = pool.QueryRow(qctx, `SELECT current_database()`).Scan(&snap.DatabaseName)

	// Table count (public regular + partitioned tables).
	_ = pool.QueryRow(qctx, `
		SELECT COUNT(*)::int
		FROM pg_class c
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname = 'public'
		  AND c.relkind IN ('r', 'p')
	`).Scan(&snap.TableCount)

	// Partition child tables in public schema.
	if rows, err := pool.Query(qctx, `
		SELECT c.relname
		FROM pg_inherits i
		JOIN pg_class c ON c.oid = i.inhrelid
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname = 'public'
		ORDER BY c.relname ASC
	`); err == nil {
		defer rows.Close()
		for rows.Next() {
			var part string
			if err := rows.Scan(&part); err == nil {
				snap.Partitions = append(snap.Partitions, part)
			}
		}
		snap.PartitionCount = len(snap.Partitions)
	}

	// Schema migration versions.
	if rows, err := pool.Query(qctx, `
		SELECT version, applied_at
		FROM schema_migrations
		ORDER BY version ASC
	`); err == nil {
		defer rows.Close()
		for rows.Next() {
			var rec migrationRecord
			if err := rows.Scan(&rec.Version, &rec.AppliedAt); err == nil {
				snap.Migrations = append(snap.Migrations, rec)
			}
		}
		if len(snap.Migrations) > 0 {
			snap.LatestMigration = snap.Migrations[len(snap.Migrations)-1].Version
		}
	}

	return snap
}

type memoryBundleSnapshot struct {
	Admission *memory.Snapshot `json:"admission,omitempty"`
	GoRuntime struct {
		AllocMB      float64 `json:"alloc_mb"`
		TotalAllocMB float64 `json:"total_alloc_mb"`
		SysMB        float64 `json:"sys_mb"`
		NumGC        uint32  `json:"num_gc"`
	} `json:"go_runtime"`
}

func buildMemorySnapshot(admission *memory.Admission) memoryBundleSnapshot {
	var out memoryBundleSnapshot
	if admission != nil {
		snap := admission.Snapshot()
		out.Admission = &snap
	}
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	const mb = 1024 * 1024
	out.GoRuntime.AllocMB = float64(ms.Alloc) / mb
	out.GoRuntime.TotalAllocMB = float64(ms.TotalAlloc) / mb
	out.GoRuntime.SysMB = float64(ms.Sys) / mb
	out.GoRuntime.NumGC = ms.NumGC
	return out
}

type diskBundleSnapshot struct {
	Watermark *drivers.DiskWatermark `json:"watermark,omitempty"`
	Error     string            `json:"error,omitempty"`
}

func buildDiskSnapshot(dataDir string) diskBundleSnapshot {
	if strings.TrimSpace(dataDir) == "" {
		return diskBundleSnapshot{Error: "data_dir not configured"}
	}
	wm, err := drivers.CheckDiskWatermark(dataDir)
	if err != nil {
		return diskBundleSnapshot{Error: RedactSensitiveText(err.Error())}
	}
	return diskBundleSnapshot{Watermark: &wm}
}

type sanitizedAuditEntry struct {
	ID            int64          `json:"id"`
	CreatedAt     time.Time      `json:"created_at"`
	OrgID         string         `json:"org_id"`
	SpaceID       string         `json:"space_id,omitempty"`
	ActorType     string         `json:"actor_type"`
	ActorID       string         `json:"actor_id"`
	Action        string         `json:"action"`
	TargetType    string         `json:"target_type,omitempty"`
	TargetID      string         `json:"target_id,omitempty"`
	ImpactMetrics map[string]any `json:"impact_metrics,omitempty"`
	Detail        map[string]any `json:"detail,omitempty"`
}

func buildRecentAudit(ctx context.Context, pool *pgxpool.Pool, orgID string, limit int) []sanitizedAuditEntry {
	out := make([]sanitizedAuditEntry, 0)
	if pool == nil {
		return out
	}

	qctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()

	var (
		query string
		args  []any
	)
	if strings.TrimSpace(orgID) != "" {
		query = `
			SELECT id, created_at, org_id::text, COALESCE(space_id::text, ''),
			       actor_type, actor_id, action, COALESCE(target_type, ''), COALESCE(target_id, ''),
			       impact_metrics, detail
			FROM audit_logs
			WHERE org_id = $1::uuid
			ORDER BY created_at DESC, id DESC
			LIMIT $2
		`
		args = []any{orgID, limit}
	} else {
		query = `
			SELECT id, created_at, org_id::text, COALESCE(space_id::text, ''),
			       actor_type, actor_id, action, COALESCE(target_type, ''), COALESCE(target_id, ''),
			       impact_metrics, detail
			FROM audit_logs
			ORDER BY created_at DESC, id DESC
			LIMIT $1
		`
		args = []any{limit}
	}

	rows, err := pool.Query(qctx, query, args...)
	if err != nil {
		return out
	}
	defer rows.Close()

	for rows.Next() {
		var (
			item      sanitizedAuditEntry
			impactRaw    []byte
			detailRaw []byte
		)
		if err := rows.Scan(
			&item.ID, &item.CreatedAt, &item.OrgID, &item.SpaceID,
			&item.ActorType, &item.ActorID, &item.Action, &item.TargetType, &item.TargetID,
			&impactRaw, &detailRaw,
		); err != nil {
			continue
		}
		if len(impactRaw) > 0 {
			var m map[string]any
			if json.Unmarshal(impactRaw, &m) == nil {
				item.ImpactMetrics = m
			}
		}
		if len(detailRaw) > 0 {
			var m map[string]any
			if json.Unmarshal(detailRaw, &m) == nil {
				item.Detail = m
			}
		}
		out = append(out, item)
	}
	return out
}

func redactWithSecrets(s string, secrets []string) string {
	out := RedactSensitiveText(s)
	for _, secret := range secrets {
		if len(secret) >= 6 {
			out = strings.ReplaceAll(out, secret, "[REDACTED]")
		}
	}
	return out
}

func collectRuntimeSecrets(dataDir string, extra []string) []string {
	seen := make(map[string]struct{})
	var out []string
	add := func(v string) {
		v = strings.TrimSpace(v)
		if len(v) < 6 {
			return
		}
		if _, ok := seen[v]; ok {
			return
		}
		seen[v] = struct{}{}
		out = append(out, v)
	}
	addKeyEncodings := func(raw []byte) {
		add(string(raw))
		if keyBytes, err := platformcrypto.ParseMasterKey(raw); err == nil {
			add(hex.EncodeToString(keyBytes))
			add(base64.StdEncoding.EncodeToString(keyBytes))
			add(base64.RawStdEncoding.EncodeToString(keyBytes))
			add(base64.URLEncoding.EncodeToString(keyBytes))
			add(base64.RawURLEncoding.EncodeToString(keyBytes))
		}
	}

	for _, s := range extra {
		add(s)
	}

	envSecretKeys := []string{
		"FDBASE_MASTER_KEY",
		"FDBASE_MASTER_KEY_PREV",
		"FDBASE_DATABASE_URL",
		"FDBASE_DATABASE_DIRECT_URL",
		"DATABASE_URL",
		"DATABASE_DIRECT_URL",
		"FDBASE_S3_SECRET_KEY",
		"FDBASE_S3_SECRET_ACCESS_KEY",
		"FDBASE_CLUSTER_SECRET",
		"FDBASE_SETUP_TOKEN",
		"FDBASE_BOOTSTRAP_TOKEN",
		"FDBASE_REFINERY_API_KEY",
		"FDBASE_ASR_API_KEY",
	}
	for _, k := range envSecretKeys {
		val := os.Getenv(k)
		if k == "FDBASE_MASTER_KEY" || k == "FDBASE_MASTER_KEY_PREV" {
			addKeyEncodings([]byte(val))
		} else {
			add(val)
		}
	}

	if strings.TrimSpace(dataDir) != "" {
		if raw, err := os.ReadFile(filepath.Join(dataDir, ".master.key")); err == nil {
			addKeyEncodings(raw)
		}
	}
	return out
}

// sanitizeJSONValue round-trips an arbitrary value through JSON to recursively scrub
// sensitive keys and string values before serialization.
func sanitizeJSONValue(v any, scrub func(string) string) any {
	raw, err := json.Marshal(v)
	if err != nil {
		return v
	}
	var generic any
	if err := json.Unmarshal(raw, &generic); err != nil {
		return v
	}
	return sanitizeGeneric(generic, scrub)
}

func sanitizeGeneric(v any, scrub func(string) string) any {
	switch val := v.(type) {
	case map[string]any:
		res := make(map[string]any, len(val))
		for k, item := range val {
			if isSensitiveJSONKey(k) {
				res[k] = "[REDACTED]"
				continue
			}
			res[k] = sanitizeGeneric(item, scrub)
		}
		return res
	case []any:
		res := make([]any, len(val))
		for i, item := range val {
			res[i] = sanitizeGeneric(item, scrub)
		}
		return res
	case string:
		return scrub(val)
	default:
		return v
	}
}

func isSensitiveJSONKey(key string) bool {
	k := strings.ToLower(strings.TrimSpace(key))
	if k == "" {
		return false
	}
	// Preserve benign boolean metadata and numeric token-usage counters.
	switch k {
	case "has_credentials", "has_webhook_secret",
		"prompt_tokens", "completion_tokens", "cached_tokens", "total_tokens",
		"max_tokens", "token_usage", "token_count", "context_budget_tokens":
		return false
	}
	if strings.HasSuffix(k, "_enc") {
		return true
	}
	sensitiveSubstrings := []string{
		"password",
		"passwd",
		"secret",
		"api_key",
		"apikey",
		"credential",
		"private_key",
		"master_key",
		"access_key",
		"dsn",
		"authorization",
		"cookie",
		"token_hash",
		"auth_token",
		"access_token",
		"refresh_token",
		"session_token",
		"run_token",
		"api_token",
	}
	for _, sub := range sensitiveSubstrings {
		if strings.Contains(k, sub) {
			return true
		}
	}
	return k == "token"
}
