package fitout

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/ext/overlay"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// Release represents an immutable revision record in fitout_releases.
type Release struct {
	ID                string             `json:"id"`
	OrgID             string             `json:"org_id,omitempty"`
	FitoutSlug        string             `json:"fitout_slug"`
	Revision          int                `json:"revision"`
	Version           string             `json:"version"`
	Action            string             `json:"action"`
	BundleSHA256      string             `json:"bundle_sha256,omitempty"`
	BlobKey           string             `json:"blob_key,omitempty"`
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
	Spec                 *Spec
	ArchiveFiles         map[string][]byte
	Ontology             *extsdk.OntologySchema
	ForceOverwriteDrift  bool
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
	RawArchive           []byte
	BundleSHA256         string
	SignatureVerified    bool
	SignatureKeyID       string
	ProvisionSchema      bool
	ForceOverwriteDrift  bool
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
	Materialized   *MaterializeReport   `json:"materialized,omitempty"`
}

// UninstallResult is returned after uninstalling a Fit-Out bundle.
type UninstallResult struct {
	Slug              string   `json:"slug"`
	Removed           bool     `json:"removed"`
	OverlaysPurged    int64    `json:"overlays_purged"`
	AssetsDeactivated int      `json:"assets_deactivated,omitempty"`
	Release           *Release `json:"release,omitempty"`
}

// LifecycleStore manages PG17 Fit-Out release history (fitout_releases) and asset drift baselines
// (fitout_asset_ledger), persisting verified .fdbpkg archives in L2 BlobStore and orchestrating
// atomic installs, dry-run planning, real asset rollbacks, and multi-tenant safe uninstalls.
// All SQL executed directly by LifecycleStore is strictly scoped to fitout_releases, fitout_asset_ledger,
// and shared Layer 1 identity/space_grants tables.
type LifecycleStore struct {
	pool               *pgxpool.Pool
	overlayStore       *overlay.Store
	mu                 sync.RWMutex
	slugMu             sync.Mutex
	slugLocks          map[string]*sync.Mutex
	materializer       AssetMaterializer
	blobStore          drivers.BlobStore
	fallbackBlobStore  drivers.BlobStore
	coreVersion        string
	capabilityResolver func() map[string]bool
}

// NewLifecycleStore creates a LifecycleStore backed by pool and overlayStore.
func NewLifecycleStore(pool *pgxpool.Pool, overlayStore *overlay.Store) *LifecycleStore {
	if overlayStore == nil && pool != nil {
		overlayStore = overlay.NewStore(pool)
	}
	lc := &LifecycleStore{
		pool:              pool,
		overlayStore:      overlayStore,
		slugLocks:         make(map[string]*sync.Mutex),
		fallbackBlobStore: newInMemoryCASBlobStore(),
		coreVersion:       config.Version,
	}
	if overlayStore != nil {
		overlayStore.SetOnInvalidate(func(evt overlay.InvalidationEvent) {
			if evt.Scope == "tenant" {
				ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				defer cancel()
				_ = lc.SyncTenantOntologyOverlay(ctx, evt.OrgID, evt.SpaceID, evt.Slug)
			}
		})
	}
	return lc
}

func (s *LifecycleStore) lockSlug(slug string) func() {
	if s == nil {
		return func() {}
	}
	key := strings.TrimSpace(slug)
	s.slugMu.Lock()
	if s.slugLocks == nil {
		s.slugLocks = make(map[string]*sync.Mutex)
	}
	m, ok := s.slugLocks[key]
	if !ok {
		m = &sync.Mutex{}
		s.slugLocks[key] = m
	}
	s.slugMu.Unlock()
	m.Lock()
	return m.Unlock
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

// WithBlobStore attaches an L2 BlobStore for content-addressed .fdbpkg archive persistence.
func (s *LifecycleStore) WithBlobStore(bs drivers.BlobStore) *LifecycleStore {
	s.SetBlobStore(bs)
	return s
}

// SetBlobStore sets or updates the L2 BlobStore used for historical .fdbpkg archive retention.
func (s *LifecycleStore) SetBlobStore(bs drivers.BlobStore) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.blobStore = bs
	s.mu.Unlock()
}

