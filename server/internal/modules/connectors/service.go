package connectors

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	platformcrypto "github.com/fdbase/fdbase/server/internal/platform/crypto"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	platformjobs "github.com/fdbase/fdbase/server/internal/platform/jobs"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

var (
	reConnectorSlug          = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
	reSourceTableName        = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_.-]{0,127}$`)
	reFilterFieldKey         = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]{0,63}$`)
	reForbiddenExtraWhereSQL = regexp.MustCompile(`(?i)\b(?:select|from|join|union|insert|update|delete|drop|alter|create|truncate|grant|revoke|copy|execute|with|into|returning|call|set|lock|explain|pg_sleep)\b`)

	forbiddenPlaintextConfigKeys = map[string]bool{
		"password":              true,
		"passwd":                true,
		"basic_password":        true,
		"api_key":               true,
		"apikey":                true,
		"bearer_token":          true,
		"access_token":          true,
		"refresh_token":         true,
		"client_secret":         true,
		"secret_key":            true,
		"secret_access_key":     true,
		"aws_secret_access_key": true,
		"session_token":         true,
		"aws_session_token":     true,
		"private_key":           true,
		"dsn":                   true,
	}
)

const (
	defaultSyncIntervalSec        = 300
	defaultSyncBatchSize          = 2000
	defaultMaxSyncBatchesPerRun   = 10000
	defaultCheckpointEveryBatches = 10
	defaultColdBackfillThreshold  = 100000
	defaultSyncPipelineBuffer     = 2
	maxSyncPipelineBuffer         = 2
	defaultWritebackConcurrency   = 6
	maxWritebackConcurrency       = 8
	defaultRetryBase              = 5 * time.Second
	defaultRetryMax               = 30 * time.Minute
	defaultMaxAttempts            = 5
	defaultStaleSyncLeaseTTL      = 30 * time.Minute
)

// ServiceConfig configures the Enterprise Data Connectors service.
type ServiceConfig struct {
	Pool                   *pgxpool.Pool
	DirectPool             *pgxpool.Pool
	Vault                  *platformcrypto.Vault
	EventBus               drivers.EventBus
	Approvals              ApprovalVerifier
	Wire                   WireDispatcher
	JobPool                *platformjobs.WorkerPool
	NetsecPolicy           netsec.Policy
	DataDir                string
	OutboundPaused         bool
	StaleSyncLeaseTTL      time.Duration
	RetryBase              time.Duration
	RetryMax               time.Duration
	MaxSyncBatchesPerRun   int
	CheckpointEveryBatches int
	ColdBackfillThreshold  int
	WritebackConcurrency   int
	// EnableMockERP explicitly registers the deterministic MockERPDriver for dev/test/demo environments.
	// Defaults to false (fail-closed) so production instances reject mock_erp source creation.
	EnableMockERP bool
}

// Service implements connector source management, materialized projection sync/query,
// and approval-gated transactional writeback outbox dispatch.
type Service struct {
	pool                   *pgxpool.Pool
	directPool             *pgxpool.Pool
	vault                  *platformcrypto.Vault
	eventBus               drivers.EventBus
	jobPool                *platformjobs.WorkerPool
	netsecPolicy           netsec.Policy
	dataDir                string
	staleSyncLeaseNanos    atomic.Int64
	outboundPaused         atomic.Bool
	retryBase              time.Duration
	retryMax               time.Duration
	maxSyncBatchesPerRun   int
	checkpointEveryBatches int
	coldBackfillThreshold  int
	writebackConcurrency   int

	mu               sync.RWMutex
	approvals        ApprovalVerifier
	wire             WireDispatcher
	drivers          map[extsdk.ConnectorDriverKind]Driver
	compensationHook CompensationHook
	publishCordis    func(context.Context, *extsdk.DomainEvent) error

	syncMu     sync.Mutex
	syncActive map[string]struct{}

	nowFn func() time.Time

	bounceMu      sync.Mutex
	bounceHistory map[string][]time.Time

	autoL1RateMu   sync.Mutex
	autoL1RateHits map[string][]time.Time

	// Lightweight atomic batch telemetry counters (used for observability and white-box tests).
	wbGetSourceCalls   atomic.Int64
	wbDecryptCalls     atomic.Int64
	wbSessionOpenCalls atomic.Int64
	wbBatchCommitCalls atomic.Int64
}

const connectorSourceSelectCols = `id::text, org_id::text, space_id::text, slug, name, driver, plugin_slug,
	source_table, sync_mode, cursor_column, sync_interval_sec, supports_writeback,
	writeback_operations, auto_approve_operations, egress_domains, config_json,
	(secrets_enc IS NOT NULL AND secrets_enc <> ''), secret_keys,
	(webhook_token IS NOT NULL AND webhook_token <> ''), cursor_state,
	status, sync_paused, sync_paused_reason, sync_paused_at,
	last_synced_at, last_error, COALESCE(created_by::text, ''), created_at, updated_at`

// Compile-time assertions proving Service implements L2 zero-import cross-brick interfaces.
var (
	_ extsdk.ProjectionReader  = (*Service)(nil)
	_ extsdk.WritebackEnqueuer = (*Service)(nil)
)

