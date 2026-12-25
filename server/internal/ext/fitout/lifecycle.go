package fitout

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/ext/overlay"
)

// Release represents an immutable revision record in fitout_releases.
type Release struct {
	ID                string             `json:"id"`
	FitoutSlug        string             `json:"fitout_slug"`
	Revision          int                `json:"revision"`
	Version           string             `json:"version"`
	Action            string             `json:"action"`
	BundleSHA256      string             `json:"bundle_sha256,omitempty"`
	Defaults          map[string]any     `json:"defaults"`
	Assets            map[string]any     `json:"assets"`
	Materialized      *MaterializeReport `json:"materialized,omitempty"`
	Manifest          map[string]any     `json:"manifest"`
	SignatureVerified bool               `json:"signature_verified"`
	SignatureKeyID    string             `json:"signature_key_id,omitempty"`
	SchemaName        string             `json:"schema_name,omitempty"`
	Actor             string             `json:"actor,omitempty"`
	CreatedAt         time.Time          `json:"created_at"`
}

// PlanInput defines parameters for side-effect-free Fit-Out dry-run planning and compatibility checks.
type PlanInput struct {
	OrgID                string
	SpaceID              string
	Slug                 string
	Version              string
	Defaults             map[string]any
	Assets               FitoutAssets
	RequiresCoreVersion  string
	RequiredCapabilities []string
	RequiresPlugins      []string
	ActivePlugins        map[string]bool
}

// InstallInput defines parameters for an atomic Fit-Out install or upgrade.
type InstallInput struct {
	OrgID                string
	SpaceID              string
	Slug                 string
	Version              string
	DisplayName          string
	BaseDefaults         map[string]any
	Defaults             map[string]any
	Assets               FitoutAssets
	Manifest             map[string]any
	RequiresCoreVersion  string
	RequiredCapabilities []string
	RequiresPlugins      []string
	ActivePlugins        map[string]bool
	Spec                 *Spec
	ArchiveFiles         map[string][]byte
	BundleSHA256         string
	SignatureVerified    bool
	SignatureKeyID       string
	ProvisionSchema      bool
	Actor                string
}

// InstallResult is returned after a successful atomic Fit-Out install or upgrade.
type InstallResult struct {
	Bundle       overlay.FitoutBundle `json:"bundle"`
	Release      Release              `json:"release"`
	Plan         TransitionPlan       `json:"plan"`
	Materialized *MaterializeReport   `json:"materialized,omitempty"`
}

// RollbackResult is returned after a successful 1-click Fit-Out rollback.
type RollbackResult struct {
	TargetRevision int                  `json:"target_revision"`
	Bundle         overlay.FitoutBundle `json:"bundle"`
	Release        Release              `json:"release"`
	Plan           TransitionPlan       `json:"plan"`
}

// UninstallResult is returned after uninstalling a Fit-Out bundle.
type UninstallResult struct {
	Slug           string   `json:"slug"`
	Removed        bool     `json:"removed"`
	OverlaysPurged int64    `json:"overlays_purged"`
	Release        *Release `json:"release,omitempty"`
}

// LifecycleStore manages PG17 Fit-Out release history (fitout_releases) and orchestrates
// atomic installs, dry-run planning, 1-click rollbacks, and uninstalls via overlay.Store.
// All SQL executed directly by LifecycleStore is strictly scoped to fitout_releases.
type LifecycleStore struct {
	pool               *pgxpool.Pool
	overlayStore       *overlay.Store
	mu                 sync.RWMutex
	materializer       AssetMaterializer
	coreVersion        string
	capabilityResolver func() map[string]bool
}

// NewLifecycleStore creates a LifecycleStore backed by pool and overlayStore.
func NewLifecycleStore(pool *pgxpool.Pool, overlayStore *overlay.Store) *LifecycleStore {
	if overlayStore == nil && pool != nil {
		overlayStore = overlay.NewStore(pool)
	}
	return &LifecycleStore{
		pool:         pool,
		overlayStore: overlayStore,
		coreVersion:  config.Version,
	}
}

