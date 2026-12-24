package kbconnectors

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	platformcrypto "github.com/fdbase/fdbase/server/internal/platform/crypto"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	defaultSyncPageLimit   = 100
	maxSyncPagesPerRun     = 50
	maxAttachmentBodyBytes = 32 << 20 // 32 MiB per streamed attachment
	defaultHTTPTimeout     = 30 * time.Second
)

var (
	ErrInvalidInput     = errors.New("kbconnectors: invalid input")
	ErrNotFound         = errors.New("kbconnectors: not found")
	ErrConflict         = errors.New("kbconnectors: binding already exists")
	ErrDatabaseRequired = errors.New("kbconnectors: database pool is required")
	ErrVaultRequired    = errors.New("kbconnectors: vault is required for secret encryption")
	ErrConnectorOffline = errors.New("kbconnectors: connector sidecar is not connected")
	ErrNotConnectorPeer = errors.New("kbconnectors: peer does not provide cap.kb.connector/v1")
	ErrEgressBlocked    = errors.New("kbconnectors: outbound host blocked by egressDomains allowlist")
	ErrSSRFBlocked      = errors.New("kbconnectors: outbound request blocked by SSRF policy")
	ErrReauthRequired   = errors.New("kbconnectors: connector credentials require re-authorization")
	ErrAccessDenied     = errors.New("kbconnectors: document access denied by external ACL")
	ErrLocalOnlyBlocked = errors.New("kbconnectors: external cloud connector forbidden in local_only space")
)

// Binding represents a configured external KB connector mounted on a Space.
// Plaintext secrets are NEVER serialized on Binding; only HasCredentials and SecretKeys are exposed.
type Binding struct {
	ID             string         `json:"id"`
	OrgID          string         `json:"org_id"`
	SpaceID        string         `json:"space_id"`
	SpaceSlug      string         `json:"space_slug,omitempty"`
	PluginSlug     string         `json:"plugin_slug"`
	Name           string         `json:"name"`
	RootRef        string         `json:"root_ref"`
	SyncMode       string         `json:"sync_mode"`
	ScheduleCron   string         `json:"schedule_cron"`
	SyncCursor     string         `json:"sync_cursor"`
	ACLMirrorMode  string         `json:"acl_mirror_mode"`
	EgressDomains  []string       `json:"egress_domains"`
	Config         map[string]any `json:"config"`
	HasCredentials bool           `json:"has_credentials"`
	SecretKeys     []string       `json:"secret_keys,omitempty"`
	Status         string         `json:"status"`
	LastSyncedAt   *time.Time     `json:"last_synced_at,omitempty"`
	LastError      string         `json:"last_error,omitempty"`
	CreatedBy      string         `json:"created_by,omitempty"`
	CreatedAt      time.Time      `json:"created_at"`
	UpdatedAt      time.Time      `json:"updated_at"`

	// Internal encrypted blob; intentionally hidden from JSON serialization.
	credentialsEnc string
}

// MirroredDocument represents a single external knowledge document cataloged in kb_connector_documents.
type MirroredDocument struct {
	ID                string         `json:"id"`
	OrgID             string         `json:"org_id"`
	BindingID         string         `json:"binding_id"`
	SpaceID           string         `json:"space_id"`
	ExternalID        string         `json:"external_id"`
	ExternalRev       string         `json:"external_rev"`
	Title             string         `json:"title"`
	RelPath           string         `json:"rel_path"`
	ExternalURL       string         `json:"external_url"`
	BlobKey           string         `json:"blob_key"`
	MimeType          string         `json:"mime_type"`
	AllowedPrincipals []string       `json:"allowed_principals"`
	Metadata          map[string]any `json:"metadata"`
	DeletedAt         *time.Time     `json:"deleted_at,omitempty"`
	SyncedAt          time.Time      `json:"synced_at"`
}

// SyncStats tracks per-run connector synchronization counts.
type SyncStats struct {
	Upserted          int   `json:"upserted"`
	Deleted           int   `json:"deleted"`
	AttachmentsStored int   `json:"attachments_stored"`
	PagesFetched      int   `json:"pages_fetched"`
	TotalBytes        int64 `json:"total_bytes"`
}

// SyncRun represents a single audit record in kb_connector_sync_runs.
type SyncRun struct {
	ID         string     `json:"id"`
	OrgID      string     `json:"org_id"`
	BindingID  string     `json:"binding_id"`
	Trigger    string     `json:"trigger"`
	Status     string     `json:"status"`
	Stats      SyncStats  `json:"stats"`
	Error      string     `json:"error,omitempty"`
	StartedAt  time.Time  `json:"started_at"`
	FinishedAt *time.Time `json:"finished_at,omitempty"`
}

// AvailableConnector describes a live ext/wire v2 sidecar providing cap.kb.connector/v1.
type AvailableConnector struct {
	PluginSlug    string            `json:"plugin_slug"`
	Version       string            `json:"version,omitempty"`
	Name          map[string]string `json:"name,omitempty"`
	Description   map[string]string `json:"description,omitempty"`
	EgressDomains []string          `json:"egress_domains,omitempty"`
	ConfigSchema  map[string]any    `json:"config_schema,omitempty"`
	Connected     bool              `json:"connected"`
}

// CreateBindingInput creates a new KB connector binding on a space.
type CreateBindingInput struct {
	OrgID         string
	SpaceID       string
	SpaceSlug     string
	PluginSlug    string
	Name          string
	RootRef       string
	SyncMode      string
	ScheduleCron  string
	ACLMirrorMode string
	EgressDomains []string
	Config        map[string]any
	Secrets       map[string]string
	CreatedBy     string
}

// UpdateBindingInput patches an existing KB connector binding.
type UpdateBindingInput struct {
	ID            string
	Name          *string
	RootRef       *string
	SyncMode      *string
	ScheduleCron  *string
	ACLMirrorMode *string
	EgressDomains []string
	HasEgress     bool
	Config        map[string]any
	Secrets       map[string]string
	Status        *string
}

// ServiceConfig configures the KB connector coordinator Service.
type ServiceConfig struct {
	Pool            *pgxpool.Pool
	DirectPool      *pgxpool.Pool
	Vault           *platformcrypto.Vault
	BlobStore       drivers.BlobStore
	WireHub         *extwire.Hub
	Container       *extruntime.Container
	EventBus        drivers.EventBus
	AllowPrivateLAN bool
	BlockedPorts    []int
	NetsecPolicy    *netsec.Policy
}

// Service coordinates cap.kb.connector/v1 sidecar connectors, Vault credentials,
// SSRF/egress-protected attachment streaming, BlobStore mirroring, and ACL projection.
type Service struct {
	pool      *pgxpool.Pool
	vault     *platformcrypto.Vault
	blobStore drivers.BlobStore
	wireHub   *extwire.Hub
	container *extruntime.Container
	eventBus  drivers.EventBus
	netPolicy netsec.Policy
}

// NewService constructs a kbconnectors coordinator Service.
func NewService(cfg ServiceConfig) *Service {
	pol := netsec.Policy{
		AllowPrivateLAN: cfg.AllowPrivateLAN,
		DisableProxy:    true,
		BlockedPorts:    append([]int(nil), cfg.BlockedPorts...),
	}
	if cfg.NetsecPolicy != nil {
		pol = *cfg.NetsecPolicy
	}
	return &Service{
		pool:      cfg.Pool,
		vault:     cfg.Vault,
		blobStore: cfg.BlobStore,
		wireHub:   cfg.WireHub,
		container: cfg.Container,
		eventBus:  cfg.EventBus,
		netPolicy: pol,
	}
}

