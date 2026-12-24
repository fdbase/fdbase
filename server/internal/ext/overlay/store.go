package overlay

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// FitoutBundle represents a versioned Layer 2 Fit-Out Bundle persisted in PostgreSQL.
type FitoutBundle struct {
	Slug         string         `json:"slug"`
	Version      string         `json:"version"`
	DisplayName  string         `json:"display_name"`
	BaseDefaults map[string]any `json:"base_defaults"`
	BundleConfig map[string]any `json:"bundle_config"`
	SchemaName   string         `json:"schema_name,omitempty"`
	InstalledAt  time.Time      `json:"installed_at"`
	UpdatedAt    time.Time      `json:"updated_at"`
}

// BundleUpsertInput is the input for installing or upgrading a Fit-Out Bundle (e.g. v1.0 -> v1.1).
type BundleUpsertInput struct {
	Slug            string
	Version         string
	DisplayName     string
	BaseDefaults    map[string]any
	BundleConfig    map[string]any
	ProvisionSchema bool
}

// TenantOverlay represents a Layer 3 org/space-scoped Creator Mode patch document.
type TenantOverlay struct {
	ID         string         `json:"id"`
	OrgID      string         `json:"org_id"`
	SpaceID    string         `json:"space_id,omitempty"`
	FitoutSlug string         `json:"fitout_slug"`
	Patch      map[string]any `json:"patch"`
	UpdatedBy  string         `json:"updated_by,omitempty"`
	CreatedAt  time.Time      `json:"created_at"`
	UpdatedAt  time.Time      `json:"updated_at"`
}

// TenantOverlayInput is the input for creating, replacing, or patching a Layer 3 Tenant Overlay.
type TenantOverlayInput struct {
	OrgID      string
	SpaceID    string
	FitoutSlug string
	Patch      map[string]any
	UpdatedBy  string
}

// EffectiveConfig is the full 3-layer resolved configuration with provenance metadata.
type EffectiveConfig struct {
	Slug             string         `json:"slug"`
	Version          string         `json:"version"`
	DisplayName      string         `json:"display_name,omitempty"`
	OrgID            string         `json:"org_id"`
	SpaceID          string         `json:"space_id,omitempty"`
	SchemaName       string         `json:"schema_name,omitempty"`
	Effective        map[string]any `json:"effective"`
	OverlayActive    bool           `json:"overlay_active"`
	OverriddenKeys   []string       `json:"overridden_keys"`
	BundleUpdatedAt  time.Time      `json:"bundle_updated_at"`
	OverlayUpdatedAt *time.Time     `json:"overlay_updated_at,omitempty"`
}

// Store persists Fit-Out Bundles (Layer 2) and Tenant Overlays (Layer 3) in PostgreSQL 17.
type Store struct {
	pool *pgxpool.Pool
}

// NewStore creates an Overlay Store backed by pool.
func NewStore(pool *pgxpool.Pool) *Store {
	return &Store{pool: pool}
}

// Pool exposes the underlying pgxpool for schema isolation provisioning.
func (s *Store) Pool() *pgxpool.Pool {
	if s == nil {
		return nil
	}
	return s.pool
}

// InstallOrUpgradeBundle installs a new Fit-Out Bundle or upgrades an existing one (e.g. v1.0 -> v1.1)
// without modifying or deleting any Layer 3 Tenant Overlays.
func (s *Store) InstallOrUpgradeBundle(ctx context.Context, in BundleUpsertInput) (*FitoutBundle, error) {
	if s == nil || s.pool == nil {
		return nil, fmt.Errorf("%w: overlay store not initialized", ErrInvalidInput)
	}
	return s.upsertBundleWithQueryer(ctx, s.pool, in, "")
}