// NewService constructs a Service wired with built-in Tier B drivers (postgres, rest_api, s3, webdav)
// and the Tier C ext/wire v2 sidecar driver. MockERPDriver is registered only when cfg.EnableMockERP is true.
func NewService(cfg ServiceConfig) *Service {
	retryBase := cfg.RetryBase
	if retryBase <= 0 {
		retryBase = defaultRetryBase
	}
	retryMax := cfg.RetryMax
	if retryMax <= 0 {
		retryMax = defaultRetryMax
	}
	pol := cfg.NetsecPolicy
	if !pol.AllowProxy {
		pol.DisableProxy = true
	}

	maxBatches := cfg.MaxSyncBatchesPerRun
	if maxBatches == 0 {
		maxBatches = defaultMaxSyncBatchesPerRun
	}
	checkpointEvery := cfg.CheckpointEveryBatches
	if checkpointEvery == 0 {
		checkpointEvery = defaultCheckpointEveryBatches
	}
	coldThreshold := cfg.ColdBackfillThreshold
	if coldThreshold == 0 {
		coldThreshold = defaultColdBackfillThreshold
	}
	wbConc := cfg.WritebackConcurrency
	if wbConc <= 0 {
		wbConc = defaultWritebackConcurrency
	}
	if wbConc > maxWritebackConcurrency {
		wbConc = maxWritebackConcurrency
	}

	s := &Service{
		pool:                   cfg.Pool,
		directPool:             cfg.DirectPool,
		vault:                  cfg.Vault,
		eventBus:               cfg.EventBus,
		jobPool:                cfg.JobPool,
		netsecPolicy:           pol,
		dataDir:                strings.TrimSpace(cfg.DataDir),
		retryBase:              retryBase,
		retryMax:               retryMax,
		maxSyncBatchesPerRun:   maxBatches,
		checkpointEveryBatches: checkpointEvery,
		coldBackfillThreshold:  coldThreshold,
		writebackConcurrency:   wbConc,
		approvals:              cfg.Approvals,
		wire:                   cfg.Wire,
		drivers:                make(map[extsdk.ConnectorDriverKind]Driver, 6),
		syncActive:             make(map[string]struct{}),
	}
	staleTTL := cfg.StaleSyncLeaseTTL
	if staleTTL <= 0 {
		staleTTL = defaultStaleSyncLeaseTTL
	}
	s.staleSyncLeaseNanos.Store(int64(staleTTL))
	if cfg.OutboundPaused {
		s.outboundPaused.Store(true)
	}

	s.drivers[extsdk.ConnectorDriverRestAPI] = NewRestAPIDriver(pol)
	s.drivers[extsdk.ConnectorDriverPostgres] = NewPostgresDriver(pol)
	s.drivers[extsdk.ConnectorDriverS3] = NewS3Driver(pol)
	s.drivers[extsdk.ConnectorDriverWebDAV] = NewWebDAVDriver(pol)
	s.drivers[extsdk.ConnectorDriverWireSidecar] = NewWireSidecarDriver(func() WireDispatcher {
		s.mu.RLock()
		defer s.mu.RUnlock()
		return s.wire
	})
	if cfg.EnableMockERP {
		s.drivers[extsdk.ConnectorDriverMockERP] = NewMockERPDriver()
	}
	return s
}

// RegisterDriver overrides or registers a Driver implementation (useful for testing or custom drivers).
func (s *Service) RegisterDriver(d Driver) {
	if s == nil || d == nil {
		return
	}
	s.mu.Lock()
	s.drivers[d.Kind()] = d
	s.mu.Unlock()
}

// SetWireDispatcher updates the ext/wire v2 dispatcher dynamically (LIFO-safe).
func (s *Service) SetWireDispatcher(w WireDispatcher) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.wire = w
	s.mu.Unlock()
}

// SetApprovalVerifier updates the L1 approvals verifier dynamically (LIFO-safe).
func (s *Service) SetApprovalVerifier(v ApprovalVerifier) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.approvals = v
	s.mu.Unlock()
}

// SetCompensationHook registers a callback invoked when a writeback outbox item dead-letters.
func (s *Service) SetCompensationHook(fn CompensationHook) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.compensationHook = fn
	s.mu.Unlock()
}

// SetCordisEventPublisher attaches the Cordis Scope event publisher for CloudEvents fanout.
func (s *Service) SetCordisEventPublisher(fn func(context.Context, *extsdk.DomainEvent) error) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.publishCordis = fn
	s.mu.Unlock()
}

// SetOutboundPaused toggles the restore-mode outbound writeback safety fence.
// When enabled, external writebacks are suppressed and any pre-snapshot in-flight `dispatched`
// rows are quarantined into `dead_letter` instead of being blindly replayed against external ERPs.
func (s *Service) SetOutboundPaused(paused bool) {
	if s == nil {
		return
	}
	s.outboundPaused.Store(paused)
}

// SetStaleSyncLeaseTTL configures the crash-recovery timeout after which a stale `status='syncing'`
// connector source can be taken over by a new sync run.
func (s *Service) SetStaleSyncLeaseTTL(ttl time.Duration) {
	if s == nil || ttl <= 0 {
		return
	}
	s.staleSyncLeaseNanos.Store(int64(ttl))
}

func (s *Service) staleSyncLeaseTTL() time.Duration {
	if s != nil {
		if v := s.staleSyncLeaseNanos.Load(); v > 0 {
			return time.Duration(v)
		}
	}
	return defaultStaleSyncLeaseTTL
}

// IsOutboundWritebackPaused reports whether outbound external writebacks are fenced due to
// restore safe-mode (`SetOutboundPaused(true)`, `FDBASE_PAUSE_OUTBOUND=1`, `FDBASE_RESTORE_SAFE_MODE=1`,
// or `<DataDir>/.restore-pause-outbound` / `<DataDir>/restore_fence.json`).
func (s *Service) IsOutboundWritebackPaused() bool {
	if s == nil {
		return false
	}
	if s.outboundPaused.Load() {
		return true
	}
	for _, envKey := range []string{"FDBASE_PAUSE_OUTBOUND", "FDBASE_RESTORE_SAFE_MODE"} {
		switch strings.ToLower(strings.TrimSpace(os.Getenv(envKey))) {
		case "1", "true", "yes", "on":
			return true
		}
	}
	dir := s.dataDir
	if dir == "" {
		dir = strings.TrimSpace(os.Getenv("FDBASE_DATA_DIR"))
	}
	if dir != "" {
		for _, marker := range []string{".restore-pause-outbound", "restore_fence.json"} {
			if _, err := os.Stat(filepath.Join(dir, marker)); err == nil {
				return true
			}
		}
	}
	return false
}

func (s *Service) tryLockSourceSync(connectorID string) (unlock func(), acquired bool) {
	s.syncMu.Lock()
	if s.syncActive == nil {
		s.syncActive = make(map[string]struct{})
	}
	if _, busy := s.syncActive[connectorID]; busy {
		s.syncMu.Unlock()
		return nil, false
	}
	s.syncActive[connectorID] = struct{}{}
	s.syncMu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			s.syncMu.Lock()
			delete(s.syncActive, connectorID)
			s.syncMu.Unlock()
		})
	}, true
}

func (s *Service) hasRegisteredDriver(kind extsdk.ConnectorDriverKind) bool {
	s.mu.RLock()
	d, ok := s.drivers[kind]
	s.mu.RUnlock()
	return ok && d != nil
}

func (s *Service) getDriver(kind extsdk.ConnectorDriverKind) (Driver, error) {
	s.mu.RLock()
	d, ok := s.drivers[kind]
	s.mu.RUnlock()
	if !ok || d == nil {
		return nil, fmt.Errorf("%w: %s", ErrUnsupportedDriver, kind)
	}
	return d, nil
}