// HasSpaceBindings implements storage.SpaceInUseGuard.
func (s *Service) HasSpaceBindings(ctx context.Context, spaceID string) (bool, error) {
	if s == nil || s.pool == nil {
		return false, nil
	}
	var exists bool
	err := s.pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM kb_connector_bindings WHERE space_id = $1::uuid)`, spaceID).Scan(&exists)
	return exists, err
}

// ListAvailableConnectors returns all currently connected ext/wire v2 peers advertising cap.kb.connector/v1.
func (s *Service) ListAvailableConnectors() []AvailableConnector {
	if s == nil || s.wireHub == nil {
		return []AvailableConnector{}
	}
	slugs := s.wireHub.ConnectedSlugs()
	out := make([]AvailableConnector, 0, len(slugs))
	for _, slug := range slugs {
		reg, ok := s.wireHub.PeerRegistration(slug)
		if !ok || !isKBConnectorRegistration(reg) {
			continue
		}
		item := AvailableConnector{
			PluginSlug: slug,
			Version:    reg.Version,
			Connected:  true,
		}
		if reg.Manifest != nil {
			item.Name = reg.Manifest.Name
			item.Description = reg.Manifest.Description
			item.EgressDomains = append([]string(nil), reg.Manifest.Permissions.EgressDomains...)
			item.ConfigSchema = reg.Manifest.ConfigSchema
		}
		out = append(out, item)
	}
	return out
}

func isKBConnectorRegistration(reg extwire.RegisterParams) bool {
	if reg.Manifest != nil && reg.Manifest.HasCapability(extsdk.CapKBConnectorV1) {
		return true
	}
	for _, c := range reg.Capabilities {
		norm := strings.ToLower(strings.TrimSpace(c))
		if norm == extsdk.CapabilityKBConnector || norm == extsdk.CapKBConnectorV1 {
			return true
		}
	}
	return false
}

// CreateBinding persists a new connector binding with Vault-encrypted secrets (x-secret).
func (s *Service) CreateBinding(ctx context.Context, in CreateBindingInput) (Binding, error) {
	if s == nil || s.pool == nil {
		return Binding{}, ErrDatabaseRequired
	}
	orgID := strings.TrimSpace(in.OrgID)
	spaceID := strings.TrimSpace(in.SpaceID)
	pluginSlug := strings.TrimSpace(in.PluginSlug)
	name := strings.TrimSpace(in.Name)
	rootRef := strings.TrimSpace(in.RootRef)
	if orgID == "" || spaceID == "" || pluginSlug == "" || name == "" || rootRef == "" {
		return Binding{}, fmt.Errorf("%w: org_id, space_id, plugin_slug, name, and root_ref are required", ErrInvalidInput)
	}
	if err := s.ensureSpaceAllowsExternalConnector(ctx, orgID, spaceID); err != nil {
		return Binding{}, err
	}

	syncMode := normalizeSyncMode(in.SyncMode)
	if syncMode == "" {
		return Binding{}, fmt.Errorf("%w: invalid sync_mode %q", ErrInvalidInput, in.SyncMode)
	}
	aclMode := normalizeACLMirrorMode(in.ACLMirrorMode)
	if aclMode == "" {
		return Binding{}, fmt.Errorf("%w: invalid acl_mirror_mode %q", ErrInvalidInput, in.ACLMirrorMode)
	}

	egress, err := sanitizeEgressDomains(in.EgressDomains)
	if err != nil {
		return Binding{}, err
	}
	// If the peer is currently connected and caller omitted egressDomains, inherit from manifest.
	if len(egress) == 0 && s.wireHub != nil {
		if reg, ok := s.wireHub.PeerRegistration(pluginSlug); ok && reg.Manifest != nil {
			egress, err = sanitizeEgressDomains(reg.Manifest.Permissions.EgressDomains)
			if err != nil {
				return Binding{}, err
			}
		}
	}

	bindingID := uuid.NewString()
	var credEnc *string
	var secretKeys []string
	if len(in.Secrets) > 0 {
		enc, keys, err := s.encryptSecrets(orgID, bindingID, in.Secrets)
		if err != nil {
			return Binding{}, err
		}
		credEnc = &enc
		secretKeys = keys
	}

	cfg := in.Config
	if cfg == nil {
		cfg = map[string]any{}
	}
	if err := s.validateConfigNoPlaintextSecrets(pluginSlug, cfg); err != nil {
		return Binding{}, err
	}
	if len(secretKeys) > 0 {
		cfg = cloneMap(cfg)
		cfg["_secret_keys"] = secretKeys
	}
	cfgJSON, err := json.Marshal(cfg)
	if err != nil {
		return Binding{}, fmt.Errorf("%w: invalid config: %v", ErrInvalidInput, err)
	}

	var createdBy any
	if cb := strings.TrimSpace(in.CreatedBy); cb != "" {
		createdBy = cb
	}

	var b Binding
	var rawCfg []byte
	var rawCredEnc *string
	var rawLastErr *string
	var rawCreatedBy *string
	err = s.pool.QueryRow(ctx, `
		INSERT INTO kb_connector_bindings (
			id, org_id, space_id, plugin_slug, name, root_ref,
			sync_mode, schedule_cron, sync_cursor, acl_mirror_mode,
			credentials_enc, egress_domains, config, status, created_by
		) VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4, $5, $6,
			$7, $8, '', $9,
			$10, $11, $12::jsonb, 'pending', $13::uuid
		)
		RETURNING id::text, org_id::text, space_id::text, plugin_slug, name, root_ref,
		          sync_mode, schedule_cron, sync_cursor, acl_mirror_mode,
		          credentials_enc, egress_domains, config, status, last_synced_at, last_error,
		          created_by::text, created_at, updated_at
	`, bindingID, orgID, spaceID, pluginSlug, name, rootRef,
		syncMode, strings.TrimSpace(in.ScheduleCron), aclMode,
		credEnc, egress, cfgJSON, createdBy,
	).Scan(
		&b.ID, &b.OrgID, &b.SpaceID, &b.PluginSlug, &b.Name, &b.RootRef,
		&b.SyncMode, &b.ScheduleCron, &b.SyncCursor, &b.ACLMirrorMode,
		&rawCredEnc, &b.EgressDomains, &rawCfg, &b.Status, &b.LastSyncedAt, &rawLastErr,
		&rawCreatedBy, &b.CreatedAt, &b.UpdatedAt,
	)
	if err != nil {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "23505" {
			return Binding{}, ErrConflict
		}
		return Binding{}, fmt.Errorf("create kb connector binding: %w", err)
	}
	b.SpaceSlug = in.SpaceSlug
	hydrateBinding(&b, rawCredEnc, rawCfg, rawLastErr, rawCreatedBy)
	return b, nil
}

// ListBindings returns all KB connector bindings for spaceID.
func (s *Service) ListBindings(ctx context.Context, spaceID string) ([]Binding, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	rows, err := s.pool.Query(ctx, `
		SELECT b.id::text, b.org_id::text, b.space_id::text, sp.slug, b.plugin_slug, b.name, b.root_ref,
		       b.sync_mode, b.schedule_cron, b.sync_cursor, b.acl_mirror_mode,
		       b.credentials_enc, b.egress_domains, b.config, b.status, b.last_synced_at, b.last_error,
		       b.created_by::text, b.created_at, b.updated_at
		FROM kb_connector_bindings b
		JOIN spaces sp ON sp.id = b.space_id
		WHERE b.space_id = $1::uuid
		ORDER BY b.created_at DESC
	`, spaceID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]Binding, 0)
	for rows.Next() {
		var b Binding
		var rawCredEnc, rawLastErr, rawCreatedBy *string
		var rawCfg []byte
		if err := rows.Scan(
			&b.ID, &b.OrgID, &b.SpaceID, &b.SpaceSlug, &b.PluginSlug, &b.Name, &b.RootRef,
			&b.SyncMode, &b.ScheduleCron, &b.SyncCursor, &b.ACLMirrorMode,
			&rawCredEnc, &b.EgressDomains, &rawCfg, &b.Status, &b.LastSyncedAt, &rawLastErr,
			&rawCreatedBy, &b.CreatedAt, &b.UpdatedAt,
		); err != nil {
			return nil, err
		}
		hydrateBinding(&b, rawCredEnc, rawCfg, rawLastErr, rawCreatedBy)
		out = append(out, b)
	}
	return out, rows.Err()
}

// GetBinding retrieves a single KB connector binding by ID.
func (s *Service) GetBinding(ctx context.Context, id string) (Binding, error) {
	if s == nil || s.pool == nil {
		return Binding{}, ErrDatabaseRequired
	}
	var b Binding
	var rawCredEnc, rawLastErr, rawCreatedBy *string
	var rawCfg []byte
	err := s.pool.QueryRow(ctx, `
		SELECT b.id::text, b.org_id::text, b.space_id::text, sp.slug, b.plugin_slug, b.name, b.root_ref,
		       b.sync_mode, b.schedule_cron, b.sync_cursor, b.acl_mirror_mode,
		       b.credentials_enc, b.egress_domains, b.config, b.status, b.last_synced_at, b.last_error,
		       b.created_by::text, b.created_at, b.updated_at
		FROM kb_connector_bindings b
		JOIN spaces sp ON sp.id = b.space_id
		WHERE b.id = $1::uuid
	`, id).Scan(
		&b.ID, &b.OrgID, &b.SpaceID, &b.SpaceSlug, &b.PluginSlug, &b.Name, &b.RootRef,
		&b.SyncMode, &b.ScheduleCron, &b.SyncCursor, &b.ACLMirrorMode,
		&rawCredEnc, &b.EgressDomains, &rawCfg, &b.Status, &b.LastSyncedAt, &rawLastErr,
		&rawCreatedBy, &b.CreatedAt, &b.UpdatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return Binding{}, ErrNotFound
	}
	if err != nil {
		return Binding{}, err
	}
	hydrateBinding(&b, rawCredEnc, rawCfg, rawLastErr, rawCreatedBy)
	return b, nil
}

// UpdateBinding updates mutable fields and optionally rotates Vault-encrypted secrets.
func (s *Service) UpdateBinding(ctx context.Context, in UpdateBindingInput) (Binding, error) {
	existing, err := s.GetBinding(ctx, in.ID)
	if err != nil {
		return Binding{}, err
	}

	name := existing.Name
	if in.Name != nil {
		if strings.TrimSpace(*in.Name) == "" {
			return Binding{}, fmt.Errorf("%w: name cannot be empty", ErrInvalidInput)
		}
		name = strings.TrimSpace(*in.Name)
	}
	rootRef := existing.RootRef
	if in.RootRef != nil {
		if strings.TrimSpace(*in.RootRef) == "" {
			return Binding{}, fmt.Errorf("%w: root_ref cannot be empty", ErrInvalidInput)
		}
		rootRef = strings.TrimSpace(*in.RootRef)
	}
	syncMode := existing.SyncMode
	if in.SyncMode != nil {
		syncMode = normalizeSyncMode(*in.SyncMode)
		if syncMode == "" {
			return Binding{}, fmt.Errorf("%w: invalid sync_mode %q", ErrInvalidInput, *in.SyncMode)
		}
	}
	scheduleCron := existing.ScheduleCron
	if in.ScheduleCron != nil {
		scheduleCron = strings.TrimSpace(*in.ScheduleCron)
	}
	aclMode := existing.ACLMirrorMode
	if in.ACLMirrorMode != nil {
		aclMode = normalizeACLMirrorMode(*in.ACLMirrorMode)
		if aclMode == "" {
			return Binding{}, fmt.Errorf("%w: invalid acl_mirror_mode %q", ErrInvalidInput, *in.ACLMirrorMode)
		}
	}
	status := existing.Status
	if in.Status != nil {
		st := strings.TrimSpace(*in.Status)
		switch st {
		case extsdk.ConnectorStatusPending, extsdk.ConnectorStatusReady, extsdk.ConnectorStatusPaused, extsdk.ConnectorStatusReauthRequired:
			status = st
		default:
			return Binding{}, fmt.Errorf("%w: invalid status %q", ErrInvalidInput, st)
		}
	}
	egress := existing.EgressDomains
	if in.HasEgress {
		egress, err = sanitizeEgressDomains(in.EgressDomains)
		if err != nil {
			return Binding{}, err
		}
	}

	cfg := cloneMap(existing.Config)
	if in.Config != nil {
		if err := s.validateConfigNoPlaintextSecrets(existing.PluginSlug, in.Config); err != nil {
			return Binding{}, err
		}
		cfg = cloneMap(in.Config)
	}

	var credEnc any
	if existing.credentialsEnc != "" {
		credEnc = existing.credentialsEnc
	}
	secretKeys := existing.SecretKeys
	if len(in.Secrets) > 0 {
		enc, keys, encErr := s.encryptSecrets(existing.OrgID, existing.ID, in.Secrets)
		if encErr != nil {
			return Binding{}, encErr
		}
		credEnc = enc
		secretKeys = keys
		if status == extsdk.ConnectorStatusReauthRequired {
			status = extsdk.ConnectorStatusPending
		}
	}
	if len(secretKeys) > 0 {
		cfg["_secret_keys"] = secretKeys
	}
	cfgJSON, err := json.Marshal(cfg)
	if err != nil {
		return Binding{}, fmt.Errorf("%w: invalid config: %v", ErrInvalidInput, err)
	}

	var updated Binding
	var rawCredEnc, rawLastErr, rawCreatedBy *string
	var rawCfg []byte
	err = s.pool.QueryRow(ctx, `
		UPDATE kb_connector_bindings
		SET name = $2,
		    root_ref = $3,
		    sync_mode = $4,
		    schedule_cron = $5,
		    acl_mirror_mode = $6,
		    egress_domains = $7,
		    config = $8::jsonb,
		    credentials_enc = $9,
		    status = $10,
		    updated_at = now()
		WHERE id = $1::uuid
		RETURNING id::text, org_id::text, space_id::text, plugin_slug, name, root_ref,
		          sync_mode, schedule_cron, sync_cursor, acl_mirror_mode,
		          credentials_enc, egress_domains, config, status, last_synced_at, last_error,
		          created_by::text, created_at, updated_at
	`, existing.ID, name, rootRef, syncMode, scheduleCron, aclMode, egress, cfgJSON, credEnc, status).Scan(
		&updated.ID, &updated.OrgID, &updated.SpaceID, &updated.PluginSlug, &updated.Name, &updated.RootRef,
		&updated.SyncMode, &updated.ScheduleCron, &updated.SyncCursor, &updated.ACLMirrorMode,
		&rawCredEnc, &updated.EgressDomains, &rawCfg, &updated.Status, &updated.LastSyncedAt, &rawLastErr,
		&rawCreatedBy, &updated.CreatedAt, &updated.UpdatedAt,
	)
	if err != nil {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "23505" {
			return Binding{}, ErrConflict
		}
		return Binding{}, err
	}
	updated.SpaceSlug = existing.SpaceSlug
	hydrateBinding(&updated, rawCredEnc, rawCfg, rawLastErr, rawCreatedBy)
	return updated, nil
}

// DeleteBinding removes a connector binding and its mirrored catalog rows.
func (s *Service) DeleteBinding(ctx context.Context, id string) error {
	if s == nil || s.pool == nil {
		return ErrDatabaseRequired
	}
	tag, err := s.pool.Exec(ctx, `DELETE FROM kb_connector_bindings WHERE id = $1::uuid`, id)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// ListSyncRuns returns recent sync run history for bindingID.
func (s *Service) ListSyncRuns(ctx context.Context, bindingID string, limit int) ([]SyncRun, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if limit <= 0 || limit > 100 {
		limit = 20
	}
	rows, err := s.pool.Query(ctx, `
		SELECT id::text, org_id::text, binding_id::text, trigger, status, stats, COALESCE(error, ''), started_at, finished_at
		FROM kb_connector_sync_runs
		WHERE binding_id = $1::uuid
		ORDER BY started_at DESC
		LIMIT $2
	`, bindingID, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]SyncRun, 0)
	for rows.Next() {
		var r SyncRun
		var statsRaw []byte
		if err := rows.Scan(&r.ID, &r.OrgID, &r.BindingID, &r.Trigger, &r.Status, &statsRaw, &r.Error, &r.StartedAt, &r.FinishedAt); err != nil {
			return nil, err
		}
		if len(statsRaw) > 0 {
			_ = json.Unmarshal(statsRaw, &r.Stats)
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// ProbeBinding invokes `connector.health_probe` over ext/wire v2 and automatically marks
// the binding `reauth_required` when upstream credentials have expired or been revoked.
func (s *Service) ProbeBinding(ctx context.Context, bindingID string) (*extsdk.ConnectorHealthProbeOutput, error) {
	b, err := s.GetBinding(ctx, bindingID)
	if err != nil {
		return nil, err
	}
	if err := s.ensureSpaceAllowsExternalConnector(ctx, b.OrgID, b.SpaceID); err != nil {
		return nil, err
	}
	if _, err := s.requireConnectedConnector(b.PluginSlug); err != nil {
		return nil, err
	}

	secrets, err := s.decryptSecrets(b)
	if err != nil {
		return nil, err
	}

	probeIn := extsdk.ConnectorHealthProbeInput{
		BindingID: b.ID,
		SpaceSlug: b.SpaceSlug,
		RootRef:   b.RootRef,
		Config:    b.Config,
		Secrets:   secrets,
	}
	out, err := s.invokeHealthProbe(ctx, b.PluginSlug, b.SpaceSlug, probeIn)
	if err != nil {
		cleanErr := scrubSecrets(err.Error(), secrets)
		_, _ = s.pool.Exec(ctx, `UPDATE kb_connector_bindings SET last_error = $2, updated_at = now() WHERE id = $1::uuid`, b.ID, cleanErr)
		return nil, errors.New(cleanErr)
	}
	if out != nil {
		out.Message = scrubSecrets(out.Message, secrets)
		out.Status = scrubSecrets(out.Status, secrets)
	}

	nextStatus := b.Status
	lastErr := ""
	if out.ReauthRequired || strings.EqualFold(out.Status, extsdk.ConnectorStatusReauthRequired) {
		nextStatus = extsdk.ConnectorStatusReauthRequired
		lastErr = out.Message
	} else if out.OK {
		if nextStatus == extsdk.ConnectorStatusPending || nextStatus == extsdk.ConnectorStatusReauthRequired || nextStatus == extsdk.ConnectorStatusError {
			nextStatus = extsdk.ConnectorStatusReady
		}
	} else {
		nextStatus = extsdk.ConnectorStatusError
		lastErr = out.Message
	}
	_, _ = s.pool.Exec(ctx, `
		UPDATE kb_connector_bindings
		SET status = $2, last_error = NULLIF($3, ''), updated_at = now()
		WHERE id = $1::uuid
	`, b.ID, nextStatus, lastErr)
	return out, nil
}

// SyncBinding executes an incremental synchronization run for bindingID over ext/wire v2:
//   - Checks connector registration (`cap.kb.connector/v1`)
//   - Decrypts Vault secrets in-memory (zero DB/log plaintext)
//   - Probes token health (auto-marks `reauth_required` on invalid token)
//   - Paginates `connector.sync_delta` advancing sync_cursor
//   - Calls `connector.resolve_acl` and computes allowed_principals TEXT[] intersection with space_grants
//   - Stores Markdown & SSRF-guarded AttachmentRef streams in BlobStore
//   - Emits L2 CloudEvents `resource.upserted` / `resource.deleted` (zero writes to space_files)
func (s *Service) SyncBinding(ctx context.Context, bindingID, trigger string) (SyncRun, error) {
	if s == nil || s.pool == nil {
		return SyncRun{}, ErrDatabaseRequired
	}
	b, err := s.GetBinding(ctx, bindingID)
	if err != nil {
		return SyncRun{}, err
	}
	if err := s.ensureSpaceAllowsExternalConnector(ctx, b.OrgID, b.SpaceID); err != nil {
		return SyncRun{}, err
	}
	reg, err := s.requireConnectedConnector(b.PluginSlug)
	if err != nil {
		return SyncRun{}, err
	}

	trigger = normalizeTrigger(trigger)
	secrets, err := s.decryptSecrets(b)
	if err != nil {
		return SyncRun{}, err
	}

	effectiveEgress := effectiveEgressAllowlist(b.EgressDomains, reg)

	runID := uuid.NewString()
	startedAt := time.Now().UTC()
	run := SyncRun{
		ID:        runID,
		OrgID:     b.OrgID,
		BindingID: b.ID,
		Trigger:   trigger,
		Status:    "running",
		StartedAt: startedAt,
	}
	if _, err := s.pool.Exec(ctx, `
		INSERT INTO kb_connector_sync_runs (id, org_id, binding_id, trigger, status, stats, started_at)
		VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'running', '{}'::jsonb, $5)
	`, runID, b.OrgID, b.ID, trigger, startedAt); err != nil {
		return SyncRun{}, fmt.Errorf("create sync run: %w", err)
	}
	_, _ = s.pool.Exec(ctx, `UPDATE kb_connector_bindings SET status = 'syncing', updated_at = now() WHERE id = $1::uuid`, b.ID)

	failRun := func(nextStatus string, runErr error) (SyncRun, error) {
		cleanMsg := scrubSecrets(runErr.Error(), secrets)
		fin := time.Now().UTC()
		run.Status = "failed"
		run.Error = cleanMsg
		run.FinishedAt = &fin
		statsJSON, _ := json.Marshal(run.Stats)
		_, _ = s.pool.Exec(ctx, `
			UPDATE kb_connector_sync_runs
			SET status = 'failed', stats = $2::jsonb, error = $3, finished_at = $4
			WHERE id = $1::uuid
		`, runID, statsJSON, cleanMsg, fin)
		_, _ = s.pool.Exec(ctx, `
			UPDATE kb_connector_bindings
			SET status = $2, last_error = $3, updated_at = now()
			WHERE id = $1::uuid
		`, b.ID, nextStatus, cleanMsg)
		return run, fmt.Errorf("%w", errors.New(cleanMsg))
	}

	// 1. Health probe before syncing so expired tokens cleanly mark reauth_required.
	probe, probeErr := s.invokeHealthProbe(ctx, b.PluginSlug, b.SpaceSlug, extsdk.ConnectorHealthProbeInput{
		BindingID: b.ID,
		SpaceSlug: b.SpaceSlug,
		RootRef:   b.RootRef,
		Config:    b.Config,
		Secrets:   secrets,
	})
	if probeErr != nil {
		return failRun(extsdk.ConnectorStatusError, fmt.Errorf("health probe failed: %w", probeErr))
	}
	if probe != nil && (probe.ReauthRequired || strings.EqualFold(probe.Status, extsdk.ConnectorStatusReauthRequired)) {
		msg := strings.TrimSpace(probe.Message)
		if msg == "" {
			msg = "connector credentials expired"
		}
		_, _ = failRun(extsdk.ConnectorStatusReauthRequired, fmt.Errorf("%w: %s", ErrReauthRequired, msg))
		return run, ErrReauthRequired
	}

	// 2. Federated Live mode validates connectivity without mirroring documents to BlobStore.
	if b.SyncMode == extsdk.ConnectorSyncModeFederatedLive {
		fin := time.Now().UTC()
		run.Status = "succeeded"
		run.FinishedAt = &fin
		statsJSON, _ := json.Marshal(run.Stats)
		_, _ = s.pool.Exec(ctx, `
			UPDATE kb_connector_sync_runs
			SET status = 'succeeded', stats = $2::jsonb, finished_at = $3
			WHERE id = $1::uuid
		`, runID, statsJSON, fin)
		_, _ = s.pool.Exec(ctx, `
			UPDATE kb_connector_bindings
			SET status = 'ready', last_synced_at = $2, last_error = NULL, updated_at = now()
			WHERE id = $1::uuid
		`, b.ID, fin)
		return run, nil
	}

	// 3. Mirror Index mode: load Space grants once for ACL intersection.
	spaceGrants, err := LoadSpaceGrantSnapshot(ctx, s.pool, b.SpaceID)
	if err != nil {
		return failRun(extsdk.ConnectorStatusError, err)
	}

	cursor := b.SyncCursor
	for page := 0; page < maxSyncPagesPerRun; page++ {
		deltaIn := extsdk.ConnectorSyncDeltaInput{
			BindingID: b.ID,
			SpaceSlug: b.SpaceSlug,
			RootRef:   b.RootRef,
			Cursor:    cursor,
			Limit:     defaultSyncPageLimit,
			Config:    b.Config,
			Secrets:   secrets,
		}
		deltaOut, err := s.invokeSyncDelta(ctx, b.PluginSlug, b.SpaceSlug, deltaIn)
		if err != nil {
			return failRun(extsdk.ConnectorStatusError, fmt.Errorf("connector.sync_delta failed: %w", err))
		}
		if err := deltaOut.Validate(); err != nil {
			return failRun(extsdk.ConnectorStatusError, fmt.Errorf("invalid sync_delta payload: %w", err))
		}
		run.Stats.PagesFetched++

		// Collect external ACL principals across page and batch-resolve via connector.resolve_acl.
		var extPrincipals []string
		seenP := make(map[string]struct{})
		for _, item := range deltaOut.Items {
			for _, p := range item.ACLPrincipals {
				trimmed := strings.TrimSpace(p)
				if trimmed == "" {
					continue
				}
				if _, dup := seenP[trimmed]; !dup {
					seenP[trimmed] = struct{}{}
					extPrincipals = append(extPrincipals, trimmed)
				}
			}
		}

		var aclMappings []extsdk.ExternalACLSubjectMapping
		if len(extPrincipals) > 0 && b.ACLMirrorMode != extsdk.ConnectorACLMirrorSpaceOnly {
			aclOut, aclErr := s.invokeResolveACL(ctx, b.PluginSlug, b.SpaceSlug, extsdk.ConnectorResolveACLInput{
				BindingID:          b.ID,
				SpaceSlug:          b.SpaceSlug,
				RootRef:            b.RootRef,
				ExternalPrincipals: extPrincipals,
				Config:             b.Config,
				Secrets:            secrets,
			})
			if aclErr != nil {
				return failRun(extsdk.ConnectorStatusError, fmt.Errorf("connector.resolve_acl failed: %w", aclErr))
			}
			if aclOut != nil {
				if err := aclOut.Validate(); err != nil {
					return failRun(extsdk.ConnectorStatusError, fmt.Errorf("invalid resolve_acl payload: %w", err))
				}
				aclMappings = aclOut.Mappings
			}
		}

		for _, item := range deltaOut.Items {
			if err := s.upsertMirroredDocument(ctx, b, spaceGrants, item, aclMappings, effectiveEgress, &run.Stats); err != nil {
				return failRun(extsdk.ConnectorStatusError, err)
			}
		}

		for _, delID := range deltaOut.DeletedExternalIDs {
			if err := s.tombstoneMirroredDocument(ctx, b, strings.TrimSpace(delID), &run.Stats); err != nil {
				return failRun(extsdk.ConnectorStatusError, err)
			}
		}

		nextCursor := strings.TrimSpace(deltaOut.NextCursor)
		if nextCursor != "" {
			cursor = nextCursor
			_, _ = s.pool.Exec(ctx, `
				UPDATE kb_connector_bindings
				SET sync_cursor = $2, updated_at = now()
				WHERE id = $1::uuid
			`, b.ID, cursor)
		}

		if !deltaOut.HasMore {
			break
		}
		if nextCursor == "" {
			break
		}
	}

	fin := time.Now().UTC()
	run.Status = "succeeded"
	run.FinishedAt = &fin
	statsJSON, _ := json.Marshal(run.Stats)
	_, _ = s.pool.Exec(ctx, `
		UPDATE kb_connector_sync_runs
		SET status = 'succeeded', stats = $2::jsonb, finished_at = $3
		WHERE id = $1::uuid
	`, runID, statsJSON, fin)
	_, _ = s.pool.Exec(ctx, `
		UPDATE kb_connector_bindings
		SET status = 'ready', sync_cursor = $2, last_synced_at = $3, last_error = NULL, updated_at = now()
		WHERE id = $1::uuid
	`, b.ID, cursor, fin)

	return run, nil
}

func (s *Service) upsertMirroredDocument(
	ctx context.Context,
	b Binding,
	spaceGrants SpaceGrantSnapshot,
	item extsdk.ExternalDocDelta,
	aclMappings []extsdk.ExternalACLSubjectMapping,
	egressAllowlist []string,
	stats *SyncStats,
) error {
	extACL, err := ResolveExternalACLPrincipals(ctx, s.pool, b.OrgID, item.ACLPrincipals, aclMappings)
	if err != nil {
		return err
	}
	allowedPrincipals := ComputeAllowedPrincipals(b.ACLMirrorMode, spaceGrants, extACL)

	mimeType := strings.TrimSpace(item.MimeType)
	if mimeType == "" {
		mimeType = "text/markdown"
	}

	// Store Markdown body in BlobStore (content-addressed, zero space_files cross-table writes).
	bodyBytes := []byte(item.ContentMarkdown)
	sum := sha256.Sum256(bodyBytes)
	blobKey := drivers.CASBlobKey(b.OrgID, hex.EncodeToString(sum[:]))
	if s.blobStore != nil && len(bodyBytes) > 0 {
		if _, err := s.blobStore.Put(ctx, blobKey, bytes.NewReader(bodyBytes), int64(len(bodyBytes)), mimeType); err != nil {
			return fmt.Errorf("store doc blob %q: %w", item.ExternalID, err)
		}
		stats.TotalBytes += int64(len(bodyBytes))
	}

	// Stream zero-Base64 attachments through platform/netsec + egressDomains guard into BlobStore.
	attBlobs := make([]map[string]any, 0, len(item.Attachments))
	for _, att := range item.Attachments {
		if strings.TrimSpace(att.StreamURL) == "" {
			attBlobs = append(attBlobs, map[string]any{
				"uri":       att.URI,
				"filename":  att.Filename,
				"mime_type": att.MimeType,
			})
			continue
		}
		attKey, attSize, err := s.FetchAndStoreAttachment(ctx, b.OrgID, att, egressAllowlist)
		if err != nil {
			return err
		}
		stats.AttachmentsStored++
		stats.TotalBytes += attSize
		attBlobs = append(attBlobs, map[string]any{
			"filename":   att.Filename,
			"mime_type":  att.MimeType,
			"blob_key":   attKey,
			"size_bytes": attSize,
		})
	}

	meta := cloneMap(item.Metadata)
	if len(attBlobs) > 0 {
		meta["attachments"] = attBlobs
	}
	metaJSON, _ := json.Marshal(meta)

	now := time.Now().UTC()
	if _, err := s.pool.Exec(ctx, `
		INSERT INTO kb_connector_documents (
			org_id, binding_id, space_id, external_id, external_rev,
			title, rel_path, external_url, blob_key, mime_type,
			allowed_principals, metadata, deleted_at, synced_at, updated_at
		) VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4, $5,
			$6, $7, $8, $9, $10,
			$11::text[], $12::jsonb, NULL, $13, $13
		)
		ON CONFLICT (binding_id, external_id) DO UPDATE SET
			external_rev       = EXCLUDED.external_rev,
			title              = EXCLUDED.title,
			rel_path           = EXCLUDED.rel_path,
			external_url       = EXCLUDED.external_url,
			blob_key           = EXCLUDED.blob_key,
			mime_type          = EXCLUDED.mime_type,
			allowed_principals = EXCLUDED.allowed_principals,
			metadata           = EXCLUDED.metadata,
			deleted_at         = NULL,
			synced_at          = EXCLUDED.synced_at,
			updated_at         = EXCLUDED.updated_at
	`, b.OrgID, b.ID, b.SpaceID, item.ExternalID, item.ExternalRev,
		item.Title, item.RelPath, item.ExternalURL, blobKey, mimeType,
		allowedPrincipals, metaJSON, now,
	); err != nil {
		return fmt.Errorf("upsert kb_connector_document %q: %w", item.ExternalID, err)
	}

	stats.Upserted++

	docURI, err := extsdk.FormatConnectorDocURI(b.SpaceSlug, b.PluginSlug, item.ExternalID)
	if err != nil {
		return err
	}

	payload := extsdk.ConnectorResourceUpsertedPayload{
		URI:               docURI,
		BindingID:         b.ID,
		SpaceID:           b.SpaceID,
		SpaceSlug:         b.SpaceSlug,
		PluginSlug:        b.PluginSlug,
		ExternalID:        item.ExternalID,
		ExternalRev:       item.ExternalRev,
		Title:             item.Title,
		RelPath:           item.RelPath,
		ExternalURL:       item.ExternalURL,
		BlobKey:           blobKey,
		MimeType:          mimeType,
		AllowedPrincipals: allowedPrincipals,
		Metadata:          meta,
		SyncedAt:          now,
	}
	s.publishResourceEvent(ctx, extsdk.EventResourceUpserted, b.OrgID, b.SpaceID, docURI, payload)
	return nil
}

func (s *Service) tombstoneMirroredDocument(ctx context.Context, b Binding, externalID string, stats *SyncStats) error {
	if externalID == "" {
		return nil
	}
	now := time.Now().UTC()
	tag, err := s.pool.Exec(ctx, `
		UPDATE kb_connector_documents
		SET deleted_at = $3, updated_at = $3
		WHERE binding_id = $1::uuid AND external_id = $2 AND deleted_at IS NULL
	`, b.ID, externalID, now)
	if err != nil {
		return fmt.Errorf("tombstone kb_connector_document %q: %w", externalID, err)
	}
	if tag.RowsAffected() > 0 {
		stats.Deleted++
	}
	docURI, err := extsdk.FormatConnectorDocURI(b.SpaceSlug, b.PluginSlug, externalID)
	if err != nil {
		return err
	}
	payload := extsdk.ConnectorResourceDeletedPayload{
		URI:        docURI,
		BindingID:  b.ID,
		SpaceID:    b.SpaceID,
		SpaceSlug:  b.SpaceSlug,
		PluginSlug: b.PluginSlug,
		ExternalID: externalID,
		DeletedAt:  now,
	}
	s.publishResourceEvent(ctx, extsdk.EventResourceDeleted, b.OrgID, b.SpaceID, docURI, payload)
	return nil
}

// FetchAndStoreAttachment validates att.StreamURL against BOTH the connector's egressDomains
// allowlist AND platform/netsec SSRF protections before streaming the binary payload to BlobStore.
func (s *Service) FetchAndStoreAttachment(
	ctx context.Context,
	orgID string,
	att extsdk.ConnectorAttachmentRef,
	egressAllowlist []string,
) (blobKey string, sizeBytes int64, err error) {
	if err := att.Validate(); err != nil {
		return "", 0, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	u, err := s.ValidateOutboundURL(att.StreamURL, egressAllowlist)
	if err != nil {
		return "", 0, err
	}

	client := netsec.NewSafeHTTPClient(s.netPolicy, defaultHTTPTimeout)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return "", 0, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	resp, err := client.Do(req)
	if err != nil {
		sanitizedErr := sanitizeURLError(err)
		if netsec.IsSSRFBlocked(err) {
			return "", 0, fmt.Errorf("%w: %s", ErrSSRFBlocked, sanitizedErr)
		}
		return "", 0, fmt.Errorf("fetch attachment %q: %s", att.Filename, sanitizedErr)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", 0, fmt.Errorf("fetch attachment %q returned HTTP %d", att.Filename, resp.StatusCode)
	}
	data, err := netsec.ReadBodyCapped(resp.Body, maxAttachmentBodyBytes)
	if err != nil {
		return "", 0, fmt.Errorf("read attachment %q: %w", att.Filename, err)
	}

	sum := sha256.Sum256(data)
	gotSHA := hex.EncodeToString(sum[:])
	if wantSHA := strings.ToLower(strings.TrimSpace(att.SHA256)); wantSHA != "" && wantSHA != gotSHA {
		return "", 0, fmt.Errorf("%w: attachment sha256 mismatch", ErrInvalidInput)
	}
	key := drivers.CASBlobKey(orgID, gotSHA)
	mimeType := strings.TrimSpace(att.MimeType)
	if mimeType == "" {
		mimeType = strings.TrimSpace(resp.Header.Get("Content-Type"))
	}
	if mimeType == "" {
		mimeType = "application/octet-stream"
	}
	if s.blobStore != nil {
		if _, err := s.blobStore.Put(ctx, key, bytes.NewReader(data), int64(len(data)), mimeType); err != nil {
			return "", 0, fmt.Errorf("store attachment blob: %w", err)
		}
	}
	return key, int64(len(data)), nil
}

// ValidateOutboundURL enforces both platform/netsec SSRF rules (blocking private IPs, loopback,
// link-local, cloud metadata) AND the connector's declared egressDomains allowlist.
func (s *Service) ValidateOutboundURL(rawURL string, egressAllowlist []string) (*url.URL, error) {
	u, err := s.netPolicy.ValidateURL(rawURL)
	if err != nil {
		if netsec.IsSSRFBlocked(err) {
			return nil, fmt.Errorf("%w: %v", ErrSSRFBlocked, err)
		}
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	if !extsdk.MatchEgressHost(u.Hostname(), egressAllowlist) {
		return nil, fmt.Errorf("%w: host %q not in allowlist %v", ErrEgressBlocked, u.Hostname(), egressAllowlist)
	}
	return u, nil
}

// SearchMirroredDocuments executes ACL-enforced retrieval across kb_connector_documents
// using PostgreSQL GIN overlap (`allowed_principals && $caller_principals`).
// Unauthorized callers receive strictly zero results (0 leakage).
func (s *Service) SearchMirroredDocuments(
	ctx context.Context,
	principal extsdk.Principal,
	q extsdk.SearchQuery,
) (*extsdk.SearchResponse, error) {
	if s == nil || s.pool == nil {
		return &extsdk.SearchResponse{Hits: []extsdk.SearchHit{}}, nil
	}
	orgID := strings.TrimSpace(principal.OrgID)
	if orgID == "" {
		return &extsdk.SearchResponse{Hits: []extsdk.SearchHit{}}, nil
	}
	callerPrincipals, err := BuildCallerPrincipals(ctx, s.pool, orgID, principal.UserID)
	if err != nil {
		return &extsdk.SearchResponse{Hits: []extsdk.SearchHit{}}, nil
	}
	if len(callerPrincipals) == 0 {
		return &extsdk.SearchResponse{Hits: []extsdk.SearchHit{}}, nil
	}

	limit := q.Limit
	if limit <= 0 || limit > 100 {
		limit = 20
	}
	escReplacer := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	pattern := "%" + escReplacer.Replace(strings.TrimSpace(q.Query)) + "%"

	rows, err := s.pool.Query(ctx, `
		SELECT d.external_id, d.title, d.rel_path, d.external_url, d.blob_key,
		       d.synced_at, b.plugin_slug, sp.slug
		FROM kb_connector_documents d
		JOIN kb_connector_bindings b ON b.id = d.binding_id
		JOIN spaces sp ON sp.id = d.space_id
		WHERE d.deleted_at IS NULL
		  AND d.org_id = $5::uuid
		  AND d.allowed_principals && $1::text[]
		  AND ($2::text[] IS NULL OR cardinality($2::text[]) = 0 OR sp.slug = ANY($2::text[]))
		  AND ($3 = '%%' OR d.title ILIKE $3 ESCAPE '\' OR d.rel_path ILIKE $3 ESCAPE '\' OR d.external_id ILIKE $3 ESCAPE '\')
		ORDER BY d.synced_at DESC
		LIMIT $4
	`, callerPrincipals, q.SpaceSlugs, pattern, limit, orgID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	hits := make([]extsdk.SearchHit, 0)
	for rows.Next() {
		var extID, title, relPath, extURL, blobKey, pluginSlug, spaceSlug string
		var syncedAt time.Time
		if err := rows.Scan(&extID, &title, &relPath, &extURL, &blobKey, &syncedAt, &pluginSlug, &spaceSlug); err != nil {
			return nil, err
		}
		uri, uErr := extsdk.FormatConnectorDocURI(spaceSlug, pluginSlug, extID)
		if uErr != nil {
			continue
		}
		hits = append(hits, extsdk.SearchHit{
			URI:       uri,
			Title:     title,
			Snippet:   relPath,
			Kind:      "doc",
			Provider:  "ext:" + pluginSlug,
			SpaceSlug: spaceSlug,
			Score:     1.0,
			UpdatedAt: syncedAt,
			Metadata: map[string]any{
				"external_url": extURL,
				"blob_key":     blobKey,
				"plugin_slug":  pluginSlug,
			},
		})
	}
	return &extsdk.SearchResponse{
		Hits:      hits,
		TotalHint: len(hits),
	}, rows.Err()
}

// ResolveMirroredDocument resolves a single mirrored document URI with mandatory ACL enforcement.
func (s *Service) ResolveMirroredDocument(
	ctx context.Context,
	principal extsdk.Principal,
	uri extsdk.ResourceURI,
) (*extsdk.ResolvedResource, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	orgID := strings.TrimSpace(principal.OrgID)
	if orgID == "" {
		return nil, ErrAccessDenied
	}
	callerPrincipals, err := BuildCallerPrincipals(ctx, s.pool, orgID, principal.UserID)
	if err != nil || len(callerPrincipals) == 0 {
		return nil, ErrAccessDenied
	}
	pluginSlug := strings.TrimPrefix(strings.TrimSpace(uri.Provider), "ext:")
	var title, relPath, extURL, blobKey, mimeType string
	var syncedAt time.Time
	err = s.pool.QueryRow(ctx, `
		SELECT d.title, d.rel_path, d.external_url, d.blob_key, d.mime_type, d.synced_at
		FROM kb_connector_documents d
		JOIN kb_connector_bindings b ON b.id = d.binding_id
		JOIN spaces sp ON sp.id = d.space_id
		WHERE d.deleted_at IS NULL
		  AND d.org_id = $5::uuid
		  AND sp.slug = $1
		  AND b.plugin_slug = $2
		  AND d.external_id = $3
		  AND d.allowed_principals && $4::text[]
		LIMIT 1
	`, uri.Space, pluginSlug, uri.ResourceID, callerPrincipals, orgID).Scan(
		&title, &relPath, &extURL, &blobKey, &mimeType, &syncedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrAccessDenied
	}
	if err != nil {
		return nil, err
	}
	return &extsdk.ResolvedResource{
		URI:       uri.String(),
		Title:     title,
		Kind:      "doc",
		Provider:  uri.Provider,
		SpaceSlug: uri.Space,
		MimeType:  mimeType,
		Summary:   relPath,
		UpdatedAt: syncedAt,
		Metadata: map[string]any{
			"external_url": extURL,
			"blob_key":     blobKey,
			"plugin_slug":  pluginSlug,
		},
	}, nil
}

// ListDocuments returns mirrored documents for bindingID visible to callerPrincipals.
// Fail-closed: an empty callerPrincipals slice always yields an empty list.
func (s *Service) ListDocuments(ctx context.Context, bindingID string, callerPrincipals []string, limit int) ([]MirroredDocument, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if len(callerPrincipals) == 0 {
		return []MirroredDocument{}, nil
	}
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	rows, err := s.pool.Query(ctx, `
		SELECT id::text, org_id::text, binding_id::text, space_id::text, external_id, external_rev,
		       title, rel_path, external_url, blob_key, mime_type, allowed_principals, metadata, deleted_at, synced_at
		FROM kb_connector_documents
		WHERE binding_id = $1::uuid
		  AND deleted_at IS NULL
		  AND allowed_principals && $2::text[]
		ORDER BY synced_at DESC
		LIMIT $3
	`, bindingID, callerPrincipals, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]MirroredDocument, 0)
	for rows.Next() {
		var d MirroredDocument
		var rawMeta []byte
		if err := rows.Scan(
			&d.ID, &d.OrgID, &d.BindingID, &d.SpaceID, &d.ExternalID, &d.ExternalRev,
			&d.Title, &d.RelPath, &d.ExternalURL, &d.BlobKey, &d.MimeType,
			&d.AllowedPrincipals, &rawMeta, &d.DeletedAt, &d.SyncedAt,
		); err != nil {
			return nil, err
		}
		if len(rawMeta) > 0 {
			_ = json.Unmarshal(rawMeta, &d.Metadata)
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

// --- Internal Wire v2 Tool Invocation Helpers ---

func (s *Service) requireConnectedConnector(pluginSlug string) (extwire.RegisterParams, error) {
	if s.wireHub == nil {
		return extwire.RegisterParams{}, ErrConnectorOffline
	}
	reg, ok := s.wireHub.PeerRegistration(pluginSlug)
	if !ok {
		return extwire.RegisterParams{}, fmt.Errorf("%w: %q", ErrConnectorOffline, pluginSlug)
	}
	if !isKBConnectorRegistration(reg) {
		return extwire.RegisterParams{}, fmt.Errorf("%w: %q", ErrNotConnectorPeer, pluginSlug)
	}
	return reg, nil
}

func (s *Service) invokeSyncDelta(ctx context.Context, slug, spaceSlug string, in extsdk.ConnectorSyncDeltaInput) (*extsdk.ConnectorSyncDeltaOutput, error) {
	rawArgs, err := json.Marshal(in)
	if err != nil {
		return nil, err
	}
	res, err := s.wireHub.InvokeTool(ctx, slug, extsdk.ToolInvocation{
		ToolName:  extsdk.ToolConnectorSyncDelta,
		Arguments: rawArgs,
		SpaceSlug: spaceSlug,
	})
	if err != nil {
		return nil, err
	}
	if res == nil {
		return &extsdk.ConnectorSyncDeltaOutput{}, nil
	}
	if res.IsError {
		return nil, errors.New(strings.TrimSpace(res.Content))
	}
	var out extsdk.ConnectorSyncDeltaOutput
	if len(res.Data) > 0 {
		if err := json.Unmarshal(res.Data, &out); err != nil {
			return nil, fmt.Errorf("decode sync_delta output: %w", err)
		}
	}
	return &out, nil
}

func (s *Service) invokeResolveACL(ctx context.Context, slug, spaceSlug string, in extsdk.ConnectorResolveACLInput) (*extsdk.ConnectorResolveACLOutput, error) {
	rawArgs, err := json.Marshal(in)
	if err != nil {
		return nil, err
	}
	res, err := s.wireHub.InvokeTool(ctx, slug, extsdk.ToolInvocation{
		ToolName:  extsdk.ToolConnectorResolveACL,
		Arguments: rawArgs,
		SpaceSlug: spaceSlug,
	})
	if err != nil {
		return nil, err
	}
	if res == nil {
		return &extsdk.ConnectorResolveACLOutput{}, nil
	}
	if res.IsError {
		return nil, errors.New(strings.TrimSpace(res.Content))
	}
	var out extsdk.ConnectorResolveACLOutput
	if len(res.Data) > 0 {
		if err := json.Unmarshal(res.Data, &out); err != nil {
			return nil, fmt.Errorf("decode resolve_acl output: %w", err)
		}
	}
	return &out, nil
}

func (s *Service) invokeHealthProbe(ctx context.Context, slug, spaceSlug string, in extsdk.ConnectorHealthProbeInput) (*extsdk.ConnectorHealthProbeOutput, error) {
	rawArgs, err := json.Marshal(in)
	if err != nil {
		return nil, err
	}
	res, err := s.wireHub.InvokeTool(ctx, slug, extsdk.ToolInvocation{
		ToolName:  extsdk.ToolConnectorHealthProbe,
		Arguments: rawArgs,
		SpaceSlug: spaceSlug,
	})
	if err != nil {
		return nil, err
	}
	if res == nil {
		return &extsdk.ConnectorHealthProbeOutput{OK: true, Status: extsdk.ConnectorStatusReady, CheckedAt: time.Now().UTC()}, nil
	}
	if res.IsError && len(res.Data) == 0 {
		return &extsdk.ConnectorHealthProbeOutput{OK: false, Status: extsdk.ConnectorStatusError, Message: res.Content, CheckedAt: time.Now().UTC()}, nil
	}
	var out extsdk.ConnectorHealthProbeOutput
	if len(res.Data) > 0 {
		if err := json.Unmarshal(res.Data, &out); err != nil {
			return nil, fmt.Errorf("decode health_probe output: %w", err)
		}
	}
	return &out, nil
}

func (s *Service) ensureSpaceAllowsExternalConnector(ctx context.Context, orgID, spaceID string) error {
	var modelPolicy string
	err := s.pool.QueryRow(ctx, `
		SELECT COALESCE(model_policy, 'cloud_allowed')
		FROM spaces
		WHERE id = $1::uuid AND org_id = $2::uuid
	`, spaceID, orgID).Scan(&modelPolicy)
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if strings.EqualFold(strings.TrimSpace(modelPolicy), "local_only") {
		return ErrLocalOnlyBlocked
	}
	return nil
}

func (s *Service) publishResourceEvent(ctx context.Context, eventType, orgID, spaceID, subjectURI string, payload any) {
	eventID := uuid.NewString()
	now := time.Now().UTC()
	source := "fdbase/modules/" + ModuleSlug
	if s.eventBus != nil {
		raw, _ := json.Marshal(payload)
		if pubErr := s.eventBus.Publish(ctx, drivers.Event{
			SpecVersion: drivers.CloudEventsSpecVersion,
			ID:          eventID,
			Type:        eventType,
			Source:      source,
			OrgID:       orgID,
			SpaceID:     spaceID,
			SubjectURI:  subjectURI,
			Time:        now,
			Data:        raw,
		}); pubErr != nil {
			slog.Warn("kbconnectors publish eventbus failed", "type", eventType, "subject", subjectURI, "error", pubErr)
		}
		return
	}
	if s.container != nil {
		evt, err := extsdk.NewDomainEvent(
			eventID,
			eventType,
			source,
			orgID,
			spaceID,
			subjectURI,
			payload,
		)
		if err == nil {
			if pubErr := s.container.RootScope().PublishEvent(ctx, evt); pubErr != nil {
				slog.Warn("kbconnectors publish cordis event failed", "type", eventType, "subject", subjectURI, "error", pubErr)
			}
		}
	}
}

// --- Vault Encryption & Secret Hygiene Helpers ---

func (s *Service) encryptSecrets(orgID, bindingID string, secrets map[string]string) (string, []string, error) {
	if s.vault == nil {
		return "", nil, ErrVaultRequired
	}
	clean := make(map[string]string, len(secrets))
	keys := make([]string, 0, len(secrets))
	for k, v := range secrets {
		nk := strings.TrimSpace(k)
		if nk == "" || v == "" {
			continue
		}
		clean[nk] = v
		keys = append(keys, nk)
	}
	sort.Strings(keys)
	raw, err := json.Marshal(clean)
	if err != nil {
		return "", nil, err
	}
	aad := platformcrypto.TenantRowAAD(orgID, "kb_connector_bindings", bindingID, "credentials_enc")
	enc, err := s.vault.EncryptSecret(raw, aad)
	if err != nil {
		return "", nil, fmt.Errorf("encrypt connector credentials: %w", err)
	}
	return enc, keys, nil
}

func (s *Service) decryptSecrets(b Binding) (map[string]string, error) {
	if strings.TrimSpace(b.credentialsEnc) == "" {
		return nil, nil
	}
	if s.vault == nil {
		return nil, ErrVaultRequired
	}
	aad := platformcrypto.TenantRowAAD(b.OrgID, "kb_connector_bindings", b.ID, "credentials_enc")
	raw, err := s.vault.DecryptSecret(b.credentialsEnc, aad)
	if err != nil {
		return nil, fmt.Errorf("decrypt connector credentials: %w", err)
	}
	var out map[string]string
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, fmt.Errorf("decode connector credentials: %w", err)
	}
	return out, nil
}

func scrubSecrets(msg string, secrets map[string]string) string {
	if msg == "" {
		return msg
	}
	out := redactURLQueries(msg)
	for _, val := range secrets {
		if len(val) >= 4 {
			out = strings.ReplaceAll(out, val, "[REDACTED]")
		}
	}
	return out
}

func sanitizeURLError(err error) string {
	if err == nil {
		return ""
	}
	var ue *url.Error
	if errors.As(err, &ue) {
		redactedURL := redactSingleURL(ue.URL)
		if ue.Err != nil {
			return fmt.Sprintf("%s %q: %s", ue.Op, redactedURL, redactURLQueries(ue.Err.Error()))
		}
		return fmt.Sprintf("%s %q", ue.Op, redactedURL)
	}
	return redactURLQueries(err.Error())
}

func redactSingleURL(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		if idx := strings.IndexAny(raw, "?#"); idx >= 0 {
			return raw[:idx] + "?[REDACTED]"
		}
		return raw
	}
	u.User = nil
	hadQuery := u.RawQuery != ""
	u.RawQuery = ""
	u.Fragment = ""
	if hadQuery {
		return u.String() + "?[REDACTED]"
	}
	return u.String()
}

func redactURLQueries(msg string) string {
	if !strings.Contains(msg, "http://") && !strings.Contains(msg, "https://") {
		return msg
	}
	var b strings.Builder
	b.Grow(len(msg))
	i := 0
	for i < len(msg) {
		idxHTTP := strings.Index(msg[i:], "http://")
		idxHTTPS := strings.Index(msg[i:], "https://")
		next := -1
		switch {
		case idxHTTP >= 0 && idxHTTPS >= 0:
			if idxHTTP < idxHTTPS {
				next = idxHTTP
			} else {
				next = idxHTTPS
			}
		case idxHTTP >= 0:
			next = idxHTTP
		case idxHTTPS >= 0:
			next = idxHTTPS
		}
		if next < 0 {
			b.WriteString(msg[i:])
			break
		}
		b.WriteString(msg[i : i+next])
		start := i + next
		end := start
		for end < len(msg) {
			ch := msg[end]
			if ch == ' ' || ch == '\t' || ch == '\n' || ch == '\r' || ch == '"' || ch == '\'' || ch == ')' || ch == ']' || ch == '>' {
				break
			}
			end++
		}
		b.WriteString(redactSingleURL(msg[start:end]))
		i = end
	}
	return b.String()
}

func hydrateBinding(b *Binding, rawCredEnc *string, rawCfg []byte, rawLastErr *string, rawCreatedBy *string) {
	if rawCredEnc != nil && strings.TrimSpace(*rawCredEnc) != "" {
		b.credentialsEnc = *rawCredEnc
		b.HasCredentials = true
	}
	if rawLastErr != nil {
		b.LastError = *rawLastErr
	}
	if rawCreatedBy != nil {
		b.CreatedBy = *rawCreatedBy
	}
	if b.EgressDomains == nil {
		b.EgressDomains = []string{}
	}
	cfg := make(map[string]any)
	if len(rawCfg) > 0 {
		_ = json.Unmarshal(rawCfg, &cfg)
	}
	if skRaw, ok := cfg["_secret_keys"].([]any); ok {
		keys := make([]string, 0, len(skRaw))
		for _, item := range skRaw {
			if str, ok := item.(string); ok && strings.TrimSpace(str) != "" {
				keys = append(keys, strings.TrimSpace(str))
			}
		}
		b.SecretKeys = keys
	}
	delete(cfg, "_secret_keys")
	b.Config = cfg
}

func normalizeSyncMode(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", extsdk.ConnectorSyncModeMirrorIndex:
		return extsdk.ConnectorSyncModeMirrorIndex
	case extsdk.ConnectorSyncModeFederatedLive:
		return extsdk.ConnectorSyncModeFederatedLive
	default:
		return ""
	}
}

func normalizeACLMirrorMode(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", extsdk.ConnectorACLMirrorIntersection:
		return extsdk.ConnectorACLMirrorIntersection
	case extsdk.ConnectorACLMirrorSpaceOnly:
		return extsdk.ConnectorACLMirrorSpaceOnly
	case extsdk.ConnectorACLMirrorStrictExternal:
		return extsdk.ConnectorACLMirrorStrictExternal
	default:
		return ""
	}
}

func normalizeTrigger(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "initial", "manual", "schedule", "webhook":
		return strings.ToLower(strings.TrimSpace(raw))
	default:
		return "manual"
	}
}

func sanitizeEgressDomains(domains []string) ([]string, error) {
	if len(domains) == 0 {
		return []string{}, nil
	}
	seen := make(map[string]struct{}, len(domains))
	out := make([]string, 0, len(domains))
	for _, raw := range domains {
		d := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(raw), "."))
		if d == "" {
			continue
		}
		if err := extsdk.ValidateEgressDomainPattern(d); err != nil {
			return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
		}
		if _, dup := seen[d]; !dup {
			seen[d] = struct{}{}
			out = append(out, d)
		}
	}
	sort.Strings(out)
	return out, nil
}

func effectiveEgressAllowlist(bindingDomains []string, reg extwire.RegisterParams) []string {
	var manifestDomains []string
	if reg.Manifest != nil {
		manifestDomains = reg.Manifest.Permissions.EgressDomains
	}
	// Fail-closed: if the plugin manifest declares no egressDomains, a binding must never widen egress.
	if len(manifestDomains) == 0 {
		return []string{}
	}
	if len(bindingDomains) == 0 {
		return manifestDomains
	}
	// Intersection: a binding may only narrow, never widen, the plugin manifest's egressDomains.
	allowed := make([]string, 0, len(bindingDomains))
	for _, bd := range bindingDomains {
		bdWild := strings.HasPrefix(bd, "*.")
		for _, md := range manifestDomains {
			mdWild := strings.HasPrefix(md, "*.")
			if bdWild {
				// Wildcard binding patterns may only match when the manifest also declares a wildcard
				// covering the same domain or a broader ancestor wildcard (never widening an exact host).
				if mdWild && (strings.EqualFold(bd, md) || extsdk.MatchEgressHost(strings.TrimPrefix(bd, "*."), []string{md})) {
					allowed = append(allowed, bd)
					break
				}
			} else if strings.EqualFold(bd, md) || extsdk.MatchEgressHost(bd, []string{md}) {
				allowed = append(allowed, bd)
				break
			}
		}
	}
	return allowed
}

// validateConfigNoPlaintextSecrets rejects secret-annotated manifest configSchema keys placed
// inside plaintext binding.config instead of Vault-encrypted binding.secrets.
func (s *Service) validateConfigNoPlaintextSecrets(pluginSlug string, cfg map[string]any) error {
	if len(cfg) == 0 || s == nil || s.wireHub == nil {
		return nil
	}
	reg, ok := s.wireHub.PeerRegistration(pluginSlug)
	if !ok || reg.Manifest == nil {
		return nil
	}
	return validateConfigAgainstSchema(cfg, reg.Manifest.ConfigSchema)
}

func validateConfigAgainstSchema(cfg map[string]any, schema map[string]any) error {
	if len(cfg) == 0 || len(schema) == 0 {
		return nil
	}
	props, ok := schema["properties"].(map[string]any)
	if !ok {
		return nil
	}
	for fieldName, rawDef := range props {
		def, ok := rawDef.(map[string]any)
		if !ok {
			continue
		}
		isSec, _ := def["x-secret"].(bool)
		if !isSec {
			continue
		}
		for cfgKey, cfgVal := range cfg {
			if strings.EqualFold(strings.TrimSpace(cfgKey), strings.TrimSpace(fieldName)) && cfgVal != nil && strings.TrimSpace(fmt.Sprint(cfgVal)) != "" {
				return fmt.Errorf("%w: secret field %q must be passed via secrets (Vault), not plaintext config", ErrInvalidInput, fieldName)
			}
		}
	}
	return nil
}

func cloneMap(in map[string]any) map[string]any {
	out := make(map[string]any, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

// Keep io import referenced cleanly when streaming attachments.
var _ io.Reader