// InstallOrUpgradeBundleTx performs the Fit-Out Bundle upsert inside a caller-owned PostgreSQL
// transaction so lifecycle revisions and active bundle state commit atomically.
// When schema provisioning is needed, callers should invoke EnsureAppSchemaIsolation prior to
// starting the transaction and pass the resulting preProvisionedSchema name here.
func (s *Store) InstallOrUpgradeBundleTx(ctx context.Context, tx pgx.Tx, in BundleUpsertInput, preProvisionedSchema string) (*FitoutBundle, error) {
	if s == nil || tx == nil {
		return nil, fmt.Errorf("%w: overlay store or transaction not initialized", ErrInvalidInput)
	}
	in.ProvisionSchema = false
	return s.upsertBundleWithQueryer(ctx, tx, in, preProvisionedSchema)
}

type bundleQueryRow interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

func (s *Store) upsertBundleWithQueryer(ctx context.Context, q bundleQueryRow, in BundleUpsertInput, preProvisionedSchema string) (*FitoutBundle, error) {
	slug := strings.TrimSpace(in.Slug)
	if err := ValidateFitoutSlug(slug); err != nil {
		return nil, err
	}
	version := strings.TrimSpace(in.Version)
	if version == "" {
		return nil, fmt.Errorf("%w: version is required", ErrInvalidInput)
	}
	baseNorm, err := NormalizeJSONMap(in.BaseDefaults)
	if err != nil {
		return nil, err
	}
	bundleNorm, err := NormalizeJSONMap(in.BundleConfig)
	if err != nil {
		return nil, err
	}
	baseRaw, err := json.Marshal(baseNorm)
	if err != nil {
		return nil, fmt.Errorf("overlay: marshal base_defaults: %w", err)
	}
	bundleRaw, err := json.Marshal(bundleNorm)
	if err != nil {
		return nil, fmt.Errorf("overlay: marshal bundle_config: %w", err)
	}

	schemaName := strings.TrimSpace(preProvisionedSchema)
	if in.ProvisionSchema {
		iso, err := EnsureAppSchemaIsolation(ctx, s.pool, slug)
		if err != nil {
			return nil, err
		}
		schemaName = iso.SchemaName
	}

	displayName := strings.TrimSpace(in.DisplayName)
	if displayName == "" {
		displayName = slug
	}

	var out FitoutBundle
	var outBaseRaw, outBundleRaw []byte
	err = q.QueryRow(ctx, `
		INSERT INTO fitout_bundles (slug, version, display_name, base_defaults, bundle_config, schema_name)
		VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6)
		ON CONFLICT (slug) DO UPDATE SET
			version       = EXCLUDED.version,
			display_name  = EXCLUDED.display_name,
			base_defaults = EXCLUDED.base_defaults,
			bundle_config = EXCLUDED.bundle_config,
			schema_name   = CASE WHEN EXCLUDED.schema_name <> '' THEN EXCLUDED.schema_name ELSE fitout_bundles.schema_name END,
			updated_at    = now()
		RETURNING slug, version, display_name, base_defaults, bundle_config, schema_name, installed_at, updated_at
	`, slug, version, displayName, string(baseRaw), string(bundleRaw), schemaName).Scan(
		&out.Slug, &out.Version, &out.DisplayName, &outBaseRaw, &outBundleRaw, &out.SchemaName, &out.InstalledAt, &out.UpdatedAt,
	)
	if err != nil {
		return nil, fmt.Errorf("overlay: upsert fitout_bundles %q: %w", slug, err)
	}
	out.BaseDefaults = decodeJSONMap(outBaseRaw)
	out.BundleConfig = decodeJSONMap(outBundleRaw)
	return &out, nil
}

