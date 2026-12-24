package devstudio

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/platform/compute"
	"github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
	"github.com/realchendahuang/fdbase/server/internal/platform/webhooks"
)

// ServiceConfig configures the mod-dev-studio service.
type ServiceConfig struct {
	Pool                 *pgxpool.Pool
	DirectPool           *pgxpool.Pool
	Vault                *crypto.Vault
	EventBus             drivers.EventBus
	ArtifactsDir         string
	LogHub               *LogHub
	AllowSelfDBERP       bool
	AllowPrivateWebhooks bool
	MCPNetPolicy         *netsec.Policy
	Compute              *compute.Service
}

// Service implements mod-dev-studio business logic:
// L1/L2/L3 app hosting, isolated PG17 role provisioning, immutable releases & 1s rollback,
// dev works, vetted AI skills, MCP connectors, read-only ERP SQL queries, and SQPKG.
type Service struct {
	pool           *pgxpool.Pool
	directPool     *pgxpool.Pool
	vault          *crypto.Vault
	bus            drivers.EventBus
	artifactsDir   string
	logHub         *LogHub
	allowSelfDBERP bool
	mcpNetPolicy   netsec.Policy
	webhooks       *webhooks.Service
	compute        *compute.Service
	deployMu       sync.Mutex
	esbuildLookup  func(string) (string, error)
}

// NewService constructs a mod-dev-studio Service.
func NewService(cfg ServiceConfig) (*Service, error) {
	direct := cfg.DirectPool
	if direct == nil {
		direct = cfg.Pool
	}
	artifactsDir := strings.TrimSpace(cfg.ArtifactsDir)
	if artifactsDir == "" {
		artifactsDir = filepath.Join(os.TempDir(), "fdbase-devstudio-apps")
	}
	logHub := cfg.LogHub
	if logHub == nil {
		logHub = NewLogHub(DefaultLogHubCapacity)
	}
	allowPrivateWebhooks := cfg.AllowPrivateWebhooks || strings.EqualFold(strings.TrimSpace(os.Getenv("FDBASE_ALLOW_PRIVATE_WEBHOOKS")), "true")
	whSvc := webhooks.NewService(webhooks.Config{
		Pool:                 cfg.Pool,
		Vault:                cfg.Vault,
		AllowPrivateWebhooks: allowPrivateWebhooks,
		AllowLoopback:        allowPrivateWebhooks || cfg.AllowSelfDBERP,
	})
	computeSvc := cfg.Compute
	if computeSvc == nil {
		computeSvc = compute.NewService(compute.Config{
			Pool:     cfg.Pool,
			EventBus: cfg.EventBus,
		})
	}
	mcpPolicy := netsec.Policy{
		AllowPrivateLAN: allowPrivateWebhooks,
		AllowLoopback:   allowPrivateWebhooks,
		DisableProxy:    true,
	}
	if cfg.MCPNetPolicy != nil {
		mcpPolicy = *cfg.MCPNetPolicy
		mcpPolicy.DisableProxy = true
	}
	return &Service{
		pool:           cfg.Pool,
		directPool:     direct,
		vault:          cfg.Vault,
		bus:            cfg.EventBus,
		artifactsDir:   artifactsDir,
		logHub:         logHub,
		allowSelfDBERP: cfg.AllowSelfDBERP,
		mcpNetPolicy:   mcpPolicy,
		webhooks:       whSvc,
		compute:        computeSvc,
	}, nil
}

// SetMCPNetPolicy updates the SSRF network policy enforced for external MCP HTTP probes/calls.
func (s *Service) SetMCPNetPolicy(p netsec.Policy) {
	if s == nil {
		return
	}
	p.DisableProxy = true
	s.deployMu.Lock()
	s.mcpNetPolicy = p
	s.deployMu.Unlock()
}

func (s *Service) currentMCPNetPolicy() netsec.Policy {
	if s == nil {
		return netsec.Policy{DisableProxy: true}
	}
	s.deployMu.Lock()
	p := s.mcpNetPolicy
	s.deployMu.Unlock()
	p.DisableProxy = true
	return p
}

// ArtifactsDir returns the configured root directory for L2 immutable static microapp artifacts.
func (s *Service) ArtifactsDir() string {
	if s == nil {
		return ""
	}
	return s.artifactsDir
}

// LogHub returns the real-time deployment & build log ring buffer hub.
func (s *Service) LogHub() *LogHub {
	if s == nil {
		return nil
	}
	return s.logHub
}

// Vault exposes the configured platform crypto.Vault for sibling composition inside server routes.
func (s *Service) Vault() *crypto.Vault {
	if s == nil {
		return nil
	}
	return s.vault
}

