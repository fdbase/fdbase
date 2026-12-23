package server_test

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
	"github.com/realchendahuang/fdbase/server/internal/modules/workflows"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	platformmem "github.com/realchendahuang/fdbase/server/internal/platform/memory"
	"github.com/realchendahuang/fdbase/server/internal/server"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func setupIsolatedWorkflowPG(t *testing.T) (*pgxpool.Pool, string, string, string, string) {
	t.Helper()
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 workflow real kernel wiring integration test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect base PG17: %v", err)
	}

	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_wfwire_" + hex.EncodeToString(rnd[:])

	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, tempDB)); err != nil {
		adminPool.Close()
		t.Fatalf("create isolated test db %s: %v", tempDB, err)
	}
	// LIFO cleanup: registered first so it runs LAST, after test pools/services are closed.
	t.Cleanup(func() {
		defer adminPool.Close()
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanCancel()
		if _, dropErr := adminPool.Exec(cleanCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, tempDB)); dropErr != nil {
			t.Errorf("drop isolated test db %s: %v", tempDB, dropErr)
		}
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse DATABASE_URL: %v", err)
	}
	u.Path = "/" + tempDB
	testDSN := u.String()

	pool, err := pgxpool.New(ctx, testDSN)
	if err != nil {
		t.Fatalf("connect isolated temp db %s: %v", tempDB, err)
	}
	t.Cleanup(pool.Close)

	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("storage.Migrate failed: %v", err)
	}
	if err := server.MigrateTestFoundationModules(ctx, pool); err != nil {
		t.Fatalf("foundation migrate: %v", err)
	}
	if err := workflows.Migrate(ctx, pool); err != nil {
		t.Fatalf("workflows.Migrate failed: %v", err)
	}

	var orgID, userID, spaceID string
	spaceSlug := "sales-ops"
	if err := pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name, mode, base_currency, default_locale, default_timezone)
		VALUES ('wf-wire-org', 'Workflow Wiring Corp', 'enterprise', 'USD', 'en', 'UTC')
		RETURNING id::text
	`).Scan(&orgID); err != nil {
		t.Fatalf("seed organization: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, email, display_name, role, status)
		VALUES ($1::uuid, 'wf_approver', 'approver@wf.test', 'Finance Lead', 'owner', 'active')
		RETURNING id::text
	`, orgID).Scan(&userID); err != nil {
		t.Fatalf("seed user: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO spaces (org_id, owner_id, kind, slug, name, mount_path)
		VALUES ($1::uuid, $2::uuid, 'team', $3, 'Sales Operations', '/tmp/fdbase-test/sales-ops')
		RETURNING id::text
	`, orgID, userID, spaceSlug).Scan(&spaceID); err != nil {
		t.Fatalf("seed space: %v", err)
	}

	return pool, orgID, userID, spaceID, spaceSlug
}

func buildTestRealWorkflowExecutor(
	approvalSvc *approvals.Service,
	tablesStore *tables.Store,
	convSvc *conversations.Service,
	eventBus drivers.EventBus,
) workflows.ActionExecutor {
	return workflows.ActionExecutorFuncs{
		CreateApprovalFunc: func(aCtx context.Context, sc workflows.StepContext, req workflows.ApprovalCreateRequest) (string, json.RawMessage, error) {
			created, err := approvalSvc.Create(aCtx, approvals.CreateInput{
				OrgID:          req.OrgID,
				SpaceID:        req.SpaceID,
				SpaceSlug:      req.SpaceSlug,
				Kind:           approvals.KindWorkflowGate,
				ContextSummary: req.ContextSummary,
				Payload:        req.Payload,
				ActorType:      "workflow",
				ActorID:        sc.WorkflowID,
			})
			if err != nil {
				return "", nil, err
			}
			outJSON, _ := json.Marshal(map[string]any{
				"approval_id": created.ID,
				"status":      created.Status,
				"kind":        created.Kind,
				"mode":        "kernel",
			})
			return created.ID, outJSON, nil
		},

		TableUpsertFunc: func(tCtx context.Context, sc workflows.StepContext, stepCfg json.RawMessage) (json.RawMessage, error) {
			var cfg struct {
				TableID   string         `json:"table_id"`
				TableSlug string         `json:"table_slug"`
				RecordID  string         `json:"record_id"`
				Data      map[string]any `json:"data"`
			}
			if err := json.Unmarshal(stepCfg, &cfg); err != nil {
				return nil, err
			}
			tableID := strings.TrimSpace(cfg.TableID)
			if tableID == "" && strings.TrimSpace(cfg.TableSlug) != "" {
				tws, err := tablesStore.GetTableBySlug(tCtx, sc.SpaceID, cfg.TableSlug)
				if err != nil {
					return nil, err
				}
				tableID = tws.Table.ID
			}
			rec, err := tablesStore.UpsertRecord(tCtx, tableID, tables.Actor{
				Type: tables.ActorWorkflow,
				ID:   "workflow:" + sc.WorkflowID,
			}, tables.UpsertRecordInput{
				RecordID: cfg.RecordID,
				Data:     cfg.Data,
			})
			if err != nil {
				return nil, err
			}
			out, _ := json.Marshal(map[string]any{
				"table_id":     tableID,
				"record_id":    rec.ID,
				"auto_number":  rec.AutoNumber,
				"data_version": rec.DataVersion,
				"mode":         "kernel",
			})
			return out, nil
		},

		NotifyFunc: func(nCtx context.Context, sc workflows.StepContext, stepCfg json.RawMessage) (json.RawMessage, error) {
			var cfg struct {
				Recipient string `json:"recipient"`
				Title     string `json:"title"`
				Message   string `json:"message"`
			}
			_ = json.Unmarshal(stepCfg, &cfg)
			payload, _ := json.Marshal(map[string]any{
				"workflow_id":   sc.WorkflowID,
				"workflow_name": sc.WorkflowName,
				"run_id":        sc.RunID,
				"step_index":    sc.StepIndex,
				"recipient":     cfg.Recipient,
				"title":         cfg.Title,
				"message":       cfg.Message,
			})
			if err := eventBus.Publish(nCtx, drivers.Event{
				SpecVersion: drivers.CloudEventsSpecVersion,
				Type:        "ext.workflows.notification.sent",
				Source:      "fdbase/modules/workflows",
				OrgID:       sc.OrgID,
				SpaceID:     sc.SpaceID,
				SubjectURI:  fmt.Sprintf("fdb://%s/ext:workflows/run/%s", sc.SpaceSlug, sc.RunID),
				Time:        time.Now().UTC(),
				Data:        payload,
			}); err != nil {
				return nil, err
			}
			out, _ := json.Marshal(map[string]any{
				"delivered":  true,
				"event_type": "ext.workflows.notification.sent",
				"recipient":  cfg.Recipient,
				"title":      cfg.Title,
				"mode":       "kernel",
			})
			return out, nil
		},

		AgentPromptFunc: func(pCtx context.Context, sc workflows.StepContext, stepCfg json.RawMessage) (json.RawMessage, error) {
			var cfg struct {
				Title  string `json:"title"`
				Prompt string `json:"prompt"`
			}
			if err := json.Unmarshal(stepCfg, &cfg); err != nil {
				return nil, err
			}
			conv, err := convSvc.CreateConversation(pCtx, conversations.CreateConversationInput{
				OrgID:        sc.OrgID,
				SpaceID:      sc.SpaceID,
				SpaceSlug:    sc.SpaceSlug,
				Origin:       conversations.OriginNative,
				SourceDriver: conversations.SourceDriverFDBase,
				Title:        cfg.Title,
				Kind:         conversations.KindDM,
				Mode:         conversations.ModeDirect,
			})
			if err != nil {
				return nil, err
			}
			sendRes, err := convSvc.SendUserMessage(pCtx, conversations.Actor{
				OrgID:       sc.OrgID,
				DisplayName: "Workflow " + sc.WorkflowName,
			}, conv.ID, cfg.Prompt, conversations.RunModeExecute)
			if err != nil {
				return nil, err
			}
			out, _ := json.Marshal(map[string]any{
				"conversation_id": conv.ID,
				"agent_run_id":    sendRes.Run.ID,
				"message_seq":     sendRes.UserMessage.Seq,
				"status":          sendRes.Run.Status,
				"mode":            "kernel",
			})
			return out, nil
		},
	}
}

func TestWorkflowRealKernelWiring(t *testing.T) {
	pool, orgID, userID, spaceID, spaceSlug := setupIsolatedWorkflowPG(t)

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	eventBus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = eventBus.Close() })

	approvalSvc := approvals.NewService(pool, eventBus)
	tablesStore := tables.NewStoreWithPools(pool, pool, tables.WithEventBus(eventBus))
	memAdmission := platformmem.NewAdmission(platformmem.Config{HostMemoryMB: 4096})
	convRunner := conversations.RunnerFunc(func(_ context.Context, req conversations.RunRequest, emit func(conversations.RunEvent)) (conversations.RunResult, error) {
		reply := "Workflow agent acknowledged: " + req.UserMessage.ContentMD
		emit(conversations.RunEvent{Type: conversations.RunEventTextDelta, Delta: reply})
		return conversations.RunResult{ContentMD: reply}, nil
	})
	convSvc := conversations.NewService(conversations.NewPGStore(pool), conversations.NewHub(0), memAdmission, convRunner)
	t.Cleanup(func() {
		cCtx, cCancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cCancel()
		_ = convSvc.Close(cCtx)
	})

	// Seed a real multi-dimensional table in PG17 for the table_upsert step.
	createdTable, err := tablesStore.CreateTable(ctx, tables.CreateTableInput{
		OrgID:     orgID,
		SpaceID:   spaceID,
		Slug:      "deals",
		Name:      "Sales Deals",
		CreatedBy: userID,
		Fields: []tables.AddFieldInput{
			{FieldKey: "deal_name", Name: "Deal Name", Type: tables.FieldTypeText},
			{FieldKey: "amount", Name: "Amount", Type: tables.FieldTypeNumber},
			{FieldKey: "stage", Name: "Stage", Type: tables.FieldTypeText},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable deals failed: %v", err)
	}

	// Subscribe to real workflow notification CloudEvents on EventBus.
	notifEvents := make(chan drivers.Event, 8)
	sub, err := eventBus.Subscribe("ext.workflows.notification.sent", func(_ context.Context, ev drivers.Event) {
		notifEvents <- ev
	})
	if err != nil {
		t.Fatalf("subscribe notification event: %v", err)
	}
	t.Cleanup(sub.Unsubscribe)

	wfExec := buildTestRealWorkflowExecutor(approvalSvc, tablesStore, convSvc, eventBus)
	wfMod := workflows.NewModule(pool, wfExec, eventBus)
	if err := wfMod.Init(ctx, nil); err != nil {
		t.Fatalf("wfMod.Init failed: %v", err)
	}
	if err := wfMod.Start(ctx); err != nil {
		t.Fatalf("wfMod.Start failed: %v", err)
	}
	t.Cleanup(func() { _ = wfMod.Stop(context.Background()) })

	wfSvc := wfMod.Service()

	// Create a real workflow combining table_upsert -> notify -> approval_gate -> notify.
	wf, err := wfSvc.CreateWorkflow(ctx, workflows.CreateWorkflowInput{
		OrgID:       orgID,
		SpaceID:     spaceID,
		SpaceSlug:   spaceSlug,
		Name:        "High-Value Deal Approval Flow",
		TriggerType: workflows.TriggerManual,
		Steps: []workflows.WorkflowStep{
			{
				ID:   "write_deal",
				Name: "Upsert Deal Row",
				Type: workflows.StepTypeTableUpsert,
				Config: json.RawMessage(`{
					"table_slug": "deals",
					"data": {"deal_name": "Acme Q4 Renewal", "amount": 95000, "stage": "pending_approval"}
				}`),
			},
			{
				ID:   "notify_finance",
				Name: "Notify Finance",
				Type: workflows.StepTypeNotify,
				Config: json.RawMessage(`{
					"recipient": "finance-lead",
					"title": "New Deal Awaiting Approval",
					"message": "Acme Q4 Renewal ($95,000) submitted."
				}`),
			},
			{
				ID:   "finance_gate",
				Name: "Finance Approval Gate",
				Type: workflows.StepTypeApprovalGate,
				Config: json.RawMessage(`{
					"title": "Approve Acme Q4 Renewal",
					"summary": "Verify margin before signing."
				}`),
			},
			{
				ID:   "notify_approved",
				Name: "Notify Approved",
				Type: workflows.StepTypeNotify,
				Config: json.RawMessage(`{
					"recipient": "sales-owner",
					"title": "Deal Approved",
					"message": "Acme Q4 Renewal approved by finance."
				}`),
			},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkflow failed: %v", err)
	}

	// Trigger the workflow run: executes step 0 (table_upsert), step 1 (notify), then suspends at step 2 (approval_gate).
	runRes, err := wfSvc.TriggerRun(ctx, wf.ID, workflows.TriggerRunInput{
		TriggerEvent: json.RawMessage(`{"source":"crm_sync"}`),
	})
	if err != nil {
		t.Fatalf("TriggerRun failed: %v", err)
	}
	if runRes.Status != workflows.RunStatusWaitingApproval {
		t.Fatalf("expected run status waiting_approval, got %q (error=%q)", runRes.Status, runRes.Error)
	}
	if runRes.WaitingApprovalID == "" {
		t.Fatalf("expected non-empty WaitingApprovalID")
	}
	if len(runRes.Nodes) != 3 {
		t.Fatalf("expected 3 executed/suspended node runs before approval, got %d", len(runRes.Nodes))
	}

	// Assert NO node output uses mode="stub" or mode="noop".
	for _, node := range runRes.Nodes {
		var out map[string]any
		if err := json.Unmarshal(node.OutputJSON, &out); err != nil {
			t.Fatalf("unmarshal node[%d] output: %v", node.StepIndex, err)
		}
		if mode, _ := out["mode"].(string); mode == "stub" || mode == "noop" || mode != "kernel" {
			t.Fatalf("node[%d] (%s) expected mode=kernel (not stub/noop), got output=%s", node.StepIndex, node.StepType, string(node.OutputJSON))
		}
	}

	// Verify Step 0 (table_upsert) actually persisted a real row into PG17 `table_records`.
	var tableOut struct {
		TableID  string `json:"table_id"`
		RecordID string `json:"record_id"`
	}
	if err := json.Unmarshal(runRes.Nodes[0].OutputJSON, &tableOut); err != nil {
		t.Fatalf("unmarshal table_upsert output: %v", err)
	}
	if tableOut.TableID != createdTable.Table.ID || tableOut.RecordID == "" {
		t.Fatalf("unexpected table_upsert output: %+v", tableOut)
	}
	persistedRec, err := tablesStore.GetRecord(ctx, createdTable.Table.ID, tableOut.RecordID, true)
	if err != nil {
		t.Fatalf("GetRecord persisted by workflow failed: %v", err)
	}
	if persistedRec.Data["deal_name"] != "Acme Q4 Renewal" {
		t.Fatalf("expected persisted deal_name='Acme Q4 Renewal', got %v", persistedRec.Data["deal_name"])
	}

	// Verify Step 1 (notify) emitted a real CloudEvent on EventBus.
	select {
	case ev := <-notifEvents:
		if ev.Type != "ext.workflows.notification.sent" {
			t.Fatalf("unexpected event type: %q", ev.Type)
		}
		var data map[string]any
		if err := json.Unmarshal(ev.Data, &data); err != nil {
			t.Fatalf("unmarshal notification event data: %v", err)
		}
		if data["recipient"] != "finance-lead" || data["workflow_id"] != wf.ID || data["run_id"] != runRes.ID {
			t.Fatalf("unexpected notification event payload: %+v", data)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for ext.workflows.notification.sent event on EventBus")
	}

	// Verify Step 2 (approval_gate) persisted a real pending row in PG17 `approval_requests`.
	var dbApprovalStatus, dbApprovalKind string
	if err := pool.QueryRow(ctx, `
		SELECT status, kind FROM approval_requests WHERE id = $1::uuid
	`, runRes.WaitingApprovalID).Scan(&dbApprovalStatus, &dbApprovalKind); err != nil {
		t.Fatalf("query approval_requests in PG17: %v", err)
	}
	if dbApprovalStatus != approvals.StatusPending || dbApprovalKind != approvals.KindWorkflowGate {
		t.Fatalf("expected pending workflow_gate in approval_requests, got status=%q kind=%q", dbApprovalStatus, dbApprovalKind)
	}

	// Decide the real approval -> EventBus approval.decided wakes mod-workflows -> executes Step 3 (notify).
	if _, err := approvalSvc.Decide(ctx, runRes.WaitingApprovalID, userID, approvals.DecisionApproved, "Approved in test"); err != nil {
		t.Fatalf("approvalSvc.Decide failed: %v", err)
	}

	// Wait for post-approval notification event.
	select {
	case ev := <-notifEvents:
		var data map[string]any
		_ = json.Unmarshal(ev.Data, &data)
		if data["recipient"] != "sales-owner" || data["title"] != "Deal Approved" {
			t.Fatalf("unexpected post-approval notification payload: %+v", data)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for post-approval ext.workflows.notification.sent event")
	}

	// Confirm workflow run transitioned to succeeded with all 4 nodes completed.
	deadline := time.Now().Add(3 * time.Second)
	var finalRun workflows.WorkflowRunWithNodes
	for time.Now().Before(deadline) {
		finalRun, err = wfSvc.GetRunWithNodes(ctx, runRes.ID)
		if err == nil && finalRun.Status == workflows.RunStatusSucceeded {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if finalRun.Status != workflows.RunStatusSucceeded || len(finalRun.Nodes) != 4 {
		t.Fatalf("expected final workflow run succeeded with 4 nodes, got status=%q nodes=%d", finalRun.Status, len(finalRun.Nodes))
	}

	// Also verify agent_prompt step creates a real conversation + agent_run in PG17.
	agentWF, err := wfSvc.CreateWorkflow(ctx, workflows.CreateWorkflowInput{
		OrgID:       orgID,
		SpaceID:     spaceID,
		SpaceSlug:   spaceSlug,
		Name:        "Agent Followup Flow",
		TriggerType: workflows.TriggerManual,
		Steps: []workflows.WorkflowStep{
			{
				ID:   "invoke_agent",
				Name: "Draft Contract Summary",
				Type: workflows.StepTypeAgentPrompt,
				Config: json.RawMessage(`{
					"title": "Contract Draft Thread",
					"prompt": "Summarize key clauses for Acme Q4 Renewal."
				}`),
			},
		},
	})
	if err != nil {
		t.Fatalf("CreateWorkflow agentWF failed: %v", err)
	}
	agentRunRes, err := wfSvc.TriggerRun(ctx, agentWF.ID, workflows.TriggerRunInput{})
	if err != nil {
		t.Fatalf("TriggerRun agentWF failed: %v", err)
	}
	if agentRunRes.Status != workflows.RunStatusSucceeded || len(agentRunRes.Nodes) != 1 {
		t.Fatalf("expected agentWF succeeded with 1 node, got status=%q error=%q", agentRunRes.Status, agentRunRes.Error)
	}
	var agentOut struct {
		ConversationID string `json:"conversation_id"`
		AgentRunID     string `json:"agent_run_id"`
		Mode           string `json:"mode"`
	}
	if err := json.Unmarshal(agentRunRes.Nodes[0].OutputJSON, &agentOut); err != nil {
		t.Fatalf("unmarshal agent_prompt output: %v", err)
	}
	if agentOut.Mode != "kernel" || agentOut.ConversationID == "" || agentOut.AgentRunID == "" {
		t.Fatalf("unexpected agent_prompt kernel output: %+v", agentOut)
	}
	var runExists bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM agent_runs WHERE id = $1::uuid)`, agentOut.AgentRunID).Scan(&runExists); err != nil || !runExists {
		t.Fatalf("expected persisted agent_runs row %q in PG17 (exists=%v, err=%v)", agentOut.AgentRunID, runExists, err)
	}
}