// WithMaterializer attaches an optional Layer 3 AssetMaterializer and returns s for chaining.
func (s *LifecycleStore) WithMaterializer(m AssetMaterializer) *LifecycleStore {
	s.SetMaterializer(m)
	return s
}

// SetMaterializer attaches or clears the optional Layer 3 AssetMaterializer.
func (s *LifecycleStore) SetMaterializer(m AssetMaterializer) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.materializer = m
	s.mu.Unlock()
}

// WithCoreVersion overrides the host core version used during compatibility pre-checks.
func (s *LifecycleStore) WithCoreVersion(v string) *LifecycleStore {
	s.SetCoreVersion(v)
	return s
}

// SetCoreVersion sets the host core version used during compatibility pre-checks.
func (s *LifecycleStore) SetCoreVersion(v string) {
	if s == nil {
		return
	}
	s.mu.Lock()
	if trimmed := strings.TrimSpace(v); trimmed != "" {
		s.coreVersion = trimmed
	} else {
		s.coreVersion = config.Version
	}
	s.mu.Unlock()
}

// WithCapabilityResolver configures the dynamic host capability provider for compatibility pre-checks.
func (s *LifecycleStore) WithCapabilityResolver(fn func() map[string]bool) *LifecycleStore {
	s.SetCapabilityResolver(fn)
	return s
}

// SetCapabilityResolver sets the dynamic host capability provider for compatibility pre-checks.
func (s *LifecycleStore) SetCapabilityResolver(fn func() map[string]bool) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.capabilityResolver = fn
	s.mu.Unlock()
}

func (s *LifecycleStore) getMaterializer() AssetMaterializer {
	if s == nil {
		return nil
	}
	s.mu.RLock()
	m := s.materializer
	s.mu.RUnlock()
	return m
}

// CheckCompatibility verifies requires_core_version and required_capabilities against the live host.
func (s *LifecycleStore) CheckCompatibility(req CompatibilityInput) error {
	hostVer := config.Version
	var capResolver func() map[string]bool
	if s != nil {
		s.mu.RLock()
		if strings.TrimSpace(s.coreVersion) != "" {
			hostVer = s.coreVersion
		}
		capResolver = s.capabilityResolver
		s.mu.RUnlock()
	}
	var activeCaps map[string]bool
	if capResolver != nil {
		activeCaps = capResolver()
	}
	return CheckCompatibility(hostVer, activeCaps, req)
}

// Plan computes a side-effect-free TransitionPlan comparing the currently installed bundle
// and caller's Layer 5 Tenant Overlay against incomingVersion and incomingDefaults.
func (s *LifecycleStore) Plan(
	ctx context.Context,
	orgID, spaceID, slug, incomingVersion string,
	incomingDefaults map[string]any,
	assets FitoutAssets,
) (*TransitionPlan, error) {
	return s.PlanWithSpec(ctx, PlanInput{
		OrgID:    orgID,
		SpaceID:  spaceID,
		Slug:     slug,
		Version:  incomingVersion,
		Defaults: incomingDefaults,
		Assets:   assets,
	})
}