// RegisterAppInput defines parameters for registering an L1/L2/L3 application.
type RegisterAppInput struct {
	OrgID         string         `json:"org_id"`
	SpaceID       string         `json:"space_id,omitempty"`
	Slug          string         `json:"slug"`
	Name          string         `json:"name,omitempty"`
	Kind          string         `json:"kind,omitempty"`
	IsolationMode string         `json:"isolation_mode,omitempty"`
	Manifest      map[string]any `json:"manifest,omitempty"`
	HMACSecret    string         `json:"hmac_secret,omitempty"`
	UpstreamURL   string         `json:"upstream_url,omitempty"`
	Enabled       *bool          `json:"enabled,omitempty"`
}

// ListAppsFilter filters applications listed via ListApps.
type ListAppsFilter struct {
	OrgID       string
	SpaceID     string
	Kind        string
	EnabledOnly bool
	Limit       int
}

// ProvisionResult captures the outcome of provisioning an isolated PG17 role and schema for an app.
type ProvisionResult struct {
	Slug       string                   `json:"slug"`
	RoleName   string                   `json:"role_name"`
	SchemaName string                   `json:"schema_name"`
	Password   string                   `json:"password"`
	Plan       *ProvisionPlan `json:"plan"`
}

// CreateDevWorkInput defines parameters for creating a Dev Studio work item.
type CreateDevWorkInput struct {
	OrgID        string         `json:"org_id"`
	SpaceID      string         `json:"space_id,omitempty"`
	OwnerID      string         `json:"owner_id,omitempty"`
	Slug         string         `json:"slug"`
	Name         string         `json:"name,omitempty"`
	Kind         string         `json:"kind"`
	Status       string         `json:"status,omitempty"`
	Manifest     map[string]any `json:"manifest,omitempty"`
	Version      string         `json:"version,omitempty"`
	ArtifactPath string         `json:"artifact_path,omitempty"`
}

// ListDevWorksFilter filters Dev Studio work items.
type ListDevWorksFilter struct {
	OrgID   string
	SpaceID string
	Kind    string
	Status  string
	Limit   int
}

// RegisterApp registers a new L1/L2/L3 hosted application in `apps`.
func (s *Service) RegisterApp(ctx context.Context, in RegisterAppInput) (*App, error) {
	orgID := strings.TrimSpace(in.OrgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	slug := strings.TrimSpace(in.Slug)
	normSlug, err := ValidateAndNormalizeAppSlug(slug)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}

	kind := strings.TrimSpace(in.Kind)
	if kind == "" {
		kind = AppKindViewApp
	}
	if !IsValidAppKind(kind) {
		return nil, fmt.Errorf("%w: unsupported app kind %q", ErrInvalidInput, kind)
	}

	isoMode := strings.TrimSpace(in.IsolationMode)
	if isoMode == "" {
		if kind == AppKindViewApp {
			isoMode = IsolationModeNone
		} else {
			isoMode = IsolationModeIsolatedSchema
		}
	}
	if !IsValidIsolationMode(isoMode) {
		return nil, fmt.Errorf("%w: unsupported isolation_mode %q", ErrInvalidInput, isoMode)
	}

	name := strings.TrimSpace(in.Name)
	if name == "" {
		name = slug
	}

	manifestMap := in.Manifest
	if manifestMap == nil {
		manifestMap = map[string]any{}
	}
	// Validate embedded Tone Blocks IR if present in manifest.
	if tbRaw, ok := manifestMap["tone_blocks"]; ok && tbRaw != nil {
		tbMap, ok := tbRaw.(map[string]any)
		if !ok {
			return nil, fmt.Errorf("%w: manifest.tone_blocks must be a JSON object", ErrInvalidToneBlocks)
		}
		if _, err := ValidateToneBlocksMap(tbMap); err != nil {
			return nil, err
		}
	}

	manifestJSON, err := json.Marshal(manifestMap)
	if err != nil {
		return nil, fmt.Errorf("%w: marshal manifest: %v", ErrInvalidInput, err)
	}

	appID := uuid.NewString()
	var hmacSecretEnc string
	hmacPlain := strings.TrimSpace(in.HMACSecret)
	if hmacPlain != "" || s.vault != nil {
		if s.vault == nil {
			return nil, ErrVaultRequired
		}
		if hmacPlain == "" {
			raw := make([]byte, 32)
			if _, err := rand.Read(raw); err != nil {
				return nil, fmt.Errorf("devstudio: generate app hmac secret: %w", err)
			}
			hmacPlain = base64.RawURLEncoding.EncodeToString(raw)
		}
		hmacSecretEnc, err = s.vault.Encrypt(crypto.DomainAppHMAC, []byte(hmacPlain), crypto.RowAAD("apps", appID, "hmac_secret_enc"))
		if err != nil {
			return nil, fmt.Errorf("devstudio: encrypt app hmac secret: %w", err)
		}
	}

	pgRoleName := ""
	pgSchemaName := ""
	if isoMode != IsolationModeNone {
		pgRoleName = "fdbase_app_" + normSlug
		pgSchemaName = "app_" + normSlug
	}

	enabled := true
	if in.Enabled != nil {
		enabled = *in.Enabled
	}

	spaceArg, err := nullableUUID(in.SpaceID)
	if err != nil {
		return nil, fmt.Errorf("%w: space_id: %v", ErrInvalidInput, err)
	}

	row := s.pool.QueryRow(ctx, `
		INSERT INTO apps (
			id, org_id, space_id, slug, name, kind, isolation_mode,
			pg_role_name, pg_schema_name, active_release_version, releases_json,
			manifest_json, hmac_secret_enc, upstream_url, enabled
		) VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7,
			$8, $9, '', '[]'::jsonb,
			$10::jsonb, $11, $12, $13
		)
		RETURNING id::text, org_id::text, COALESCE(space_id::text, ''), slug, name, kind, isolation_mode,
			pg_role_name, pg_schema_name, active_release_version, releases_json,
			manifest_json, hmac_secret_enc, upstream_url, enabled, created_at, updated_at
	`, appID, orgID, spaceArg, slug, name, kind, isoMode,
		pgRoleName, pgSchemaName, string(manifestJSON), hmacSecretEnc, strings.TrimSpace(in.UpstreamURL), enabled)

	app, err := scanApp(row)
	if err != nil {
		return nil, mapPGError(err, "app")
	}

	s.emitEvent(ctx, "ext.dev-studio.app.registered", orgID, app.SpaceID,
		fmt.Sprintf("fdb://org/ext:dev-studio/app/%s", app.Slug),
		map[string]any{"app_id": app.ID, "slug": app.Slug, "kind": app.Kind})

	return app, nil
}