// GetBundleTx fetches a single Fit-Out Bundle by slug inside a caller-owned PostgreSQL transaction.
func (s *Store) GetBundleTx(ctx context.Context, tx pgx.Tx, slug string) (*FitoutBundle, error) {
	if s == nil || tx == nil {
		return nil, fmt.Errorf("%w: overlay store or transaction not initialized", ErrInvalidInput)
	}
	slug = strings.TrimSpace(slug)
	if err := ValidateFitoutSlug(slug); err != nil {
		return nil, err
	}
	var out FitoutBundle
	var baseRaw, bundleRaw []byte
	err := tx.QueryRow(ctx, `
		SELECT slug, version, display_name, base_defaults, bundle_config, schema_name, installed_at, updated_at
		FROM fitout_bundles
		WHERE slug = $1
	`, slug).Scan(&out.Slug, &out.Version, &out.DisplayName, &baseRaw, &bundleRaw, &out.SchemaName, &out.InstalledAt, &out.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrBundleNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("overlay: select fitout_bundles %q: %w", slug, err)
	}
	out.BaseDefaults = decodeJSONMap(baseRaw)
	out.BundleConfig = decodeJSONMap(bundleRaw)
	return &out, nil
}

// GetBundle fetches a single Fit-Out Bundle by slug.
func (s *Store) GetBundle(ctx context.Context, slug string) (*FitoutBundle, error) {
	if s == nil || s.pool == nil {
		return nil, fmt.Errorf("%w: overlay store not initialized", ErrInvalidInput)
	}
	slug = strings.TrimSpace(slug)
	if err := ValidateFitoutSlug(slug); err != nil {
		return nil, err
	}
	var out FitoutBundle
	var baseRaw, bundleRaw []byte
	err := s.pool.QueryRow(ctx, `
		SELECT slug, version, display_name, base_defaults, bundle_config, schema_name, installed_at, updated_at
		FROM fitout_bundles
		WHERE slug = $1
	`, slug).Scan(&out.Slug, &out.Version, &out.DisplayName, &baseRaw, &bundleRaw, &out.SchemaName, &out.InstalledAt, &out.UpdatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrBundleNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("overlay: select fitout_bundles %q: %w", slug, err)
	}
	out.BaseDefaults = decodeJSONMap(baseRaw)
	out.BundleConfig = decodeJSONMap(bundleRaw)
	return &out, nil
}

// ListBundles lists all installed Fit-Out Bundles ordered by slug.
func (s *Store) ListBundles(ctx context.Context) ([]FitoutBundle, error) {
	if s == nil || s.pool == nil {
		return nil, fmt.Errorf("%w: overlay store not initialized", ErrInvalidInput)
	}
	rows, err := s.pool.Query(ctx, `
		SELECT slug, version, display_name, base_defaults, bundle_config, schema_name, installed_at, updated_at
		FROM fitout_bundles
		ORDER BY slug ASC
	`)
	if err != nil {
		return nil, fmt.Errorf("overlay: list fitout_bundles: %w", err)
	}
	defer rows.Close()

	out := make([]FitoutBundle, 0)
	for rows.Next() {
		var b FitoutBundle
		var baseRaw, bundleRaw []byte
		if err := rows.Scan(&b.Slug, &b.Version, &b.DisplayName, &baseRaw, &bundleRaw, &b.SchemaName, &b.InstalledAt, &b.UpdatedAt); err != nil {
			return nil, fmt.Errorf("overlay: scan fitout_bundles: %w", err)
		}
		b.BaseDefaults = decodeJSONMap(baseRaw)
		b.BundleConfig = decodeJSONMap(bundleRaw)
		out = append(out, b)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("overlay: iterate fitout_bundles: %w", err)
	}
	return out, nil
}

// DeleteFitoutBundle removes an installed Fit-Out Bundle by slug.
// Returns true if a bundle existed and was deleted.
func (s *Store) DeleteFitoutBundle(ctx context.Context, slug string) (bool, error) {
	if s == nil || s.pool == nil {
		return false, fmt.Errorf("%w: overlay store not initialized", ErrInvalidInput)
	}
	slug = strings.TrimSpace(slug)
	if err := ValidateFitoutSlug(slug); err != nil {
		return false, err
	}
	tag, err := s.pool.Exec(ctx, `DELETE FROM fitout_bundles WHERE slug = $1`, slug)
	if err != nil {
		return false, fmt.Errorf("overlay: delete fitout_bundles %q: %w", slug, err)
	}
	return tag.RowsAffected() > 0, nil
}