// PlanWithSpec validates host compatibility (requires_core_version & required_capabilities)
// fail-closed and computes a side-effect-free TransitionPlan.
func (s *LifecycleStore) PlanWithSpec(ctx context.Context, in PlanInput) (*TransitionPlan, error) {
	if s == nil || s.overlayStore == nil {
		return nil, fmt.Errorf("%w: lifecycle store not initialized", ErrInvalidInput)
	}
	slug := strings.TrimSpace(in.Slug)
	if err := overlay.ValidateFitoutSlug(slug); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	incomingVersion := strings.TrimSpace(in.Version)
	if incomingVersion == "" {
		return nil, fmt.Errorf("%w: version is required", ErrInvalidInput)
	}
	if len(in.RequiresPlugins) > 0 {
		normPlugins, err := normalizeAndValidateRequiresPlugins(slug, in.RequiresPlugins)
		if err != nil {
			return nil, err
		}
		in.RequiresPlugins = normPlugins
	}
	if err := s.CheckCompatibility(CompatibilityInput{
		RequiresCoreVersion:  in.RequiresCoreVersion,
		RequiredCapabilities: in.RequiredCapabilities,
		RequiresPlugins:      in.RequiresPlugins,
		ActivePlugins:        in.ActivePlugins,
	}); err != nil {
		return nil, err
	}
	normDefaults, err := overlay.NormalizeJSONMap(in.Defaults)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}

	var curBundle *overlay.FitoutBundle
	b, err := s.overlayStore.GetBundle(ctx, slug)
	if err == nil {
		curBundle = b
	} else if !errors.Is(err, overlay.ErrBundleNotFound) {
		return nil, err
	}

	var tenantPatch map[string]any
	if strings.TrimSpace(in.OrgID) != "" {
		ov, ovErr := s.overlayStore.GetTenantOverlay(ctx, in.OrgID, in.SpaceID, slug)
		if ovErr == nil && ov != nil {
			tenantPatch = ov.Patch
		} else if ovErr != nil && !errors.Is(ovErr, overlay.ErrOverlayNotFound) {
			return nil, ovErr
		}
	}

	plan := PlanTransition(curBundle, incomingVersion, normDefaults, tenantPatch, in.Assets.Summary())
	plan.Slug = slug
	return &plan, nil
}

