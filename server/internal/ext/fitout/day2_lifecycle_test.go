package fitout_test

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"sync"
	"testing"

	"github.com/fdbase/fdbase/server/internal/ext/fitout"
	"github.com/fdbase/fdbase/server/internal/ext/overlay"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type recordingTransactionalMaterializer struct {
	mu               sync.Mutex
	failOnVersion    string
	failAfterStageDB bool
	dbActiveVersion  string
	uiActiveVersion  string
	activeWorkflows  map[string]bool
	baseOntologies   map[string]*extsdk.OntologySchema
	effOntologies    map[string]*extsdk.OntologySchema
	rollbackDBCalls  int
	commitUICalls    int
	unregisterCalls  int
	deactivatedSlugs []string
}

func newRecordingTransactionalMaterializer() *recordingTransactionalMaterializer {
	return &recordingTransactionalMaterializer{
		activeWorkflows: make(map[string]bool),
		baseOntologies:  make(map[string]*extsdk.OntologySchema),
		effOntologies:   make(map[string]*extsdk.OntologySchema),
	}
}

func (m *recordingTransactionalMaterializer) Materialize(ctx context.Context, req fitout.MaterializeRequest) (*fitout.MaterializeReport, error) {
	st, err := m.MaterializeStaged(ctx, req)
	if err != nil {
		return nil, err
	}
	if st.CommitUI != nil {
		_ = st.CommitUI(ctx)
	}
	return st.Report, nil
}

func (m *recordingTransactionalMaterializer) MaterializeStaged(_ context.Context, req fitout.MaterializeRequest) (*fitout.StagedMaterialization, error) {
	m.mu.Lock()
	prevDBVersion := m.dbActiveVersion
	prevWFs := make(map[string]bool, len(m.activeWorkflows))
	for k, v := range m.activeWorkflows {
		prevWFs[k] = v
	}

	// Simulate partial DB writes before failure so RollbackDB must restore them.
	m.dbActiveVersion = req.Version
	for _, wf := range req.Spec.Assets.Workflows {
		m.activeWorkflows[req.OrgID+":"+wf] = true
	}
	shouldFail := m.failOnVersion != "" && m.failOnVersion == req.Version && !m.failAfterStageDB
	m.mu.Unlock()

	rollbackFn := func(context.Context) error {
		m.mu.Lock()
		defer m.mu.Unlock()
		m.rollbackDBCalls++
		m.dbActiveVersion = prevDBVersion
		m.activeWorkflows = prevWFs
		return nil
	}

	if shouldFail {
		_ = rollbackFn(context.Background())
		return nil, fmt.Errorf("simulated mid-materialization failure on version %s", req.Version)
	}

	var entries []fitout.AssetLedgerEntry
	for _, wf := range req.Spec.Assets.Workflows {
		entries = append(entries, fitout.AssetLedgerEntry{
			OrgID:              req.OrgID,
			FitoutSlug:         req.Slug,
			AssetKind:          fitout.AssetKindWorkflow,
			AssetSlug:          wf,
			ResourceID:         "wf-id-" + wf,
			BaseHash:           "hash-" + wf + "-" + req.Version,
			LastAppliedVersion: req.Version,
		})
	}
	if rawOnt, ok := req.Files["ontology.yaml"]; ok && len(bytes.TrimSpace(rawOnt)) > 0 {
		if baseOnt, err := extsdk.DecodeOntologyRaw(rawOnt); err == nil {
			effOnt, _, err := fitout.ApplyTenantOntologyOverlay(baseOnt, req.TenantOverlay)
			if err != nil {
				_ = rollbackFn(context.Background())
				return nil, err
			}
			m.mu.Lock()
			m.baseOntologies[req.OrgID+":"+req.Slug] = baseOnt
			m.effOntologies[req.OrgID+":"+req.Slug] = effOnt
			m.mu.Unlock()
			entries = append(entries, fitout.AssetLedgerEntry{
				OrgID:              req.OrgID,
				FitoutSlug:         req.Slug,
				AssetKind:          fitout.AssetKindOntology,
				AssetSlug:          baseOnt.Namespace,
				ResourceID:         baseOnt.Namespace,
				BaseHash:           "ont-" + req.Version,
				LastAppliedVersion: req.Version,
			})
		}
	}

	rep := (&fitout.MaterializeReport{
		Workflows: fitout.MaterializedResourceSummary{Created: len(req.Spec.Assets.Workflows)},
	}).Normalize()

	return &fitout.StagedMaterialization{
		Report:        rep,
		LedgerEntries: entries,
		RollbackDB:    rollbackFn,
		CommitUI: func(context.Context) error {
			m.mu.Lock()
			defer m.mu.Unlock()
			m.commitUICalls++
			m.uiActiveVersion = req.Version
			return nil
		},
	}, nil
}