// getDriverForSource resolves a built-in/registered driver for src.Driver, or routes declared
// non-built-in drivers (e.g. mysql, sqlserver, local_fs) to wire_sidecar when
// plugin_slug is explicitly configured.
func (s *Service) getDriverForSource(src *ConnectorSource) (Driver, error) {
	if src == nil {
		return nil, fmt.Errorf("%w: nil connector source", ErrInvalidInput)
	}
	s.mu.RLock()
	d, ok := s.drivers[src.Driver]
	sidecar := s.drivers[extsdk.ConnectorDriverWireSidecar]
	s.mu.RUnlock()
	if ok && d != nil {
		return d, nil
	}
	if src.Driver == extsdk.ConnectorDriverMockERP {
		return nil, fmt.Errorf(
			"%w: driver %q is disabled in production; enable dev/test flag FDBASE_CONNECTORS_ENABLE_MOCK_ERP to allow",
			ErrUnsupportedDriver, src.Driver,
		)
	}
	if extsdk.IsValidConnectorDriver(src.Driver) && strings.TrimSpace(src.PluginSlug) != "" && sidecar != nil {
		return sidecar, nil
	}
	return nil, fmt.Errorf(
		"%w: driver %q is not built-in; configure plugin_slug to route via ext/wire v2 sidecar (built-in drivers: postgres, rest_api, s3, webdav, wire_sidecar)",
		ErrUnsupportedDriver, src.Driver,
	)
}

// CreateSource creates a space-scoped external data connector source, encrypting all secrets via L1 Vault.
func (s *Service) CreateSource(ctx context.Context, in CreateSourceInput) (*ConnectorSource, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	orgID := strings.TrimSpace(in.OrgID)
	spaceID := strings.TrimSpace(in.SpaceID)
	slug := strings.ToLower(strings.TrimSpace(in.Slug))
	name := strings.TrimSpace(in.Name)
	sourceTable := strings.TrimSpace(in.SourceTable)
	pluginSlug := strings.TrimSpace(in.PluginSlug)

	if orgID == "" || spaceID == "" {
		return nil, fmt.Errorf("%w: org_id and space_id are required", ErrInvalidInput)
	}
	if !reConnectorSlug.MatchString(slug) {
		return nil, fmt.Errorf("%w: slug %q must match ^[a-z0-9][a-z0-9_-]{0,63}$", ErrInvalidInput, in.Slug)
	}
	if name == "" {
		return nil, fmt.Errorf("%w: name is required", ErrInvalidInput)
	}
	if !extsdk.IsValidConnectorDriver(in.Driver) {
		return nil, fmt.Errorf("%w: unsupported driver %q", ErrInvalidInput, in.Driver)
	}
	if in.Driver == extsdk.ConnectorDriverMockERP && !s.hasRegisteredDriver(extsdk.ConnectorDriverMockERP) {
		return nil, fmt.Errorf(
			"%w: driver %q is disabled in production; enable dev/test flag FDBASE_CONNECTORS_ENABLE_MOCK_ERP to allow",
			ErrUnsupportedDriver, in.Driver,
		)
	}
	if in.Driver == extsdk.ConnectorDriverWireSidecar && !reConnectorSlug.MatchString(pluginSlug) {
		return nil, fmt.Errorf("%w: wire_sidecar driver requires valid plugin_slug", ErrInvalidInput)
	}
	if !s.hasRegisteredDriver(in.Driver) && !reConnectorSlug.MatchString(pluginSlug) {
		return nil, fmt.Errorf(
			"%w: driver %q is not built-in; provide a valid plugin_slug to route via ext/wire v2 sidecar (built-in drivers: postgres, rest_api, s3, webdav, wire_sidecar)",
			ErrUnsupportedDriver, in.Driver,
		)
	}
	if !reSourceTableName.MatchString(sourceTable) {
		return nil, fmt.Errorf("%w: invalid source_table %q", ErrInvalidInput, in.SourceTable)
	}

	syncMode := in.SyncMode
	if syncMode == "" {
		syncMode = extsdk.SyncModeIncrementalCursor
	}
	if !extsdk.IsValidSyncMode(syncMode) {
		return nil, fmt.Errorf("%w: invalid sync_mode %q", ErrInvalidInput, syncMode)
	}
	syncInterval := in.SyncIntervalSec
	if syncInterval == 0 {
		syncInterval = defaultSyncIntervalSec
	}
	if syncInterval < 0 {
		return nil, fmt.Errorf("%w: sync_interval_sec must be >= 0", ErrInvalidInput)
	}

	if in.SupportsWriteback && len(in.WritebackOperations) == 0 {
		return nil, fmt.Errorf("%w: supports_writeback requires at least one writeback_operation", ErrInvalidInput)
	}
	wbOps := normalizeStringSlice(in.WritebackOperations)
	for _, op := range wbOps {
		if !extsdk.IsValidOntologyIdent(op) {
			return nil, fmt.Errorf("%w: invalid writeback operation %q", ErrInvalidInput, op)
		}
	}
	autoApproveOps := normalizeStringSlice(in.AutoApproveOperations)
	if err := validateAutoApproveOperations(autoApproveOps); err != nil {
		return nil, err
	}
	egressDomains := normalizeStringSlice(in.EgressDomains)

	cfgMap := in.Config
	if cfgMap == nil {
		cfgMap = map[string]any{}
	}
	if err := validateConfigNoPlaintextSecrets(cfgMap); err != nil {
		return nil, err
	}
	if in.Driver == extsdk.ConnectorDriverPostgres {
		if err := validatePostgresWritebackTemplates(cfgMap); err != nil {
			return nil, err
		}
	}
	if err := s.validateSourceNetworkPolicy(in.Driver, sourceTable, cfgMap, in.Secrets, egressDomains); err != nil {
		return nil, err
	}

	id := uuid.NewString()
	var (
		secretsEnc *string
		secretKeys []string
	)
	if len(in.Secrets) > 0 {
		enc, keys, err := s.encryptSecrets(orgID, id, in.Secrets)
		if err != nil {
			return nil, err
		}
		secretsEnc = &enc
		secretKeys = keys
	} else {
		secretKeys = []string{}
	}

	cfgJSON, err := json.Marshal(cfgMap)
	if err != nil {
		return nil, fmt.Errorf("%w: marshal config: %v", ErrInvalidInput, err)
	}
	wbOpsJSON, _ := json.Marshal(wbOps)
	autoOpsJSON, _ := json.Marshal(autoApproveOps)
	egressJSON, _ := json.Marshal(egressDomains)
	secretKeysJSON, _ := json.Marshal(secretKeys)

	var createdBy *string
	if cb := strings.TrimSpace(in.CreatedBy); cb != "" {
		if _, parseErr := uuid.Parse(cb); parseErr == nil {
			createdBy = &cb
		}
	}

	const q = `
		INSERT INTO connector_sources (
			id, org_id, space_id, slug, name, driver, plugin_slug, source_table,
			sync_mode, cursor_column, sync_interval_sec, supports_writeback,
			writeback_operations, auto_approve_operations, egress_domains, config_json, secrets_enc, secret_keys,
			status, created_by
		)
		VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8,
			$9, $10, $11, $12,
			$13::jsonb, $14::jsonb, $15::jsonb, $16::jsonb, $17, $18::jsonb,
			$19, $20::uuid
		)
		RETURNING ` + connectorSourceSelectCols + `
	`
	src, err := scanConnectorSource(s.pool.QueryRow(ctx, q,
		id, orgID, spaceID, slug, name, string(in.Driver), pluginSlug, sourceTable,
		string(syncMode), strings.TrimSpace(in.CursorColumn), syncInterval, in.SupportsWriteback,
		wbOpsJSON, autoOpsJSON, egressJSON, cfgJSON, secretsEnc, secretKeysJSON,
		SourceStatusReady, createdBy,
	))
	if err != nil {
		if isPGUniqueViolation(err) {
			return nil, fmt.Errorf("%w: connector slug %q already exists in this space", ErrConflict, slug)
		}
		return nil, err
	}
	return src, nil
}