// InstallOrUpgrade atomically updates Layer 2 defaults via overlay.Store (never touching Layer 5
// Tenant Overlays), optionally provisions app_<slug> schema isolation, and appends a sequential
// immutable release record to fitout_releases.
func (s *LifecycleStore) InstallOrUpgrade(ctx context.Context, in InstallInput) (*InstallResult, error) {
	if s == nil || s.pool == nil || s.overlayStore == nil {
		return nil, fmt.Errorf("%w: lifecycle store not initialized", ErrInvalidInput)
	}
	slug := strings.TrimSpace(in.Slug)
	if err := overlay.ValidateFitoutSlug(slug); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	version := strings.TrimSpace(in.Version)
	if version == "" {
		return nil, fmt.Errorf("%w: version is required", ErrInvalidInput)
	}
	reqCoreVer := strings.TrimSpace(in.RequiresCoreVersion)
	reqCaps := in.RequiredCapabilities
	reqPlugins := in.RequiresPlugins
	if in.Spec != nil {
		if reqCoreVer == "" {
			reqCoreVer = strings.TrimSpace(in.Spec.RequiresCoreVersion)
		}
		if len(reqCaps) == 0 && len(in.Spec.RequiredCapabilities) > 0 {
			reqCaps = in.Spec.RequiredCapabilities
		}
		if len(reqPlugins) == 0 && len(in.Spec.RequiresPlugins) > 0 {
			reqPlugins = in.Spec.RequiresPlugins
		}
	}
	if len(reqPlugins) > 0 {
		normPlugins, err := normalizeAndValidateRequiresPlugins(slug, reqPlugins)
		if err != nil {
			return nil, err
		}
		reqPlugins = normPlugins
	}
	if err := s.CheckCompatibility(CompatibilityInput{
		RequiresCoreVersion:  reqCoreVer,
		RequiredCapabilities: reqCaps,
		RequiresPlugins:      reqPlugins,
		ActivePlugins:        in.ActivePlugins,
	}); err != nil {
		return nil, err
	}

	normDefaults, err := overlay.NormalizeJSONMap(in.Defaults)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}

	var preProvisionedSchema string
	if in.ProvisionSchema {
		iso, err := overlay.EnsureAppSchemaIsolation(ctx, s.pool, slug)
		if err != nil {
			return nil, err
		}
		preProvisionedSchema = iso.SchemaName
	}

	var matReport *MaterializeReport
	if mat := s.getMaterializer(); mat != nil && len(in.ArchiveFiles) > 0 {
		spec := Spec{
			SchemaVersion:        SpecSchemaVersion,
			Slug:                 slug,
			Version:              version,
			Name:                 LocalizedText{EN: in.DisplayName},
			RequiresCoreVersion:  reqCoreVer,
			RequiredCapabilities: reqCaps,
			RequiresPlugins:      reqPlugins,
			Defaults:             normDefaults,
			Assets:               in.Assets,
		}
		if in.Spec != nil {
			spec = *in.Spec
			spec.Slug = slug
			spec.Version = version
			if len(spec.Defaults) == 0 && len(normDefaults) > 0 {
				spec.Defaults = normDefaults
			}
		}
		rep, err := mat.Materialize(ctx, MaterializeRequest{
			OrgID:   strings.TrimSpace(in.OrgID),
			SpaceID: strings.TrimSpace(in.SpaceID),
			Slug:    slug,
			Version: version,
			Actor:   strings.TrimSpace(in.Actor),
			Spec:    spec,
			Files:   in.ArchiveFiles,
		})
		if err != nil {
			return nil, fmt.Errorf("fitout: materialize assets for %q: %w", slug, err)
		}
		matReport = rep.Normalize()
	}

	var tenantPatch map[string]any
	if strings.TrimSpace(in.OrgID) != "" {
		if ov, ovErr := s.overlayStore.GetTenantOverlay(ctx, in.OrgID, in.SpaceID, slug); ovErr == nil && ov != nil {
			tenantPatch = ov.Patch
		}
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("fitout: begin install tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext($1))`, "fitout_release:"+slug); err != nil {
		return nil, fmt.Errorf("fitout: acquire release lock: %w", err)
	}

	var curBundle *overlay.FitoutBundle
	if b, bErr := s.overlayStore.GetBundleTx(ctx, tx, slug); bErr == nil {
		curBundle = b
	} else if !errors.Is(bErr, overlay.ErrBundleNotFound) {
		return nil, bErr
	}
	plan := PlanTransition(curBundle, version, normDefaults, tenantPatch, in.Assets.Summary())

	bundle, err := s.overlayStore.InstallOrUpgradeBundleTx(ctx, tx, overlay.BundleUpsertInput{
		Slug:         slug,
		Version:      version,
		DisplayName:  in.DisplayName,
		BaseDefaults: in.BaseDefaults,
		BundleConfig: normDefaults,
	}, preProvisionedSchema)
	if err != nil {
		return nil, err
	}

	action := plan.Action
	if action == ActionDowngrade || action == ActionReinstall {
		action = ActionUpgrade
	}
	assetsMap := in.Assets.ToMap()
	if matReport != nil {
		assetsMap["materialized"] = matReport.ToMap()
	}
	rel, err := s.appendReleaseTx(ctx, tx, releaseWriteInput{
		FitoutSlug:        slug,
		Version:           bundle.Version,
		Action:            action,
		BundleSHA256:      strings.TrimSpace(in.BundleSHA256),
		Defaults:          bundle.BundleConfig,
		Assets:            assetsMap,
		Manifest:          in.Manifest,
		SignatureVerified: in.SignatureVerified,
		SignatureKeyID:    strings.TrimSpace(in.SignatureKeyID),
		SchemaName:        bundle.SchemaName,
		Actor:             strings.TrimSpace(in.Actor),
	})
	if err != nil {
		return nil, err
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("fitout: commit install tx: %w", err)
	}

	return &InstallResult{
		Bundle:       *bundle,
		Release:      *rel,
		Plan:         plan,
		Materialized: matReport,
	}, nil
}

// ListReleases returns the release history for slug ordered by revision descending.
func (s *LifecycleStore) ListReleases(ctx context.Context, slug string) ([]Release, error) {
	if s == nil || s.pool == nil {
		return nil, fmt.Errorf("%w: lifecycle store not initialized", ErrInvalidInput)
	}
	slug = strings.TrimSpace(slug)
	if err := overlay.ValidateFitoutSlug(slug); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	return listReleasesQuery(ctx, s.pool, slug)
}

type releaseQueryer interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

