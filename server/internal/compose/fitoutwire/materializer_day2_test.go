package fitoutwire_test

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/internal/compose/fitoutwire"
	"github.com/fdbase/fdbase/server/internal/ext/fitout"
	"github.com/fdbase/fdbase/server/internal/ext/overlay"
	"github.com/fdbase/fdbase/server/internal/modules/devstudio"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/modules/ontology"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/modules/workflows"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type day2TestEnv struct {
	tk       *testkernel.TestKernel
	tables   *tables.Store
	wf       *workflows.Service
	ds       *devstudio.Service
	vfs      *kb.VFSService
	ont      *ontology.Service
	mat      *fitoutwire.Materializer
	lc       *fitout.LifecycleStore
	ovStore  *overlay.Store
	blobs    drivers.BlobStore
	secrets  map[string]bool
}

func setupFullDay2Env(t *testing.T) *day2TestEnv {
	t.Helper()
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)

	if err := tables.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}
	if err := workflows.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("workflows.Migrate: %v", err)
	}
	if err := devstudio.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("devstudio.Migrate: %v", err)
	}
	if err := kb.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("kb.Migrate: %v", err)
	}
	if err := ontology.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("ontology.Migrate: %v", err)
	}

	vfsSvc, err := kb.NewVFSService(kb.VFSConfig{
		DataDir:  filepath.Join(t.TempDir(), "vfs-data"),
		Pool:     tk.Pool,
		EventBus: tk.EventBus,
	})
	if err != nil {
		t.Fatalf("kb.NewVFSService: %v", err)
	}

	tblStore := tables.NewStoreWithPools(tk.Pool, tk.Pool, tables.WithEventBus(tk.EventBus))
	wfSvc := workflows.NewService(tk.Pool, nil, tk.EventBus)
	dsSvc, err := devstudio.NewService(devstudio.ServiceConfig{
		Pool:       tk.Pool,
		DirectPool: tk.Pool,
		Vault:      tk.Vault,
		EventBus:   tk.EventBus,
	})
	if err != nil {
		t.Fatalf("devstudio.NewService: %v", err)
	}
	ontSvc := ontology.NewService(ontology.ServiceConfig{
		Pool:       tk.Pool,
		DirectPool: tk.Pool,
		EventBus:   tk.EventBus,
	})
	blobs, err := drivers.NewLocalCASBlobStore(filepath.Join(t.TempDir(), "cas-blobs"))
	if err != nil {
		t.Fatalf("NewLocalCASBlobStore: %v", err)
	}

	secrets := map[string]bool{
		"CONFIGURED_CONNECTOR_TOKEN": true,
	}
	mat := fitoutwire.NewMaterializer(fitoutwire.Deps{
		Store:       tk.Store,
		Tables:      tblStore,
		Workflows:   wfSvc,
		DevStudio:   dsSvc,
		Ontology:    ontSvc,
		KBVFS:       vfsSvc,
		Container:   tk.Container,
		ExtRegistry: tk.ExtRegistry,
		SecretProbe: func(_ context.Context, _, _, key, _ string) bool {
			return secrets[key]
		},
	})
	ovStore := overlay.NewStore(tk.Pool)
	lc := fitout.NewLifecycleStore(tk.Pool, ovStore).WithMaterializer(mat).WithBlobStore(blobs)

	return &day2TestEnv{
		tk:      tk,
		tables:  tblStore,
		wf:      wfSvc,
		ds:      dsSvc,
		vfs:     vfsSvc,
		ont:     ontSvc,
		mat:     mat,
		lc:      lc,
		ovStore: ovStore,
		blobs:   blobs,
		secrets: secrets,
	}
}