// GetSource retrieves a single connector source scoped by orgID and ID (never returning plaintext secrets).
func (s *Service) GetSource(ctx context.Context, orgID, id string) (*ConnectorSource, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if _, err := uuid.Parse(strings.TrimSpace(id)); err != nil {
		return nil, ErrNotFound
	}
	const q = `
		SELECT ` + connectorSourceSelectCols + `
		FROM connector_sources
		WHERE id = $1::uuid AND ($2 = '' OR org_id = $2::uuid)
	`
	src, err := scanConnectorSource(s.pool.QueryRow(ctx, q, strings.TrimSpace(id), strings.TrimSpace(orgID)))
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	return src, nil
}

// GetSourceBySlug retrieves a connector source by spaceID and slug.
func (s *Service) GetSourceBySlug(ctx context.Context, orgID, spaceID, slug string) (*ConnectorSource, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	const q = `
		SELECT ` + connectorSourceSelectCols + `
		FROM connector_sources
		WHERE space_id = $1::uuid AND slug = $2 AND ($3 = '' OR org_id = $3::uuid)
	`
	src, err := scanConnectorSource(s.pool.QueryRow(ctx, q, strings.TrimSpace(spaceID), strings.ToLower(strings.TrimSpace(slug)), strings.TrimSpace(orgID)))
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	return src, nil
}

// ListSources lists connector sources in a space.
func (s *Service) ListSources(ctx context.Context, orgID, spaceID string) ([]ConnectorSource, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	const q = `
		SELECT ` + connectorSourceSelectCols + `
		FROM connector_sources
		WHERE space_id = $1::uuid AND ($2 = '' OR org_id = $2::uuid)
		ORDER BY created_at ASC
	`
	rows, err := s.pool.Query(ctx, q, strings.TrimSpace(spaceID), strings.TrimSpace(orgID))
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]ConnectorSource, 0)
	for rows.Next() {
		src, err := scanConnectorSource(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *src)
	}
	return out, rows.Err()
}

// ListSourcesBySpaces lists connector sources across an explicit allowlist of space IDs
// within orgID. Returns an empty slice when spaceIDs is empty (fail-closed).
func (s *Service) ListSourcesBySpaces(ctx context.Context, orgID string, spaceIDs []string) ([]ConnectorSource, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	cleanIDs := cleanUUIDSlice(spaceIDs)
	if len(cleanIDs) == 0 {
		return []ConnectorSource{}, nil
	}
	const q = `
		SELECT ` + connectorSourceSelectCols + `
		FROM connector_sources
		WHERE space_id = ANY($1::uuid[]) AND ($2 = '' OR org_id = $2::uuid)
		ORDER BY created_at ASC
	`
	rows, err := s.pool.Query(ctx, q, cleanIDs, strings.TrimSpace(orgID))
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]ConnectorSource, 0)
	for rows.Next() {
		src, err := scanConnectorSource(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *src)
	}
	return out, rows.Err()
}

