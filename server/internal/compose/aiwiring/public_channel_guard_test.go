package aiwiring

import (
	"context"
	"encoding/json"
	"reflect"
	"testing"

	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/conversations"
	"github.com/fdbase/fdbase/server/internal/modules/ontology"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestBuildToolRegistry_PublicChannelDowngradesPrincipalAndStripsPrivateAttrs(t *testing.T) {
	ctx := context.Background()
	container := extruntime.NewContainer()
	defer func() { _ = container.Shutdown(ctx) }()

	var (
		capturedInv      extsdk.ToolInvocation
		capturedAuthP    auth.Principal
		capturedAuthOK   bool
		capturedSDKP     extsdk.Principal
		capturedSDKOK    bool
		resolverCalled   int
		resolvedSpaceIDs []string
	)

	pluginScope := container.RootScope().ForkPlugin("plugin:ext-test-app", "ext-test-app", extsdk.ScopeLevelHost, nil)
	pluginScope.RegisterTool(extsdk.ToolSpec{
		Name:        "app_query_records",
		Description: "Generic plugin tool verifying L2-06 public channel downgrade",
		RiskLevel:   extsdk.RiskL0,
		ReadOnly:    true,
		InputSchema: map[string]any{"type": "object"},
	}, func(toolCtx context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		capturedInv = req
		capturedAuthP, capturedAuthOK = auth.PrincipalFromContext(toolCtx)
		capturedSDKP, capturedSDKOK = extsdk.PrincipalFromContext(toolCtx)
		return &extsdk.ToolResult{Content: "ok"}, nil
	})

	deps := &Deps{
		Container: container,
		PublicChannelAttrsResolver: func(_ context.Context, _, spaceID string) map[string]any {
			resolverCalled++
			resolvedSpaceIDs = append(resolvedSpaceIDs, spaceID)
			return map[string]any{
				"visible_container_ids": []string{"container-pub-1"},
			}
		},
	}
	reg := BuildToolRegistry(deps)

	deptID := "dept-finance"
	adminAuthPrincipal := auth.Principal{
		User: auth.User{
			ID:           "user-admin-1",
			OrgID:        "org-1",
			DepartmentID: &deptID,
			Role:         auth.RoleAdmin,
			Status:       auth.StatusActive,
		},
		Org:        auth.Organization{ID: "org-1", Slug: "acme", Name: "Acme", Mode: auth.ModeEnterprise},
		AuthMethod: auth.AuthMethodCookie,
		SessionID:  "sess-admin-1",
		Scopes:     []string{"*"},
		Attrs: map[string]any{
			"department": "finance",
			"clearance":  "executive",
			"regions":    []string{"EU"},
		},
	}
	adminCtx := auth.WithPrincipal(ctx, adminAuthPrincipal)

	// 1. Public #channel (visibility == "space"): admin MUST be downgraded to channel_public,
	//    private Attrs MUST be stripped, and both req.Principal & ctx principals MUST be sanitized.
	res, err := reg.ExecuteTool(adminCtx, contracts.ToolInvocation{
		OrgID:                  "org-1",
		SpaceID:                "sp-eng-1",
		SpaceSlug:              "eng",
		ConversationVisibility: conversations.VisibilitySpace,
		UserID:                 "user-admin-1",
		UserRole:               auth.RoleAdmin,
		CallerIdentity: contracts.CallerIdentity{
			OrgID:        "org-1",
			UserID:       "user-admin-1",
			DepartmentID: "dept-finance",
			Role:         auth.RoleAdmin,
		},
		ToolName:  "app_query_records",
		Arguments: json.RawMessage(`{}`),
	})
	if err != nil || res.IsError {
		t.Fatalf("public channel ExecuteTool failed: res=%+v err=%v", res, err)
	}
	if resolverCalled != 1 || !reflect.DeepEqual(resolvedSpaceIDs, []string{"sp-eng-1"}) {
		t.Fatalf("expected PublicChannelAttrsResolver called once for sp-eng-1, got count=%d spaces=%v", resolverCalled, resolvedSpaceIDs)
	}
	if capturedInv.Principal.Role != extsdk.RoleChannelPublic {
		t.Fatalf("SECURITY FAILURE: req.Principal.Role = %q, want %q", capturedInv.Principal.Role, extsdk.RoleChannelPublic)
	}
	if capturedInv.Principal.UserID != "space:sp-eng-1" {
		t.Fatalf("SECURITY FAILURE: req.Principal.UserID = %q, want space:sp-eng-1", capturedInv.Principal.UserID)
	}
	for _, privKey := range []string{"department", "department_id", "clearance", "regions"} {
		if v, exists := capturedInv.Principal.Attr(privKey); exists {
			t.Fatalf("SECURITY FAILURE: private attr %q leaked into tool invocation: %v", privKey, v)
		}
	}
	if v, _ := capturedInv.Principal.Attr("visible_container_ids"); !reflect.DeepEqual(v, []string{"container-pub-1"}) {
		t.Fatalf("expected space public visible_container_ids preserved, got %v", v)
	}
	if !capturedAuthOK || capturedAuthP.User.Role != auth.RoleChannelPublic || capturedAuthP.User.DepartmentID != nil {
		t.Fatalf("SECURITY FAILURE: ctx auth.Principal not downgraded: ok=%v p=%+v", capturedAuthOK, capturedAuthP)
	}
	if _, exists := capturedAuthP.Attr("department"); exists {
		t.Fatalf("SECURITY FAILURE: ctx auth.Principal retained private department attr")
	}
	if !capturedSDKOK || capturedSDKP.Role != extsdk.RoleChannelPublic {
		t.Fatalf("SECURITY FAILURE: ctx extsdk.Principal not downgraded: ok=%v p=%+v", capturedSDKOK, capturedSDKP)
	}

	// Verify OSP/PSP evaluation on the downgraded Principal:
	// - Private row owned by admin is filtered OUT (0 private rows).
	// - Public row is readable, while confidential/restricted columns are masked/stripped.
	objDef := extsdk.ObjectTypeDef{
		ID: "work_container",
		Policies: &extsdk.ObjectPoliciesDef{
			RowFilter: "object.visibility == 'space' or principal.role == 'admin' or object.owner_id == principal.user_id or object.id in principal.attrs.visible_container_ids",
			PropertyMasks: []extsdk.PropertyMaskDef{
				{
					Property:  "budget_cents",
					AllowWhen: "principal.role == 'admin' or principal.attrs.department in ['finance', 'ops']",
					MaskValue: nil,
				},
				{
					Property:  "internal_note",
					AllowWhen: "principal.role == 'admin' or principal.attrs.clearance in ['executive', 'manager']",
					MaskValue: "***REDACTED***",
				},
			},
		},
	}
	privateRow := map[string]any{
		"id":            "container-priv-1",
		"visibility":    "private",
		"owner_id":      "user-admin-1", // owned by the calling admin!
		"title":         "Secret M&A",
		"budget_cents":  99000000,
		"internal_note": "Confidential acquisition note",
	}
	publicRow := map[string]any{
		"id":            "container-pub-1",
		"visibility":    "space",
		"owner_id":      "user-admin-1",
		"title":         "Q4 Public Roadmap",
		"budget_cents":  5000000,
		"internal_note": "Internal risk memo",
	}

	privAllowed, err := ontology.EvalPolicyExpr(objDef.Policies.RowFilter, capturedInv.Principal, privateRow)
	if err != nil {
		t.Fatalf("EvalPolicyExpr(privateRow): %v", err)
	}
	if privAllowed {
		t.Fatalf("SECURITY FAILURE: private row owned by admin passed OSP in public #channel")
	}
	pubAllowed, err := ontology.EvalPolicyExpr(objDef.Policies.RowFilter, capturedInv.Principal, publicRow)
	if err != nil {
		t.Fatalf("EvalPolicyExpr(publicRow): %v", err)
	}
	if !pubAllowed {
		t.Fatalf("expected space-public row to remain readable in public #channel")
	}
	maskedProps, maskedKeys := ontology.ApplyPSP(objDef, capturedInv.Principal, publicRow)
	if _, exists := maskedProps["budget_cents"]; exists {
		t.Fatalf("SECURITY FAILURE: confidential budget_cents leaked in public #channel: %+v", maskedProps)
	}
	if maskedProps["internal_note"] != "***REDACTED***" {
		t.Fatalf("SECURITY FAILURE: restricted internal_note not redacted: %+v", maskedProps)
	}
	if maskedProps["title"] != "Q4 Public Roadmap" || len(maskedKeys) != 2 {
		t.Fatalf("unexpected masked public row props=%+v maskedKeys=%v", maskedProps, maskedKeys)
	}

	// 2. Private DM (visibility == "private"): admin retains full identity and private Attrs.
	res, err = reg.ExecuteTool(adminCtx, contracts.ToolInvocation{
		OrgID:                  "org-1",
		SpaceID:                "sp-eng-1",
		SpaceSlug:              "eng",
		ConversationVisibility: conversations.VisibilityPrivate,
		UserID:                 "user-admin-1",
		UserRole:               auth.RoleAdmin,
		CallerIdentity: contracts.CallerIdentity{
			OrgID:        "org-1",
			UserID:       "user-admin-1",
			DepartmentID: "dept-finance",
			Role:         auth.RoleAdmin,
		},
		ToolName:  "app_query_records",
		Arguments: json.RawMessage(`{}`),
	})
	if err != nil || res.IsError {
		t.Fatalf("private DM ExecuteTool failed: res=%+v err=%v", res, err)
	}
	if capturedInv.Principal.Role != auth.RoleAdmin || capturedInv.Principal.UserID != "user-admin-1" {
		t.Fatalf("private DM should preserve admin principal, got %+v", capturedInv.Principal)
	}
	if dept, _ := capturedInv.Principal.Attr("department"); dept != "finance" {
		t.Fatalf("private DM should preserve department attr, got %v", dept)
	}
	if ok, err := ontology.EvalPolicyExpr(objDef.Policies.RowFilter, capturedInv.Principal, privateRow); err != nil || !ok {
		t.Fatalf("private DM admin should see privateRow, ok=%v err=%v", ok, err)
	}
	dmProps, dmMasked := ontology.ApplyPSP(objDef, capturedInv.Principal, publicRow)
	if dmProps["budget_cents"] != 5000000 || len(dmMasked) != 0 {
		t.Fatalf("private DM admin should see unmasked budget_cents, got props=%+v masked=%v", dmProps, dmMasked)
	}
}

func TestDerivePublicChannelContext_Behavior(t *testing.T) {
	baseAuth := auth.Principal{
		User:       auth.User{ID: "u-owner", OrgID: "org-1", Role: auth.RoleOwner, Status: auth.StatusActive},
		Org:        auth.Organization{ID: "org-1"},
		AuthMethod: auth.AuthMethodCookie,
		Attrs:      map[string]any{"department": "finance", "clearance": "top"},
	}
	baseSDK := extsdk.Principal{
		UserID: "u-owner",
		OrgID:  "org-1",
		Role:   extsdk.RoleOwner,
		Attrs:  map[string]any{"department": "finance", "clearance": "top"},
	}
	ctx := auth.WithPrincipal(context.Background(), baseAuth)

	// Non-public visibility leaves context and principal untouched.
	outCtx, outSDK, downgraded := DerivePublicChannelContext(ctx, conversations.VisibilityPrivate, "sp-1", "eng", baseSDK, nil)
	if downgraded || outSDK.Role != extsdk.RoleOwner {
		t.Fatalf("private visibility must not downgrade: downgraded=%v sdk=%+v", downgraded, outSDK)
	}
	if ap, ok := auth.PrincipalFromContext(outCtx); !ok || ap.User.Role != auth.RoleOwner {
		t.Fatalf("private visibility mutated auth ctx: ok=%v ap=%+v", ok, ap)
	}

	// Public visibility downgrades both auth and extsdk principals in context.
	outCtx, outSDK, downgraded = DerivePublicChannelContext(ctx, conversations.VisibilitySpace, "sp-1", "eng", baseSDK, map[string]any{"public_ids": []string{"a"}})
	if !downgraded || outSDK.Role != extsdk.RoleChannelPublic || outSDK.UserID != "space:sp-1" {
		t.Fatalf("public visibility must downgrade sdk principal: downgraded=%v sdk=%+v", downgraded, outSDK)
	}
	if _, exists := outSDK.Attr("clearance"); exists {
		t.Fatalf("private clearance attr leaked into derived sdk principal")
	}
	if ap, ok := auth.PrincipalFromContext(outCtx); !ok || ap.User.Role != auth.RoleChannelPublic || ap.HasScope("write") {
		t.Fatalf("public visibility must downgrade auth ctx principal: ok=%v ap=%+v", ok, ap)
	}
	if sp, ok := extsdk.PrincipalFromContext(outCtx); !ok || sp.Role != extsdk.RoleChannelPublic {
		t.Fatalf("public visibility must attach derived extsdk principal to ctx: ok=%v sp=%+v", ok, sp)
	}
}
