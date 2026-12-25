package ontology_test

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/compose"
	"github.com/fdbase/fdbase/server/internal/compose/ontologywire"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/conversations"
	"github.com/fdbase/fdbase/server/internal/modules/ontology"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// TestPublicChannelPrincipal_OSPAndPSP_PurePolicyGuard verifies L2-06 policy behavior
// with zero external DB dependency so it always runs in every test environment.
func TestPublicChannelPrincipal_OSPAndPSP_PurePolicyGuard(t *testing.T) {
	allowedProps := map[string]extsdk.PropertyDef{
		"id":           {Key: "id", Type: extsdk.PropTypeText},
		"visibility":   {Key: "visibility", Type: extsdk.PropTypeText},
		"owner_id":     {Key: "owner_id", Type: extsdk.PropTypeText},
		"container_id": {Key: "container_id", Type: extsdk.PropTypeText},
		"budget_cents": {Key: "budget_cents", Type: extsdk.PropTypeCurrency},
		"risk_memo":    {Key: "risk_memo", Type: extsdk.PropTypeText},
	}
	objDef := extsdk.ObjectTypeDef{
		ID: "scoped_record",
		Policies: &extsdk.ObjectPoliciesDef{
			RowFilter: "object.visibility == 'space' or principal.role == 'admin' or principal.role == 'owner' or object.owner_id == principal.user_id or object.container_id in principal.attrs.public_container_ids",
			PropertyMasks: []extsdk.PropertyMaskDef{
				{
					Property:  "budget_cents",
					AllowWhen: "principal.role in ['owner', 'admin'] or principal.attrs.department == 'finance'",
					MaskValue: nil,
				},
				{
					Property:  "risk_memo",
					AllowWhen: "principal.role in ['owner', 'admin'] or principal.attrs.clearance in ['manager', 'executive']",
					MaskValue: nil,
				},
			},
		},
	}

	adminBase := extsdk.Principal{
		UserID: "user-admin-99",
		OrgID:  "org-1",
		Role:   extsdk.RoleAdmin,
		Attrs: map[string]any{
			"department": "finance",
			"clearance":  "executive",
		},
	}

	// Downgrade for public #channel with space-public container IDs.
	pubPrincipal := extsdk.DerivePublicChannelPrincipal(adminBase, "sp-1", map[string]any{
		"public_container_ids": []string{"c-pub-1"},
	})

	// 1. SQL OSP compiler must NOT short-circuit to AlwaysTrue for downgraded admin!
	compiled, err := ontology.CompileOSPSQL(objDef.Policies.RowFilter, pubPrincipal, allowedProps, "data", 1)
	if err != nil {
		t.Fatalf("CompileOSPSQL(pubPrincipal): %v", err)
	}
	if compiled.AlwaysTrue {
		t.Fatalf("SECURITY FAILURE: OSP compiled to AlwaysTrue for downgraded public channel principal: %+v", compiled)
	}

	// 2. Private rows (even when owned by the calling admin!) MUST evaluate to false.
	privateRow := map[string]any{
		"id":           "rec-priv-1",
		"visibility":   "private",
		"owner_id":     "user-admin-99",
		"container_id": "c-priv-1",
		"budget_cents": 880000,
		"risk_memo":    "Secret vendor margin",
	}
	if ok, err := ontology.EvalPolicyExpr(objDef.Policies.RowFilter, pubPrincipal, privateRow); err != nil || ok {
		t.Fatalf("SECURITY FAILURE: private row passed OSP under channel_public: ok=%v err=%v", ok, err)
	}

	// 3. Space-public rows MUST remain readable, with confidential/restricted properties stripped.
	publicRow := map[string]any{
		"id":           "rec-pub-1",
		"visibility":   "space",
		"owner_id":     "user-admin-99",
		"container_id": "c-pub-1",
		"budget_cents": 250000,
		"risk_memo":    "Internal escalation memo",
	}
	if ok, err := ontology.EvalPolicyExpr(objDef.Policies.RowFilter, pubPrincipal, publicRow); err != nil || !ok {
		t.Fatalf("expected public row to pass OSP under channel_public, ok=%v err=%v", ok, err)
	}
	masked, maskedKeys := ontology.ApplyPSP(objDef, pubPrincipal, publicRow)
	if _, leaked := masked["budget_cents"]; leaked {
		t.Fatalf("SECURITY FAILURE: budget_cents leaked under channel_public: %+v", masked)
	}
	if _, leaked := masked["risk_memo"]; leaked {
		t.Fatalf("SECURITY FAILURE: risk_memo leaked under channel_public: %+v", masked)
	}
	if len(maskedKeys) != 2 {
		t.Fatalf("expected 2 masked keys, got %v", maskedKeys)
	}
	if ontology.IsPropertyAllowedForPrincipal(objDef, pubPrincipal, nil, "budget_cents") {
		t.Fatalf("SECURITY FAILURE: IsPropertyAllowedForPrincipal allowed budget_cents under channel_public")
	}

	// 4. Without public_container_ids, a rowFilter relying solely on admin/owner/container fails closed to AlwaysFalse.
	strictFilter := "principal.role == 'admin' or object.owner_id == principal.user_id or object.container_id in principal.attrs.public_container_ids"
	noPublicContainers := extsdk.DerivePublicChannelPrincipal(adminBase, "sp-1", nil)
	if ok, err := ontology.EvalPolicyExpr(strictFilter, noPublicContainers, privateRow); err != nil || ok {
		t.Fatalf("SECURITY FAILURE: private row leaked under strict OSP without public containers: ok=%v err=%v", ok, err)
	}
}