func listReleasesQuery(ctx context.Context, q releaseQueryer, slug string) ([]Release, error) {
	rows, err := q.Query(ctx, `
		SELECT id::text, fitout_slug, revision, version, action, bundle_sha256,
		       defaults_json, assets_json, manifest_json, signature_verified,
		       signature_key_id, schema_name, actor, created_at
		FROM fitout_releases
		WHERE fitout_slug = $1
		ORDER BY revision DESC
	`, slug)
	if err != nil {
		return nil, fmt.Errorf("fitout: list fitout_releases for %q: %w", slug, err)
	}
	defer rows.Close()

	out := make([]Release, 0)
	for rows.Next() {
		rel, err := scanReleaseRow(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *rel)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("fitout: iterate fitout_releases: %w", err)
	}
	return out, nil
}

// Rollback restores a previous release's version and Layer 2 defaults via overlay.Store
// and records a new action='rollback' revision in fitout_releases atomically inside a single
// advisory-locked PostgreSQL transaction.
// Layer 5 Tenant Overlays in fitout_tenant_overlays are NEVER modified or deleted.
// If targetRevision <= 0, the most recent prior non-uninstall revision is selected automatically.
func (s *LifecycleStore) Rollback(ctx context.Context, orgID, spaceID, slug string, targetRevision int, actor string) (*RollbackResult, error) {
	if s == nil || s.pool == nil || s.overlayStore == nil {
		return nil, fmt.Errorf("%w: lifecycle store not initialized", ErrInvalidInput)
	}
	slug = strings.TrimSpace(slug)
	if err := overlay.ValidateFitoutSlug(slug); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}

	var tenantPatch map[string]any
	if strings.TrimSpace(orgID) != "" {
		if ov, ovErr := s.overlayStore.GetTenantOverlay(ctx, orgID, spaceID, slug); ovErr == nil && ov != nil {
			tenantPatch = ov.Patch
		}
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("fitout: begin rollback tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext($1))`, "fitout_release:"+slug); err != nil {
		return nil, fmt.Errorf("fitout: acquire release lock: %w", err)
	}

	releases, err := listReleasesQuery(ctx, tx, slug)
	if err != nil {
		return nil, err
	}
	if len(releases) == 0 {
		return nil, fmt.Errorf("%w: no releases found for %q", ErrReleaseNotFound, slug)
	}

	var target *Release
	if targetRevision > 0 {
		for i := range releases {
			if releases[i].Revision == targetRevision {
				if releases[i].Action == ActionUninstall {
					return nil, fmt.Errorf("%w: revision %d is an uninstall marker", ErrNoRollbackTarget, targetRevision)
				}
				target = &releases[i]
				break
			}
		}
		if target == nil {
			return nil, fmt.Errorf("%w: revision %d for %q", ErrReleaseNotFound, targetRevision, slug)
		}
	} else {
		latest := releases[0]
		// Prefer the latest prior non-uninstall release with a distinct version, or fall back to
		// the immediately preceding non-uninstall release if all revisions share the same version.
		var fallback *Release
		for i := 1; i < len(releases); i++ {
			if releases[i].Action == ActionUninstall {
				continue
			}
			if fallback == nil {
				fallback = &releases[i]
			}
			if releases[i].Version != latest.Version {
				target = &releases[i]
				break
			}
		}
		if target == nil {
			target = fallback
		}
		if target == nil {
			return nil, fmt.Errorf("%w: only one release exists for %q", ErrNoRollbackTarget, slug)
		}
	}

	var curBundle *overlay.FitoutBundle
	var baseDefaults map[string]any
	var displayName string
	if cur, bErr := s.overlayStore.GetBundleTx(ctx, tx, slug); bErr == nil && cur != nil {
		curBundle = cur
		baseDefaults = cur.BaseDefaults
		displayName = cur.DisplayName
	} else if bErr != nil && !errors.Is(bErr, overlay.ErrBundleNotFound) {
		return nil, bErr
	}

	plan := PlanTransition(curBundle, target.Version, target.Defaults, tenantPatch, assetsFromMap(target.Assets).Summary())
	plan.Action = ActionRollback

	bundle, err := s.overlayStore.InstallOrUpgradeBundleTx(ctx, tx, overlay.BundleUpsertInput{
		Slug:         slug,
		Version:      target.Version,
		DisplayName:  displayName,
		BaseDefaults: baseDefaults,
		BundleConfig: target.Defaults,
	}, target.SchemaName)
	if err != nil {
		return nil, err
	}

	rel, err := s.appendReleaseTx(ctx, tx, releaseWriteInput{
		FitoutSlug:        slug,
		Version:           target.Version,
		Action:            ActionRollback,
		BundleSHA256:      target.BundleSHA256,
		Defaults:          target.Defaults,
		Assets:            target.Assets,
		Manifest:          target.Manifest,
		SignatureVerified: target.SignatureVerified,
		SignatureKeyID:    target.SignatureKeyID,
		SchemaName:        bundle.SchemaName,
		Actor:             strings.TrimSpace(actor),
	})
	if err != nil {
		return nil, err
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("fitout: commit rollback tx: %w", err)
	}

	return &RollbackResult{
		TargetRevision: target.Revision,
		Bundle:         *bundle,
		Release:        *rel,
		Plan:           plan,
	}, nil
}