// DeleteFitoutBundleTx removes an installed Fit-Out Bundle inside a caller-owned PostgreSQL transaction.
func (s *Store) DeleteFitoutBundleTx(ctx context.Context, tx pgx.Tx, slug string) (bool, error) {
	if s == nil || tx == nil {
		return false, fmt.Errorf("%w: overlay store or transaction not initialized", ErrInvalidInput)
	}
	slug = strings.TrimSpace(slug)
	if err := ValidateFitoutSlug(slug); err != nil {
		return false, err
	}
	tag, err := tx.Exec(ctx, `DELETE FROM fitout_bundles WHERE slug = $1`, slug)
	if err != nil {
		return false, fmt.Errorf("overlay: delete fitout_bundles %q: %w", slug, err)
	}
	return tag.RowsAffected() > 0, nil
}

// PurgeOrgTenantOverlaysTx deletes all Layer 5 Tenant Overlays for (orgID, slug) inside a caller-owned transaction.
func (s *Store) PurgeOrgTenantOverlaysTx(ctx context.Context, tx pgx.Tx, orgID, slug string) (int64, error) {
	if s == nil || tx == nil {
		return 0, fmt.Errorf("%w: overlay store or transaction not initialized", ErrInvalidInput)
	}
	orgID = strings.TrimSpace(orgID)
	if orgID == "" {
		return 0, fmt.Errorf("%w: org_id is required", ErrInvalidInput)
	}
	slug = strings.TrimSpace(slug)
	if err := ValidateFitoutSlug(slug); err != nil {
		return 0, err
	}
	tag, err := tx.Exec(ctx, `
		DELETE FROM fitout_tenant_overlays
		WHERE org_id = $1::uuid AND fitout_slug = $2
	`, orgID, slug)
	if err != nil {
		return 0, fmt.Errorf("overlay: purge fitout_tenant_overlays for %q: %w", slug, err)
	}
	return tag.RowsAffected(), nil
}

// PurgeOrgTenantOverlays deletes all Layer 3 Tenant Overlays for (orgID, slug) across all spaces
// and returns the number of deleted rows.
func (s *Store) PurgeOrgTenantOverlays(ctx context.Context, orgID, slug string) (int64, error) {
	if s == nil || s.pool == nil {
		return 0, fmt.Errorf("%w: overlay store not initialized", ErrInvalidInput)
	}
	orgID = strings.TrimSpace(orgID)
	if orgID == "" {
		return 0, fmt.Errorf("%w: org_id is required", ErrInvalidInput)
	}
	slug = strings.TrimSpace(slug)
	if err := ValidateFitoutSlug(slug); err != nil {
		return 0, err
	}
	tag, err := s.pool.Exec(ctx, `
		DELETE FROM fitout_tenant_overlays
		WHERE org_id = $1::uuid AND fitout_slug = $2
	`, orgID, slug)
	if err != nil {
		return 0, fmt.Errorf("overlay: purge fitout_tenant_overlays for %q: %w", slug, err)
	}
	return tag.RowsAffected(), nil
}