// TestOntologyMCP_PublicChannelDowngrade_EndToEnd verifies full L2-06 enforcement through
// CompositeToolRegistry -> Cordis ToolRegistry -> Ontology MCP -> SpaceStoreAdapter -> OSP/PSP.
func TestOntologyMCP_PublicChannelDowngrade_EndToEnd(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := ontology.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("ontology.Migrate: %v", err)
	}
	spPublic := tk.CreateSpace(t, "pub-ch-"+uuid.NewString()[:6], "Public Channel Space")
	spOther := tk.CreateSpace(t, "other-sp-"+uuid.NewString()[:6], "Other Private Space")

	tbl := newMemNativeTableBackend()
	tbl.seed("initiatives", ontology.BackingRecord{
		ID: "init-pub-1",
		Properties: map[string]any{
			"id":            "init-pub-1",
			"title":         "Public Launch Initiative",
			"visibility":    "space",
			"owner_id":      tk.Owner.User.ID,
			"container_id":  "cont-pub-1",
			"budget_cents":  1200000,
			"internal_memo": "Executive margin note",
		},
	})
	tbl.seed("initiatives", ontology.BackingRecord{
		ID: "init-priv-1",
		Properties: map[string]any{
			"id":            "init-priv-1",
			"title":         "Confidential Acquisition",
			"visibility":    "private",
			"owner_id":      tk.Owner.User.ID, // Owned by the Org Owner calling from the public #channel!
			"container_id":  "cont-priv-1",
			"budget_cents":  99000000,
			"internal_memo": "Top secret M&A details",
		},
	})

	container := extruntime.NewContainer()
	defer func() { _ = container.Shutdown(ctx) }()

	spaceAdapter := &ontologywire.SpaceStoreAdapter{
		Store: tk.Store,
		Auth:  tk.Auth,
	}
	ontPlugin := ontology.NewPlugin(ontology.PluginConfig{
		Pool:         tk.Pool,
		DirectPool:   tk.Pool,
		SkipMigrate:  true,
		NativeTables: tbl,
		Spaces:       spaceAdapter,
	})
	ontScope := container.RootScope().ForkPlugin("plugin:ontology", ontology.ModuleSlug, extsdk.ScopeLevelHost, nil)
	if err := ontPlugin.Apply(ontScope); err != nil {
		t.Fatalf("ontPlugin.Apply: %v", err)
	}

	schema := &extsdk.OntologySchema{
		SchemaVersion: extsdk.OntologySchemaVersionV1,
		Namespace:     "ops_sec",
		ObjectTypes: []extsdk.ObjectTypeDef{
			{
				ID:            "initiative",
				DisplayName:   map[string]string{"en": "Initiative"},
				PrimaryKey:    "id",
				TitleProperty: "title",
				Backing:       extsdk.BackingSourceDef{Kind: extsdk.BackingKindNativeTable, TableSlug: "initiatives"},
				Properties: []extsdk.PropertyDef{
					{Key: "id", Type: extsdk.PropTypeText, Required: true},
					{Key: "title", Type: extsdk.PropTypeText, Required: true},
					{Key: "visibility", Type: extsdk.PropTypeText},
					{Key: "owner_id", Type: extsdk.PropTypeText},
					{Key: "container_id", Type: extsdk.PropTypeText},
					{Key: "budget_cents", Type: extsdk.PropTypeCurrency, Sensitivity: extsdk.SensitivityConfidential},
					{Key: "internal_memo", Type: extsdk.PropTypeText, Sensitivity: extsdk.SensitivityRestricted},
				},
				Policies: &extsdk.ObjectPoliciesDef{
					RowFilter: "object.visibility == 'space' or principal.role in ['owner', 'admin'] or object.owner_id == principal.user_id or object.container_id in principal.attrs.public_container_ids",
					PropertyMasks: []extsdk.PropertyMaskDef{
						{
							Property:  "budget_cents",
							AllowWhen: "principal.role in ['owner', 'admin'] or principal.attrs.department == 'finance'",
							MaskValue: nil,
						},
						{
							Property:  "internal_memo",
							AllowWhen: "principal.role in ['owner', 'admin'] or principal.attrs.clearance == 'executive'",
							MaskValue: "***REDACTED***",
						},
					},
				},
			},
		},
		ActionTypes: []extsdk.ActionTypeDef{
			{
				ID:        "rename_initiative",
				RiskLevel: extsdk.RiskL1,
				Parameters: []extsdk.ActionParamDef{
					{Name: "target", Type: extsdk.ActionParamObjectRef, ObjectType: "initiative", Required: true},
					{Name: "title", Type: extsdk.ActionParamText, Required: true},
				},
				Effects: []extsdk.ActionEffectDef{
					{Kind: extsdk.EffectMutateObject, Target: "target", Patch: map[string]any{"title": "params.title"}},
				},
			},
		},
	}

	if _, _, err := ontPlugin.Service().UpsertSchema(ctx, tk.Org.ID, spPublic.ID, spPublic.Slug, tk.Owner.User.ID, schema); err != nil {
		t.Fatalf("UpsertSchema: %v", err)
	}

	reg := compose.NewCompositeToolRegistryWithRuntime(container.Tools())
	reg.SetPublicChannelAttrsResolver(func(_ context.Context, _, spaceID string) map[string]any {
		if spaceID == spPublic.ID {
			return map[string]any{"public_container_ids": []string{"cont-pub-1"}}
		}
		return nil
	})

	ownerAuthP := auth.Principal{
		User:       tk.Owner.User,
		Org:        tk.Org,
		AuthMethod: auth.AuthMethodCookie,
		Scopes:     []string{"*"},
		Attrs: map[string]any{
			"department": "finance",
			"clearance":  "executive",
		},
	}
	ownerCtx := auth.WithPrincipal(ctx, ownerAuthP)

	// 1. Negative security test: Org Owner in PUBLIC #channel queries ontology_query_ops_sec_initiative.
	//    Expect: 0 private rows, 1 public row, budget_cents stripped (absent/null), internal_memo redacted.
	pubRes, err := reg.ExecuteTool(ownerCtx, contracts.ToolInvocation{
		OrgID:                  tk.Org.ID,
		SpaceID:                spPublic.ID,
		SpaceSlug:              spPublic.Slug,
		ConversationVisibility: conversations.VisibilitySpace,
		UserID:                 tk.Owner.User.ID,
		UserRole:               auth.RoleOwner,
		CallerIdentity: contracts.CallerIdentity{
			OrgID:  tk.Org.ID,
			UserID: tk.Owner.User.ID,
			Role:   auth.RoleOwner,
		},
		ToolName:  "ontology_query_ops_sec_initiative",
		Arguments: json.RawMessage(`{}`),
	})
	if err != nil || pubRes.IsError {
		t.Fatalf("public channel ontology query failed: res=%+v err=%v", pubRes, err)
	}
	var pubPayload ontology.QueryObjectsResult
	if err := json.Unmarshal(pubRes.Data, &pubPayload); err != nil {
		t.Fatalf("unmarshal query result: %v (raw=%s)", err, string(pubRes.Data))
	}
	if len(pubPayload.Items) != 1 || pubPayload.Items[0].ID != "init-pub-1" {
		t.Fatalf("SECURITY FAILURE: expected ONLY public initiative init-pub-1 in public #channel, got %+v", pubPayload.Items)
	}
	if _, leaked := pubPayload.Items[0].Properties["budget_cents"]; leaked {
		t.Fatalf("SECURITY FAILURE: confidential budget_cents leaked in public #channel: %+v", pubPayload.Items[0].Properties)
	}
	if pubPayload.Items[0].Properties["internal_memo"] != "***REDACTED***" {
		t.Fatalf("SECURITY FAILURE: restricted internal_memo not redacted in public #channel: %+v", pubPayload.Items[0].Properties)
	}

	// 2. Negative side-channel test: filtering on PSP-restricted budget_cents in public #channel MUST be rejected.
	filterRes, err := reg.ExecuteTool(ownerCtx, contracts.ToolInvocation{
		OrgID:                  tk.Org.ID,
		SpaceID:                spPublic.ID,
		SpaceSlug:              spPublic.Slug,
		ConversationVisibility: conversations.VisibilitySpace,
		UserID:                 tk.Owner.User.ID,
		UserRole:               auth.RoleOwner,
		ToolName:               "ontology_query_ops_sec_initiative",
		Arguments:              json.RawMessage(`{"filters":[{"property":"budget_cents","op":"gt","value":100}]}`),
	})
	if err != nil || !filterRes.IsError || !strings.Contains(filterRes.Content, "restricted property") {
		t.Fatalf("SECURITY FAILURE: public channel filter on restricted budget_cents should fail closed, got res=%+v err=%v", filterRes, err)
	}

	// 3. Negative cross-space test: public #channel MUST NOT pivot to another space via space_slug argument.
	crossRes, err := reg.ExecuteTool(ownerCtx, contracts.ToolInvocation{
		OrgID:                  tk.Org.ID,
		SpaceID:                spPublic.ID,
		SpaceSlug:              spPublic.Slug,
		ConversationVisibility: conversations.VisibilitySpace,
		UserID:                 tk.Owner.User.ID,
		UserRole:               auth.RoleOwner,
		ToolName:               "ontology_query_ops_sec_initiative",
		Arguments:              json.RawMessage(`{"space_slug":"` + spOther.Slug + `"}`),
	})
	if err != nil || !crossRes.IsError || !strings.Contains(crossRes.Content, "forbidden") {
		t.Fatalf("SECURITY FAILURE: cross-space query in public #channel should be forbidden, got res=%+v err=%v", crossRes, err)
	}

	// 4. Negative mutation test: mutating action in public #channel MUST be forbidden.
	mutRes, err := reg.ExecuteTool(ownerCtx, contracts.ToolInvocation{
		OrgID:                  tk.Org.ID,
		SpaceID:                spPublic.ID,
		SpaceSlug:              spPublic.Slug,
		ConversationVisibility: conversations.VisibilitySpace,
		UserID:                 tk.Owner.User.ID,
		UserRole:               auth.RoleOwner,
		ToolName:               "action_ops_sec_rename_initiative",
		Arguments:              json.RawMessage(`{"target":"init-pub-1","title":"Hijacked"}`),
	})
	if err != nil || !mutRes.IsError || !strings.Contains(mutRes.Content, "forbidden") {
		t.Fatalf("SECURITY FAILURE: mutating ontology action in public #channel should be forbidden, got res=%+v err=%v", mutRes, err)
	}

	// 5. Defense-in-depth test: direct Cordis ToolRegistry.Execute bypassing CompositeToolRegistry
	//    with an un-downgraded Owner principal + ConversationVisibility="space" MUST still downgrade!
	directRes, err := container.Tools().Execute(ctx, extsdk.ToolInvocation{
		ToolName:               "ontology_query_ops_sec_initiative",
		Arguments:              json.RawMessage(`{}`),
		SpaceSlug:              spPublic.Slug,
		ConversationVisibility: conversations.VisibilitySpace,
		Principal: extsdk.Principal{
			UserID: tk.Owner.User.ID,
			OrgID:  tk.Org.ID,
			Role:   extsdk.RoleOwner,
			Attrs: map[string]any{
				"department": "finance",
				"clearance":  "executive",
			},
		},
	})
	if err != nil || directRes == nil || directRes.IsError {
		t.Fatalf("direct Cordis public channel query failed: res=%+v err=%v", directRes, err)
	}
	var directPayload ontology.QueryObjectsResult
	if err := json.Unmarshal(directRes.Data, &directPayload); err != nil {
		t.Fatalf("unmarshal direct query result: %v", err)
	}
	if len(directPayload.Items) != 1 || directPayload.Items[0].ID != "init-pub-1" {
		t.Fatalf("SECURITY FAILURE: direct Cordis bypass leaked private rows: %+v", directPayload.Items)
	}
	if _, leaked := directPayload.Items[0].Properties["budget_cents"]; leaked {
		t.Fatalf("SECURITY FAILURE: direct Cordis bypass leaked budget_cents: %+v", directPayload.Items[0].Properties)
	}

	// 6. Positive control: same Org Owner in PRIVATE DM sees both initiatives and unmasked budget/memo.
	privRes, err := reg.ExecuteTool(ownerCtx, contracts.ToolInvocation{
		OrgID:                  tk.Org.ID,
		SpaceID:                spPublic.ID,
		SpaceSlug:              spPublic.Slug,
		ConversationVisibility: conversations.VisibilityPrivate,
		UserID:                 tk.Owner.User.ID,
		UserRole:               auth.RoleOwner,
		CallerIdentity: contracts.CallerIdentity{
			OrgID:  tk.Org.ID,
			UserID: tk.Owner.User.ID,
			Role:   auth.RoleOwner,
		},
		ToolName:  "ontology_query_ops_sec_initiative",
		Arguments: json.RawMessage(`{}`),
	})
	if err != nil || privRes.IsError {
		t.Fatalf("private DM ontology query failed: res=%+v err=%v", privRes, err)
	}
	var privPayload ontology.QueryObjectsResult
	if err := json.Unmarshal(privRes.Data, &privPayload); err != nil {
		t.Fatalf("unmarshal private DM result: %v", err)
	}
	if len(privPayload.Items) != 2 {
		t.Fatalf("expected 2 initiatives in private DM for owner, got %d: %+v", len(privPayload.Items), privPayload.Items)
	}
	for _, item := range privPayload.Items {
		if _, ok := item.Properties["budget_cents"]; !ok {
			t.Fatalf("expected unmasked budget_cents in private DM for owner, got %+v", item.Properties)
		}
		if item.Properties["internal_memo"] == "***REDACTED***" {
			t.Fatalf("expected unmasked internal_memo in private DM for owner, got %+v", item.Properties)
		}
	}
}