// GetApp retrieves an application by UUID or slug within an organization.
func (s *Service) GetApp(ctx context.Context, orgID, idOrSlug string) (*App, error) {
	idOrSlug = strings.TrimSpace(idOrSlug)
	if idOrSlug == "" {
		return nil, fmt.Errorf("%w: app id or slug is required", ErrInvalidInput)
	}

	var row pgx.Row
	if _, err := uuid.Parse(idOrSlug); err == nil {
		if strings.TrimSpace(orgID) != "" {
			row = s.pool.QueryRow(ctx, selectAppColumns+` WHERE id = $1::uuid AND org_id = $2::uuid`, idOrSlug, orgID)
		} else {
			row = s.pool.QueryRow(ctx, selectAppColumns+` WHERE id = $1::uuid`, idOrSlug)
		}
	} else {
		if strings.TrimSpace(orgID) != "" {
			row = s.pool.QueryRow(ctx, selectAppColumns+` WHERE slug = $1 AND org_id = $2::uuid`, idOrSlug, orgID)
		} else {
			row = s.pool.QueryRow(ctx, selectAppColumns+` WHERE slug = $1`, idOrSlug)
		}
	}

	app, err := scanApp(row)
	if err != nil {
		return nil, mapPGError(err, "app")
	}
	return app, nil
}

// ListApps lists hosted applications matching filter. Always returns a non-nil slice.
func (s *Service) ListApps(ctx context.Context, filter ListAppsFilter) ([]App, error) {
	limit := clampLimit(filter.Limit, 50, 200)

	args := make([]any, 0, 5)
	conds := []string{"1=1"}
	if orgID := strings.TrimSpace(filter.OrgID); orgID != "" {
		args = append(args, orgID)
		conds = append(conds, fmt.Sprintf("org_id = $%d::uuid", len(args)))
	}
	if spaceID := strings.TrimSpace(filter.SpaceID); spaceID != "" {
		args = append(args, spaceID)
		conds = append(conds, fmt.Sprintf("space_id = $%d::uuid", len(args)))
	}
	if kind := strings.TrimSpace(filter.Kind); kind != "" {
		args = append(args, kind)
		conds = append(conds, fmt.Sprintf("kind = $%d", len(args)))
	}
	if filter.EnabledOnly {
		conds = append(conds, "enabled = true")
	}
	args = append(args, limit)

	q := fmt.Sprintf(`%s WHERE %s ORDER BY updated_at DESC, created_at DESC LIMIT $%d`,
		selectAppColumns, strings.Join(conds, " AND "), len(args))

	rows, err := s.pool.Query(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("devstudio: list apps: %w", err)
	}
	defer rows.Close()

	out := make([]App, 0)
	for rows.Next() {
		app, err := scanApp(rows)
		if err != nil {
			return nil, fmt.Errorf("devstudio: scan app: %w", err)
		}
		out = append(out, *app)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("devstudio: iterate apps: %w", err)
	}
	return out, nil
}

