package meetingswire

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/compose/ontologywire"
	"github.com/fdbase/fdbase/server/internal/compose/providers"
	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/meetings"
	"github.com/fdbase/fdbase/server/internal/modules/ontology"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// TestActionApprovalBridge_RealApprovalsAndOntologyE2E verifies the complete Step 3 HITL loop:
//   meetings.CreateActionProposal -> L1 core/approvals (kind=meetings.action_proposal)
//   -> human approves -> Cordis BindApprovalHooksBridge -> meetings.OnApprovalDecided
//   -> meetingswire.ActionApprovalBridge -> modules/ontology.ExecuteAction (with PreApprovedID)
//   -> proposal status=executed + immutable audit_logs recorded.
func TestActionApprovalBridge_RealApprovalsAndOntologyE2E(t *testing.T) {
	k := testkernel.NewTestKernel(t)
	ctx := context.Background()

	if err := meetings.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("meetings.Migrate: %v", err)
	}
	if err := ontology.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("ontology.Migrate: %v", err)
	}

	sp := k.CreateSpace(t, "step3-hitl-e2e", "Step3 HITL E2E")
	approver := k.CreateUser(t, "approver_admin", "approver@test.local", "Password123!", "admin")

	ontSvc := ontology.NewService(ontology.ServiceConfig{
		Pool:      k.Pool,
		EventBus:  k.EventBus,
		Approvals: &ontologywire.ApprovalsAdapter{Approvals: k.Approvals},
		Audit:     &ontologywire.AuditAdapter{Audit: k.Audit},
		Spaces:    &ontologywire.SpaceStoreAdapter{Store: k.Store, Auth: k.Auth},
	})

	// Deploy a real Ontology schema with an L3 HITL-required ActionType emitting a domain event.
	// Because meetings.action_proposal already passed L1 HITL approval, PreApprovedID must execute
	// it atomically without spawning a duplicate secondary approval.
	schema := &extsdk.OntologySchema{
		SchemaVersion: extsdk.OntologySchemaVersionV1,
		Namespace:     "crm",
		Description:   "CRM Deals",
		ObjectTypes: []extsdk.ObjectTypeDef{
			{
				ID:            "deal",
				DisplayName:   map[string]string{"en": "Deal"},
				PrimaryKey:    "fld_id",
				TitleProperty: "fld_name",
				Backing:       extsdk.BackingSourceDef{Kind: extsdk.BackingKindNativeTable, TableSlug: "deals"},
				Properties: []extsdk.PropertyDef{
					{Key: "fld_id", Type: extsdk.PropTypeText, Required: true},
					{Key: "fld_name", Type: extsdk.PropTypeText, Required: true},
				},
			},
		},
		ActionTypes: []extsdk.ActionTypeDef{
			{
				ID:          "update_deal_stage",
				DisplayName: map[string]string{"en": "Update Deal Stage"},
				RiskLevel:   extsdk.RiskL3,
				HITL:        &extsdk.ActionHITLDef{AlwaysRequire: true, ApproverRoles: []string{"admin", "owner"}},
				Parameters: []extsdk.ActionParamDef{
					{Name: "deal_id", Type: extsdk.ActionParamText, Required: true},
					{Name: "stage", Type: extsdk.ActionParamText, Required: true},
					{Name: "evidence_uri", Type: extsdk.ActionParamText},
					{Name: "meeting_id", Type: extsdk.ActionParamText},
				},
				Effects: []extsdk.ActionEffectDef{
					{
						Kind: extsdk.EffectEmitEvent,
						Type: "crm.deal.stage_updated",
						Payload: map[string]any{
							"deal_id":      "${params.deal_id}",
							"stage":        "${params.stage}",
							"evidence_uri": "${params.evidence_uri}",
						},
					},
				},
			},
		},
	}
	if _, _, err := ontSvc.UpsertSchema(ctx, k.Org.ID, sp.ID, sp.Slug, k.Owner.User.ID, schema); err != nil {
		t.Fatalf("ontology.UpsertSchema: %v", err)
	}

	// Subscribe to emitted CRM event to verify real Ontology Action effect execution.
	crmEvtCh := make(chan string, 1)
	crmSub, err := k.EventBus.Subscribe("crm.deal.stage_updated", func(_ context.Context, evt drivers.Event) {
		select {
		case crmEvtCh <- string(evt.Data):
		default:
		}
	})
	if err != nil {
		t.Fatalf("subscribe crm.deal.stage_updated: %v", err)
	}
	defer crmSub.Unsubscribe()

	// Wire Cordis container + ApprovalHooksBridge + ActionApprovalBridge.
	container := extruntime.NewContainer()
	coreScope := container.RootScope()
	defer func() { _ = coreScope.Dispose(context.Background()) }()
	providers.BindApprovalHooksBridge(coreScope, k.EventBus, k.Approvals, container.ApprovalHooks())

	bridge := NewActionApprovalBridge(k.Approvals, ontSvc, k.Auth)
	meetSvc := meetings.NewService(
		k.Pool,
		k.EventBus,
		meetings.WithAuditRecorder(BuildAuditRecorder(k.Audit)),
		meetings.WithActionApprovalBridge(bridge),
		meetings.WithPIIRedactor(BuildPIIRedactor()),
	)
	coreScope.RegisterApprovalHook(meetSvc)

	mtg, err := meetSvc.IngestTranscript(ctx, meetings.IngestInput{
		OrgID:         k.Org.ID,
		SpaceID:       sp.ID,
		SpaceSlug:     sp.Slug,
		Title:         "季度大单定案会",
		TranscriptRaw: "[00:00:20] 客户总监: 请将商机 deal_2026 推进至 closed_won 阶段。",
		Format:        meetings.FormatPlain,
		ConsentAck:    true,
		CreatedBy:     k.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("IngestTranscript: %v", err)
	}

	evURI := meetings.BuildCanonicalEvidenceURI(sp.Slug, mtg.ID, 20000, 26000)
	prop, err := meetSvc.CreateActionProposal(ctx, meetings.CreateActionProposalInput{
		OrgID:       k.Org.ID,
		MeetingID:   mtg.ID,
		Title:       "推进商机 deal_2026 至赢单",
		EvidenceURI: evURI,
		ActionURI:   "action://crm/update_deal_stage",
		RiskLevel:   "high",
		Payload:     map[string]any{"deal_id": "deal_2026", "stage": "closed_won"},
		ActorUserID: k.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("CreateActionProposal: %v", err)
	}
	if prop.Status != meetings.ProposalStatusPendingApproval || prop.ApprovalID == "" {
		t.Fatalf("expected pending_approval with real L1 approval_id, got %+v", prop)
	}

	// Verify real L1 approval_requests row exists with Tone IR card & 15s playback anchor.
	apv, err := k.Approvals.Get(ctx, prop.ApprovalID)
	if err != nil {
		t.Fatalf("approvals.Get: %v", err)
	}
	if apv.Kind != meetings.ApprovalKindMeetingActionProposal || !strings.Contains(string(apv.Payload), "ApprovalActionCard") {
		t.Fatalf("unexpected L1 approval payload: kind=%s payload=%s", apv.Kind, string(apv.Payload))
	}

	// Second admin approves the L1 HITL request (respecting high-risk self-approval separation).
	if _, err := k.Approvals.Decide(ctx, prop.ApprovalID, approver.User.ID, approvals.DecisionApproved, "Verified 15s raw audio clip"); err != nil {
		t.Fatalf("approvals.Decide(approved): %v", err)
	}

	// Wait for async EventBus -> ApprovalHookRegistry -> OnApprovalDecided -> Ontology Action execution.
	deadline := time.Now().Add(5 * time.Second)
	var finalProp *meetings.MeetingActionProposal
	for time.Now().Before(deadline) {
		p, gErr := meetSvc.GetActionProposal(ctx, prop.ID)
		if gErr == nil && (p.Status == meetings.ProposalStatusExecuted || p.Status == meetings.ProposalStatusFailed) {
			finalProp = p
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if finalProp == nil || finalProp.Status != meetings.ProposalStatusExecuted {
		t.Fatalf("expected proposal to execute atomically after L1 approval, got %+v", finalProp)
	}
	if finalProp.ExecutionResult == nil || finalProp.ExecutionResult["execution_id"] == "" {
		raw, _ := json.Marshal(finalProp)
		t.Fatalf("expected ontology execution_id in execution_result, got %s", string(raw))
	}
	select {
	case data := <-crmEvtCh:
		if !strings.Contains(data, "action://crm/update_deal_stage") || !strings.Contains(data, prop.ApprovalID) ||
			!strings.Contains(data, "deal_2026") || !strings.Contains(data, "closed_won") || !strings.Contains(data, evURI) {
			t.Fatalf("expected interpolated deal_2026/closed_won/evidence_uri in crm.deal.stage_updated payload, got: %s", data)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("expected crm.deal.stage_updated domain event emitted by Ontology Action execution")
	}

	// Fail-closed security checks (Blocker S1):
	// 1. Replay of the already-consumed PreApprovedID MUST fail closed with ErrConflict in ontology.ExecuteAction!
	if _, rErr := ontSvc.ExecuteAction(ctx, k.Org.ID, sp.ID, sp.Slug, extsdk.Principal{
		UserID: approver.User.ID, OrgID: k.Org.ID, SpaceSlug: sp.Slug, Role: extsdk.RoleAdmin,
		Scopes: []string{"space:read", "space:write", "ontology:execute"},
	}, ontology.ActionExecuteInput{
		Namespace:     "crm",
		ActionType:    "update_deal_stage",
		Parameters:    map[string]any{"deal_id": "deal_replay", "stage": "closed_won"},
		PreApprovedID: prop.ApprovalID,
	}); !errors.Is(rErr, ontology.ErrConflict) {
		t.Fatalf("expected ErrConflict on PreApprovedID replay, got %v", rErr)
	}

	// 2. Forged non-existent PreApprovedID MUST fail closed with ErrForbidden in ontology.ExecuteAction!
	if _, fErr := ontSvc.ExecuteAction(ctx, k.Org.ID, sp.ID, sp.Slug, extsdk.Principal{
		UserID: approver.User.ID, OrgID: k.Org.ID, SpaceSlug: sp.Slug, Role: extsdk.RoleAdmin,
		Scopes: []string{"space:read", "space:write", "ontology:execute"},
	}, ontology.ActionExecuteInput{
		Namespace:     "crm",
		ActionType:    "update_deal_stage",
		Parameters:    map[string]any{"deal_id": "deal_forged", "stage": "closed_won"},
		PreApprovedID: uuid.NewString(),
	}); !errors.Is(fErr, ontology.ErrForbidden) {
		t.Fatalf("expected ErrForbidden on forged PreApprovedID, got %v", fErr)
	}

	// 3. ActionApprovalBridge.ExecuteOntologyAction MUST fail closed on mismatched actor, missing approval, or wrong proposal_id!
	if _, bErr := bridge.ExecuteOntologyAction(ctx, contracts.MeetingActionExecuteRequest{
		OrgID:       k.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		ProposalID:  prop.ID,
		MeetingID:   mtg.ID,
		ActionURI:   "action://crm/update_deal_stage",
		EvidenceURI: evURI,
		Payload:     map[string]any{"deal_id": "deal_2026", "stage": "closed_won"},
		ActorUserID: k.Owner.User.ID, // Not the approver (approver.User.ID decided it)!
		ApprovalID:  prop.ApprovalID,
	}); bErr == nil {
		t.Fatal("expected ExecuteOntologyAction to fail closed when ActorUserID != approval.DecidedBy")
	}
	if _, bErr := bridge.ExecuteOntologyAction(ctx, contracts.MeetingActionExecuteRequest{
		OrgID:       k.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		ProposalID:  uuid.NewString(), // Wrong proposal_id!
		MeetingID:   mtg.ID,
		ActionURI:   "action://crm/update_deal_stage",
		EvidenceURI: evURI,
		Payload:     map[string]any{"deal_id": "deal_2026", "stage": "closed_won"},
		ActorUserID: approver.User.ID,
		ApprovalID:  prop.ApprovalID,
	}); bErr == nil {
		t.Fatal("expected ExecuteOntologyAction to fail closed on proposal_id mismatch")
	}
	if _, bErr := bridge.ExecuteOntologyAction(ctx, contracts.MeetingActionExecuteRequest{
		OrgID:       k.Org.ID,
		SpaceID:     sp.ID,
		SpaceSlug:   sp.Slug,
		ProposalID:  prop.ID,
		MeetingID:   mtg.ID,
		ActionURI:   "action://crm/update_deal_stage",
		EvidenceURI: evURI,
		Payload:     map[string]any{"deal_id": "deal_2026", "stage": "closed_won"},
		ActorUserID: "", // Missing actor must fail closed (no fallback to system:meetings)!
		ApprovalID:  prop.ApprovalID,
	}); bErr == nil {
		t.Fatal("expected ExecuteOntologyAction to fail closed on empty ActorUserID")
	}

	execs, err := ontSvc.ListActionExecutions(ctx, sp.ID, "crm", 10)
	if err != nil || len(execs) != 1 {
		t.Fatalf("expected 1 ontology_action_executions row, got len=%d err=%v", len(execs), err)
	}
	if execs[0].Status != ontology.ActionStatusSucceeded || execs[0].ApprovalID != prop.ApprovalID ||
		execs[0].Parameters["deal_id"] != "deal_2026" || execs[0].Parameters["evidence_uri"] != evURI {
		t.Fatalf("unexpected ontology execution record: %+v", execs[0])
	}

	// Wait briefly for the post-execution audit_logs record to flush before tearing down scope.
	auditDeadline := time.Now().Add(2 * time.Second)
	auditFound := false
	for time.Now().Before(auditDeadline) {
		var cnt int
		if qErr := k.Pool.QueryRow(ctx, `SELECT COUNT(*) FROM audit_logs WHERE action = 'meetings.action_proposal.executed' AND target_id = $1`, prop.ID).Scan(&cnt); qErr == nil && cnt > 0 {
			auditFound = true
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !auditFound {
		t.Fatal("expected immutable audit_logs entry for meetings.action_proposal.executed")
	}

	// Verify BuildPIIRedactor redacts CN phone numbers via L1 gateway.ScanAndRedactText.
	redacted, cnt := BuildPIIRedactor().RedactText("请联系 13812345678 确认合同")
	if cnt == 0 || strings.Contains(redacted, "13812345678") {
		t.Fatalf("expected gateway PIIRedactor to redact phone number, got cnt=%d text=%q", cnt, redacted)
	}
}