// Uninstall removes the active Fit-Out bundle via overlay.Store atomically, optionally purges only
// the calling org's tenant overlays (never affecting other organizations or purge_overlays=false),
// and appends a clean uninstall audit record to fitout_releases when removed.
func (s *LifecycleStore) Uninstall(ctx context.Context, orgID, slug string, purgeTenantOverlay bool, actor string) (*UninstallResult, error) {
	if s == nil || s.pool == nil || s.overlayStore == nil {
		return nil, fmt.Errorf("%w: lifecycle store not initialized", ErrInvalidInput)
	}
	slug = strings.TrimSpace(slug)
	if err := overlay.ValidateFitoutSlug(slug); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("fitout: begin uninstall tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext($1))`, "fitout_release:"+slug); err != nil {
		return nil, fmt.Errorf("fitout: acquire release lock: %w", err)
	}

	var prevVersion string
	var prevSchema string
	if cur, bErr := s.overlayStore.GetBundleTx(ctx, tx, slug); bErr == nil && cur != nil {
		prevVersion = cur.Version
		prevSchema = cur.SchemaName
	} else if bErr != nil && !errors.Is(bErr, overlay.ErrBundleNotFound) {
		return nil, bErr
	}

	var purged int64
	if purgeTenantOverlay && strings.TrimSpace(orgID) != "" {
		n, err := s.overlayStore.PurgeOrgTenantOverlaysTx(ctx, tx, orgID, slug)
		if err != nil {
			return nil, err
		}
		purged = n
	}

	removed, err := s.overlayStore.DeleteFitoutBundleTx(ctx, tx, slug)
	if err != nil {
		return nil, err
	}

	var rel *Release
	if removed {
		r, err := s.appendReleaseTx(ctx, tx, releaseWriteInput{
			FitoutSlug: slug,
			Version:    prevVersion,
			Action:     ActionUninstall,
			SchemaName: prevSchema,
			Actor:      strings.TrimSpace(actor),
		})
		if err != nil {
			return nil, err
		}
		rel = r
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("fitout: commit uninstall tx: %w", err)
	}

	// Fail-closed: revoke LOGIN credentials on role_app_<slug> after uninstall (preserving app_<slug> data).
	if removed && strings.TrimSpace(prevSchema) != "" {
		if err := overlay.RevokeAppSchemaLogin(ctx, s.pool, slug); err != nil {
			return nil, fmt.Errorf("fitout: revoke app schema login for %q: %w", slug, err)
		}
	}
	if removed {
		if cleaner, ok := s.getMaterializer().(FitoutUICleaner); ok {
			cleaner.UnregisterFitoutUI(ctx, slug)
		}
	}

	return &UninstallResult{
		Slug:           slug,
		Removed:        removed,
		OverlaysPurged: purged,
		Release:        rel,
	}, nil
}