func (m *recordingTransactionalMaterializer) InspectDrift(_ context.Context, req fitout.DriftCheckRequest) ([]fitout.AssetDriftItem, []fitout.SecretReadinessStatus, error) {
	var secrets []fitout.SecretReadinessStatus
	for _, sr := range req.Spec.RequiredSecrets {
		secrets = append(secrets, fitout.SecretReadinessStatus{
			Key:        sr.Key,
			Required:   !sr.Optional,
			Configured: false,
		})
	}
	return nil, secrets, nil
}

func (m *recordingTransactionalMaterializer) DeactivateBundleAssets(_ context.Context, orgID, _ string, entries []fitout.AssetLedgerEntry) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, e := range entries {
		m.activeWorkflows[orgID+":"+e.AssetSlug] = false
		m.deactivatedSlugs = append(m.deactivatedSlugs, orgID+":"+e.AssetSlug)
	}
	return nil
}

func (m *recordingTransactionalMaterializer) GetDeployedBaseOntology(_ context.Context, orgID, _, slug, _ string) (*extsdk.OntologySchema, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.baseOntologies[orgID+":"+slug], nil
}

func (m *recordingTransactionalMaterializer) ApplyEffectiveOntology(_ context.Context, orgID, _, slug, _ string, schema *extsdk.OntologySchema) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.effOntologies[orgID+":"+slug] = schema
	return nil
}

func (m *recordingTransactionalMaterializer) UnregisterFitoutUI(_ context.Context, _ string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.unregisterCalls++
	m.uiActiveVersion = ""
}

func TestLifecycleStorePG17_AtomicFailureRollsBackStagedAndPreservesUI(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	ovStore := overlay.NewStore(tk.Pool)
	mat := newRecordingTransactionalMaterializer()
	blobStore, err := drivers.NewLocalCASBlobStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewLocalCASBlobStore: %v", err)
	}
	lc := fitout.NewLifecycleStore(tk.Pool, ovStore).WithMaterializer(mat).WithBlobStore(blobStore)

	const slug = "atomic-fitout"
	v1Spec := fitout.Spec{
		SchemaVersion: fitout.SpecSchemaVersion,
		Slug:          slug,
		Version:       "1.0.0",
		Name:          fitout.LocalizedText{EN: "Atomic Fitout"},
		Assets:        fitout.FitoutAssets{Workflows: []string{"wf-v1"}},
	}
	if _, err := lc.InstallOrUpgrade(ctx, fitout.InstallInput{
		OrgID:        tk.Org.ID,
		Slug:         slug,
		Version:      "1.0.0",
		Spec:         &v1Spec,
		ArchiveFiles: map[string][]byte{"wf-v1": []byte(`{}`)},
		Actor:        tk.Owner.User.ID,
	}); err != nil {
		t.Fatalf("install v1.0.0: %v", err)
	}
	if mat.uiActiveVersion != "1.0.0" || mat.dbActiveVersion != "1.0.0" {
		t.Fatalf("expected UI and DB on 1.0.0, got ui=%q db=%q", mat.uiActiveVersion, mat.dbActiveVersion)
	}

	// Simulate mid-upgrade failure on v1.1.0: neither DB nor UI slots may advance to 1.1.0.
	mat.failOnVersion = "1.1.0"
	v11Spec := v1Spec
	v11Spec.Version = "1.1.0"
	v11Spec.Assets = fitout.FitoutAssets{Workflows: []string{"wf-v1", "wf-v11"}}
	if _, err := lc.InstallOrUpgrade(ctx, fitout.InstallInput{
		OrgID:        tk.Org.ID,
		Slug:         slug,
		Version:      "1.1.0",
		Spec:         &v11Spec,
		ArchiveFiles: map[string][]byte{"wf-v1": []byte(`{}`), "wf-v11": []byte(`{}`)},
		Actor:        tk.Owner.User.ID,
	}); err == nil {
		t.Fatalf("expected simulated materialization failure on 1.1.0")
	}

	if mat.uiActiveVersion != "1.0.0" || mat.dbActiveVersion != "1.0.0" {
		t.Fatalf("expected UI and staged DB rolled back to 1.0.0, got ui=%q db=%q", mat.uiActiveVersion, mat.dbActiveVersion)
	}
	if mat.activeWorkflows[tk.Org.ID+":wf-v11"] {
		t.Fatalf("expected wf-v11 rolled back after failed 1.1.0 upgrade")
	}
	rels, err := lc.ListReleasesForOrg(ctx, tk.Org.ID, slug)
	if err != nil || len(rels) != 1 || rels[0].Version != "1.0.0" {
		t.Fatalf("expected only revision 1 (1.0.0) in fitout_releases, got %+v err=%v", rels, err)
	}
	ledger, err := lc.ListAssetLedger(ctx, tk.Org.ID, slug)
	if err != nil || len(ledger) != 1 || ledger[0].AssetSlug != "wf-v1" {
		t.Fatalf("expected fitout_asset_ledger untouched at v1.0.0, got %+v err=%v", ledger, err)
	}
}