// UpdateSource updates mutable connector source properties and optionally rotates Vault-encrypted secrets.
func (s *Service) UpdateSource(ctx context.Context, orgID, id string, in UpdateSourceInput) (*ConnectorSource, error) {
	existing, err := s.GetSource(ctx, orgID, id)
	if err != nil {
		return nil, err
	}

	name := existing.Name
	if in.Name != nil {
		name = strings.TrimSpace(*in.Name)
		if name == "" {
			return nil, fmt.Errorf("%w: name cannot be empty", ErrInvalidInput)
		}
	}
	sourceTable := existing.SourceTable
	if in.SourceTable != nil {
		sourceTable = strings.TrimSpace(*in.SourceTable)
		if !reSourceTableName.MatchString(sourceTable) {
			return nil, fmt.Errorf("%w: invalid source_table %q", ErrInvalidInput, sourceTable)
		}
	}
	syncMode := existing.SyncMode
	if in.SyncMode != nil {
		if !extsdk.IsValidSyncMode(*in.SyncMode) {
			return nil, fmt.Errorf("%w: invalid sync_mode %q", ErrInvalidInput, *in.SyncMode)
		}
		syncMode = *in.SyncMode
	}
	cursorCol := existing.CursorColumn
	if in.CursorColumn != nil {
		cursorCol = strings.TrimSpace(*in.CursorColumn)
	}
	syncInterval := existing.SyncIntervalSec
	if in.SyncIntervalSec != nil {
		if *in.SyncIntervalSec < 0 {
			return nil, fmt.Errorf("%w: sync_interval_sec must be >= 0", ErrInvalidInput)
		}
		syncInterval = *in.SyncIntervalSec
	}
	supportsWB := existing.SupportsWriteback
	if in.SupportsWriteback != nil {
		supportsWB = *in.SupportsWriteback
	}
	wbOps := existing.WritebackOperations
	if in.WritebackOperations != nil {
		wbOps = normalizeStringSlice(in.WritebackOperations)
		for _, op := range wbOps {
			if !extsdk.IsValidOntologyIdent(op) {
				return nil, fmt.Errorf("%w: invalid writeback operation %q", ErrInvalidInput, op)
			}
		}
	}
	if supportsWB && len(wbOps) == 0 {
		return nil, fmt.Errorf("%w: supports_writeback requires at least one writeback_operation", ErrInvalidInput)
	}
	autoApproveOps := existing.AutoApproveOperations
	if in.AutoApproveOperations != nil {
		autoApproveOps = normalizeStringSlice(in.AutoApproveOperations)
		if err := validateAutoApproveOperations(autoApproveOps); err != nil {
			return nil, err
		}
	}
	egressDomains := existing.EgressDomains
	if in.EgressDomains != nil {
		egressDomains = normalizeStringSlice(in.EgressDomains)
	}
	cfgMap := existing.Config
	if in.Config != nil {
		if err := validateConfigNoPlaintextSecrets(in.Config); err != nil {
			return nil, err
		}
		cfgMap = in.Config
	}
	status := existing.Status
	if in.Status != nil {
		st := strings.TrimSpace(*in.Status)
		switch st {
		case SourceStatusPending, SourceStatusReady, SourceStatusPaused, SourceStatusError:
			status = st
		default:
			return nil, fmt.Errorf("%w: invalid status %q", ErrInvalidInput, st)
		}
	}
	syncPaused := existing.SyncPaused
	syncPausedReason := existing.SyncPausedReason
	syncPausedAt := existing.SyncPausedAt
	if in.SyncPaused != nil {
		syncPaused = *in.SyncPaused
		if !syncPaused {
			syncPausedReason = ""
			syncPausedAt = nil
			if status == SourceStatusPaused {
				status = SourceStatusReady
			}
		} else {
			now := s.now()
			if syncPausedAt == nil {
				syncPausedAt = &now
			}
			if syncPausedReason == "" {
				syncPausedReason = "paused by operator"
			}
			status = SourceStatusPaused
		}
	}

	if existing.Driver == extsdk.ConnectorDriverPostgres {
		if err := validatePostgresWritebackTemplates(cfgMap); err != nil {
			return nil, err
		}
	}
	effectiveSecrets := in.Secrets
	if existing.Driver == extsdk.ConnectorDriverPostgres && len(in.Secrets) == 0 && !in.ClearSecrets && existing.HasSecrets {
		stored, decErr := s.decryptSecrets(ctx, existing.OrgID, existing.ID)
		if decErr != nil {
			return nil, decErr
		}
		effectiveSecrets = stored
	}
	if err := s.validateSourceNetworkPolicy(existing.Driver, sourceTable, cfgMap, effectiveSecrets, egressDomains); err != nil {
		return nil, err
	}

	cfgJSON, err := json.Marshal(cfgMap)
	if err != nil {
		return nil, fmt.Errorf("%w: marshal config: %v", ErrInvalidInput, err)
	}
	wbOpsJSON, _ := json.Marshal(wbOps)
	autoOpsJSON, _ := json.Marshal(autoApproveOps)
	egressJSON, _ := json.Marshal(egressDomains)

	var (
		updateSecrets  bool
		secretsEnc     *string
		secretKeysJSON []byte
	)
	if in.ClearSecrets {
		updateSecrets = true
		secretsEnc = nil
		secretKeysJSON = []byte(`[]`)
	} else if len(in.Secrets) > 0 {
		enc, keys, encErr := s.encryptSecrets(existing.OrgID, existing.ID, in.Secrets)
		if encErr != nil {
			return nil, encErr
		}
		updateSecrets = true
		secretsEnc = &enc
		secretKeysJSON, _ = json.Marshal(keys)
	}

	var row pgx.Row
	if updateSecrets {
		const q = `
			UPDATE connector_sources
			SET name = $1, source_table = $2, sync_mode = $3, cursor_column = $4,
			    sync_interval_sec = $5, supports_writeback = $6, writeback_operations = $7::jsonb,
			    auto_approve_operations = $8::jsonb, egress_domains = $9::jsonb, config_json = $10::jsonb,
			    status = $11, sync_paused = $12, sync_paused_reason = $13, sync_paused_at = $14,
			    secrets_enc = $15, secret_keys = $16::jsonb, updated_at = now()
			WHERE id = $17::uuid AND org_id = $18::uuid
			RETURNING ` + connectorSourceSelectCols + `
		`
		row = s.pool.QueryRow(ctx, q,
			name, sourceTable, string(syncMode), cursorCol,
			syncInterval, supportsWB, wbOpsJSON, autoOpsJSON, egressJSON, cfgJSON,
			status, syncPaused, syncPausedReason, syncPausedAt,
			secretsEnc, secretKeysJSON, existing.ID, existing.OrgID,
		)
	} else {
		const q = `
			UPDATE connector_sources
			SET name = $1, source_table = $2, sync_mode = $3, cursor_column = $4,
			    sync_interval_sec = $5, supports_writeback = $6, writeback_operations = $7::jsonb,
			    auto_approve_operations = $8::jsonb, egress_domains = $9::jsonb, config_json = $10::jsonb,
			    status = $11, sync_paused = $12, sync_paused_reason = $13, sync_paused_at = $14,
			    updated_at = now()
			WHERE id = $15::uuid AND org_id = $16::uuid
			RETURNING ` + connectorSourceSelectCols + `
		`
		row = s.pool.QueryRow(ctx, q,
			name, sourceTable, string(syncMode), cursorCol,
			syncInterval, supportsWB, wbOpsJSON, autoOpsJSON, egressJSON, cfgJSON,
			status, syncPaused, syncPausedReason, syncPausedAt,
			existing.ID, existing.OrgID,
		)
	}
	updated, err := scanConnectorSource(row)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	return updated, nil
}