func (s *LifecycleStore) effectiveBlobStore() drivers.BlobStore {
	if s == nil {
		return nil
	}
	s.mu.RLock()
	bs := s.blobStore
	fb := s.fallbackBlobStore
	s.mu.RUnlock()
	if bs != nil {
		return bs
	}
	return fb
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

// SyncTenantOntologyOverlay recomputes and deploys the effective OntologySchema
// (Base L4 Ontology <- L5 Tenant Overlay) whenever a tenant overlay changes.
func (s *LifecycleStore) SyncTenantOntologyOverlay(ctx context.Context, orgID, spaceID, slug string) error {
	if s == nil || s.pool == nil || s.overlayStore == nil {
		return nil
	}
	slug = strings.TrimSpace(slug)
	orgID = strings.TrimSpace(orgID)
	spaceID = strings.TrimSpace(spaceID)
	if slug == "" || orgID == "" {
		return nil
	}
	txMat, ok := s.getMaterializer().(TransactionalAssetMaterializer)
	if !ok || txMat == nil {
		return nil
	}

	baseSchema, err := s.loadActiveBaseOntology(ctx, s.pool, orgID, spaceID, slug, "")
	if err != nil || baseSchema == nil {
		return err
	}

	var tenantPatch map[string]any
	if ov, ovErr := s.overlayStore.GetTenantOverlay(ctx, orgID, spaceID, slug); ovErr == nil && ov != nil {
		tenantPatch = ov.Patch
	}
	effective, _, err := ApplyTenantOntologyOverlay(baseSchema, tenantPatch)
	if err != nil {
		return err
	}
	return txMat.ApplyEffectiveOntology(ctx, orgID, spaceID, slug, "", effective)
}

func (s *LifecycleStore) loadActiveBaseOntology(
	ctx context.Context,
	q releaseQueryer,
	orgID, spaceID, slug, hintNamespace string,
) (*extsdk.OntologySchema, error) {
	rels, err := listReleasesForOrgQuery(ctx, q, orgID, slug)
	if err == nil && len(rels) > 0 && rels[0].Action != ActionUninstall && rels[0].BlobKey != "" {
		if extracted, spec, _, lErr := s.loadArchivedRelease(ctx, rels[0].BlobKey); lErr == nil {
			if ont, _, oErr := ResolveArchiveOntology(extracted, spec); oErr == nil && ont != nil {
				return ont, nil
			}
		}
	}
	if txMat, ok := s.getMaterializer().(TransactionalAssetMaterializer); ok && txMat != nil {
		return txMat.GetDeployedBaseOntology(ctx, orgID, spaceID, slug, hintNamespace)
	}
	return nil, nil
}

func resolveIncomingOntology(spec *Spec, files map[string][]byte, explicit *extsdk.OntologySchema) (*extsdk.OntologySchema, error) {
	if explicit != nil {
		return explicit, nil
	}
	if len(files) == 0 {
		return nil, nil
	}
	ont, _, err := ResolveArchiveOntology(&ExtractedArchive{Files: files}, spec)
	if err != nil {
		return nil, err
	}
	return ont, nil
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
// fail-closed and computes a side-effect-free TransitionPlan including OntologyDiff,
// Day-2 L5 asset customization drifts, and secret readiness status.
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
	if in.Spec != nil {
		if in.RequiresCoreVersion == "" {
			in.RequiresCoreVersion = in.Spec.RequiresCoreVersion
		}
		if len(in.RequiredCapabilities) == 0 {
			in.RequiredCapabilities = in.Spec.RequiredCapabilities
		}
		if len(in.RequiresPlugins) == 0 {
			in.RequiresPlugins = in.Spec.RequiresPlugins
		}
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

	curBundle, err := s.resolveCurrentOrgBundle(ctx, s.pool, strings.TrimSpace(in.OrgID), slug)
	if err != nil {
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

	effSpec := buildEffectiveSpec(slug, incomingVersion, "", in.RequiresCoreVersion, in.RequiredCapabilities, in.RequiresPlugins, normDefaults, in.Assets, in.Spec)
	incOnt, err := resolveIncomingOntology(&effSpec, in.ArchiveFiles, in.Ontology)
	if err != nil {
		return nil, err
	}
	var curOnt *extsdk.OntologySchema
	if curBundle != nil && s.pool != nil {
		hintNS := ""
		if incOnt != nil {
			hintNS = incOnt.Namespace
		}
		curOnt, _ = s.loadActiveBaseOntology(ctx, s.pool, strings.TrimSpace(in.OrgID), strings.TrimSpace(in.SpaceID), slug, hintNS)
	}

	plan := PlanTransitionWithOntology(curBundle, incomingVersion, normDefaults, tenantPatch, effSpec.Assets.Summary(), curOnt, incOnt)
	plan.Slug = slug

	if txMat, ok := s.getMaterializer().(TransactionalAssetMaterializer); ok && txMat != nil && s.pool != nil {
		ledgerEntries, lErr := listAssetLedgerQuery(ctx, s.pool, strings.TrimSpace(in.OrgID), slug)
		if lErr == nil {
			drifts, secrets, dErr := txMat.InspectDrift(ctx, DriftCheckRequest{
				OrgID:               strings.TrimSpace(in.OrgID),
				SpaceID:             strings.TrimSpace(in.SpaceID),
				Slug:                slug,
				Spec:                effSpec,
				Files:               in.ArchiveFiles,
				PriorLedger:         indexLedgerMap(ledgerEntries),
				ForceOverwriteDrift: in.ForceOverwriteDrift,
			})
			if dErr == nil {
				plan.AssetDrifts = drifts
				plan.SecretReadiness = secrets
			}
		}
	}
	return &plan, nil
}

// InstallOrUpgrade atomically acquires the slug advisory lock, stages asset materialization with a
// LIFO rollback journal, persists the verified .fdbpkg archive into L2 BlobStore, updates Layer 2
// defaults + fitout_asset_ledger + fitout_releases inside a single PG transaction, and flips
// in-memory Cordis Tone IR UI slots ONLY after DB Commit succeeds.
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
	effSpec := buildEffectiveSpec(slug, version, in.DisplayName, reqCoreVer, reqCaps, reqPlugins, normDefaults, in.Assets, in.Spec)
	incOnt, err := resolveIncomingOntology(&effSpec, in.ArchiveFiles, nil)
	if err != nil {
		return nil, err
	}

	// Serialize concurrent local lifecycle operations for the same slug BEFORE acquiring a pool connection
	// so N >= pool.MaxConns concurrent callers never starve secondary pool queries inside MaterializeStaged.
	unlockSlug := s.lockSlug(slug)
	defer unlockSlug()

	orgID := strings.TrimSpace(in.OrgID)
	spaceID := strings.TrimSpace(in.SpaceID)

	var tenantPatch map[string]any
	if orgID != "" {
		if ov, ovErr := s.overlayStore.GetTenantOverlay(ctx, orgID, spaceID, slug); ovErr == nil && ov != nil {
			tenantPatch = ov.Patch
		}
	}

	var preProvisionedSchema string
	if in.ProvisionSchema {
		iso, isoErr := overlay.EnsureAppSchemaIsolation(ctx, s.pool, slug)
		if isoErr != nil {
			return nil, isoErr
		}
		preProvisionedSchema = iso.SchemaName
	}

	// Persist verified .fdbpkg archive bytes into L2 BlobStore CAS for 1-click real rollback.
	bundleSHA, blobKey, err := s.persistReleaseArchiveBlob(ctx, orgID, slug, effSpec, in.RawArchive, in.ArchiveFiles, in.BundleSHA256)
	if err != nil {
		return nil, err
	}

	// 1. Acquire slug-scoped PostgreSQL transaction & cross-node advisory lock.
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("fitout: begin install tx: %w", err)
	}
	committed := false
	var staged *StagedMaterialization
	defer func() {
		if !committed {
			_ = tx.Rollback(context.WithoutCancel(ctx))
			if staged != nil && staged.RollbackDB != nil {
				_ = staged.RollbackDB(context.WithoutCancel(ctx))
			}
		}
	}()

	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext($1))`, "fitout_release:"+slug); err != nil {
		return nil, fmt.Errorf("fitout: acquire release lock: %w", err)
	}

	curBundle, err := s.resolveCurrentOrgBundleTx(ctx, tx, orgID, slug)
	if err != nil {
		return nil, err
	}

	var curOnt *extsdk.OntologySchema
	if curBundle != nil {
		hintNS := ""
		if incOnt != nil {
			hintNS = incOnt.Namespace
		}
		curOnt, _ = s.loadActiveBaseOntology(ctx, tx, orgID, spaceID, slug, hintNS)
	}

	priorEntries, err := listAssetLedgerQuery(ctx, tx, orgID, slug)
	if err != nil {
		return nil, err
	}
	priorLedger := indexLedgerMap(priorEntries)

	// 3. Stage declarative asset materialization with LIFO rollback journal & deferred UI commit.
	var matReport *MaterializeReport
	if mat := s.getMaterializer(); mat != nil && len(in.ArchiveFiles) > 0 {
		matReq := MaterializeRequest{
			OrgID:               orgID,
			SpaceID:             spaceID,
			Slug:                slug,
			Version:             version,
			Actor:               strings.TrimSpace(in.Actor),
			Spec:                effSpec,
			Files:               in.ArchiveFiles,
			TenantOverlay:       tenantPatch,
			PriorLedger:         priorLedger,
			ForceOverwriteDrift: in.ForceOverwriteDrift,
			SpaceGrants:         s,
		}
		if txMat, ok := mat.(TransactionalAssetMaterializer); ok {
			st, mErr := txMat.MaterializeStaged(ctx, matReq)
			if mErr != nil {
				return nil, fmt.Errorf("fitout: materialize assets for %q: %w", slug, mErr)
			}
			staged = st
			if st != nil && st.Report != nil {
				matReport = st.Report.Normalize()
			}
		} else {
			rep, mErr := mat.Materialize(ctx, matReq)
			if mErr != nil {
				return nil, fmt.Errorf("fitout: materialize assets for %q: %w", slug, mErr)
			}
			matReport = rep.Normalize()
		}
	}

	plan := PlanTransitionWithOntology(curBundle, version, normDefaults, tenantPatch, effSpec.Assets.Summary(), curOnt, incOnt)
	plan.Slug = slug
	if matReport != nil {
		plan.AssetDrifts = matReport.AssetDrifts
		plan.SecretReadiness = matReport.SecretReadiness
	}

	bundle, err := s.overlayStore.InstallOrUpgradeBundleTx(ctx, tx, overlay.BundleUpsertInput{
		Slug:         slug,
		Version:      version,
		DisplayName:  firstNonEmptyStr(in.DisplayName, effSpec.Name.DisplayName(slug)),
		BaseDefaults: in.BaseDefaults,
		BundleConfig: normDefaults,
	}, preProvisionedSchema)
	if err != nil {
		return nil, err
	}

	if staged != nil && len(staged.LedgerEntries) > 0 {
		if err := syncAssetLedgerTx(ctx, tx, orgID, slug, version, staged.LedgerEntries, priorLedger, false); err != nil {
			return nil, err
		}
	}

	action := plan.Action
	if action == ActionDowngrade || action == ActionReinstall {
		action = ActionUpgrade
	}
	assetsMap := effSpec.Assets.ToMap()
	if matReport != nil {
		assetsMap["materialized"] = matReport.ToMap()
	}
	manifestMap := in.Manifest
	if len(manifestMap) == 0 {
		manifestMap = effSpec.ToMap()
	}
	rel, err := s.appendReleaseTx(ctx, tx, releaseWriteInput{
		OrgID:             orgID,
		FitoutSlug:        slug,
		Version:           bundle.Version,
		Action:            action,
		BundleSHA256:      bundleSHA,
		BlobKey:           blobKey,
		Defaults:          bundle.BundleConfig,
		Assets:            assetsMap,
		Manifest:          manifestMap,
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
	committed = true

	// 4. Atomically switch in-memory Cordis Tone IR UI slots ONLY AFTER PostgreSQL Commit succeeds.
	if staged != nil && staged.CommitUI != nil {
		_ = staged.CommitUI(ctx)
	}

	return &InstallResult{
		Bundle:       *bundle,
		Release:      *rel,
		Plan:         plan,
		Materialized: matReport,
	}, nil
}

func (s *LifecycleStore) persistReleaseArchiveBlob(
	ctx context.Context,
	orgID, slug string,
	spec Spec,
	rawArchive []byte,
	archiveFiles map[string][]byte,
	providedSHA string,
) (shaHex string, blobKey string, err error) {
	archiveBytes := rawArchive
	if len(archiveBytes) == 0 && len(archiveFiles) > 0 {
		synthFiles := make(map[string][]byte, len(archiveFiles)+1)
		for k, v := range archiveFiles {
			synthFiles[k] = v
		}
		if _, hasSpec := synthFiles[SpecFileName]; !hasSpec {
			if rawSpec, mErr := json.MarshalIndent(spec, "", "  "); mErr == nil {
				synthFiles[SpecFileName] = append(rawSpec, '\n')
			}
		}
		var buf bytes.Buffer
		res, pErr := PackFiles(synthFiles, &buf, PackOptions{})
		if pErr != nil {
			return "", "", fmt.Errorf("fitout: archive release payload for %q: %w", slug, pErr)
		}
		archiveBytes = buf.Bytes()
		if strings.TrimSpace(providedSHA) == "" {
			providedSHA = res.SHA256
		}
	}
	if len(archiveBytes) == 0 {
		return strings.TrimSpace(providedSHA), "", nil
	}
	sum := sha256.Sum256(archiveBytes)
	actualSHA := hex.EncodeToString(sum[:])
	if shaHex = strings.TrimSpace(providedSHA); shaHex == "" {
		shaHex = actualSHA
	}
	bs := s.effectiveBlobStore()
	if bs == nil {
		return shaHex, "", nil
	}
	if err := bs.EnsureReady(ctx); err != nil {
		return "", "", fmt.Errorf("fitout: ensure blob store ready: %w", err)
	}
	seg := "fitout-" + slug
	if orgID != "" {
		seg = orgID + "-fitout-" + slug
	}
	key := drivers.CASBlobKey(seg, actualSHA)
	if _, err := bs.Put(ctx, key, bytes.NewReader(archiveBytes), int64(len(archiveBytes)), "application/gzip"); err != nil {
		return "", "", fmt.Errorf("fitout: store .fdbpkg archive in blob store (%s): %w", key, err)
	}
	return shaHex, key, nil
}

func (s *LifecycleStore) loadArchivedRelease(ctx context.Context, blobKey string) (*ExtractedArchive, *Spec, map[string]any, error) {
	bs := s.effectiveBlobStore()
	if bs == nil || strings.TrimSpace(blobKey) == "" {
		return nil, nil, nil, fmt.Errorf("%w: release archive blob unavailable", ErrReleaseNotFound)
	}
	rc, _, err := bs.Get(ctx, strings.TrimSpace(blobKey))
	if err != nil {
		return nil, nil, nil, fmt.Errorf("fitout: read archived release blob %q: %w", blobKey, err)
	}
	defer rc.Close()

	rawBytes, err := io.ReadAll(rc)
	if err != nil {
		return nil, nil, nil, fmt.Errorf("fitout: stream archived release blob %q: %w", blobKey, err)
	}
	extracted, err := InspectAndExtract(bytes.NewReader(rawBytes), ExtractOptions{})
	if err != nil {
		return nil, nil, nil, err
	}
	spec, defaults, err := ResolveArchiveSpec(extracted)
	if err != nil {
		return nil, nil, nil, err
	}
	return extracted, spec, defaults, nil
}

// ListReleases returns the release history for slug ordered by revision descending.
func (s *LifecycleStore) ListReleases(ctx context.Context, slug string) ([]Release, error) {
	return s.ListReleasesForOrg(ctx, "", slug)
}

// ListReleasesForOrg returns the release history for (orgID, slug) ordered by revision descending.
func (s *LifecycleStore) ListReleasesForOrg(ctx context.Context, orgID, slug string) ([]Release, error) {
	if s == nil || s.pool == nil {
		return nil, fmt.Errorf("%w: lifecycle store not initialized", ErrInvalidInput)
	}
	slug = strings.TrimSpace(slug)
	if err := overlay.ValidateFitoutSlug(slug); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	return listReleasesForOrgQuery(ctx, s.pool, strings.TrimSpace(orgID), slug)
}

type releaseQueryer interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

func listReleasesQuery(ctx context.Context, q releaseQueryer, slug string) ([]Release, error) {
	return listReleasesForOrgQuery(ctx, q, "", slug)
}

func listReleasesForOrgQuery(ctx context.Context, q releaseQueryer, orgID, slug string) ([]Release, error) {
	orgNorm := strings.TrimSpace(orgID)
	var (
		rows pgx.Rows
		err  error
	)
	if orgNorm == "" {
		rows, err = q.Query(ctx, `
			SELECT id::text, org_id, fitout_slug, revision, version, action, bundle_sha256, blob_key,
			       defaults_json, assets_json, manifest_json, signature_verified,
			       signature_key_id, schema_name, actor, created_at
			FROM fitout_releases
			WHERE fitout_slug = $1
			ORDER BY revision DESC
		`, slug)
	} else {
		rows, err = q.Query(ctx, `
			SELECT id::text, org_id, fitout_slug, revision, version, action, bundle_sha256, blob_key,
			       defaults_json, assets_json, manifest_json, signature_verified,
			       signature_key_id, schema_name, actor, created_at
			FROM fitout_releases
			WHERE fitout_slug = $1 AND org_id = $2
			ORDER BY revision DESC
		`, slug, orgNorm)
	}
	if err != nil {
		return nil, fmt.Errorf("fitout: list fitout_releases for %q: %w", slug, err)
	}

	out := make([]Release, 0)
	for rows.Next() {
		rel, sErr := scanReleaseRow(rows)
		if sErr != nil {
			rows.Close()
			return nil, sErr
		}
		out = append(out, *rel)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return nil, fmt.Errorf("fitout: iterate fitout_releases: %w", err)
	}
	rows.Close()

	// Backward compatibility: if orgID has no dedicated rows yet, check legacy org_id='' rows.
	if len(out) == 0 && orgNorm != "" {
		rowsLegacy, lErr := q.Query(ctx, `
			SELECT id::text, org_id, fitout_slug, revision, version, action, bundle_sha256, blob_key,
			       defaults_json, assets_json, manifest_json, signature_verified,
			       signature_key_id, schema_name, actor, created_at
			FROM fitout_releases
			WHERE fitout_slug = $1 AND org_id = ''
			ORDER BY revision DESC
		`, slug)
		if lErr != nil {
			return out, nil
		}
		defer rowsLegacy.Close()
		for rowsLegacy.Next() {
			rel, sErr := scanReleaseRow(rowsLegacy)
			if sErr != nil {
				return nil, sErr
			}
			out = append(out, *rel)
		}
		if err := rowsLegacy.Err(); err != nil {
			return nil, fmt.Errorf("fitout: iterate legacy fitout_releases: %w", err)
		}
	}
	return out, nil
}