func TestLifecycleStorePG17_BlobStoreRealRollbackAndOntologyOverlaySync(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	ovStore := overlay.NewStore(tk.Pool)
	mat := newRecordingTransactionalMaterializer()
	blobStore, err := drivers.NewLocalCASBlobStore(t.TempDir())
	if err != nil {
		t.Fatalf("NewLocalCASBlobStore: %v", err)
	}
	lc := fitout.NewLifecycleStore(tk.Pool, ovStore).WithMaterializer(mat).WithBlobStore(blobStore)

	const slug = "ont-day2-fitout"
	specV1 := fitout.Spec{
		SchemaVersion: fitout.SpecSchemaVersion,
		Slug:          slug,
		Version:       "1.0.0",
		Name:          fitout.LocalizedText{EN: "Ontology Day-2 Fit-Out"},
		Ontology:      "ontology.yaml",
		Assets:        fitout.FitoutAssets{Workflows: []string{"wf-core"}},
		RequiredSecrets: []fitout.RequiredSecretSpec{
			{Key: "CUSTOMS_API_TOKEN", Scope: "vault"},
		},
	}
	dirV1 := buildSampleFitoutDir(t, specV1, map[string][]byte{
		"ontology.yaml": []byte(sampleOntologyV1),
		"wf-core":       []byte(`{}`),
	})
	var rawV1 bytes.Buffer
	packV1, err := fitout.PackDir(dirV1, &rawV1, fitout.PackOptions{})
	if err != nil {
		t.Fatalf("PackDir v1: %v", err)
	}
	extV1, err := fitout.InspectAndExtract(bytes.NewReader(rawV1.Bytes()), fitout.ExtractOptions{})
	if err != nil {
		t.Fatalf("InspectAndExtract v1: %v", err)
	}

	res1, err := lc.InstallOrUpgrade(ctx, fitout.InstallInput{
		OrgID:        tk.Org.ID,
		Slug:         slug,
		Version:      "1.0.0",
		Spec:         &specV1,
		ArchiveFiles: extV1.Files,
		RawArchive:   rawV1.Bytes(),
		BundleSHA256: packV1.SHA256,
		Actor:        tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("InstallOrUpgrade v1.0.0: %v", err)
	}
	if res1.Release.BlobKey == "" {
		t.Fatalf("expected non-empty BlobKey persisted in fitout_releases")
	}

	// Apply L5 Tenant Overlay tightening HITL threshold on request_special_discount -> SetOnInvalidate auto-syncs effective ontology!
	if _, err := ovStore.PutTenantOverlay(ctx, overlay.TenantOverlayInput{
		OrgID:      tk.Org.ID,
		FitoutSlug: slug,
		Patch: map[string]any{
			"ontology": map[string]any{
				"actions": map[string]any{
					"request_special_discount": map[string]any{
						"hitl": map[string]any{
							"requireApprovalWhen": "params.discount_pct > 3",
							"approverRoles":       []any{"cfo"},
						},
					},
				},
			},
		},
	}); err != nil {
		t.Fatalf("PutTenantOverlay: %v", err)
	}

	mat.mu.Lock()
	effAfterOverlay := mat.effOntologies[tk.Org.ID+":"+slug]
	mat.mu.Unlock()
	if effAfterOverlay == nil || len(effAfterOverlay.ActionTypes) != 1 || effAfterOverlay.ActionTypes[0].HITL == nil ||
		effAfterOverlay.ActionTypes[0].HITL.RequireApprovalWhen != "params.discount_pct > 3" {
		t.Fatalf("expected SetOnInvalidate to auto-deploy L5 HITL override, got %+v", effAfterOverlay)
	}

	// Prepare v1.1.0 adding archive_order action and wf-extra workflow.
	specV11 := specV1
	specV11.Version = "1.1.0"
	specV11.Assets = fitout.FitoutAssets{Workflows: []string{"wf-core", "wf-extra"}}
	dirV11 := buildSampleFitoutDir(t, specV11, map[string][]byte{
		"ontology.yaml": []byte(sampleOntologyV11),
		"wf-core":       []byte(`{}`),
		"wf-extra":      []byte(`{}`),
	})
	var rawV11 bytes.Buffer
	packV11, err := fitout.PackDir(dirV11, &rawV11, fitout.PackOptions{})
	if err != nil {
		t.Fatalf("PackDir v1.1: %v", err)
	}
	extV11, err := fitout.InspectAndExtract(bytes.NewReader(rawV11.Bytes()), fitout.ExtractOptions{})
	if err != nil {
		t.Fatalf("InspectAndExtract v1.1: %v", err)
	}

	// Dry-run PlanWithSpec must include real OntologyDiff and SecretReadiness!
	plan, err := lc.PlanWithSpec(ctx, fitout.PlanInput{
		OrgID:        tk.Org.ID,
		Slug:         slug,
		Version:      "1.1.0",
		Spec:         &specV11,
		ArchiveFiles: extV11.Files,
	})
	if err != nil {
		t.Fatalf("PlanWithSpec v1.1: %v", err)
	}
	if plan.OntologyDiff == nil || len(plan.OntologyDiff.AddedActions) != 1 || plan.OntologyDiff.AddedActions[0] != "archive_order" {
		t.Fatalf("expected OntologyDiff with AddedActions=[archive_order], got %+v", plan.OntologyDiff)
	}
	if len(plan.SecretReadiness) != 1 || plan.SecretReadiness[0].Key != "CUSTOMS_API_TOKEN" {
		t.Fatalf("expected SecretReadiness probe in plan, got %+v", plan.SecretReadiness)
	}

	// Upgrade to v1.1.0.
	if _, err := lc.InstallOrUpgrade(ctx, fitout.InstallInput{
		OrgID:        tk.Org.ID,
		Slug:         slug,
		Version:      "1.1.0",
		Spec:         &specV11,
		ArchiveFiles: extV11.Files,
		RawArchive:   rawV11.Bytes(),
		BundleSHA256: packV11.SHA256,
		Actor:        tk.Owner.User.ID,
	}); err != nil {
		t.Fatalf("InstallOrUpgrade v1.1.0: %v", err)
	}
	if !mat.activeWorkflows[tk.Org.ID+":wf-extra"] || mat.uiActiveVersion != "1.1.0" {
		t.Fatalf("expected wf-extra active and UI at 1.1.0")
	}

	// 1-Click Real Rollback to revision 1 (v1.0.0) MUST reload archived .fdbpkg from BlobStore,
	// flip UI back to 1.0.0, soft-disable wf-extra, and keep L5 Ontology HITL override intact!
	rb, err := lc.Rollback(ctx, tk.Org.ID, "", slug, 1, tk.Owner.User.ID)
	if err != nil {
		t.Fatalf("Rollback to rev 1: %v", err)
	}
	if rb.TargetRevision != 1 || rb.Bundle.Version != "1.0.0" || mat.uiActiveVersion != "1.0.0" {
		t.Fatalf("expected UI and bundle rolled back to 1.0.0, got rb=%+v ui=%q", rb, mat.uiActiveVersion)
	}
	if mat.activeWorkflows[tk.Org.ID+":wf-extra"] {
		t.Fatalf("expected v1.1.0-only workflow wf-extra deactivated on rollback to v1.0.0")
	}
	mat.mu.Lock()
	effAfterRollback := mat.effOntologies[tk.Org.ID+":"+slug]
	mat.mu.Unlock()
	if effAfterRollback == nil || len(effAfterRollback.ActionTypes) != 1 ||
		effAfterRollback.ActionTypes[0].HITL.RequireApprovalWhen != "params.discount_pct > 3" {
		t.Fatalf("expected v1.0.0 ontology restored WITH L5 HITL override preserved, got %+v", effAfterRollback)
	}
}

func TestLifecycleStorePG17_MultiTenantUninstallIsolation(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	ovStore := overlay.NewStore(tk.Pool)
	mat := newRecordingTransactionalMaterializer()
	lc := fitout.NewLifecycleStore(tk.Pool, ovStore).WithMaterializer(mat)

	orgA := tk.Org.ID
	var orgB string
	if err := tk.Pool.QueryRow(ctx, `INSERT INTO organizations (slug, name) VALUES ('org-b-day2-iso', 'Org B Day2') RETURNING id::text`).Scan(&orgB); err != nil {
		t.Fatalf("seed orgB: %v", err)
	}

	const slug = "multi-tenant-day2"
	spec := fitout.Spec{
		SchemaVersion: fitout.SpecSchemaVersion,
		Slug:          slug,
		Version:       "1.0.0",
		Name:          fitout.LocalizedText{EN: "Multi-Tenant Day-2"},
		Assets:        fitout.FitoutAssets{Workflows: []string{"wf-cron"}},
	}

	for _, orgID := range []string{orgA, orgB} {
		if _, err := lc.InstallOrUpgrade(ctx, fitout.InstallInput{
			OrgID:        orgID,
			Slug:         slug,
			Version:      "1.0.0",
			Spec:         &spec,
			ArchiveFiles: map[string][]byte{"wf-cron": []byte(`{}`)},
		}); err != nil {
			t.Fatalf("install for %s: %v", orgID, err)
		}
		if _, err := ovStore.PutTenantOverlay(ctx, overlay.TenantOverlayInput{
			OrgID:      orgID,
			FitoutSlug: slug,
			Patch:      map[string]any{"org_marker": orgID},
		}); err != nil {
			t.Fatalf("put overlay for %s: %v", orgID, err)
		}
	}

	// Org A uninstalls with purgeTenantOverlay=true:
	// - Org A's workflow is deactivated and Org A's overlay is purged;
	// - Org B's active install, workflow, shared bundle, and global UI MUST stay intact!
	unA, err := lc.Uninstall(ctx, orgA, slug, true, "actor-a")
	if err != nil {
		t.Fatalf("Uninstall orgA: %v", err)
	}
	if !unA.Removed || unA.OverlaysPurged != 1 || unA.AssetsDeactivated != 1 {
		t.Fatalf("unexpected Uninstall orgA result: %+v", unA)
	}
	if mat.activeWorkflows[orgA+":wf-cron"] {
		t.Fatalf("expected orgA wf-cron deactivated")
	}
	if !mat.activeWorkflows[orgB+":wf-cron"] {
		t.Fatalf("expected orgB wf-cron still active")
	}
	if mat.unregisterCalls != 0 {
		t.Fatalf("expected global UI NOT unregistered while orgB is still active, got %d", mat.unregisterCalls)
	}
	if _, err := ovStore.GetBundle(ctx, slug); err != nil {
		t.Fatalf("expected shared fitout_bundles row preserved while orgB is active: %v", err)
	}
	if ovB, err := ovStore.GetTenantOverlay(ctx, orgB, "", slug); err != nil || ovB == nil || ovB.Patch["org_marker"] != orgB {
		t.Fatalf("expected orgB tenant overlay preserved, got %+v err=%v", ovB, err)
	}

	// Plan for Org A must report ActionInstall, while Plan for Org B reports ActionUpgrade!
	planA, err := lc.Plan(ctx, orgA, "", slug, "1.1.0", nil, fitout.FitoutAssets{})
	if err != nil || planA.Action != fitout.ActionInstall {
		t.Fatalf("expected Plan for uninstalled orgA to be ActionInstall, got %+v err=%v", planA, err)
	}
	planB, err := lc.Plan(ctx, orgB, "", slug, "1.1.0", nil, fitout.FitoutAssets{})
	if err != nil || planB.Action != fitout.ActionUpgrade {
		t.Fatalf("expected Plan for active orgB to be ActionUpgrade, got %+v err=%v", planB, err)
	}

	// Now Org B uninstalls -> shared fitout_bundles and global UI are cleaned up!
	unB, err := lc.Uninstall(ctx, orgB, slug, true, "actor-b")
	if err != nil || !unB.Removed || unB.AssetsDeactivated != 1 {
		t.Fatalf("Uninstall orgB failed: %+v err=%v", unB, err)
	}
	if mat.unregisterCalls != 1 {
		t.Fatalf("expected global UI unregistered after last tenant uninstalled, got %d", mat.unregisterCalls)
	}
	if _, err := ovStore.GetBundle(ctx, slug); !errors.Is(err, overlay.ErrBundleNotFound) {
		t.Fatalf("expected shared fitout_bundles deleted after last tenant uninstalled, got %v", err)
	}
}