// DeleteSource deletes a connector source (cascading its projections, sync runs, and outbox rows).
func (s *Service) DeleteSource(ctx context.Context, orgID, id string) error {
	if s == nil || s.pool == nil {
		return ErrDatabaseRequired
	}
	if _, err := uuid.Parse(strings.TrimSpace(id)); err != nil {
		return ErrNotFound
	}
	tag, err := s.pool.Exec(ctx,
		`DELETE FROM connector_sources WHERE id = $1::uuid AND ($2 = '' OR org_id = $2::uuid)`,
		strings.TrimSpace(id), strings.TrimSpace(orgID),
	)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// QueryProjections implements extsdk.ProjectionReader for L3 cross-brick queries (e.g. modules/ontology)
// and REST API projection inspection with strict space isolation and lineage columns.
func (s *Service) QueryProjections(ctx context.Context, filter extsdk.ProjectionQueryFilter) ([]extsdk.ProjectionRow, int64, error) {
	return s.queryProjections(ctx, filter, nil)
}

// QueryProjectionsInSpaces queries materialized projection rows restricted to an explicit allowlist
// of authorized space IDs. Returns an empty slice when spaceIDs is empty (fail-closed).
func (s *Service) QueryProjectionsInSpaces(ctx context.Context, filter extsdk.ProjectionQueryFilter, spaceIDs []string) ([]extsdk.ProjectionRow, int64, error) {
	if s == nil || s.pool == nil {
		return nil, 0, ErrDatabaseRequired
	}
	cleanIDs := cleanUUIDSlice(spaceIDs)
	if len(cleanIDs) == 0 {
		return []extsdk.ProjectionRow{}, 0, nil
	}
	return s.queryProjections(ctx, filter, cleanIDs)
}

func (s *Service) queryProjections(ctx context.Context, filter extsdk.ProjectionQueryFilter, allowedSpaceIDs []string) ([]extsdk.ProjectionRow, int64, error) {
	if s == nil || s.pool == nil {
		return nil, 0, ErrDatabaseRequired
	}
	limit := filter.Limit
	if limit <= 0 {
		limit = 50
	}
	if limit > 500 {
		limit = 500
	}
	offset := filter.Offset
	if offset < 0 {
		offset = 0
	}

	afterPK := strings.TrimSpace(filter.AfterSourcePK)
	whereClause, args, argPos, emptyMatch, err := buildProjectionWhereClause(projectionWhereInput{
		orgID:           filter.OrgID,
		spaceID:         filter.SpaceID,
		allowedSpaceIDs: allowedSpaceIDs,
		connectorID:     filter.ConnectorID,
		connectorSlug:   filter.ConnectorSlug,
		sourceTable:     filter.SourceTable,
		sourcePK:        filter.SourcePK,
		afterSourcePK:   afterPK,
		includeDeleted:  filter.IncludeDeleted,
		filters:         filter.Filters,
		extraWhereSQL:   filter.ExtraWhereSQL,
		extraWhereArgs:  filter.ExtraWhereArgs,
	})
	if err != nil {
		return nil, 0, err
	}
	if emptyMatch {
		return []extsdk.ProjectionRow{}, 0, nil
	}

	orderSQL := "p.synced_at DESC, p.source_pk ASC"
	if afterPK != "" {
		// Keyset pagination on source_pk requires deterministic source_pk ASC ordering
		// matching UNIQUE (connector_id, source_table, source_pk).
		orderSQL = "p.source_pk ASC"
	}
	if len(filter.Sorts) > 0 {
		orderParts := make([]string, 0, len(filter.Sorts)+1)
		endsWithPK := false
		for i, sp := range filter.Sorts {
			prop := strings.TrimSpace(sp.Property)
			if !reFilterFieldKey.MatchString(prop) {
				return nil, 0, fmt.Errorf("%w: invalid projection sort property %q", ErrInvalidInput, sp.Property)
			}
			dir := "ASC"
			if sp.Desc {
				dir = "DESC"
			}
			if prop == "source_pk" {
				orderParts = append(orderParts, "p.source_pk "+dir)
				if i == len(filter.Sorts)-1 {
					endsWithPK = true
				}
			} else if sp.Numeric {
				orderParts = append(orderParts, fmt.Sprintf(
					"fdbase_jsonb_num(p.payload_jsonb -> '%s') %s NULLS LAST",
					prop, dir,
				))
			} else {
				orderParts = append(orderParts, fmt.Sprintf("(p.payload_jsonb->>'%s') %s NULLS LAST", prop, dir))
			}
		}
		if !endsWithPK {
			orderParts = append(orderParts, "p.source_pk ASC")
		}
		orderSQL = strings.Join(orderParts, ", ")
	}

	// When SkipTotal is false on the first page without keyset cursor, fetch limit+1 rows so
	// single-page queries determine exact total without a second SELECT COUNT(*) round-trip.
	probeExtra := !filter.SkipTotal && offset == 0 && afterPK == ""
	queryLimit := limit
	if probeExtra {
		queryLimit = limit + 1
	}

	listArgs := make([]any, len(args), len(args)+2)
	copy(listArgs, args)
	var listSQL string
	if offset > 0 {
		listSQL = fmt.Sprintf(`
			SELECT p.id::text, p.org_id::text, p.space_id::text, p.connector_id::text, cs.slug,
			       p.source_system, p.source_table, p.source_pk, p.payload_jsonb,
			       p.cursor_value, p.source_checksum, p.source_etag, COALESCE(p.sync_run_id::text, ''),
			       p.synced_at, p.deleted_at
			FROM connector_projections p
			JOIN connector_sources cs ON cs.id = p.connector_id
			WHERE %s
			ORDER BY %s
			LIMIT $%d OFFSET $%d
		`, whereClause, orderSQL, argPos, argPos+1)
		listArgs = append(listArgs, queryLimit, offset)
	} else {
		listSQL = fmt.Sprintf(`
			SELECT p.id::text, p.org_id::text, p.space_id::text, p.connector_id::text, cs.slug,
			       p.source_system, p.source_table, p.source_pk, p.payload_jsonb,
			       p.cursor_value, p.source_checksum, p.source_etag, COALESCE(p.sync_run_id::text, ''),
			       p.synced_at, p.deleted_at
			FROM connector_projections p
			JOIN connector_sources cs ON cs.id = p.connector_id
			WHERE %s
			ORDER BY %s
			LIMIT $%d
		`, whereClause, orderSQL, argPos)
		listArgs = append(listArgs, queryLimit)
	}

	rows, err := s.pool.Query(ctx, listSQL, listArgs...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()

	out := make([]extsdk.ProjectionRow, 0, limit)
	hasMore := false
	for rows.Next() {
		if len(out) >= limit {
			hasMore = true
			break
		}
		var (
			r          extsdk.ProjectionRow
			rawPayload []byte
		)
		if err := rows.Scan(
			&r.ID, &r.OrgID, &r.SpaceID, &r.ConnectorID, &r.ConnectorSlug,
			&r.SourceSystem, &r.SourceTable, &r.SourcePK, &rawPayload,
			&r.CursorValue, &r.SourceChecksum, &r.SourceETag, &r.SyncRunID,
			&r.SyncedAt, &r.DeletedAt,
		); err != nil {
			return nil, 0, err
		}
		if len(rawPayload) > 0 {
			_ = json.Unmarshal(rawPayload, &r.Payload)
		}
		if r.Payload == nil {
			r.Payload = map[string]any{}
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}

	var total int64
	if filter.SkipTotal {
		total = -1
	} else if probeExtra && !hasMore {
		total = int64(len(out))
	} else {
		countSQL := fmt.Sprintf(`
			SELECT COUNT(*)
			FROM connector_projections p
			JOIN connector_sources cs ON cs.id = p.connector_id
			WHERE %s
		`, whereClause)
		if err := s.pool.QueryRow(ctx, countSQL, args...).Scan(&total); err != nil {
			return nil, 0, err
		}
	}
	return out, total, nil
}

// GetProjection fetches one materialized projection record by space, connector slug, source table, and source PK.
func (s *Service) GetProjection(ctx context.Context, orgID, spaceID, connectorSlug, sourceTable, sourcePK string) (*extsdk.ProjectionRow, error) {
	items, _, err := s.QueryProjections(ctx, extsdk.ProjectionQueryFilter{
		OrgID:         orgID,
		SpaceID:       spaceID,
		ConnectorSlug: connectorSlug,
		SourceTable:   sourceTable,
		SourcePK:      sourcePK,
		Limit:         1,
		SkipTotal:     true,
	})
	if err != nil {
		return nil, err
	}
	if len(items) == 0 {
		return nil, ErrNotFound
	}
	row := items[0]
	return &row, nil
}

func (s *Service) encryptSecrets(orgID, sourceID string, secrets map[string]string) (string, []string, error) {
	if s.vault == nil {
		return "", nil, ErrVaultRequired
	}
	cleaned := make(map[string]string, len(secrets))
	keys := make([]string, 0, len(secrets))
	for k, v := range secrets {
		key := strings.TrimSpace(k)
		if key == "" {
			continue
		}
		cleaned[key] = v
		keys = append(keys, key)
	}
	sort.Strings(keys)
	raw, err := json.Marshal(cleaned)
	if err != nil {
		return "", nil, err
	}
	aad := platformcrypto.TenantRowAAD(orgID, "connector_sources", sourceID, "secrets_enc")
	enc, err := s.vault.EncryptSecret(raw, aad)
	if err != nil {
		return "", nil, err
	}
	return enc, keys, nil
}

func (s *Service) decryptSecrets(ctx context.Context, orgID, sourceID string) (map[string]string, error) {
	var secretsEnc *string
	err := s.pool.QueryRow(ctx,
		`SELECT secrets_enc FROM connector_sources WHERE id = $1::uuid AND org_id = $2::uuid`,
		sourceID, orgID,
	).Scan(&secretsEnc)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, err
	}
	if secretsEnc == nil || strings.TrimSpace(*secretsEnc) == "" {
		return map[string]string{}, nil
	}
	if s.vault == nil {
		return nil, ErrVaultRequired
	}
	aad := platformcrypto.TenantRowAAD(orgID, "connector_sources", sourceID, "secrets_enc")
	plain, err := s.vault.DecryptSecret(*secretsEnc, aad)
	if err != nil {
		return nil, fmt.Errorf("decrypt connector secrets: %w", err)
	}
	var out map[string]string
	if err := json.Unmarshal(plain, &out); err != nil {
		return nil, fmt.Errorf("unmarshal connector secrets: %w", err)
	}
	if out == nil {
		out = map[string]string{}
	}
	return out, nil
}

func (s *Service) validateSourceNetworkPolicy(
	driver extsdk.ConnectorDriverKind,
	sourceTable string,
	cfg map[string]any,
	secrets map[string]string,
	egressDomains []string,
) error {
	switch driver {
	case extsdk.ConnectorDriverRestAPI:
		endpoint := configString(cfg, "endpoint")
		if endpoint == "" {
			endpoint = configString(cfg, "base_url")
		}
		if endpoint == "" {
			return fmt.Errorf("%w: rest_api driver requires config.endpoint", ErrInvalidInput)
		}
		if _, err := ValidateEndpointURL(endpoint, s.netsecPolicy, egressDomains); err != nil {
			return err
		}
		if wbURL := configString(cfg, "writeback_url"); wbURL != "" {
			if _, err := ValidateEndpointURL(wbURL, s.netsecPolicy, egressDomains); err != nil {
				return err
			}
		}
	case extsdk.ConnectorDriverPostgres:
		if dsn := strings.TrimSpace(secrets["dsn"]); dsn != "" {
			cc, err := pgx.ParseConfig(dsn)
			if err != nil {
				return fmt.Errorf("%w: invalid postgres dsn", ErrInvalidInput)
			}
			if err := validatePostgresConnConfig(cc, s.netsecPolicy, egressDomains); err != nil {
				return err
			}
		} else {
			host := configString(cfg, "host")
			if host == "" {
				host = strings.TrimSpace(secrets["host"])
			}
			if host != "" {
				if err := validatePostgresHostPort(host, configInt(cfg, "port", 5432), s.netsecPolicy, egressDomains); err != nil {
					return err
				}
			}
		}
	case extsdk.ConnectorDriverS3:
		if _, _, _, _, err := validateS3SourceConfig(cfg, sourceTable, s.netsecPolicy, egressDomains); err != nil {
			return err
		}
	case extsdk.ConnectorDriverWebDAV:
		endpoint := configString(cfg, "endpoint")
		if endpoint == "" {
			endpoint = configString(cfg, "base_url")
		}
		if endpoint == "" {
			return fmt.Errorf("%w: webdav driver requires config.endpoint", ErrInvalidInput)
		}
		if _, err := ValidateEndpointURL(endpoint, s.netsecPolicy, egressDomains); err != nil {
			return err
		}
		basePath := configString(cfg, "base_path")
		if basePath == "" {
			basePath = configString(cfg, "prefix")
		}
		if basePath == "" {
			basePath = configString(cfg, "root_path")
		}
		if _, err := normalizeWebDAVBasePath(basePath); err != nil {
			return err
		}
	}
	return nil
}

func validateConfigNoPlaintextSecrets(cfg map[string]any) error {
	return scanConfigForPlaintextSecrets(cfg, 0)
}

func scanConfigForPlaintextSecrets(val any, depth int) error {
	if depth > 16 || val == nil {
		return nil
	}
	switch v := val.(type) {
	case map[string]any:
		for k, child := range v {
			if forbiddenPlaintextConfigKeys[strings.ToLower(strings.TrimSpace(k))] {
				return fmt.Errorf("%w: credential key %q must be passed via 'secrets' (Vault-encrypted), not plaintext 'config'", ErrInvalidInput, k)
			}
			if err := scanConfigForPlaintextSecrets(child, depth+1); err != nil {
				return err
			}
		}
	case []any:
		for _, child := range v {
			if err := scanConfigForPlaintextSecrets(child, depth+1); err != nil {
				return err
			}
		}
	}
	return nil
}

func cleanUUIDSlice(in []string) []string {
	if len(in) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, raw := range in {
		id := strings.TrimSpace(raw)
		if id == "" {
			continue
		}
		if _, err := uuid.Parse(id); err != nil {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		out = append(out, id)
	}
	return out
}

func normalizeStringSlice(in []string) []string {
	if len(in) == 0 {
		return []string{}
	}
	seen := make(map[string]struct{}, len(in))
	out := make([]string, 0, len(in))
	for _, raw := range in {
		v := strings.TrimSpace(raw)
		if v == "" {
			continue
		}
		if _, dup := seen[v]; dup {
			continue
		}
		seen[v] = struct{}{}
		out = append(out, v)
	}
	return out
}

func scanConnectorSource(row pgx.Row) (*ConnectorSource, error) {
	var (
		src          ConnectorSource
		driverStr    string
		syncStr      string
		wbOpsRaw     []byte
		autoOpsRaw   []byte
		egressRaw    []byte
		cfgRaw       []byte
		keysRaw      []byte
		cursorRaw    []byte
		syncPausedAt *time.Time
		lastSyncAt   *time.Time
	)
	err := row.Scan(
		&src.ID, &src.OrgID, &src.SpaceID, &src.Slug, &src.Name, &driverStr, &src.PluginSlug,
		&src.SourceTable, &syncStr, &src.CursorColumn, &src.SyncIntervalSec, &src.SupportsWriteback,
		&wbOpsRaw, &autoOpsRaw, &egressRaw, &cfgRaw,
		&src.HasSecrets, &keysRaw, &src.HasWebhookToken, &cursorRaw,
		&src.Status, &src.SyncPaused, &src.SyncPausedReason, &syncPausedAt,
		&lastSyncAt, &src.LastError, &src.CreatedBy, &src.CreatedAt, &src.UpdatedAt,
	)
	if err != nil {
		return nil, err
	}
	src.Driver = extsdk.ConnectorDriverKind(driverStr)
	src.SyncMode = extsdk.SyncMode(syncStr)
	src.SyncPausedAt = syncPausedAt
	src.LastSyncedAt = lastSyncAt

	_ = json.Unmarshal(wbOpsRaw, &src.WritebackOperations)
	if src.WritebackOperations == nil {
		src.WritebackOperations = []string{}
	}
	_ = json.Unmarshal(autoOpsRaw, &src.AutoApproveOperations)
	if src.AutoApproveOperations == nil {
		src.AutoApproveOperations = []string{}
	}
	_ = json.Unmarshal(egressRaw, &src.EgressDomains)
	if src.EgressDomains == nil {
		src.EgressDomains = []string{}
	}
	_ = json.Unmarshal(cfgRaw, &src.Config)
	if src.Config == nil {
		src.Config = map[string]any{}
	}
	_ = json.Unmarshal(keysRaw, &src.SecretKeys)
	if src.SecretKeys == nil {
		src.SecretKeys = []string{}
	}
	if len(cursorRaw) > 0 && string(cursorRaw) != "{}" && string(cursorRaw) != "null" {
		var cur extsdk.SyncCursor
		if json.Unmarshal(cursorRaw, &cur) == nil && (cur.Value != "" || cur.OpaqueToken != "" || cur.Column != "") {
			src.CursorState = &cur
		}
	}
	return &src, nil
}

func (s *Service) emitCloudEvent(ctx context.Context, evtType, orgID, spaceID, subjectURI string, payload any) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return
	}
	evt, err := extsdk.NewDomainEvent(uuid.NewString(), evtType, eventSourceConnectors, orgID, spaceID, subjectURI, raw)
	if err != nil {
		return
	}
	s.mu.RLock()
	cordisPub := s.publishCordis
	s.mu.RUnlock()
	if cordisPub != nil {
		_ = cordisPub(ctx, evt)
	}
	if s.eventBus != nil {
		_ = s.eventBus.Publish(ctx, drivers.Event{
			SpecVersion: drivers.CloudEventsSpecVersion,
			ID:          evt.ID,
			Type:        evt.Type,
			Source:      evt.Source,
			OrgID:       orgID,
			SpaceID:     spaceID,
			SubjectURI:  subjectURI,
			Time:        evt.OccurredAt,
			Data:        raw,
		})
	}
}

func isPGUniqueViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505"
}