// PutTenantOverlay replaces the Layer 3 Tenant Overlay patch document for (orgID, spaceID, fitoutSlug).
func (s *Store) PutTenantOverlay(ctx context.Context, in TenantOverlayInput) (*TenantOverlay, error) {
	if s == nil || s.pool == nil {
		return nil, fmt.Errorf("%w: overlay store not initialized", ErrInvalidInput)
	}
	orgID := strings.TrimSpace(in.OrgID)
	if orgID == "" {
		return nil, fmt.Errorf("%w: org_id is required", ErrInvalidInput)
	}
	slug := strings.TrimSpace(in.FitoutSlug)
	if err := ValidateFitoutSlug(slug); err != nil {
		return nil, err
	}
	if _, err := s.GetBundle(ctx, slug); err != nil {
		return nil, err
	}
	patchNorm, err := NormalizeJSONMap(in.Patch)
	if err != nil {
		return nil, err
	}
	patchRaw, err := json.Marshal(patchNorm)
	if err != nil {
		return nil, fmt.Errorf("overlay: marshal patch: %w", err)
	}
	spaceID := strings.TrimSpace(in.SpaceID)
	updatedBy := strings.TrimSpace(in.UpdatedBy)

	var out TenantOverlay
	var outPatchRaw []byte
	err = s.pool.QueryRow(ctx, `
		INSERT INTO fitout_tenant_overlays (org_id, space_id, fitout_slug, patch_json, updated_by)
		VALUES ($1::uuid, $2, $3, $4::jsonb, $5)
		ON CONFLICT (org_id, space_id, fitout_slug) DO UPDATE SET
			patch_json = EXCLUDED.patch_json,
			updated_by = EXCLUDED.updated_by,
			updated_at = now()
		RETURNING id::text, org_id::text, space_id, fitout_slug, patch_json, updated_by, created_at, updated_at
	`, orgID, spaceID, slug, string(patchRaw), updatedBy).Scan(
		&out.ID, &out.OrgID, &out.SpaceID, &out.FitoutSlug, &outPatchRaw, &out.UpdatedBy, &out.CreatedAt, &out.UpdatedAt,
	)
	if err != nil {
		return nil, fmt.Errorf("overlay: upsert fitout_tenant_overlays: %w", err)
	}
	out.Patch = decodeJSONMap(outPatchRaw)
	return &out, nil
}