func packFitoutBundleForTest(t *testing.T, spec fitout.Spec, files map[string][]byte) ([]byte, *fitout.ExtractedArchive, string) {
	t.Helper()
	dir := t.TempDir()
	rawSpec, err := json.MarshalIndent(spec, "", "  ")
	if err != nil {
		t.Fatalf("marshal spec: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, fitout.SpecFileName), rawSpec, 0o644); err != nil {
		t.Fatalf("write fitout.json: %v", err)
	}
	for rel, data := range files {
		full := filepath.Join(dir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", rel, err)
		}
		if err := os.WriteFile(full, data, 0o644); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
	}
	var buf bytes.Buffer
	res, err := fitout.PackDir(dir, &buf, fitout.PackOptions{})
	if err != nil {
		t.Fatalf("PackDir: %v", err)
	}
	ext, err := fitout.InspectAndExtract(bytes.NewReader(buf.Bytes()), fitout.ExtractOptions{})
	if err != nil {
		t.Fatalf("InspectAndExtract: %v", err)
	}
	return buf.Bytes(), ext, res.SHA256
}

func TestFitoutwireDay2PG17_MultiSpaceRoutingKBTemplatesSeedsGrantsAndRoles(t *testing.T) {
	ctx := context.Background()
	env := setupFullDay2Env(t)

	const slug = "multi-space-showcase"
	spec := fitout.Spec{
		SchemaVersion: fitout.SpecSchemaVersion,
		Slug:          slug,
		Version:       "1.0.0",
		Name:          fitout.LocalizedText{EN: "Multi-Space Showcase"},
		Roles: []fitout.FitoutRoleSpec{
			{
				Slug:        "operations_director",
				BaseRole:    "admin",
				Name:        fitout.LocalizedText{EN: "Operations Director"},
				Permissions: []string{"space:write", "table:write", "approval:decide"},
			},
			{
				Slug:        "compliance_reviewer",
				BaseRole:    "member",
				Name:        fitout.LocalizedText{EN: "Compliance Reviewer"},
				Permissions: []string{"space:read", "table:read"},
			},
		},
		RequiredSecrets: []fitout.RequiredSecretSpec{
			{Key: "CONFIGURED_CONNECTOR_TOKEN", Scope: "vault"},
			{Key: "MISSING_WEBHOOK_SECRET", Scope: "vault"},
		},
		Assets: fitout.FitoutAssets{
			Spaces: []string{
				"assets/spaces/sales.json",
				"assets/spaces/finance.json",
				"assets/spaces/compliance.json",
			},
			Tables: []string{
				"assets/tables/sales_quotes.json",
				"assets/tables/finance_ledgers.json",
			},
			Workflows: []string{
				"assets/workflows/compliance_audit.json",
			},
			KBDocuments: []fitout.KBDocumentAsset{
				{Path: "assets/kb/compliance-sop.md", SpaceSlug: "compliance-vault", TargetPath: "kb/compliance-sop.md", Title: "Compliance SOP"},
			},
			VFSTemplates: []fitout.VFSTemplateAsset{
				{Path: "assets/templates/quote-template.docx", SpaceSlug: "sales-hub", TargetPath: "templates/quote-template.docx"},
			},
			DemoSeeds: []fitout.DemoSeedAsset{
				{Path: "assets/seeds/starter_quotes.json", SpaceSlug: "sales-hub", TableSlug: "sales_quotes"},
			},
			Brand: map[string]any{
				"kb_handbooks": []string{"assets/kb/brand-handbook.md"},
			},
		},
	}

	files := map[string][]byte{
		"assets/spaces/sales.json": []byte(`{
			"slug": "sales-hub",
			"name": "Sales Hub",
			"kind": "department",
			"grants": [
				{"subject_type": "org", "permission": "read"},
				{"subject_type": "role", "role": "member", "permission": "write"}
			]
		}`),
		"assets/spaces/finance.json": []byte(`{
			"slug": "finance-desk",
			"name": "Finance Desk",
			"kind": "department",
			"grants": [
				{"subject_type": "role", "role": "admin", "permission": "admin"}
			]
		}`),
		"assets/spaces/compliance.json": []byte(`{
			"slug": "compliance-vault",
			"name": "Compliance Vault",
			"kind": "department"
		}`),
		"assets/tables/sales_quotes.json": []byte(`{
			"slug": "sales_quotes",
			"space_slug": "sales-hub",
			"name": "Sales Quotations",
			"approval_lock_fields": ["fld_approved_price"],
			"fields": [
				{"field_key": "fld_quote_code", "name": "Quote Code", "type": "text", "required": true},
				{"field_key": "fld_approved_price", "name": "Approved Price", "type": "currency"}
			]
		}`),
		"assets/tables/finance_ledgers.json": []byte(`{
			"slug": "finance_ledgers",
			"space_slug": "finance-desk",
			"name": "Finance Ledgers",
			"fields": [
				{"field_key": "fld_entry_no", "name": "Entry No", "type": "text"}
			]
		}`),
		"assets/workflows/compliance_audit.json": []byte(`{
			"slug": "compliance-nightly-scan",
			"space_slug": "compliance-vault",
			"name": "Compliance Nightly Scan",
			"trigger_type": "schedule",
			"trigger_config": {"cron": "0 2 * * *"},
			"steps": [
				{"id": "s1", "name": "Log Scan", "type": "condition", "config": {"field": "ok", "operator": "not_empty"}}
			]
		}`),
		"assets/kb/compliance-sop.md":          []byte("# Compliance SOP v1.0\nMandatory review checklist.\n"),
		"assets/kb/brand-handbook.md":          []byte("# Workspace Handbook\nWelcome to the workspace.\n"),
		"assets/templates/quote-template.docx": []byte("PK-MOCK-DOCX-TEMPLATE-V1"),
		"assets/seeds/starter_quotes.json": []byte(`{
			"table_slug": "sales_quotes",
			"records": [
				{"_seed_id": "seed-q-001", "fld_quote_code": "Q-2026-001", "fld_approved_price": 12500},
				{"_seed_id": "seed-q-002", "fld_quote_code": "Q-2026-002", "fld_approved_price": 28900}
			]
		}`),
	}

	rawArchive, ext, shaHex := packFitoutBundleForTest(t, spec, files)
	res, err := env.lc.InstallOrUpgrade(ctx, fitout.InstallInput{
		OrgID:        env.tk.Org.ID,
		Slug:         slug,
		Version:      "1.0.0",
		Spec:         &spec,
		ArchiveFiles: ext.Files,
		RawArchive:   rawArchive,
		BundleSHA256: shaHex,
		Actor:        env.tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("InstallOrUpgrade v1.0.0: %v", err)
	}

	if res.Materialized == nil {
		t.Fatalf("expected Materialized report")
	}
	if res.Materialized.Spaces.Created != 3 || res.Materialized.Tables.Created != 2 ||
		res.Materialized.Workflows.Created != 1 || res.Materialized.KBDocuments.Created != 2 ||
		res.Materialized.VFSTemplates.Created != 1 || res.Materialized.DemoSeeds.Created != 2 ||
		res.Materialized.Roles.Created != 2 {
		t.Fatalf("unexpected materialized counts: %+v", res.Materialized)
	}

	// Verify multi-space routing: sales_quotes is in sales-hub (NOT org-all), finance_ledgers is in finance-desk!
	salesSp, err := env.tk.Store.GetSpaceBySlug(ctx, env.tk.Org.ID, "sales-hub")
	if err != nil {
		t.Fatalf("GetSpaceBySlug sales-hub: %v", err)
	}
	financeSp, err := env.tk.Store.GetSpaceBySlug(ctx, env.tk.Org.ID, "finance-desk")
	if err != nil {
		t.Fatalf("GetSpaceBySlug finance-desk: %v", err)
	}
	compSp, err := env.tk.Store.GetSpaceBySlug(ctx, env.tk.Org.ID, "compliance-vault")
	if err != nil {
		t.Fatalf("GetSpaceBySlug compliance-vault: %v", err)
	}

	salesTbl, err := env.tables.GetTableBySlug(ctx, salesSp.ID, "sales_quotes")
	if err != nil {
		t.Fatalf("sales_quotes must exist in sales-hub: %v", err)
	}
	if len(salesTbl.Table.ApprovalLockFields) != 1 || salesTbl.Table.ApprovalLockFields[0] != "fld_approved_price" {
		t.Fatalf("approval_lock_fields must stay intact on sales_quotes: %+v", salesTbl.Table.ApprovalLockFields)
	}
	if _, err := env.tables.GetTableBySlug(ctx, financeSp.ID, "finance_ledgers"); err != nil {
		t.Fatalf("finance_ledgers must exist in finance-desk: %v", err)
	}
	if _, err := env.tables.GetTableBySlug(ctx, salesSp.ID, "finance_ledgers"); err == nil {
		t.Fatalf("finance_ledgers must NOT leak into sales-hub")
	}

	// Verify controlled demo_seeds populated locked column fld_approved_price cleanly, while unapproved agent edits are still blocked!
	qRes, err := env.tables.QueryRecords(ctx, salesTbl.Table.ID, tables.QueryRecordsInput{Limit: 10})
	if err != nil || len(qRes.Items) != 2 {
		t.Fatalf("expected 2 seeded rows in sales_quotes, got len=%d err=%v", len(qRes.Items), err)
	}
	if _, err := env.tables.UpsertRecord(ctx, salesTbl.Table.ID, tables.Actor{Type: tables.ActorAgent, ID: "unapproved-agent"}, tables.UpsertRecordInput{
		RecordID: qRes.Items[0].ID,
		Data:     map[string]any{"fld_approved_price": 1},
	}); err == nil {
		t.Fatalf("expected unapproved agent mutation on approval_lock_fields column fld_approved_price to be blocked!")
	}

	// Verify workflow landed in compliance-vault!
	compWFs, err := env.wf.ListWorkflows(ctx, workflows.ListWorkflowsFilter{OrgID: env.tk.Org.ID, SpaceID: compSp.ID})
	if err != nil || len(compWFs) != 1 || compWFs[0].Name != "Compliance Nightly Scan" {
		t.Fatalf("expected workflow routed to compliance-vault, got %+v err=%v", compWFs, err)
	}

	// Verify KB document in compliance-vault and VFS template in sales-hub!
	sopBytes, _, err := env.vfs.ReadFile(ctx, compSp.Slug, "kb/compliance-sop.md")
	if err != nil || !strings.Contains(string(sopBytes), "Compliance SOP v1.0") {
		t.Fatalf("expected KB document in compliance-vault, got %q err=%v", string(sopBytes), err)
	}
	tplBytes, _, err := env.vfs.ReadFile(ctx, salesSp.Slug, "templates/quote-template.docx")
	if err != nil || string(tplBytes) != "PK-MOCK-DOCX-TEMPLATE-V1" {
		t.Fatalf("expected VFS template in sales-hub, got %q err=%v", string(tplBytes), err)
	}

	// Verify declarative space_grants landed in PG17!
	var salesOrgGrantCount int
	if err := env.tk.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM space_grants WHERE space_id = $1::uuid AND subject_type = 'org' AND permission = 'read'`, salesSp.ID).Scan(&salesOrgGrantCount); err != nil || salesOrgGrantCount != 1 {
		t.Fatalf("expected org read space_grant on sales-hub, got count=%d err=%v", salesOrgGrantCount, err)
	}

	// Verify SecretReadiness probe reflects live configured vs missing secret!
	if len(res.Materialized.SecretReadiness) != 2 || !res.Materialized.SecretReadiness[0].Configured || res.Materialized.SecretReadiness[1].Configured {
		t.Fatalf("unexpected SecretReadiness status: %+v", res.Materialized.SecretReadiness)
	}

	// Re-installing identical 1.0.0 must be 100% idempotent (0 duplicate demo seed rows).
	res2, err := env.lc.InstallOrUpgrade(ctx, fitout.InstallInput{
		OrgID:        env.tk.Org.ID,
		Slug:         slug,
		Version:      "1.0.0",
		Spec:         &spec,
		ArchiveFiles: ext.Files,
		RawArchive:   rawArchive,
		BundleSHA256: shaHex,
		Actor:        env.tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("re-install v1.0.0: %v", err)
	}
	if res2.Materialized.DemoSeeds.Created != 0 || res2.Materialized.DemoSeeds.Reused != 2 {
		t.Fatalf("expected demo seeds reused idempotently, got %+v", res2.Materialized.DemoSeeds)
	}
}

func TestFitoutwireDay2PG17_DriftPreservationForceOverwriteAtomicAbortAndRealRollback(t *testing.T) {
	ctx := context.Background()
	env := setupFullDay2Env(t)

	const slug = "day2-drift-suite"
	specV1 := fitout.Spec{
		SchemaVersion: fitout.SpecSchemaVersion,
		Slug:          slug,
		Version:       "1.0.0",
		Name:          fitout.LocalizedText{EN: "Day-2 Drift Suite"},
		Assets: fitout.FitoutAssets{
			Spaces:    []string{"assets/spaces/ops.json"},
			Tables:    []string{"assets/tables/cases.json"},
			Workflows: []string{"assets/workflows/triage.json"},
			Skills:    []string{"SKILL.md"},
			KBDocuments: []fitout.KBDocumentAsset{
				{Path: "assets/kb/playbook.md", SpaceSlug: "ops-center", TargetPath: "kb/playbook.md"},
			},
			ToneBlocks: []string{"views/dashboard.tone.json"},
		},
	}
	filesV1 := map[string][]byte{
		"assets/spaces/ops.json": []byte(`{"slug":"ops-center","name":"Ops Center","kind":"department"}`),
		"assets/tables/cases.json": []byte(`{
			"slug": "ops_cases",
			"space_slug": "ops-center",
			"name": "Standard Cases v1",
			"approval_lock_fields": ["fld_amount"],
			"fields": [
				{"field_key": "fld_case_no", "name": "Case No", "type": "text"},
				{"field_key": "fld_amount", "name": "Amount", "type": "currency"}
			],
			"views": [
				{"slug": "all_cases", "name": "All Cases v1", "kind": "grid", "config": {"density": "compact"}}
			]
		}`),
		"assets/workflows/triage.json": []byte(`{
			"slug": "case-triage",
			"space_slug": "ops-center",
			"name": "Case Triage v1",
			"trigger_type": "schedule",
			"trigger_config": {"cron": "0 8 * * *"},
			"steps": [
				{"id": "s1", "name": "Triage v1", "type": "condition", "config": {"field": "a", "operator": "not_empty"}}
			]
		}`),
		"SKILL.md": []byte("---\nname: day2-drift-assistant\nversion: 1.0.0\ndescription: v1 assistant\n---\n# Assistant v1\nBase instructions.\n"),
		"assets/kb/playbook.md": []byte("# Ops Playbook v1\nStandard vendor playbook.\n"),
		"views/dashboard.tone.json": []byte(`{
			"schema_version": "tone.blocks/v1",
			"id": "ops-board",
			"title": "Ops Dashboard v1",
			"root": {
				"id": "root-page",
				"type": "AppPage",
				"children": [
					{"id": "grid-1", "type": "DataGridBlock", "binding": {"table_id": "ops_cases", "columns": [{"field_key": "fld_case_no"}]}}
				]
			}
		}`),
	}

	rawV1, extV1, shaV1 := packFitoutBundleForTest(t, specV1, filesV1)
	if _, err := env.lc.InstallOrUpgrade(ctx, fitout.InstallInput{
		OrgID:        env.tk.Org.ID,
		Slug:         slug,
		Version:      "1.0.0",
		Spec:         &specV1,
		ArchiveFiles: extV1.Files,
		RawArchive:   rawV1,
		BundleSHA256: shaV1,
		Actor:        env.tk.Owner.User.ID,
	}); err != nil {
		t.Fatalf("install v1.0.0: %v", err)
	}

	opsSp, err := env.tk.Store.GetSpaceBySlug(ctx, env.tk.Org.ID, "ops-center")
	if err != nil {
		t.Fatalf("GetSpaceBySlug ops-center: %v", err)
	}
	tblV1, err := env.tables.GetTableBySlug(ctx, opsSp.ID, "ops_cases")
	if err != nil {
		t.Fatalf("GetTableBySlug ops_cases: %v", err)
	}

	// Customer inserts a live business record AND customizes Table, View, Workflow (disables cron!), Skill, and KB Playbook!
	liveRec, err := env.tables.UpsertRecord(
		tables.WithApprovedExecution(tables.WithSystemGovernanceBypass(ctx), "customer-entry"),
		tblV1.Table.ID,
		tables.Actor{Type: tables.ActorUser, ID: env.tk.Owner.User.ID},
		tables.UpsertRecordInput{Data: map[string]any{"fld_case_no": "CASE-LIVE-001", "fld_amount": 5000}},
	)
	if err != nil {
		t.Fatalf("insert customer record: %v", err)
	}

	customTblName := "Customer Custom Cases"
	if _, err := env.tables.UpdateTable(ctx, tblV1.Table.ID, tables.UpdateTableInput{
		Name:               &customTblName,
		ApprovalLockFields: []string{"fld_amount", "fld_case_no"},
	}); err != nil {
		t.Fatalf("customize table: %v", err)
	}
	customViewName := "Customer Filtered Cases"
	if _, err := env.tables.UpdateView(ctx, tblV1.Table.ID, tblV1.Views[0].ID, tables.UpdateViewInput{
		Name:   &customViewName,
		Config: map[string]any{"slug": "all_cases", "density": "spacious", "custom_filter": "vip"},
	}); err != nil {
		t.Fatalf("customize view: %v", err)
	}

	orgAllSp, err := env.tk.Store.GetSpaceBySlug(ctx, env.tk.Org.ID, "org-all")
	if err != nil {
		t.Fatalf("GetSpaceBySlug org-all: %v", err)
	}

	wfsV1, err := env.wf.ListWorkflows(ctx, workflows.ListWorkflowsFilter{OrgID: env.tk.Org.ID, SpaceID: opsSp.ID})
	if err != nil || len(wfsV1) != 1 {
		t.Fatalf("ListWorkflows: %v", err)
	}
	disabled := false
	customWFName := "Customer Paused Triage"
	if _, err := env.wf.UpdateWorkflow(ctx, wfsV1[0].ID, workflows.UpdateWorkflowInput{
		Name:    &customWFName,
		Enabled: &disabled,
	}); err != nil {
		t.Fatalf("customize workflow (disable): %v", err)
	}

	enabledTrue := true
	if _, err := env.ds.InstallSkill(ctx, devstudio.InstallSkillInput{
		OrgID:   env.tk.Org.ID,
		SpaceID: orgAllSp.ID,
		Slug:    "day2-drift-assistant",
		Name:    "day2-drift-assistant",
		Version: "1.0.0-custom",
		Content: "---\nname: day2-drift-assistant\nversion: 1.0.0-custom\n---\n# Customer Custom Prompt\nNever overwrite me.\n",
		Enabled: &enabledTrue,
	}); err != nil {
		t.Fatalf("customize skill: %v", err)
	}

	if _, err := env.vfs.WriteFile(ctx, opsSp.Slug, "kb/playbook.md", []byte("# Customer Edited Playbook\nInternal SOP.\n"), "text/markdown", env.tk.Owner.User.ID); err != nil {
		t.Fatalf("customize KB playbook: %v", err)
	}

	// Build v1.1.0: adds new column `fld_priority` to ops_cases, adds new workflow `case-escalation`,
	// and updates vendor defaults for triage workflow, skill, KB playbook, and Tone IR title.
	specV11 := specV1
	specV11.Version = "1.1.0"
	specV11.Assets.Workflows = []string{"assets/workflows/triage.json", "assets/workflows/escalation.json"}
	filesV11 := map[string][]byte{
		"assets/spaces/ops.json": filesV1["assets/spaces/ops.json"],
		"assets/tables/cases.json": []byte(`{
			"slug": "ops_cases",
			"space_slug": "ops-center",
			"name": "Standard Cases v1.1",
			"approval_lock_fields": ["fld_amount"],
			"fields": [
				{"field_key": "fld_case_no", "name": "Case No", "type": "text"},
				{"field_key": "fld_amount", "name": "Amount", "type": "currency"},
				{"field_key": "fld_priority", "name": "Priority", "type": "single_select", "options": ["low", "high"]}
			],
			"views": [
				{"slug": "all_cases", "name": "All Cases v1.1", "kind": "grid", "config": {"density": "normal"}}
			]
		}`),
		"assets/workflows/triage.json": []byte(`{
			"slug": "case-triage",
			"space_slug": "ops-center",
			"name": "Case Triage v1.1",
			"trigger_type": "schedule",
			"trigger_config": {"cron": "0 9 * * *"},
			"steps": [
				{"id": "s1", "name": "Triage v1.1", "type": "condition", "config": {"field": "b", "operator": "not_empty"}}
			]
		}`),
		"assets/workflows/escalation.json": []byte(`{
			"slug": "case-escalation",
			"space_slug": "ops-center",
			"name": "Case Escalation v1.1",
			"trigger_type": "manual",
			"steps": [
				{"id": "e1", "name": "Escalate", "type": "condition", "config": {"field": "x", "operator": "not_empty"}}
			]
		}`),
		"SKILL.md":                  []byte("---\nname: day2-drift-assistant\nversion: 1.1.0\ndescription: v1.1 assistant\n---\n# Assistant v1.1\nUpdated vendor prompt.\n"),
		"assets/kb/playbook.md":     []byte("# Ops Playbook v1.1\nUpdated vendor playbook.\n"),
		"views/dashboard.tone.json": []byte(strings.ReplaceAll(string(filesV1["views/dashboard.tone.json"]), "Ops Dashboard v1", "Ops Dashboard v1.1")),
	}

	rawV11, extV11, shaV11 := packFitoutBundleForTest(t, specV11, filesV11)

	// 1. Dry-run PlanWithSpec MUST report customer L5 drifts across table, view, workflow, skill, and kb_document!
	planV11, err := env.lc.PlanWithSpec(ctx, fitout.PlanInput{
		OrgID:        env.tk.Org.ID,
		Slug:         slug,
		Version:      "1.1.0",
		Spec:         &specV11,
		ArchiveFiles: extV11.Files,
	})
	if err != nil {
		t.Fatalf("PlanWithSpec v1.1.0: %v", err)
	}
	driftKinds := make(map[string]string)
	for _, d := range planV11.AssetDrifts {
		driftKinds[d.AssetKind] = d.Resolution
	}
	for _, wantKind := range []string{
		fitout.AssetKindTable,
		fitout.AssetKindView,
		fitout.AssetKindWorkflow,
		fitout.AssetKindSkill,
		fitout.AssetKindKBDocument,
	} {
		if driftKinds[wantKind] != fitout.DriftResolutionPreserved {
			t.Fatalf("expected PlanWithSpec drift on %q with resolution=preserved, got map=%+v (drifts=%+v)", wantKind, driftKinds, planV11.AssetDrifts)
		}
	}

	// 2. Default Upgrade to v1.1.0 (ForceOverwriteDrift=false):
	//    - Preserves all 5 customer L5 customizations (including paused workflow Enabled=false);
	//    - Still adds additive column `fld_priority` and new workflow `case-escalation`!
	upRes, err := env.lc.InstallOrUpgrade(ctx, fitout.InstallInput{
		OrgID:               env.tk.Org.ID,
		Slug:                slug,
		Version:             "1.1.0",
		Spec:                &specV11,
		ArchiveFiles:        extV11.Files,
		RawArchive:          rawV11,
		BundleSHA256:        shaV11,
		ForceOverwriteDrift: false,
		Actor:               env.tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("upgrade v1.1.0 (preserve drift): %v", err)
	}
	if len(upRes.Materialized.AssetDrifts) < 5 {
		t.Fatalf("expected >= 5 preserved drifts in MaterializeReport, got %+v", upRes.Materialized.AssetDrifts)
	}

	tblAfterPreserve, err := env.tables.GetTableBySlug(ctx, opsSp.ID, "ops_cases")
	if err != nil {
		t.Fatalf("GetTableBySlug after preserve upgrade: %v", err)
	}
	if tblAfterPreserve.Table.Name != "Customer Custom Cases" || len(tblAfterPreserve.Table.ApprovalLockFields) != 2 {
		t.Fatalf("expected customized table metadata/locks preserved, got %+v", tblAfterPreserve.Table)
	}
	hasPriorityField := false
	for _, f := range tblAfterPreserve.Fields {
		if f.FieldKey == "fld_priority" {
			hasPriorityField = true
		}
	}
	if !hasPriorityField {
		t.Fatalf("expected new v1.1.0 additive field fld_priority to be added even when table metadata drifted!")
	}
	if tblAfterPreserve.Views[0].Name != "Customer Filtered Cases" || tblAfterPreserve.Views[0].Config["custom_filter"] != "vip" {
		t.Fatalf("expected customized view config preserved, got %+v", tblAfterPreserve.Views[0])
	}

	wfTriageAfterPreserve, err := env.wf.GetWorkflow(ctx, wfsV1[0].ID)
	if err != nil {
		t.Fatalf("GetWorkflow triage: %v", err)
	}
	if wfTriageAfterPreserve.Enabled || wfTriageAfterPreserve.Name != "Customer Paused Triage" {
		t.Fatalf("expected paused & renamed customer workflow preserved (Enabled=false), got %+v", wfTriageAfterPreserve)
	}
	allWFsV11, err := env.wf.ListWorkflows(ctx, workflows.ListWorkflowsFilter{OrgID: env.tk.Org.ID, SpaceID: opsSp.ID})
	if err != nil || len(allWFsV11) != 2 {
		t.Fatalf("expected new v1.1.0 workflow case-escalation added alongside triage, got len=%d err=%v", len(allWFsV11), err)
	}

	skillsV11, err := env.ds.ListSkills(ctx, devstudio.ListSkillsFilter{OrgID: env.tk.Org.ID, SpaceID: orgAllSp.ID, Limit: 20})
	if err != nil || len(skillsV11) != 1 || !strings.Contains(skillsV11[0].ContentMD, "Customer Custom Prompt") {
		t.Fatalf("expected customized SKILL.md preserved, got %+v err=%v", skillsV11, err)
	}

	kbBytesAfterPreserve, _, err := env.vfs.ReadFile(ctx, opsSp.Slug, "kb/playbook.md")
	if err != nil || !strings.Contains(string(kbBytesAfterPreserve), "Customer Edited Playbook") {
		t.Fatalf("expected customized KB playbook preserved, got %q err=%v", string(kbBytesAfterPreserve), err)
	}

	// 3. Mid-Materialization Atomic Failure (v1.2.0-broken):
	//    Creates space `sp-broken-tx`, table `tbl_broken_tx`, adds column `fld_broken_col` to `ops_cases`,
	//    then fails Tone IR validation -> LIFO journal MUST revert every partial DB write and keep UI on v1.1.0!
	specBroken := specV11
	specBroken.Version = "1.2.0"
	specBroken.Assets.Spaces = []string{"assets/spaces/ops.json", "sp-broken-tx"}
	specBroken.Assets.Tables = []string{"assets/tables/cases.json", "assets/tables/broken_tbl.json"}
	filesBroken := make(map[string][]byte, len(filesV11)+1)
	for k, v := range filesV11 {
		filesBroken[k] = v
	}
	filesBroken["assets/tables/cases.json"] = []byte(`{
		"slug": "ops_cases",
		"space_slug": "ops-center",
		"name": "Standard Cases v1.2",
		"fields": [
			{"field_key": "fld_case_no", "name": "Case No", "type": "text"},
			{"field_key": "fld_amount", "name": "Amount", "type": "currency"},
			{"field_key": "fld_priority", "name": "Priority", "type": "single_select", "options": ["low", "high"]},
			{"field_key": "fld_broken_col", "name": "Broken Col", "type": "text"}
		]
	}`)
	filesBroken["assets/tables/broken_tbl.json"] = []byte(`{
		"slug": "tbl_broken_tx",
		"space_slug": "ops-center",
		"name": "Broken Table",
		"fields": [{"field_key": "fld_x", "name": "X", "type": "text"}]
	}`)
	// Invalid Tone IR component type triggers stageToneBlocksUI error AFTER spaces/tables/workflows/skills ran!
	filesBroken["views/dashboard.tone.json"] = []byte(`{
		"schema_version": "tone.blocks/v1",
		"id": "ops-board",
		"title": "Broken Dashboard",
		"root": {"id": "r", "type": "ArbitraryUnsafeIframe", "children": []}
	}`)

	if _, err := env.lc.InstallOrUpgrade(ctx, fitout.InstallInput{
		OrgID:        env.tk.Org.ID,
		Slug:         slug,
		Version:      "1.2.0",
		Spec:         &specBroken,
		ArchiveFiles: filesBroken,
		Actor:        env.tk.Owner.User.ID,
	}); err == nil {
		t.Fatalf("expected invalid Tone IR in v1.2.0 to fail InstallOrUpgrade atomically")
	}

	if _, err := env.tk.Store.GetSpaceBySlug(ctx, env.tk.Org.ID, "sp-broken-tx"); err == nil {
		t.Fatalf("expected LIFO rollback journal to delete newly created space sp-broken-tx")
	}
	if _, err := env.tables.GetTableBySlug(ctx, opsSp.ID, "tbl_broken_tx"); err == nil {
		t.Fatalf("expected LIFO rollback journal to delete newly created table tbl_broken_tx")
	}
	tblAfterAbort, err := env.tables.GetTableBySlug(ctx, opsSp.ID, "ops_cases")
	if err != nil {
		t.Fatalf("GetTableBySlug after abort: %v", err)
	}
	for _, f := range tblAfterAbort.Fields {
		if f.FieldKey == "fld_broken_col" {
			t.Fatalf("expected LIFO rollback journal to delete added field fld_broken_col after abort")
		}
	}
	principal := extsdk.Principal{UserID: env.tk.Owner.User.ID, OrgID: env.tk.Org.ID, Role: extsdk.RoleOwner, Scopes: []string{"*"}}
	uiSlotsAfterAbort := env.tk.Container.UIManifest(ctx, principal).Slots[extsdk.UISlotViewRoute]
	foundV11UI := false
	for _, s := range uiSlotsAfterAbort {
		if s.ID == "fitout."+slug+".ops-board" {
			if s.Props["fitout_version"] != "1.1.0" {
				t.Fatalf("expected live Tone IR UI slot to remain at 1.1.0 after aborted 1.2.0, got %v", s.Props["fitout_version"])
			}
			foundV11UI = true
		}
	}
	if !foundV11UI {
		t.Fatalf("expected live Tone IR UI slot fitout.%s.ops-board present", slug)
	}

	// 4. Explicit ForceOverwriteDrift=true upgrade to v1.1.1 overwrites drifted assets cleanly.
	specV111 := specV11
	specV111.Version = "1.1.1"
	rawV111, extV111, shaV111 := packFitoutBundleForTest(t, specV111, filesV11)
	if _, err := env.lc.InstallOrUpgrade(ctx, fitout.InstallInput{
		OrgID:               env.tk.Org.ID,
		Slug:                slug,
		Version:             "1.1.1",
		Spec:                &specV111,
		ArchiveFiles:        extV111.Files,
		RawArchive:          rawV111,
		BundleSHA256:        shaV111,
		ForceOverwriteDrift: true,
		Actor:               env.tk.Owner.User.ID,
	}); err != nil {
		t.Fatalf("upgrade v1.1.1 (ForceOverwriteDrift=true): %v", err)
	}
	kbBytesOverwritten, _, err := env.vfs.ReadFile(ctx, opsSp.Slug, "kb/playbook.md")
	if err != nil || !strings.Contains(string(kbBytesOverwritten), "Ops Playbook v1.1") {
		t.Fatalf("expected ForceOverwriteDrift=true to update KB playbook to v1.1, got %q err=%v", string(kbBytesOverwritten), err)
	}

	// 5. 1-Click Real Rollback to Revision 1 (v1.0.0):
	//    - Restores v1.0.0 SKILL.md, workflow, KB playbook, and Tone IR UI slot from BlobStore;
	//    - Soft-disables v1.1-only workflow `case-escalation`;
	//    - Preserves customer business record `CASE-LIVE-001` (never drops tables or columns)!
	rbRes, err := env.lc.Rollback(ctx, env.tk.Org.ID, "", slug, 1, env.tk.Owner.User.ID)
	if err != nil {
		t.Fatalf("Rollback to rev 1: %v", err)
	}
	if rbRes.Bundle.Version != "1.0.0" {
		t.Fatalf("expected bundle rolled back to 1.0.0, got %s", rbRes.Bundle.Version)
	}

	skillsAfterRB, _ := env.ds.ListSkills(ctx, devstudio.ListSkillsFilter{OrgID: env.tk.Org.ID, SpaceID: orgAllSp.ID, Limit: 20})
	if len(skillsAfterRB) != 1 || !strings.Contains(skillsAfterRB[0].ContentMD, "Assistant v1") {
		t.Fatalf("expected SKILL.md rolled back to v1.0.0 content from BlobStore, got %+v", skillsAfterRB)
	}
	wfsAfterRB, _ := env.wf.ListWorkflows(ctx, workflows.ListWorkflowsFilter{OrgID: env.tk.Org.ID, SpaceID: opsSp.ID})
	for _, wf := range wfsAfterRB {
		if strings.Contains(wf.Name, "Escalation") && wf.Enabled {
			t.Fatalf("expected v1.1-only workflow case-escalation soft-disabled on rollback to v1.0.0, got %+v", wf)
		}
	}
	for _, s := range env.tk.Container.UIManifest(ctx, principal).Slots[extsdk.UISlotViewRoute] {
		if s.ID == "fitout."+slug+".ops-board" && s.Props["fitout_version"] != "1.0.0" {
			t.Fatalf("expected Tone IR UI slot rolled back to 1.0.0, got %v", s.Props["fitout_version"])
		}
	}
	gotRec, err := env.tables.GetRecord(ctx, tblV1.Table.ID, liveRec.ID, true)
	if err != nil || gotRec.Data["fld_case_no"] != "CASE-LIVE-001" {
		t.Fatalf("customer table record MUST survive rollback untouched: rec=%+v err=%v", gotRec, err)
	}

	// 6. Clean Uninstall soft-disables remaining workflows & skills, removes UI slots & ExtRegistry, and keeps user data!
	unRes, err := env.lc.Uninstall(ctx, env.tk.Org.ID, slug, true, env.tk.Owner.User.ID)
	if err != nil || !unRes.Removed || unRes.AssetsDeactivated < 2 {
		t.Fatalf("expected Uninstall to deactivate workflows & skills, got %+v err=%v", unRes, err)
	}
	wfsAfterUninst, _ := env.wf.ListWorkflows(ctx, workflows.ListWorkflowsFilter{OrgID: env.tk.Org.ID, SpaceID: opsSp.ID})
	for _, wf := range wfsAfterUninst {
		if wf.Enabled {
			t.Fatalf("expected all bundle workflows disabled after Uninstall, got enabled %+v", wf)
		}
	}
	skillsAfterUninst, _ := env.ds.ListSkills(ctx, devstudio.ListSkillsFilter{OrgID: env.tk.Org.ID, SpaceID: orgAllSp.ID, Limit: 20})
	for _, sk := range skillsAfterUninst {
		if sk.Enabled {
			t.Fatalf("expected bundle skill disabled after Uninstall, got enabled %+v", sk)
		}
	}
	for _, s := range env.tk.Container.UIManifest(ctx, principal).Slots[extsdk.UISlotViewRoute] {
		if s.PluginSlug == slug {
			t.Fatalf("expected UI slot %q disposed on Uninstall", s.ID)
		}
	}
	if gotRecAfterUninst, err := env.tables.GetRecord(ctx, tblV1.Table.ID, liveRec.ID, true); err != nil || gotRecAfterUninst.Data["fld_case_no"] != "CASE-LIVE-001" {
		t.Fatalf("customer business data MUST survive Uninstall untouched: err=%v", err)
	}
}