// bindSafeProjectionExtraWhereSQL validates a parameterized SQL predicate (such as Ontology OSP/Filter
// pushdown) against SQL injection outside single-quoted literals and rebinds $1..$N starting at startArgPos.
func bindSafeProjectionExtraWhereSQL(rawSQL string, extraArgs []any, startArgPos int) (string, []any, error) {
	s := strings.TrimSpace(rawSQL)
	if len(s) > 4096 {
		return "", nil, fmt.Errorf("%w: extra_where_sql exceeds max length", ErrInvalidInput)
	}
	var (
		sb            strings.Builder
		boundArgs     []any
		inSingleQuote bool
		parenDepth    int
		segStart      int
		nextPos       = startArgPos
	)
	sb.Grow(len(s) + 16)

	checkChunk := func(chunk string) error {
		if strings.ContainsAny(chunk, ";\x00") ||
			strings.Contains(chunk, "--") ||
			strings.Contains(chunk, "/*") ||
			strings.Contains(chunk, "*/") {
			return fmt.Errorf("%w: forbidden token in extra_where_sql", ErrInvalidInput)
		}
		if reForbiddenExtraWhereSQL.MatchString(chunk) {
			return fmt.Errorf("%w: forbidden SQL keyword in extra_where_sql", ErrInvalidInput)
		}
		return nil
	}

	for i := 0; i < len(s); {
		ch := s[i]
		if inSingleQuote {
			if ch == '\'' {
				if i+1 < len(s) && s[i+1] == '\'' {
					i += 2
					continue
				}
				inSingleQuote = false
				sb.WriteString(s[segStart : i+1])
				i++
				segStart = i
				continue
			}
			i++
			continue
		}
		switch ch {
		case '\'':
			if err := checkChunk(s[segStart:i]); err != nil {
				return "", nil, err
			}
			sb.WriteString(s[segStart:i])
			segStart = i
			inSingleQuote = true
			i++
		case '(':
			parenDepth++
			i++
		case ')':
			parenDepth--
			if parenDepth < 0 {
				return "", nil, fmt.Errorf("%w: unbalanced parentheses in extra_where_sql", ErrInvalidInput)
			}
			i++
		case '$':
			j := i + 1
			for j < len(s) && s[j] >= '0' && s[j] <= '9' {
				j++
			}
			if j == i+1 {
				return "", nil, fmt.Errorf("%w: invalid placeholder in extra_where_sql", ErrInvalidInput)
			}
			idx, err := strconv.Atoi(s[i+1 : j])
			if err != nil || idx < 1 || idx > len(extraArgs) {
				return "", nil, fmt.Errorf("%w: placeholder $%s out of range (args=%d)", ErrInvalidInput, s[i+1:j], len(extraArgs))
			}
			if err := checkChunk(s[segStart:i]); err != nil {
				return "", nil, err
			}
			sb.WriteString(s[segStart:i])
			sb.WriteByte('$')
			sb.WriteString(strconv.Itoa(nextPos))
			nextPos++
			boundArgs = append(boundArgs, extraArgs[idx-1])
			i = j
			segStart = i
		default:
			i++
		}
	}
	if inSingleQuote {
		return "", nil, fmt.Errorf("%w: unterminated string literal in extra_where_sql", ErrInvalidInput)
	}
	if parenDepth != 0 {
		return "", nil, fmt.Errorf("%w: unbalanced parentheses in extra_where_sql", ErrInvalidInput)
	}
	if segStart < len(s) {
		if err := checkChunk(s[segStart:]); err != nil {
			return "", nil, err
		}
		sb.WriteString(s[segStart:])
	}
	return sb.String(), boundArgs, nil
}
