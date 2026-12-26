package fitout

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/ext/overlay"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// Rollback restores a previous release's version, Layer 2 defaults, and archived .fdbpkg assets
// (Workflows, SKILL.md, Tone IR UI slots, and Ontology with Layer 5 Tenant Overlays preserved)
// without ever dropping user data tables or columns.
func (s *LifecycleStore) Rollback(ctx context.Context, orgID, spaceID, slug string, targetRevision int, actor string) (*RollbackResult, error) {
	if s == nil || s.pool == nil || s.overlayStore == nil {
		return nil, fmt.Errorf("%w: lifecycle store not initialized", ErrInvalidInput)
	}
	slug = strings.TrimSpace(slug)
	if err := overlay.ValidateFitoutSlug(slug); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	orgNorm := strings.TrimSpace(orgID)
	spaceNorm := strings.TrimSpace(spaceID)

	unlockSlug := s.lockSlug(slug)
	defer unlockSlug()

	var tenantPatch map[string]any
	if orgNorm != "" {
		if ov, ovErr := s.overlayStore.GetTenantOverlay(ctx, orgNorm, spaceNorm, slug); ovErr == nil && ov != nil {
			tenantPatch = ov.Patch
		}
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("fitout: begin rollback tx: %w", err)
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

	releases, err := listReleasesForOrgQuery(ctx, tx, orgNorm, slug)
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

	curBundle, err := s.resolveCurrentOrgBundleTx(ctx, tx, orgNorm, slug)
	if err != nil {
		return nil, err
	}
	var baseDefaults map[string]any
	var displayName string
	if curBundle != nil {
		baseDefaults = curBundle.BaseDefaults
		displayName = curBundle.DisplayName
	}

	priorEntries, err := listAssetLedgerQuery(ctx, tx, orgNorm, slug)
	if err != nil {
		return nil, err
	}
	priorLedger := indexLedgerMap(priorEntries)

	var (
		matReport *MaterializeReport
		curOnt    *extsdk.OntologySchema
		targetOnt *extsdk.OntologySchema
	)
	if target.BlobKey != "" {
		extracted, targetSpec, _, lErr := s.loadArchivedRelease(ctx, target.BlobKey)
		if lErr != nil {
			return nil, lErr
		}
		targetOnt, _, _ = ResolveArchiveOntology(extracted, targetSpec)
		if curBundle != nil {
			hintNS := ""
			if targetOnt != nil {
				hintNS = targetOnt.Namespace
			}
			curOnt, _ = s.loadActiveBaseOntology(ctx, tx, orgNorm, spaceNorm, slug, hintNS)
		}
		if displayName == "" {
			displayName = targetSpec.Name.DisplayName(slug)
		}

		if mat := s.getMaterializer(); mat != nil {
			matReq := MaterializeRequest{
				OrgID:               orgNorm,
				SpaceID:             spaceNorm,
				Slug:                slug,
				Version:             target.Version,
				Actor:               strings.TrimSpace(actor),
				Spec:                *targetSpec,
				Files:               extracted.Files,
				TenantOverlay:       tenantPatch,
				PriorLedger:         priorLedger,
				ForceOverwriteDrift: true,
				IsRollback:          true,
				SpaceGrants:         s,
			}
			if txMat, ok := mat.(TransactionalAssetMaterializer); ok {
				st, mErr := txMat.MaterializeStaged(ctx, matReq)
				if mErr != nil {
					return nil, fmt.Errorf("fitout: rollback materialize assets for %q: %w", slug, mErr)
				}
				staged = st
				if st != nil && st.Report != nil {
					matReport = st.Report.Normalize()
				}
				removedEntries := computeRemovedRollbackEntries(priorEntries, st.LedgerEntries)
				if len(removedEntries) > 0 {
					_ = txMat.DeactivateBundleAssets(ctx, orgNorm, slug, removedEntries)
				}
			} else {
				rep, mErr := mat.Materialize(ctx, matReq)
				if mErr != nil {
					return nil, fmt.Errorf("fitout: rollback materialize assets for %q: %w", slug, mErr)
				}
				matReport = rep.Normalize()
			}
		}
	} else if mat := s.getMaterializer(); mat != nil {
		targetAssets := assetsFromMap(target.Assets)
		if len(targetAssets.ToneBlocks) == 0 {
			staged = &StagedMaterialization{
				CommitUI: func(c context.Context) error {
					if cleaner, ok := mat.(FitoutUICleaner); ok {
						cleaner.UnregisterFitoutUI(c, slug)
					}
					return nil
				},
			}
		}
	}

	plan := PlanTransitionWithOntology(curBundle, target.Version, target.Defaults, tenantPatch, assetsFromMap(target.Assets).Summary(), curOnt, targetOnt)
	plan.Action = ActionRollback
	plan.Slug = slug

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

	if staged != nil {
		if err := syncAssetLedgerTx(ctx, tx, orgNorm, slug, target.Version, staged.LedgerEntries, priorLedger, true); err != nil {
			return nil, err
		}
	}

	assetsCopy := make(map[string]any, len(target.Assets)+1)
	for k, v := range target.Assets {
		assetsCopy[k] = v
	}
	if matReport != nil {
		assetsCopy["materialized"] = matReport.ToMap()
	}

	rel, err := s.appendReleaseTx(ctx, tx, releaseWriteInput{
		OrgID:             orgNorm,
		FitoutSlug:        slug,
		Version:           target.Version,
		Action:            ActionRollback,
		BundleSHA256:      target.BundleSHA256,
		BlobKey:           target.BlobKey,
		Defaults:          target.Defaults,
		Assets:            assetsCopy,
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
	committed = true

	if staged != nil && staged.CommitUI != nil {
		_ = staged.CommitUI(ctx)
	}

	return &RollbackResult{
		TargetRevision: target.Revision,
		Bundle:         *bundle,
		Release:        *rel,
		Plan:           plan,
		Materialized:   matReport,
	}, nil
}

// Uninstall removes the active Fit-Out installation for orgID, soft-disables associated scheduled/webhook
// Workflows & Skills recorded in fitout_asset_ledger, optionally purges only orgID's tenant overlays,
// and cleans up shared fitout_bundles / role_app_<slug> / Tone IR UI & ExtRegistry only when no other
// organization still has an active installation of slug.
func (s *LifecycleStore) Uninstall(ctx context.Context, orgID, slug string, purgeTenantOverlay bool, actor string) (*UninstallResult, error) {
	if s == nil || s.pool == nil || s.overlayStore == nil {
		return nil, fmt.Errorf("%w: lifecycle store not initialized", ErrInvalidInput)
	}
	slug = strings.TrimSpace(slug)
	if err := overlay.ValidateFitoutSlug(slug); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	orgNorm := strings.TrimSpace(orgID)

	unlockSlug := s.lockSlug(slug)
	defer unlockSlug()

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("fitout: begin uninstall tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext($1))`, "fitout_release:"+slug); err != nil {
		return nil, fmt.Errorf("fitout: acquire release lock: %w", err)
	}

	orgRels, err := listReleasesForOrgQuery(ctx, tx, orgNorm, slug)
	if err != nil {
		return nil, err
	}
	orgActive := len(orgRels) > 0 && orgRels[0].Action != ActionUninstall

	var prevVersion string
	var prevSchema string
	var sharedBundleExists bool
	if cur, bErr := s.overlayStore.GetBundleTx(ctx, tx, slug); bErr == nil && cur != nil {
		sharedBundleExists = true
		prevVersion = cur.Version
		prevSchema = cur.SchemaName
	} else if bErr != nil && !errors.Is(bErr, overlay.ErrBundleNotFound) {
		return nil, bErr
	}
	if orgActive && orgRels[0].Version != "" {
		prevVersion = orgRels[0].Version
		if orgRels[0].SchemaName != "" {
			prevSchema = orgRels[0].SchemaName
		}
	}

	otherOrgsActive, err := hasOtherActiveOrgInstallsTx(ctx, tx, orgNorm, slug)
	if err != nil {
		return nil, err
	}

	ledgerEntries, err := listAssetLedgerQuery(ctx, tx, orgNorm, slug)
	if err != nil {
		return nil, err
	}

	var purged int64
	if purgeTenantOverlay && orgNorm != "" {
		n, pErr := s.overlayStore.PurgeOrgTenantOverlaysTx(ctx, tx, orgNorm, slug)
		if pErr != nil {
			return nil, pErr
		}
		purged = n
	}

	wasInstalledForOrg := orgActive || (!otherOrgsActive && sharedBundleExists && len(orgRels) == 0)
	removedGlobal := false
	removedForOrg := false

	if wasInstalledForOrg {
		removedForOrg = true
		if _, err := tx.Exec(ctx, `
			DELETE FROM fitout_asset_ledger
			WHERE (org_id = $1 OR ($1 <> '' AND org_id = '' AND NOT $3)) AND fitout_slug = $2
		`, orgNorm, slug, otherOrgsActive); err != nil {
			return nil, fmt.Errorf("fitout: delete fitout_asset_ledger on uninstall: %w", err)
		}
		if !otherOrgsActive && sharedBundleExists {
			delOK, dErr := s.overlayStore.DeleteFitoutBundleTx(ctx, tx, slug)
			if dErr != nil {
				return nil, dErr
			}
			removedGlobal = delOK
		}
	}

	var rel *Release
	if removedForOrg {
		r, aErr := s.appendReleaseTx(ctx, tx, releaseWriteInput{
			OrgID:      orgNorm,
			FitoutSlug: slug,
			Version:    prevVersion,
			Action:     ActionUninstall,
			SchemaName: prevSchema,
			Actor:      strings.TrimSpace(actor),
		})
		if aErr != nil {
			return nil, aErr
		}
		rel = r
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("fitout: commit uninstall tx: %w", err)
	}
	if removedForOrg && otherOrgsActive && orgNorm != "" {
		s.overlayStore.InvalidateOrgBundle(orgNorm, slug)
	}

	deactivated := 0
	if removedForOrg && len(ledgerEntries) > 0 {
		if txMat, ok := s.getMaterializer().(TransactionalAssetMaterializer); ok && txMat != nil {
			if err := txMat.DeactivateBundleAssets(ctx, orgNorm, slug, ledgerEntries); err == nil {
				for _, e := range ledgerEntries {
					if e.AssetKind == AssetKindWorkflow || e.AssetKind == AssetKindSkill {
						deactivated++
					}
				}
			}
		}
	}

	if removedGlobal && !otherOrgsActive && strings.TrimSpace(prevSchema) != "" {
		if err := overlay.RevokeAppSchemaLogin(ctx, s.pool, slug); err != nil {
			return nil, fmt.Errorf("fitout: revoke app schema login for %q: %w", slug, err)
		}
	}
	if removedForOrg && !otherOrgsActive {
		if cleaner, ok := s.getMaterializer().(FitoutUICleaner); ok {
			cleaner.UnregisterFitoutUI(ctx, slug)
		}
	}

	return &UninstallResult{
		Slug:              slug,
		Removed:           removedForOrg,
		OverlaysPurged:    purged,
		AssetsDeactivated: deactivated,
		Release:           rel,
	}, nil
}

func (s *LifecycleStore) resolveCurrentOrgBundle(ctx context.Context, q releaseQueryer, orgID, slug string) (*overlay.FitoutBundle, error) {
	b, err := s.overlayStore.GetBundle(ctx, slug)
	if err != nil {
		if errors.Is(err, overlay.ErrBundleNotFound) {
			return nil, nil
		}
		return nil, err
	}
	return s.filterBundleForOrg(ctx, q, orgID, slug, b)
}

func (s *LifecycleStore) resolveCurrentOrgBundleTx(ctx context.Context, tx pgx.Tx, orgID, slug string) (*overlay.FitoutBundle, error) {
	b, err := s.overlayStore.GetBundleTx(ctx, tx, slug)
	if err != nil {
		if errors.Is(err, overlay.ErrBundleNotFound) {
			return nil, nil
		}
		return nil, err
	}
	return s.filterBundleForOrg(ctx, tx, orgID, slug, b)
}

func (s *LifecycleStore) filterBundleForOrg(ctx context.Context, q releaseQueryer, orgID, slug string, b *overlay.FitoutBundle) (*overlay.FitoutBundle, error) {
	if b == nil || q == nil || strings.TrimSpace(orgID) == "" {
		return b, nil
	}
	rows, err := q.Query(ctx, `
		SELECT action, version, defaults_json
		FROM fitout_releases
		WHERE fitout_slug = $1 AND org_id = $2
		ORDER BY revision DESC
		LIMIT 1
	`, slug, strings.TrimSpace(orgID))
	if err != nil {
		return b, nil
	}
	var (
		hasOrgRow bool
		action    string
		ver       string
		defRaw    []byte
	)
	if rows.Next() {
		if sErr := rows.Scan(&action, &ver, &defRaw); sErr == nil {
			hasOrgRow = true
		}
	}
	rows.Close()

	if hasOrgRow {
		if action == ActionUninstall {
			return nil, nil
		}
		cp := *b
		cp.Version = ver
		cp.BundleConfig = decodeJSONMapOrEmpty(defRaw)
		return &cp, nil
	}

	otherActive, oErr := hasOtherActiveOrgInstallsQuery(ctx, q, orgID, slug)
	if oErr == nil && otherActive {
		var hasGlobal bool
		rowsG, gErr := q.Query(ctx, `SELECT 1 FROM fitout_releases WHERE fitout_slug = $1 AND org_id = '' LIMIT 1`, slug)
		if gErr == nil {
			hasGlobal = rowsG.Next()
			rowsG.Close()
		}
		if !hasGlobal {
			return nil, nil
		}
	}
	return b, nil
}

func hasOtherActiveOrgInstallsTx(ctx context.Context, tx pgx.Tx, orgID, slug string) (bool, error) {
	return hasOtherActiveOrgInstallsQuery(ctx, tx, orgID, slug)
}

func hasOtherActiveOrgInstallsQuery(ctx context.Context, q releaseQueryer, orgID, slug string) (bool, error) {
	orgNorm := strings.TrimSpace(orgID)
	rows, err := q.Query(ctx, `
		SELECT DISTINCT ON (org_id) org_id, action
		FROM fitout_releases
		WHERE fitout_slug = $1 AND org_id <> '' AND org_id <> $2
		ORDER BY org_id, revision DESC
	`, slug, orgNorm)
	if err != nil {
		return false, fmt.Errorf("fitout: check sibling org installs for %q: %w", slug, err)
	}
	defer rows.Close()
	for rows.Next() {
		var otherOrg, latestAction string
		if err := rows.Scan(&otherOrg, &latestAction); err != nil {
			return false, err
		}
		if latestAction != ActionUninstall {
			return true, nil
		}
	}
	return false, rows.Err()
}

func computeRemovedRollbackEntries(prior, target []AssetLedgerEntry) []AssetLedgerEntry {
	targetSet := make(map[string]bool, len(target))
	for _, e := range target {
		targetSet[e.LedgerKey()] = true
	}
	var removed []AssetLedgerEntry
	for _, p := range prior {
		if (p.AssetKind == AssetKindWorkflow || p.AssetKind == AssetKindSkill) && !targetSet[p.LedgerKey()] {
			removed = append(removed, p)
		}
	}
	return removed
}

func buildEffectiveSpec(
	slug, version, displayName, reqCoreVer string,
	reqCaps, reqPlugins []string,
	normDefaults map[string]any,
	assets FitoutAssets,
	inSpec *Spec,
) Spec {
	spec := Spec{
		SchemaVersion:        SpecSchemaVersion,
		Slug:                 slug,
		Version:              version,
		Name:                 LocalizedText{EN: displayName},
		RequiresCoreVersion:  reqCoreVer,
		RequiredCapabilities: reqCaps,
		RequiresPlugins:      reqPlugins,
		Defaults:             normDefaults,
		Assets:               assets,
	}
	if inSpec != nil {
		spec = *inSpec
		spec.Slug = slug
		spec.Version = version
		if len(spec.Defaults) == 0 && len(normDefaults) > 0 {
			spec.Defaults = normDefaults
		}
		if len(spec.Assets.Spaces) == 0 && len(assets.Spaces) > 0 {
			spec.Assets.Spaces = assets.Spaces
		}
		if len(spec.Assets.Tables) == 0 && len(assets.Tables) > 0 {
			spec.Assets.Tables = assets.Tables
		}
		if len(spec.Assets.Workflows) == 0 && len(assets.Workflows) > 0 {
			spec.Assets.Workflows = assets.Workflows
		}
		if len(spec.Assets.Skills) == 0 && len(assets.Skills) > 0 {
			spec.Assets.Skills = assets.Skills
		}
		if len(spec.Assets.ToneBlocks) == 0 && len(assets.ToneBlocks) > 0 {
			spec.Assets.ToneBlocks = assets.ToneBlocks
		}
		if len(spec.Assets.KBDocuments) == 0 && len(assets.KBDocuments) > 0 {
			spec.Assets.KBDocuments = assets.KBDocuments
		}
		if len(spec.Assets.VFSTemplates) == 0 && len(assets.VFSTemplates) > 0 {
			spec.Assets.VFSTemplates = assets.VFSTemplates
		}
		if len(spec.Assets.DemoSeeds) == 0 && len(assets.DemoSeeds) > 0 {
			spec.Assets.DemoSeeds = assets.DemoSeeds
		}
	}
	return spec
}

func firstNonEmptyStr(vals ...string) string {
	for _, v := range vals {
		if t := strings.TrimSpace(v); t != "" {
			return t
		}
	}
	return ""
}

type releaseWriteInput struct {
	OrgID             string
	FitoutSlug        string
	Version           string
	Action            string
	BundleSHA256      string
	BlobKey           string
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
			org_id, fitout_slug, revision, version, action, bundle_sha256, blob_key,
			defaults_json, assets_json, manifest_json, signature_verified,
			signature_key_id, schema_name, actor
		)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10::jsonb, $11, $12, $13, $14)
		RETURNING id::text, org_id, fitout_slug, revision, version, action, bundle_sha256, blob_key,
		          defaults_json, assets_json, manifest_json, signature_verified,
		          signature_key_id, schema_name, actor, created_at
	`, strings.TrimSpace(in.OrgID), in.FitoutSlug, nextRev, in.Version, in.Action, in.BundleSHA256, strings.TrimSpace(in.BlobKey),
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
		&r.ID, &r.OrgID, &r.FitoutSlug, &r.Revision, &r.Version, &r.Action, &r.BundleSHA256, &r.BlobKey,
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
