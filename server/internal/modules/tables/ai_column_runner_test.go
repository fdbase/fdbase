package tables

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"testing"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type staticGovernanceProvider struct {
	pol *contracts.TableGovernancePolicy
}

func (p staticGovernanceProvider) GetTableGovernancePolicy(_ context.Context, _, _ string) (*contracts.TableGovernancePolicy, error) {
	return p.pol, nil
}

func TestPG17_AIColumnRunner_ModesProvenanceAndTier2(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()

	tws, err := env.store.CreateTable(ctx, CreateTableInput{
		OrgID:   env.orgID,
		SpaceID: env.spaceID,
		Slug:    "ai_deals",
		Name:    "AI Deals",
		Fields: []AddFieldInput{
			{FieldKey: "company", Name: "Company", Type: FieldTypeText},
			{FieldKey: "notes", Name: "Notes", Type: FieldTypeLongText},
			{
				FieldKey: "ai_summary",
				Name:     "AI Summary",
				Type:     FieldTypeAI,
				Options: map[string]any{
					"input_fields": []string{"company", "notes"},
					"prompt":       "Summarize the company opportunity in one sentence",
					"model_alias":  "fast",
				},
			},
			{
				FieldKey: "ai_tag",
				Name:     "AI Tag",
				Type:     FieldTypeAI,
				Options: map[string]any{
					"input_fields": []string{"notes"},
					"prompt":       "Return a short category tag",
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	actor := Actor{Type: ActorUser, ID: env.userID}
	r1, err := env.store.UpsertRecord(ctx, tws.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"company": "Acme Corp", "notes": "500 seats enterprise renewal"},
	})
	if err != nil {
		t.Fatalf("seed r1: %v", err)
	}
	r2, err := env.store.UpsertRecord(ctx, tws.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"company": "Beta Labs", "notes": "Pilot deployment", "ai_summary": "Pre-filled summary"},
	})
	if err != nil {
		t.Fatalf("seed r2: %v", err)
	}
	r3, err := env.store.UpsertRecord(ctx, tws.Table.ID, actor, UpsertRecordInput{
		Data: map[string]any{"company": "Gamma Inc", "notes": "Inbound inquiry"},
	})
	if err != nil {
		t.Fatalf("seed r3: %v", err)
	}

	// 1. Unconfigured executor -> ErrAIProviderNotConfigured (never fabricates fake result)
	_, err = env.store.FillAIColumns(ctx, tws.Table.ID, AIFillInput{
		Mode:             AIFillModeSelection,
		RecordIDs:        []string{r1.ID},
		FieldKeys:        []string{"ai_summary"},
		CanViewSensitive: true,
		Actor:            actor,
	})
	if !errors.Is(err, ErrAIProviderNotConfigured) {
		t.Fatalf("expected ErrAIProviderNotConfigured when no executor is attached, got %v", err)
	}

	// Attach deterministic test executor
	var callMu sync.Mutex
	callCount := 0
	env.store.SetAIFieldExecutor(AIFieldExecutorFunc(func(_ context.Context, req AIFieldExecutionRequest) (AIFieldExecutionResponse, error) {
		callMu.Lock()
		callCount++
		callMu.Unlock()
		return AIFieldExecutionResponse{
			Value:      fmt.Sprintf("AI[%s]: %v", req.Field.FieldKey, req.RowData["company"]),
			Model:      "gemini-2.5-flash",
			Confidence: 0.93,
			Citations: []AICellCitation{
				{FieldKey: "notes", Quote: fmt.Sprintf("%v", req.RowData["notes"])},
			},
		}, nil
	}))
	t.Cleanup(func() { env.store.SetAIFieldExecutor(nil) })

	// 2. mode="empty_only": fills r1 & r3, skips r2 which already has ai_summary
	emptyRes, err := env.store.FillAIColumns(ctx, tws.Table.ID, AIFillInput{
		Mode:             AIFillModeEmptyOnly,
		FieldKeys:        []string{"ai_summary"},
		CanViewSensitive: true,
		Actor:            actor,
	})
	if err != nil {
		t.Fatalf("FillAIColumns(empty_only): %v", err)
	}
	if emptyRes.Status != "applied" || emptyRes.UpdatedCount != 2 || emptyRes.SkippedCount != 1 || emptyRes.FailedCount != 0 {
		t.Fatalf("unexpected empty_only summary: %+v", emptyRes)
	}
	if emptyRes.BatchID == "" {
		t.Fatal("expected non-empty batch_id from CommitBatch")
	}

	// Verify r2 was untouched, r1 updated + rich provenance written to table_cell_provenance
	gotR2, err := env.store.GetRecord(ctx, tws.Table.ID, r2.ID, true)
	if err != nil {
		t.Fatalf("GetRecord r2: %v", err)
	}
	if gotR2.Data["ai_summary"] != "Pre-filled summary" {
		t.Fatalf("expected r2 to stay pre-filled, got %#v", gotR2.Data["ai_summary"])
	}

	gotR1, err := env.store.GetRecord(ctx, tws.Table.ID, r1.ID, true)
	if err != nil {
		t.Fatalf("GetRecord r1: %v", err)
	}
	if gotR1.Data["ai_summary"] != "AI[ai_summary]: Acme Corp" {
		t.Fatalf("unexpected r1 ai_summary: %#v", gotR1.Data["ai_summary"])
	}
	if gotR1.CellSources["ai_summary"].Confidence != 0.93 {
		t.Fatalf("expected hydrated CellSources confidence 0.93, got %+v", gotR1.CellSources["ai_summary"])
	}

	// Verify rich provenance in table_cell_provenance & GetRecordProvenance
	prov, err := env.store.GetRecordProvenance(ctx, tws.Table.ID, r1.ID, true)
	if err != nil {
		t.Fatalf("GetRecordProvenance r1: %v", err)
	}
	cellProv, ok := prov.Cells["ai_summary"]
	if !ok {
		t.Fatalf("expected ai_summary provenance, got %+v", prov.Cells)
	}
	if cellProv.SourceType != AISourceTypeColumn || cellProv.Model != "gemini-2.5-flash" || cellProv.PromptHash == "" || cellProv.GeneratedAt == "" {
		t.Fatalf("incomplete rich provenance: %+v", cellProv)
	}
	if len(cellProv.Citations) != 1 || cellProv.Citations[0].FieldKey != "notes" {
		t.Fatalf("unexpected provenance citations: %+v", cellProv.Citations)
	}

	// 3. mode="selection" with prompt_override on r2 (regenerates pre-filled cell)
	selRes, err := env.store.FillAIColumns(ctx, tws.Table.ID, AIFillInput{
		Mode:             AIFillModeSelection,
		RecordIDs:        []string{r2.ID},
		FieldKeys:        []string{"ai_summary"},
		PromptOverride:   "Custom override prompt",
		CanViewSensitive: true,
		Actor:            actor,
	})
	if err != nil {
		t.Fatalf("FillAIColumns(selection): %v", err)
	}
	if selRes.UpdatedCount != 1 || selRes.SkippedCount != 0 || selRes.FailedCount != 0 {
		t.Fatalf("unexpected selection result: %+v", selRes)
	}
	wantHash := ComputeAIPromptHash("ai_summary", "Custom override prompt", []string{"company", "notes"})
	if selRes.Results[0].Provenance == nil || selRes.Results[0].Provenance.PromptHash != wantHash {
		t.Fatalf("expected prompt_hash=%s, got %+v", wantHash, selRes.Results[0].Provenance)
	}

	// 4. mode="all" with limit=2 across all AI fields (runs both ai_summary and ai_tag on 2 rows = 4 cells)
	allRes, err := env.store.FillAIColumns(ctx, tws.Table.ID, AIFillInput{
		Mode:             AIFillModeAll,
		Limit:            2,
		CanViewSensitive: true,
		Actor:            actor,
	})
	if err != nil {
		t.Fatalf("FillAIColumns(all): %v", err)
	}
	if allRes.UpdatedCount != 4 || allRes.FailedCount != 0 {
		t.Fatalf("expected 4 cells updated (2 rows x 2 ai cols), got %+v", allRes)
	}

	// 5. Promote table to Tier-2 physical storage and verify AI fill + provenance continue seamlessly
	if _, err := env.store.PromoteTableToPhysical(ctx, tws.Table.ID); err != nil {
		t.Fatalf("PromoteTableToPhysical: %v", err)
	}
	physRes, err := env.store.FillAIColumns(ctx, tws.Table.ID, AIFillInput{
		Mode:             AIFillModeSelection,
		RecordIDs:        []string{r3.ID},
		FieldKeys:        []string{"ai_summary"},
		CanViewSensitive: true,
		Actor:            actor,
	})
	if err != nil {
		t.Fatalf("Tier-2 FillAIColumns: %v", err)
	}
	if physRes.UpdatedCount != 1 {
		t.Fatalf("expected 1 updated cell on Tier-2, got %+v", physRes)
	}
	physProv, err := env.store.GetRecordProvenance(ctx, tws.Table.ID, r3.ID, true)
	if err != nil {
		t.Fatalf("Tier-2 GetRecordProvenance: %v", err)
	}
	if physProv.Cells["ai_summary"].SourceType != AISourceTypeColumn {
		t.Fatalf("expected Tier-2 ai_column provenance, got %+v", physProv.Cells)
	}
}

func TestPG17_AIColumnRunner_ZeroTrustOSP_PSP_Sensitive_And_HITLApproval(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()

	pol := &contracts.TableGovernancePolicy{
		SpaceID:   env.spaceID,
		TableSlug: "sec_ai_deals",
		RowFilter: `object.region == principal.attrs.region || principal.role == 'owner'`,
		PropertyMasks: []extsdk.PropertyMaskDef{
			{Property: "secret_margin", AllowWhen: `principal.role == 'owner'`, MaskValue: nil},
			{Property: "cost_usd", AllowWhen: `principal.role == 'owner'`, MaskValue: "***"},
		},
	}
	env.store.SetGovernanceProvider(staticGovernanceProvider{pol: pol})
	spyApprovals := &spyApprovalRequester{}
	env.store.SetApprovalRequester(spyApprovals)

	tws, err := env.store.CreateTable(ctx, CreateTableInput{
		OrgID:              env.orgID,
		SpaceID:            env.spaceID,
		Slug:               "sec_ai_deals",
		Name:               "Secured AI Deals",
		ApprovalLockFields: []string{"ai_approved_quote"},
		Fields: []AddFieldInput{
			{FieldKey: "region", Name: "Region", Type: FieldTypeText},
			{FieldKey: "title", Name: "Title", Type: FieldTypeText},
			{FieldKey: "factory_cost", Name: "Factory Cost", Type: FieldTypeNumber, Sensitive: true},
			{FieldKey: "secret_margin", Name: "Secret Margin", Type: FieldTypeNumber},
			{FieldKey: "cost_usd", Name: "Cost USD", Type: FieldTypeNumber},
			{
				FieldKey: "ai_pitch",
				Name:     "AI Pitch",
				Type:     FieldTypeAI,
				Options: map[string]any{
					// Explicitly attempts to include sensitive + PSP columns as inputs!
					"input_fields": []string{"title", "region", "factory_cost", "secret_margin", "cost_usd"},
					"prompt":       "Draft a pitch summary",
				},
			},
			{
				FieldKey: "ai_approved_quote",
				Name:     "AI Approved Quote",
				Type:     FieldTypeAI,
				Options: map[string]any{
					"input_fields": []string{"title"},
					"prompt":       "Generate quote note",
				},
			},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	ownerCtx := WithPrincipal(ctx, extsdk.Principal{UserID: env.userID, OrgID: env.orgID, Role: "owner"})
	memberCtx := WithPrincipal(ctx, extsdk.Principal{
		UserID: "member-apac",
		OrgID:  env.orgID,
		Role:   "member",
		Attrs:  map[string]any{"region": "APAC"},
	})

	ownerActor := Actor{Type: ActorUser, ID: env.userID}
	apacRec, err := env.store.UpsertRecord(ownerCtx, tws.Table.ID, ownerActor, UpsertRecordInput{
		Data: map[string]any{
			"region":        "APAC",
			"title":         "APAC Deal",
			"factory_cost":  12345,
			"secret_margin": 42.5,
			"cost_usd":      9999,
		},
	})
	if err != nil {
		t.Fatalf("seed apacRec: %v", err)
	}
	emeaRec, err := env.store.UpsertRecord(ownerCtx, tws.Table.ID, ownerActor, UpsertRecordInput{
		Data: map[string]any{
			"region":        "EMEA",
			"title":         "EMEA Secret Deal",
			"factory_cost":  54321,
			"secret_margin": 55.0,
			"cost_usd":      8888,
		},
	})
	if err != nil {
		t.Fatalf("seed emeaRec: %v", err)
	}

	// Capture EVERY request fed into AIFieldExecutor to assert zero sensitive/PSP/OSP leakage!
	var reqMu sync.Mutex
	var seenReqs []AIFieldExecutionRequest
	env.store.SetAIFieldExecutor(AIFieldExecutorFunc(func(_ context.Context, req AIFieldExecutionRequest) (AIFieldExecutionResponse, error) {
		reqMu.Lock()
		seenReqs = append(seenReqs, req)
		reqMu.Unlock()
		return AIFieldExecutionResponse{
			Value:      fmt.Sprintf("Pitch for %v", req.RowData["title"]),
			Model:      "test-llm-1",
			Confidence: 0.91,
			Citations: []AICellCitation{
				{FieldKey: "title", Quote: fmt.Sprintf("%v", req.RowData["title"])},
				// Malicious/hallucinated citation referencing restricted column must be stripped!
				{FieldKey: "cost_usd", Quote: "hallucinated"},
			},
		}, nil
	}))
	t.Cleanup(func() { env.store.SetAIFieldExecutor(nil) })

	// 1. Member attempts selection on BOTH apacRec and hidden emeaRec + attempts to pass sensitive source_field_keys
	res, err := env.store.FillAIColumns(memberCtx, tws.Table.ID, AIFillInput{
		Mode:             AIFillModeSelection,
		RecordIDs:        []string{apacRec.ID, emeaRec.ID},
		FieldKeys:        []string{"ai_pitch"},
		SourceFieldKeys:  []string{"title", "factory_cost", "secret_margin", "cost_usd"},
		CanViewSensitive: false,
		Actor:            Actor{Type: ActorUser, ID: "member-apac"},
	})
	if err != nil {
		t.Fatalf("member FillAIColumns: %v", err)
	}
	// OSP must strictly hide emeaRec -> only apacRec executed!
	if res.UpdatedCount != 1 || len(seenReqs) != 1 {
		t.Fatalf("expected OSP to restrict execution to 1 APAC row, got updated=%d seenReqs=%d", res.UpdatedCount, len(seenReqs))
	}
	llmReq := seenReqs[0]
	if llmReq.RecordID != apacRec.ID {
		t.Fatalf("OSP leak: expected only apacRec %s, got %s", apacRec.ID, llmReq.RecordID)
	}
	// Sensitive + PSP columns MUST NOT appear anywhere in RowData, SourceFields, or TableSchema.Fields!
	for _, forbidden := range []string{"factory_cost", "secret_margin", "cost_usd"} {
		if _, leaked := llmReq.RowData[forbidden]; leaked {
			t.Fatalf("CRITICAL SECURITY LEAK: %q fed into LLM RowData: %+v", forbidden, llmReq.RowData)
		}
		for _, sf := range llmReq.SourceFields {
			if sf == forbidden {
				t.Fatalf("CRITICAL SECURITY LEAK: %q present in LLM SourceFields: %+v", forbidden, llmReq.SourceFields)
			}
		}
		for _, tf := range llmReq.TableSchema.Fields {
			if tf.FieldKey == forbidden {
				t.Fatalf("CRITICAL SECURITY LEAK: %q present in LLM TableSchema.Fields", forbidden)
			}
		}
	}
	if llmReq.RowData["title"] != "APAC Deal" {
		t.Fatalf("expected authorized field title in RowData, got %+v", llmReq.RowData)
	}
	// Restricted citation must be stripped from provenance!
	if len(res.Results[0].Provenance.Citations) != 1 || res.Results[0].Provenance.Citations[0].FieldKey != "title" {
		t.Fatalf("expected restricted citation stripped, got %+v", res.Results[0].Provenance.Citations)
	}

	// 2. Provenance endpoint OSP protection: member CANNOT read emeaRec provenance -> ErrNotFound
	_, err = env.store.GetRecordProvenance(memberCtx, tws.Table.ID, emeaRec.ID, false)
	if !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for OSP-hidden provenance, got %v", err)
	}

	// 3. Member CANNOT target a sensitive or PSP-masked column even with prompt_override
	_, err = env.store.FillAIColumns(memberCtx, tws.Table.ID, AIFillInput{
		Mode:             AIFillModeSelection,
		RecordIDs:        []string{apacRec.ID},
		FieldKeys:        []string{"factory_cost"},
		PromptOverride:   "Guess cost",
		CanViewSensitive: false,
		Actor:            Actor{Type: ActorUser, ID: "member-apac"},
	})
	if !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden targeting sensitive column, got %v", err)
	}
	_, err = env.store.FillAIColumns(memberCtx, tws.Table.ID, AIFillInput{
		Mode:             AIFillModeSelection,
		RecordIDs:        []string{apacRec.ID},
		FieldKeys:        []string{"cost_usd"},
		PromptOverride:   "Guess cost_usd",
		CanViewSensitive: false,
		Actor:            Actor{Type: ActorUser, ID: "member-apac"},
	})
	if !errors.Is(err, ErrForbidden) {
		t.Fatalf("expected ErrForbidden targeting PSP-masked column, got %v", err)
	}

	// 4. HITL approval_lock_fields: running AI on locked column `ai_approved_quote` MUST NOT bypass HITL!
	appRes, appErr := env.store.FillAIColumns(memberCtx, tws.Table.ID, AIFillInput{
		Mode:             AIFillModeSelection,
		RecordIDs:        []string{apacRec.ID},
		FieldKeys:        []string{"ai_approved_quote"},
		CanViewSensitive: false,
		Actor:            Actor{Type: ActorUser, ID: "member-apac"},
	})
	var approvalErr *ApprovalRequiredError
	if !errors.As(appErr, &approvalErr) {
		t.Fatalf("expected ApprovalRequiredError on approval_lock_fields AI column, got res=%+v err=%v", appRes, appErr)
	}
	if appRes.Status != "approval_required" || appRes.ApprovalID == "" || appRes.BatchID == "" || appRes.UpdatedCount != 0 {
		t.Fatalf("unexpected approval_required AI fill result: %+v", appRes)
	}

	// Verify production row was NOT mutated before human approval!
	beforeApprovalRec, err := env.store.GetRecord(ownerCtx, tws.Table.ID, apacRec.ID, true)
	if err != nil {
		t.Fatalf("GetRecord before approval: %v", err)
	}
	if beforeApprovalRec.Data["ai_approved_quote"] != nil {
		t.Fatalf("HITL BYPASS: ai_approved_quote was mutated before approval: %#v", beforeApprovalRec.Data["ai_approved_quote"])
	}

	// Approve via TableApprovalHook -> atomically commits the staged AI value!
	if len(spyApprovals.requests) != 1 {
		t.Fatalf("expected 1 approval ticket created, got %d", len(spyApprovals.requests))
	}
	reqPayload := spyApprovals.requests[0].Payload
	var pMap map[string]any
	_ = json.Unmarshal(reqPayload, &pMap)
	if err := env.store.ApprovalHook().OnApprovalDecided(ownerCtx, extsdk.ApprovalEvent{
		ApprovalID: appRes.ApprovalID,
		Kind:       ApprovalKindTableMutation,
		Status:     "approved",
		ActorID:    env.userID,
		Payload:    reqPayload,
	}); err != nil {
		t.Fatalf("OnApprovalDecided: %v", err)
	}

	afterApprovalRec, err := env.store.GetRecord(ownerCtx, tws.Table.ID, apacRec.ID, true)
	if err != nil {
		t.Fatalf("GetRecord after approval: %v", err)
	}
	if afterApprovalRec.Data["ai_approved_quote"] != "Pitch for APAC Deal" {
		t.Fatalf("expected committed AI quote after approval, got %#v", afterApprovalRec.Data["ai_approved_quote"])
	}
}