// DeleteApp removes a hosted application owned by orgID and best-effort cleans up its local L2 artifacts directory.
func (s *Service) DeleteApp(ctx context.Context, orgID, idOrSlug string) error {
	app, err := s.GetApp(ctx, orgID, idOrSlug)
	if err != nil {
		return err
	}
	tag, err := s.pool.Exec(ctx, `DELETE FROM apps WHERE id = $1::uuid AND org_id = $2::uuid`, app.ID, app.OrgID)
	if err != nil {
		return fmt.Errorf("devstudio: delete app: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	if s.artifactsDir != "" && app.Slug != "" {
		if absRoot, aErr := filepath.Abs(s.artifactsDir); aErr == nil {
			appDir := filepath.Join(absRoot, app.Slug)
			if isStrictSubpath(absRoot, appDir) {
				_ = os.RemoveAll(appDir)
			}
		}
	}
	s.emitEvent(ctx, "ext.dev-studio.app.deleted", app.OrgID, app.SpaceID,
		fmt.Sprintf("fdb://org/ext:dev-studio/app/%s", app.Slug),
		map[string]any{"app_id": app.ID, "slug": app.Slug})
	return nil
}

// ListAppReleases returns an app's immutable release history ordered newest first.
func (s *Service) ListAppReleases(ctx context.Context, orgID, idOrSlug string) (string, []AppRelease, error) {
	app, err := s.GetApp(ctx, orgID, idOrSlug)
	if err != nil {
		return "", nil, err
	}
	out := make([]AppRelease, len(app.Releases))
	for i := range app.Releases {
		out[len(app.Releases)-1-i] = app.Releases[i]
	}
	return app.ActiveReleaseVersion, out, nil
}
// and atomically switches `active_release_version` to the new version.
func (s *Service) PublishRelease(ctx context.Context, appID, version string, artifactPayload map[string]any) (*App, error) {
	appID = strings.TrimSpace(appID)
	version = strings.TrimSpace(version)
	if appID == "" || version == "" || len(version) > 64 {
		return nil, fmt.Errorf("%w: valid appID and version (1..64 chars) are required", ErrInvalidInput)
	}
	if strings.ContainsAny(version, " \t\r\n/\\") {
		return nil, fmt.Errorf("%w: version %q contains invalid characters", ErrInvalidInput, version)
	}

	if artifactPayload == nil {
		artifactPayload = map[string]any{}
	}
	// If the release carries L1 Tone Blocks IR, enforce strict Tone Blocks IR validation before publishing.
	if tbRaw, ok := artifactPayload["tone_blocks"]; ok && tbRaw != nil {
		tbMap, ok := tbRaw.(map[string]any)
		if !ok {
			return nil, fmt.Errorf("%w: artifactPayload.tone_blocks must be a JSON object", ErrInvalidToneBlocks)
		}
		if _, err := ValidateToneBlocksMap(tbMap); err != nil {
			return nil, err
		}
	}

	payloadJSON, err := json.Marshal(artifactPayload)
	if err != nil {
		return nil, fmt.Errorf("%w: marshal artifactPayload: %v", ErrInvalidInput, err)
	}
	sum := sha256.Sum256(payloadJSON)
	digest := "sha256:" + hex.EncodeToString(sum[:])

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("devstudio: begin publish release tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var (
		rowID         string
		orgID         string
		spaceID       string
		slug          string
		activeVersion string
		releasesRaw   []byte
	)
	whereClause := "slug = $1"
	if _, parseErr := uuid.Parse(appID); parseErr == nil {
		whereClause = "id = $1::uuid"
	}
	if err := tx.QueryRow(ctx, `
		SELECT id::text, org_id::text, COALESCE(space_id::text, ''), slug, active_release_version, releases_json
		FROM apps
		WHERE `+whereClause+`
		FOR UPDATE
	`, appID).Scan(&rowID, &orgID, &spaceID, &slug, &activeVersion, &releasesRaw); err != nil {
		return nil, mapPGError(err, "app")
	}

	var releases []AppRelease
	if len(releasesRaw) > 0 {
		if err := json.Unmarshal(releasesRaw, &releases); err != nil {
			return nil, fmt.Errorf("devstudio: decode releases_json: %w", err)
		}
	}
	for _, existing := range releases {
		if existing.Version == version {
			return nil, fmt.Errorf("%w: app %q already published version %q", ErrReleaseExists, slug, version)
		}
	}

	newRelease := AppRelease{
		Version:         version,
		Digest:          digest,
		PreviousVersion: activeVersion,
		ArtifactPayload: artifactPayload,
		PublishedAt:     time.Now().UTC(),
	}
	releases = append(releases, newRelease)
	updatedReleasesJSON, err := json.Marshal(releases)
	if err != nil {
		return nil, fmt.Errorf("devstudio: encode releases_json: %w", err)
	}

	updatedRow := tx.QueryRow(ctx, `
		UPDATE apps
		SET active_release_version = $2,
		    releases_json = $3::jsonb,
		    updated_at = now()
		WHERE id = $1::uuid
		RETURNING id::text, org_id::text, COALESCE(space_id::text, ''), slug, name, kind, isolation_mode,
			pg_role_name, pg_schema_name, active_release_version, releases_json,
			manifest_json, hmac_secret_enc, upstream_url, enabled, created_at, updated_at
	`, rowID, version, string(updatedReleasesJSON))

	app, err := scanApp(updatedRow)
	if err != nil {
		return nil, fmt.Errorf("devstudio: update published app: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("devstudio: commit publish release: %w", err)
	}

	s.emitEvent(ctx, "ext.dev-studio.app.published", orgID, spaceID,
		fmt.Sprintf("fdb://org/ext:dev-studio/app/%s", slug),
		map[string]any{"app_id": rowID, "slug": slug, "version": version, "digest": digest})

	return app, nil
}

// RollbackRelease atomically switches `active_release_version` back to `targetVersion`
// (or the immediately preceding release when targetVersion is empty) in <1s while keeping
// the immutable `releases_json` history intact.
func (s *Service) RollbackRelease(ctx context.Context, appID, targetVersion string) (*App, error) {
	appID = strings.TrimSpace(appID)
	targetVersion = strings.TrimSpace(targetVersion)
	if appID == "" {
		return nil, fmt.Errorf("%w: appID is required", ErrInvalidInput)
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("devstudio: begin rollback tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var (
		rowID         string
		orgID         string
		spaceID       string
		slug          string
		activeVersion string
		releasesRaw   []byte
	)
	whereClause := "slug = $1"
	if _, parseErr := uuid.Parse(appID); parseErr == nil {
		whereClause = "id = $1::uuid"
	}
	if err := tx.QueryRow(ctx, `
		SELECT id::text, org_id::text, COALESCE(space_id::text, ''), slug, active_release_version, releases_json
		FROM apps
		WHERE `+whereClause+`
		FOR UPDATE
	`, appID).Scan(&rowID, &orgID, &spaceID, &slug, &activeVersion, &releasesRaw); err != nil {
		return nil, mapPGError(err, "app")
	}

	var releases []AppRelease
	if len(releasesRaw) > 0 {
		if err := json.Unmarshal(releasesRaw, &releases); err != nil {
			return nil, fmt.Errorf("devstudio: decode releases_json: %w", err)
		}
	}
	if len(releases) == 0 {
		return nil, fmt.Errorf("%w: app %q has no published releases", ErrReleaseNotFound, slug)
	}

	// Resolve target version if omitted: prefer active release's PreviousVersion, else last non-active release.
	if targetVersion == "" {
		for i := len(releases) - 1; i >= 0; i-- {
			if releases[i].Version == activeVersion && releases[i].PreviousVersion != "" {
				targetVersion = releases[i].PreviousVersion
				break
			}
		}
		if targetVersion == "" {
			for i := len(releases) - 1; i >= 0; i-- {
				if releases[i].Version != activeVersion {
					targetVersion = releases[i].Version
					break
				}
			}
		}
	}

	found := false
	for _, rel := range releases {
		if rel.Version == targetVersion {
			found = true
			break
		}
	}
	if !found {
		return nil, fmt.Errorf("%w: version %q not found in immutable release history of app %q", ErrReleaseNotFound, targetVersion, slug)
	}

	updatedRow := tx.QueryRow(ctx, `
		UPDATE apps
		SET active_release_version = $2,
		    updated_at = now()
		WHERE id = $1::uuid
		RETURNING id::text, org_id::text, COALESCE(space_id::text, ''), slug, name, kind, isolation_mode,
			pg_role_name, pg_schema_name, active_release_version, releases_json,
			manifest_json, hmac_secret_enc, upstream_url, enabled, created_at, updated_at
	`, rowID, targetVersion)

	app, err := scanApp(updatedRow)
	if err != nil {
		return nil, fmt.Errorf("devstudio: rollback app release: %w", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("devstudio: commit rollback release: %w", err)
	}

	s.emitEvent(ctx, "ext.dev-studio.app.rolled_back", orgID, spaceID,
		fmt.Sprintf("fdb://org/ext:dev-studio/app/%s", slug),
		map[string]any{"app_id": rowID, "slug": slug, "from_version": activeVersion, "to_version": targetVersion})

	return app, nil
}

// ProvisionAppDatabase orchestrates real PostgreSQL 17 least-privilege isolation for an L2/L3 app
// using `BuildAppProvisionPlan`:
//   - creates/updates `ROLE fdbase_app_<slug>` (NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOINHERIT, NOBYPASSRLS)
//   - creates `SCHEMA app_<slug> AUTHORIZATION fdbase_app_<slug>`
//   - executes `REVOKE ALL ON SCHEMA public FROM fdbase_app_<slug>` and pins `search_path = app_<slug>`
//
// If a matching `apps` record exists in `s.pool`, updates its `pg_role_name` and `pg_schema_name`.
func (s *Service) ProvisionAppDatabase(ctx context.Context, directPool *pgxpool.Pool, slug string) (*ProvisionResult, error) {
	targetDB := s.directPool
	if directPool != nil {
		targetDB = directPool
	}
	if targetDB == nil {
		return nil, ErrDatabaseRequired
	}

	password, err := generateRolePassword()
	if err != nil {
		return nil, fmt.Errorf("devstudio: generate role password: %w", err)
	}

	plan, err := BuildAppProvisionPlan(slug, password, DefaultAppPGConnLimit, DefaultAppPGStmtTimeoutSec)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}

	for i, stmt := range plan.Statements {
		if _, err := targetDB.Exec(ctx, stmt); err != nil {
			return nil, fmt.Errorf("devstudio: execute provision statement[%d] for %q: %w", i, slug, err)
		}
	}

	// Best-effort sync of apps metadata when service pool is available.
	if s != nil && s.pool != nil {
		_, _ = s.pool.Exec(ctx, `
			UPDATE apps
			SET pg_role_name = $2,
			    pg_schema_name = $3,
			    isolation_mode = CASE WHEN isolation_mode = 'none' THEN 'isolated_schema' ELSE isolation_mode END,
			    updated_at = now()
			WHERE slug = $1
		`, slug, plan.RoleName, plan.SchemaName)
	}

	return &ProvisionResult{
		Slug:       slug,
		RoleName:   plan.RoleName,
		SchemaName: plan.SchemaName,
		Password:   password,
		Plan:       plan,
	}, nil
}

// DeprovisionAppDatabase cleanly drops an isolated app's `app_<slug>` schema and `fdbase_app_<slug>` role.
// Identifiers are strictly validated through `ValidateAndNormalizeAppSlug` so only
// isolated app namespaces can ever be dropped.
func (s *Service) DeprovisionAppDatabase(ctx context.Context, directPool *pgxpool.Pool, slug string) error {
	targetDB := s.directPool
	if directPool != nil {
		targetDB = directPool
	}
	if targetDB == nil {
		return ErrDatabaseRequired
	}

	norm, err := ValidateAndNormalizeAppSlug(slug)
	if err != nil {
		return fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	roleName := "fdbase_app_" + norm
	schemaName := "app_" + norm

	// Revoke default privileges granted by the admin role before dropping schema and role.
	cleanupStmts := []string{
		fmt.Sprintf("DO $fdbase_clean$ BEGIN IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '%s') AND EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = '%s') THEN EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA %s REVOKE ALL ON TABLES FROM %s'; EXECUTE 'ALTER DEFAULT PRIVILEGES IN SCHEMA %s REVOKE ALL ON SEQUENCES FROM %s'; END IF; END $fdbase_clean$;",
			roleName, schemaName, schemaName, roleName, schemaName, roleName),
		fmt.Sprintf("DROP SCHEMA IF EXISTS %s CASCADE;", schemaName),
		fmt.Sprintf("DO $fdbase_clean$ BEGIN IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '%s') THEN EXECUTE 'DROP OWNED BY %s CASCADE'; END IF; END $fdbase_clean$;",
			roleName, roleName),
		fmt.Sprintf("DROP ROLE IF EXISTS %s;", roleName),
	}
	for i, stmt := range cleanupStmts {
		if _, err := targetDB.Exec(ctx, stmt); err != nil {
			return fmt.Errorf("devstudio: deprovision statement[%d] for %q: %w", i, slug, err)
		}
	}
	return nil
}

// CreateDevWork creates a new Dev Studio work record (`view_app|static_microapp|container_app|widget|sqpkg`).
func (s *Service) CreateDevWork(ctx context.Context, in CreateDevWorkInput) (*DevWork, error) {
	orgID := strings.TrimSpace(in.OrgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	slug := strings.TrimSpace(in.Slug)
	if err := validateResourceSlug(slug); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	if !IsValidDevWorkKind(in.Kind) {
		return nil, fmt.Errorf("%w: unsupported dev_work kind %q", ErrInvalidInput, in.Kind)
	}
	status := strings.TrimSpace(in.Status)
	if status == "" {
		status = DevWorkStatusDraft
	}
	if !IsValidDevWorkStatus(status) {
		return nil, fmt.Errorf("%w: unsupported dev_work status %q", ErrInvalidInput, status)
	}
	name := strings.TrimSpace(in.Name)
	if name == "" {
		name = slug
	}
	version := strings.TrimSpace(in.Version)
	if version == "" {
		version = "0.1.0"
	}

	manifestMap := in.Manifest
	if manifestMap == nil {
		manifestMap = map[string]any{}
	}
	if tbRaw, ok := manifestMap["tone_blocks"]; ok && tbRaw != nil {
		tbMap, ok := tbRaw.(map[string]any)
		if !ok {
			return nil, fmt.Errorf("%w: manifest.tone_blocks must be a JSON object", ErrInvalidToneBlocks)
		}
		if _, err := ValidateToneBlocksMap(tbMap); err != nil {
			return nil, err
		}
	}
	manifestJSON, err := json.Marshal(manifestMap)
	if err != nil {
		return nil, fmt.Errorf("%w: marshal manifest: %v", ErrInvalidInput, err)
	}

	spaceArg, err := nullableUUID(in.SpaceID)
	if err != nil {
		return nil, fmt.Errorf("%w: space_id: %v", ErrInvalidInput, err)
	}
	ownerArg, err := nullableUUID(in.OwnerID)
	if err != nil {
		return nil, fmt.Errorf("%w: owner_id: %v", ErrInvalidInput, err)
	}

	row := s.pool.QueryRow(ctx, `
		INSERT INTO dev_works (
			org_id, space_id, owner_id, slug, name, kind, status, manifest_json, version, artifact_path
		) VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8::jsonb, $9, $10
		)
		RETURNING id::text, org_id::text, COALESCE(space_id::text, ''), COALESCE(owner_id::text, ''),
			slug, name, kind, status, manifest_json, version, artifact_path, created_at, updated_at
	`, orgID, spaceArg, ownerArg, slug, name, in.Kind, status, string(manifestJSON), version, strings.TrimSpace(in.ArtifactPath))

	work, err := scanDevWork(row)
	if err != nil {
		return nil, mapPGError(err, "dev_work")
	}
	return work, nil
}

// ListDevWorks returns Dev Studio works matching filter. Always returns a non-nil slice.
func (s *Service) ListDevWorks(ctx context.Context, filter ListDevWorksFilter) ([]DevWork, error) {
	limit := clampLimit(filter.Limit, 50, 200)

	args := make([]any, 0, 5)
	conds := []string{"1=1"}
	if orgID := strings.TrimSpace(filter.OrgID); orgID != "" {
		args = append(args, orgID)
		conds = append(conds, fmt.Sprintf("org_id = $%d::uuid", len(args)))
	}
	if spaceID := strings.TrimSpace(filter.SpaceID); spaceID != "" {
		args = append(args, spaceID)
		conds = append(conds, fmt.Sprintf("space_id = $%d::uuid", len(args)))
	}
	if kind := strings.TrimSpace(filter.Kind); kind != "" {
		args = append(args, kind)
		conds = append(conds, fmt.Sprintf("kind = $%d", len(args)))
	}
	if status := strings.TrimSpace(filter.Status); status != "" {
		args = append(args, status)
		conds = append(conds, fmt.Sprintf("status = $%d", len(args)))
	}
	args = append(args, limit)

	q := fmt.Sprintf(`
		SELECT id::text, org_id::text, COALESCE(space_id::text, ''), COALESCE(owner_id::text, ''),
			slug, name, kind, status, manifest_json, version, artifact_path, created_at, updated_at
		FROM dev_works
		WHERE %s
		ORDER BY updated_at DESC, created_at DESC
		LIMIT $%d
	`, strings.Join(conds, " AND "), len(args))

	rows, err := s.pool.Query(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("devstudio: list dev_works: %w", err)
	}
	defer rows.Close()

	out := make([]DevWork, 0)
	for rows.Next() {
		work, err := scanDevWork(rows)
		if err != nil {
			return nil, fmt.Errorf("devstudio: scan dev_work: %w", err)
		}
		out = append(out, *work)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("devstudio: iterate dev_works: %w", err)
	}
	return out, nil
}

// UpdateDevWorkStatus transitions a DevWork to a new valid lifecycle status.
func (s *Service) UpdateDevWorkStatus(ctx context.Context, workID, status string) (*DevWork, error) {
	workID = strings.TrimSpace(workID)
	if _, err := uuid.Parse(workID); err != nil {
		return nil, fmt.Errorf("%w: valid workID is required", ErrInvalidInput)
	}
	if !IsValidDevWorkStatus(status) {
		return nil, fmt.Errorf("%w: unsupported dev_work status %q", ErrInvalidInput, status)
	}

	row := s.pool.QueryRow(ctx, `
		UPDATE dev_works
		SET status = $2, updated_at = now()
		WHERE id = $1::uuid
		RETURNING id::text, org_id::text, COALESCE(space_id::text, ''), COALESCE(owner_id::text, ''),
			slug, name, kind, status, manifest_json, version, artifact_path, created_at, updated_at
	`, workID, status)

	work, err := scanDevWork(row)
	if err != nil {
		return nil, mapPGError(err, "dev_work")
	}
	return work, nil
}

// --- internal helpers ---

const selectAppColumns = `
	SELECT id::text, org_id::text, COALESCE(space_id::text, ''), slug, name, kind, isolation_mode,
		pg_role_name, pg_schema_name, active_release_version, releases_json,
		manifest_json, hmac_secret_enc, upstream_url, enabled, created_at, updated_at
	FROM apps`

type rowScanner interface {
	Scan(dest ...any) error
}

func scanApp(r rowScanner) (*App, error) {
	var (
		app         App
		releasesRaw []byte
		manifestRaw []byte
		hmacEnc     string
	)
	if err := r.Scan(
		&app.ID, &app.OrgID, &app.SpaceID, &app.Slug, &app.Name, &app.Kind, &app.IsolationMode,
		&app.PGRoleName, &app.PGSchemaName, &app.ActiveReleaseVersion, &releasesRaw,
		&manifestRaw, &hmacEnc, &app.UpstreamURL, &app.Enabled, &app.CreatedAt, &app.UpdatedAt,
	); err != nil {
		return nil, err
	}
	app.HasHMACSecret = hmacEnc != ""
	app.Releases = make([]AppRelease, 0)
	if len(releasesRaw) > 0 {
		_ = json.Unmarshal(releasesRaw, &app.Releases)
	}
	app.Manifest = map[string]any{}
	if len(manifestRaw) > 0 {
		_ = json.Unmarshal(manifestRaw, &app.Manifest)
	}
	return &app, nil
}

func scanDevWork(r rowScanner) (*DevWork, error) {
	var (
		work        DevWork
		manifestRaw []byte
	)
	if err := r.Scan(
		&work.ID, &work.OrgID, &work.SpaceID, &work.OwnerID,
		&work.Slug, &work.Name, &work.Kind, &work.Status,
		&manifestRaw, &work.Version, &work.ArtifactPath, &work.CreatedAt, &work.UpdatedAt,
	); err != nil {
		return nil, err
	}
	work.Manifest = map[string]any{}
	if len(manifestRaw) > 0 {
		_ = json.Unmarshal(manifestRaw, &work.Manifest)
	}
	return &work, nil
}

func nullableUUID(raw string) (sql.NullString, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return sql.NullString{}, nil
	}
	if _, err := uuid.Parse(trimmed); err != nil {
		return sql.NullString{}, err
	}
	return sql.NullString{String: trimmed, Valid: true}, nil
}

func clampLimit(limit, def, max int) int {
	if limit <= 0 {
		return def
	}
	if limit > max {
		return max
	}
	return limit
}

func mapPGError(err error, entity string) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("%w: %s", ErrNotFound, entity)
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "23505":
			return fmt.Errorf("%w: %s already exists (%s)", ErrConflict, entity, pgErr.ConstraintName)
		case "23503":
			return fmt.Errorf("%w: foreign key violation on %s (%s)", ErrInvalidInput, entity, pgErr.ConstraintName)
		case "23514":
			return fmt.Errorf("%w: constraint violation on %s (%s)", ErrInvalidInput, entity, pgErr.ConstraintName)
		}
	}
	return fmt.Errorf("devstudio: %s: %w", entity, err)
}

func generateRolePassword() (string, error) {
	buf := make([]byte, 24)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	// Pure alphanumeric URL-safe characters: zero SQL escaping hazards and >= 32 chars.
	return "fdb_" + hex.EncodeToString(buf), nil
}

func (s *Service) emitEvent(ctx context.Context, evtType, orgID, spaceID, subjectURI string, data map[string]any) {
	if s == nil || s.bus == nil {
		return
	}
	raw, _ := json.Marshal(data)
	_ = s.bus.Publish(ctx, drivers.Event{
		SpecVersion: "1.0",
		ID:          uuid.NewString(),
		Type:        evtType,
		Source:      "ext:dev-studio",
		OrgID:       orgID,
		SpaceID:     spaceID,
		SubjectURI:  subjectURI,
		Time:        time.Now().UTC(),
		Data:        raw,
	})
}