// PatchTenantOverlay applies an RFC 7396 merge patch atomically onto the existing Layer 3 Tenant Overlay
// for (orgID, spaceID, fitoutSlug) using a PostgreSQL row-level FOR UPDATE lock to prevent lost updates.
// Explicit null values in the incoming patch are preserved in the stored overlay patch so they continue
// to delete Layer 2 defaults during composition.
func (s *Store) PatchTenantOverlay(ctx context.Context, in TenantOverlayInput) (*TenantOverlay, error) {
	if s == nil || s.pool == nil {
		return nil, fmt.Errorf("%w: overlay store not initialized", ErrInvalidInput)
	}
	orgID := strings.TrimSpace(in.OrgID)
	if orgID == "" {
		return nil, fmt.Errorf("%w: org_id is required", ErrInvalidInput)
	}
	slug := strings.TrimSpace(in.FitoutSlug)
	if err := ValidateFitoutSlug(slug); err != nil {
		return nil, err
	}
	if _, err := s.GetBundle(ctx, slug); err != nil {
		return nil, err
	}
	incoming, err := NormalizeJSONMap(in.Patch)
	if err != nil {
		return nil, err
	}
	spaceID := strings.TrimSpace(in.SpaceID)
	updatedBy := strings.TrimSpace(in.UpdatedBy)

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("overlay: begin patch tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `
		INSERT INTO fitout_tenant_overlays (org_id, space_id, fitout_slug, patch_json, updated_by)
		VALUES ($1::uuid, $2, $3, '{}'::jsonb, $4)
		ON CONFLICT (org_id, space_id, fitout_slug) DO NOTHING
	`, orgID, spaceID, slug, updatedBy); err != nil {
		return nil, fmt.Errorf("overlay: seed fitout_tenant_overlays row: %w", err)
	}

	var existingRaw []byte
	if err := tx.QueryRow(ctx, `
		SELECT patch_json
		FROM fitout_tenant_overlays
		WHERE org_id = $1::uuid AND space_id = $2 AND fitout_slug = $3
		FOR UPDATE
	`, orgID, spaceID, slug).Scan(&existingRaw); err != nil {
		return nil, fmt.Errorf("overlay: lock fitout_tenant_overlays row: %w", err)
	}

	mergedPatch := mergeOverlayPatchDocuments(decodeJSONMap(existingRaw), incoming)
	mergedRaw, err := json.Marshal(mergedPatch)
	if err != nil {
		return nil, fmt.Errorf("overlay: marshal merged patch: %w", err)
	}

	var out TenantOverlay
	var outPatchRaw []byte
	if err := tx.QueryRow(ctx, `
		UPDATE fitout_tenant_overlays
		SET patch_json = $4::jsonb,
		    updated_by = $5,
		    updated_at = now()
		WHERE org_id = $1::uuid AND space_id = $2 AND fitout_slug = $3
		RETURNING id::text, org_id::text, space_id, fitout_slug, patch_json, updated_by, created_at, updated_at
	`, orgID, spaceID, slug, string(mergedRaw), updatedBy).Scan(
		&out.ID, &out.OrgID, &out.SpaceID, &out.FitoutSlug, &outPatchRaw, &out.UpdatedBy, &out.CreatedAt, &out.UpdatedAt,
	); err != nil {
		return nil, fmt.Errorf("overlay: update fitout_tenant_overlays: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("overlay: commit patch tx: %w", err)
	}
	out.Patch = decodeJSONMap(outPatchRaw)
	return &out, nil
}

// mergeOverlayPatchDocuments combines two RFC 7396 patch documents while preserving explicit
// null tombstones so that PATCH can set a key to null to delete a Layer 2 default.
func mergeOverlayPatchDocuments(existing, incoming map[string]any) map[string]any {
	if len(incoming) == 0 {
		return cloneMap(existing)
	}
	if len(existing) == 0 {
		return cloneMap(incoming)
	}
	capHint := len(existing)
	if len(incoming) > capHint {
		capHint = len(incoming)
	}
	out := make(map[string]any, capHint)
	for k, ev := range existing {
		if _, overridden := incoming[k]; overridden {
			continue
		}
		out[k] = cloneValue(ev)
	}
	for k, v := range incoming {
		if v == nil {
			out[k] = nil
			continue
		}
		if vm, ok := v.(map[string]any); ok {
			if ev, exists := existing[k]; exists {
				if em, ok2 := ev.(map[string]any); ok2 {
					out[k] = mergeOverlayPatchDocuments(em, vm)
					continue
				}
			}
			out[k] = cloneMap(vm)
			continue
		}
		out[k] = cloneValue(v)
	}
	return out
}

// GetTenantOverlay retrieves the Layer 3 Tenant Overlay for (orgID, spaceID, fitoutSlug).
func (s *Store) GetTenantOverlay(ctx context.Context, orgID, spaceID, slug string) (*TenantOverlay, error) {
	if s == nil || s.pool == nil {
		return nil, fmt.Errorf("%w: overlay store not initialized", ErrInvalidInput)
	}
	orgID = strings.TrimSpace(orgID)
	if orgID == "" {
		return nil, fmt.Errorf("%w: org_id is required", ErrInvalidInput)
	}
	slug = strings.TrimSpace(slug)
	if err := ValidateFitoutSlug(slug); err != nil {
		return nil, err
	}
	var out TenantOverlay
	var patchRaw []byte
	err := s.pool.QueryRow(ctx, `
		SELECT id::text, org_id::text, space_id, fitout_slug, patch_json, updated_by, created_at, updated_at
		FROM fitout_tenant_overlays
		WHERE org_id = $1::uuid AND space_id = $2 AND fitout_slug = $3
	`, orgID, strings.TrimSpace(spaceID), slug).Scan(
		&out.ID, &out.OrgID, &out.SpaceID, &out.FitoutSlug, &patchRaw, &out.UpdatedBy, &out.CreatedAt, &out.UpdatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, ErrOverlayNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("overlay: select fitout_tenant_overlays: %w", err)
	}
	out.Patch = decodeJSONMap(patchRaw)
	return &out, nil
}

// ResetTenantOverlay performs a 1-click reset by deleting the Layer 3 Tenant Overlay for
// (orgID, spaceID, fitoutSlug). Returns true if an overlay existed and was deleted.
func (s *Store) ResetTenantOverlay(ctx context.Context, orgID, spaceID, slug string) (bool, error) {
	if s == nil || s.pool == nil {
		return false, fmt.Errorf("%w: overlay store not initialized", ErrInvalidInput)
	}
	orgID = strings.TrimSpace(orgID)
	if orgID == "" {
		return false, fmt.Errorf("%w: org_id is required", ErrInvalidInput)
	}
	slug = strings.TrimSpace(slug)
	if err := ValidateFitoutSlug(slug); err != nil {
		return false, err
	}
	if _, err := s.GetBundle(ctx, slug); err != nil {
		return false, err
	}
	tag, err := s.pool.Exec(ctx, `
		DELETE FROM fitout_tenant_overlays
		WHERE org_id = $1::uuid AND space_id = $2 AND fitout_slug = $3
	`, orgID, strings.TrimSpace(spaceID), slug)
	if err != nil {
		return false, fmt.Errorf("overlay: delete fitout_tenant_overlays: %w", err)
	}
	return tag.RowsAffected() > 0, nil
}

// GetEffectiveConfig computes the deterministic 3-layer merged configuration
// (Base <- Fit-Out Bundle <- Tenant Overlay) and provenance metadata for (orgID, spaceID, slug).
func (s *Store) GetEffectiveConfig(ctx context.Context, orgID, spaceID, slug string, hostBaseDefaults map[string]any) (*EffectiveConfig, error) {
	if s == nil || s.pool == nil {
		return nil, fmt.Errorf("%w: overlay store not initialized", ErrInvalidInput)
	}
	orgID = strings.TrimSpace(orgID)
	if orgID == "" {
		return nil, fmt.Errorf("%w: org_id is required", ErrInvalidInput)
	}
	bundle, err := s.GetBundle(ctx, slug)
	if err != nil {
		return nil, err
	}

	normHostBase := hostBaseDefaults
	if len(hostBaseDefaults) > 0 {
		var nErr error
		normHostBase, nErr = NormalizeJSONMap(hostBaseDefaults)
		if nErr != nil {
			return nil, nErr
		}
	}
	layer1 := MergePatch(normHostBase, bundle.BaseDefaults)

	var tenantPatch map[string]any
	var overlayUpdatedAt *time.Time
	ov, err := s.GetTenantOverlay(ctx, orgID, spaceID, bundle.Slug)
	if err != nil && !errors.Is(err, ErrOverlayNotFound) {
		return nil, err
	}
	if ov != nil {
		tenantPatch = ov.Patch
		t := ov.UpdatedAt
		overlayUpdatedAt = &t
	}

	res := ComposeThreeLayer(layer1, bundle.BundleConfig, tenantPatch)
	return &EffectiveConfig{
		Slug:             bundle.Slug,
		Version:          bundle.Version,
		DisplayName:      bundle.DisplayName,
		OrgID:            orgID,
		SpaceID:          strings.TrimSpace(spaceID),
		SchemaName:       bundle.SchemaName,
		Effective:        res.Effective,
		OverlayActive:    res.OverlayActive,
		OverriddenKeys:   res.OverriddenKeys,
		BundleUpdatedAt:  bundle.UpdatedAt,
		OverlayUpdatedAt: overlayUpdatedAt,
	}, nil
}

func decodeJSONMap(raw []byte) map[string]any {
	if len(raw) == 0 {
		return map[string]any{}
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil || m == nil {
		return map[string]any{}
	}
	return m
}