type releaseWriteInput struct {
	FitoutSlug        string
	Version           string
	Action            string
	BundleSHA256      string
	Defaults          map[string]any
	Assets            map[string]any
	Manifest          map[string]any
	SignatureVerified bool
	SignatureKeyID    string
	SchemaName        string
	Actor             string
}

func (s *LifecycleStore) appendReleaseTx(ctx context.Context, tx pgx.Tx, in releaseWriteInput) (*Release, error) {
	defaultsRaw, err := marshalMapOrEmpty(in.Defaults)
	if err != nil {
		return nil, fmt.Errorf("fitout: marshal release defaults: %w", err)
	}
	assetsRaw, err := marshalMapOrEmpty(in.Assets)
	if err != nil {
		return nil, fmt.Errorf("fitout: marshal release assets: %w", err)
	}
	manifestRaw, err := marshalMapOrEmpty(in.Manifest)
	if err != nil {
		return nil, fmt.Errorf("fitout: marshal release manifest: %w", err)
	}

	var nextRev int
	if err := tx.QueryRow(ctx, `
		SELECT COALESCE(MAX(revision), 0) + 1
		FROM fitout_releases
		WHERE fitout_slug = $1
	`, in.FitoutSlug).Scan(&nextRev); err != nil {
		return nil, fmt.Errorf("fitout: compute next revision: %w", err)
	}

	row := tx.QueryRow(ctx, `
		INSERT INTO fitout_releases (
			fitout_slug, revision, version, action, bundle_sha256,
			defaults_json, assets_json, manifest_json, signature_verified,
			signature_key_id, schema_name, actor
		)
		VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9, $10, $11, $12)
		RETURNING id::text, fitout_slug, revision, version, action, bundle_sha256,
		          defaults_json, assets_json, manifest_json, signature_verified,
		          signature_key_id, schema_name, actor, created_at
	`, in.FitoutSlug, nextRev, in.Version, in.Action, in.BundleSHA256,
		defaultsRaw, assetsRaw, manifestRaw, in.SignatureVerified,
		in.SignatureKeyID, in.SchemaName, in.Actor)

	return scanReleaseRow(row)
}

type rowScanner interface {
	Scan(dest ...any) error
}

func scanReleaseRow(sc rowScanner) (*Release, error) {
	var r Release
	var defaultsRaw, assetsRaw, manifestRaw []byte
	if err := sc.Scan(
		&r.ID, &r.FitoutSlug, &r.Revision, &r.Version, &r.Action, &r.BundleSHA256,
		&defaultsRaw, &assetsRaw, &manifestRaw, &r.SignatureVerified,
		&r.SignatureKeyID, &r.SchemaName, &r.Actor, &r.CreatedAt,
	); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrReleaseNotFound
		}
		return nil, fmt.Errorf("fitout: scan fitout_releases row: %w", err)
	}
	r.Defaults = decodeJSONMapOrEmpty(defaultsRaw)
	r.Assets = decodeJSONMapOrEmpty(assetsRaw)
	if rawMat, ok := r.Assets["materialized"]; ok {
		r.Materialized = materializeReportFromAny(rawMat)
		delete(r.Assets, "materialized")
	}
	r.Manifest = decodeJSONMapOrEmpty(manifestRaw)
	return &r, nil
}

func marshalMapOrEmpty(m map[string]any) (string, error) {
	if len(m) == 0 {
		return "{}", nil
	}
	b, err := json.Marshal(m)
	if err != nil {
		return "", err
	}
	return string(b), nil
}

func decodeJSONMapOrEmpty(raw []byte) map[string]any {
	if len(raw) == 0 {
		return map[string]any{}
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil || m == nil {
		return map[string]any{}
	}
	return m
}

func assetsFromMap(m map[string]any) FitoutAssets {
	if len(m) == 0 {
		return FitoutAssets{}
	}
	b, err := json.Marshal(m)
	if err != nil {
		return FitoutAssets{}
	}
	var a FitoutAssets
	_ = json.Unmarshal(b, &a)
	return a
}
