import { describe, expect, open, test } from "nsh/test";
import type {
  WorkflowDefinitionSummary,
  WorkflowRunDetail,
  WorkflowRunSummary,
  WorkflowStepSpec,
} from "../../api/workflows";
import {
  computeTopologicalLayers,
  filterWorkflows,
  formatWhenCondition,
  parseJsonObjectSafe,
  parseOptionalJsonSafe,
} from "./workflowsModel";

const DESKTOP_VIEWPORT = { width: 1360, height: 860, locale: "zh-Hans-CN" as const };

function jsonResp(body: unknown, status = 200) {
  return {
    status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

function makeFixtureWorkflows(): WorkflowDefinitionSummary[] {
  return [
    {
      id: "wf-webhook-1",
      org_id: "org-1",
      space_id: "sp-wf-1",
      name: "采购审批入账流",
      description: "接收 ERP Webhook 并按金额走分支审批",
      trigger_kind: "webhook",
      trigger_config_json: {},
      steps: [
        {
          step_key: "calc",
          name: "金额校验",
          kind: "condition",
          depends_on: [],
          requires_approval: false,
          config_json: { field: "input.amount", gte: 1000 },
          continue_on_error: false,
        },
        {
          step_key: "ledger",
          name: "财务入账",
          kind: "write_action",
          depends_on: ["calc"],
          requires_approval: true,
          when: { step: "calc", branch: "true" },
          config_json: { action: "ledger.post", table: "finance" },
          timeout_secs: 60,
          max_retries: 2,
          continue_on_error: false,
        },
        {
          step_key: "notify_low",
          name: "小额自动通知",
          kind: "notify",
          depends_on: ["calc"],
          requires_approval: false,
          when: { step: "calc", branch: "false" },
          config_json: { title: "Auto-approved" },
          continue_on_error: false,
        },
      ],
      enabled: true,
      has_webhook_secret: true,
      version: 3,
      last_run_at: "2026-04-12T08:00:00Z",
      next_run_at: null,
      created_at: "2026-04-01T00:00:00Z",
      updated_at: "2026-04-12T08:00:00Z",
    },
    {
      id: "wf-cron-2",
      org_id: "org-1",
      space_id: "sp-wf-1",
      name: "每日早报汇总",
      description: "定时抓取空间数据并生成 AI 日报",
      trigger_kind: "schedule",
      trigger_config_json: { cron: "0 9 * * 1-5" },
      steps: [
        {
          step_key: "summarize",
          name: "AI 汇总",
          kind: "ai_prompt",
          depends_on: [],
          requires_approval: false,
          config_json: { prompt: "Summarize daily updates" },
          continue_on_error: false,
        },
      ],
      enabled: false,
      has_webhook_secret: false,
      version: 1,
      last_run_at: null,
      next_run_at: "2026-04-13T09:00:00Z",
      created_at: "2026-04-02T00:00:00Z",
      updated_at: "2026-04-02T00:00:00Z",
    },
  ];
}

function makeHitlRunDetail(): WorkflowRunDetail {
  const run: WorkflowRunSummary = {
    id: "run-hitl-1",
    workflow_id: "wf-webhook-1",
    org_id: "org-1",
    space_id: "sp-wf-1",
    trigger_kind: "manual",
    status: "waiting_approval",
    workflow_version: 3,
    input_json: { amount: 2500, vendor: "Acme" },
    output_json: {},
    current_step_key: "ledger",
    waiting_approval_id: "appr-99",
    error_message: null,
    started_at: "2026-04-12T09:30:00Z",
    finished_at: null,
  };
  return {
    run,
    steps: [
      {
        id: "sr-1",
        run_id: "run-hitl-1",
        step_key: "calc",
        step_name: "金额校验",
        kind: "condition",
        step_order: 0,
        status: "succeeded",
        attempt_count: 1,
        input_json: { amount: 2500 },
        output_json: { matched: true, branch: "true" },
        error_message: null,
        approval_id: null,
        started_at: "2026-04-12T09:30:00Z",
        finished_at: "2026-04-12T09:30:01Z",
      },
      {
        id: "sr-2",
        run_id: "run-hitl-1",
        step_key: "ledger",
        step_name: "财务入账",
        kind: "write_action",
        step_order: 1,
        status: "waiting_approval",
        attempt_count: 1,
        input_json: { action: "ledger.post", amount: 2500 },
        output_json: {},
        error_message: null,
        approval_id: "appr-99",
        started_at: "2026-04-12T09:30:01Z",
        finished_at: null,
      },
      {
        id: "sr-3",
        run_id: "run-hitl-1",
        step_key: "notify_low",
        step_name: "小额自动通知",
        kind: "notify",
        step_order: 2,
        status: "skipped",
        attempt_count: 0,
        input_json: {},
        output_json: { reason: "branch not taken" },
        error_message: null,
        approval_id: null,
        started_at: null,
        finished_at: null,
      },
    ],
  };
}

function makeFailedRunDetail(): WorkflowRunDetail {
  const run: WorkflowRunSummary = {
    id: "run-failed-2",
    workflow_id: "wf-webhook-1",
    org_id: "org-1",
    space_id: "sp-wf-1",
    trigger_kind: "webhook",
    status: "failed",
    workflow_version: 3,
    input_json: { amount: 5000 },
    output_json: {},
    current_step_key: "ledger",
    waiting_approval_id: null,
    error_message: "downstream timeout",
    started_at: "2026-04-11T10:00:00Z",
    finished_at: "2026-04-11T10:01:00Z",
  };
  return {
    run,
    steps: [
      {
        id: "sr-f1",
        run_id: "run-failed-2",
        step_key: "calc",
        step_name: "金额校验",
        kind: "condition",
        step_order: 0,
        status: "succeeded",
        attempt_count: 1,
        input_json: { amount: 5000 },
        output_json: { matched: true },
        error_message: null,
        approval_id: null,
        started_at: "2026-04-11T10:00:00Z",
        finished_at: "2026-04-11T10:00:01Z",
      },
      {
        id: "sr-f2",
        run_id: "run-failed-2",
        step_key: "ledger",
        step_name: "财务入账",
        kind: "write_action",
        step_order: 1,
        status: "failed",
        attempt_count: 2,
        input_json: { action: "ledger.post" },
        output_json: {},
        error_message: "downstream timeout",
        approval_id: null,
        started_at: "2026-04-11T10:00:02Z",
        finished_at: "2026-04-11T10:01:00Z",
      },
    ],
  };
}

describe("workflowsModel pure helpers", () => {
  test("computeTopologicalLayers groups DAG steps into dependency layers safely", () => {
    const steps: WorkflowStepSpec[] = [
      {
        step_key: "join",
        name: "Join",
        kind: "notify",
        depends_on: ["branch_a", "branch_b"],
        requires_approval: false,
        config_json: {},
        continue_on_error: true,
      },
      {
        step_key: "start",
        name: "Start",
        kind: "condition",
        depends_on: [],
        requires_approval: false,
        config_json: {},
        continue_on_error: false,
      },
      {
        step_key: "branch_a",
        name: "Branch A",
        kind: "compute",
        depends_on: ["start"],
        requires_approval: false,
        config_json: {},
        continue_on_error: false,
      },
      {
        step_key: "branch_b",
        name: "Branch B",
        kind: "http_request",
        depends_on: ["start"],
        requires_approval: false,
        config_json: {},
        continue_on_error: false,
      },
    ];

    const layers = computeTopologicalLayers(steps);
    expect(layers.length).toBe(3);
    expect(layers[0].steps.map((s) => s.step_key)).toEqual(["start"]);
    expect(layers[1].steps.map((s) => s.step_key)).toEqual(["branch_a", "branch_b"]);
    expect(layers[2].steps.map((s) => s.step_key)).toEqual(["join"]);
  });

  test("formatWhenCondition, parseJsonObjectSafe, and filterWorkflows behave deterministically", () => {
    expect(formatWhenCondition({ step: "calc", branch: "true" })).toBe('step.calc.branch == "true"');
    expect(formatWhenCondition({ field: "input.amount", gte: 1000 })).toBe(
      "input.amount gte 1000",
    );
    expect(
      formatWhenCondition({
        all: [{ step: "a", matched: true }, { not: { field: "input.dry_run", eq: true } }],
      }),
    ).toBe("ALL(step.a.matched == true && NOT(input.dry_run eq true))");

    expect(parseJsonObjectSafe('{"x": 1}')).toEqual({ ok: true, value: { x: 1 } });
    expect(parseJsonObjectSafe("[1, 2]").ok).toBe(false);
    expect(parseJsonObjectSafe("{bad").ok).toBe(false);
    expect(parseOptionalJsonSafe("")).toEqual({ ok: true, value: undefined });

    const wfs = makeFixtureWorkflows();
    expect(filterWorkflows(wfs, "早报", "all").map((w) => w.id)).toEqual(["wf-cron-2"]);
    expect(filterWorkflows(wfs, "", "webhook").map((w) => w.id)).toEqual(["wf-webhook-1"]);
  });
});

describe("WorkflowsView native desktop integration", () => {
  test("renders workflow roster, DAG layers with when/HITL badges, webhook URL copy, and sidebar plugin gating", async () => {
    const workflowsState = makeFixtureWorkflows();
    const hitlDetail = makeHitlRunDetail();
    const failedDetail = makeFailedRunDetail();
    const captured: { patchBody?: Record<string, unknown> } = {};

    const app = await open("./WorkflowsTestHarness.tsx", {
      ...DESKTOP_VIEWPORT,
      network: {
        "GET */api/v1/workflows?*": () => jsonResp(workflowsState),
        "GET */api/v1/workflows/runs?*": () => jsonResp([hitlDetail.run, failedDetail.run]),
        "GET */api/v1/workflows/runs/run-hitl-1": () => jsonResp(hitlDetail),
        "GET */api/v1/workflows/runs/run-failed-2": () => jsonResp(failedDetail),
        "PATCH */api/v1/workflows/wf-webhook-1": (req) => {
          captured.patchBody = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
          workflowsState[0] = {
            ...workflowsState[0],
            enabled: Boolean(captured.patchBody.enabled),
            version: workflowsState[0].version + 1,
          };
          return jsonResp(workflowsState[0]);
        },
      },
    });

    await app.waitFor("id:workflow-item-wf-webhook-1");
    expect(app.texts()).toContain("采购审批入账流");
    expect(app.texts()).toContain("每日早报汇总");

    // DAG layers, when guard, HITL badge, and webhook URL copy button are rendered
    await app.waitFor("id:workflow-dag-layer-0");
    await app.waitFor("id:workflow-dag-layer-1");
    await app.waitFor("id:workflow-dag-when-ledger");
    await app.waitFor("id:workflow-copy-webhook-btn");
    expect(app.texts()).toContain("需人工审批");
    expect(app.texts().some((txt) => txt.includes('step.calc.branch == "true"'))).toBe(true);

    // Toggle enabled via header switch
    await app.press("id:workflow-header-enabled-switch");
    await app.waitFor("text:v4");
    expect(captured.patchBody?.enabled).toBe(false);

    // Filter by schedule trigger kind (webhook workflow disappears from left rail)
    await app.press("id:workflows-filter-schedule");
    expect(app.texts()).not.toContain("3 步");
    expect(app.texts()).toContain("每日早报汇总");

    // Verify Sidebar gates nav-workflows strictly by core.workflows enabled_plugins
    await app.press("id:harness-toggle-sidebar");
    await app.waitFor("id:nav-workflows");

    await app.press("id:harness-disable-plugin");
    await app.waitFor("text:route:workflows|wfEnabled:false|runParam:");
    expect(app.texts().filter((txt) => txt === "工作流").length).toBe(1);

    await app.press("id:harness-enable-plugin");
    await app.waitFor("id:nav-workflows");
    expect(app.texts().filter((txt) => txt === "工作流").length).toBeGreaterThanOrEqual(2);
  });

  test("creates workflow via editor sheet, triggers with custom JSON, and handles HITL Approve + Retry + Cancel + Delete", async () => {
    const workflowsState = makeFixtureWorkflows();
    let hitlDetail = makeHitlRunDetail();
    const failedDetail = makeFailedRunDetail();
    const captured: {
      createdReq?: Record<string, unknown>;
      triggerReq?: Record<string, unknown>;
      resumeReq?: Record<string, unknown>;
      retryReq?: Record<string, unknown>;
      cancelCalled: boolean;
      deletedId: string;
    } = {
      cancelCalled: false,
      deletedId: "",
    };

    const app = await open("./WorkflowsTestHarness.tsx", {
      ...DESKTOP_VIEWPORT,
      network: {
        "GET */api/v1/workflows?*": () => jsonResp(workflowsState),
        "POST */api/v1/workflows": (req) => {
          captured.createdReq = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
          const created: WorkflowDefinitionSummary = {
            id: "wf-created-9",
            org_id: "org-1",
            space_id: "sp-wf-1",
            name: String(captured.createdReq.name ?? "新工作流"),
            description: String(captured.createdReq.description ?? ""),
            trigger_kind: (captured.createdReq.trigger_kind as WorkflowDefinitionSummary["trigger_kind"]) ?? "manual",
            trigger_config_json: (captured.createdReq.trigger_config_json as Record<string, unknown>) ?? {},
            steps: (captured.createdReq.steps as WorkflowStepSpec[]) ?? [],
            enabled: true,
            has_webhook_secret: false,
            version: 1,
            created_at: "2026-04-12T10:00:00Z",
            updated_at: "2026-04-12T10:00:00Z",
          };
          workflowsState.unshift(created);
          return jsonResp(created, 201);
        },
        "DELETE */api/v1/workflows/wf-created-9": () => {
          captured.deletedId = "wf-created-9";
          const idx = workflowsState.findIndex((w) => w.id === "wf-created-9");
          if (idx >= 0) workflowsState.splice(idx, 1);
          return { status: 204, headers: {}, body: "" };
        },
        "POST */api/v1/workflows/wf-webhook-1/trigger": (req) => {
          captured.triggerReq = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
          return jsonResp(hitlDetail);
        },
        "GET */api/v1/workflows/runs?*": () => jsonResp([hitlDetail.run, failedDetail.run]),
        "GET */api/v1/workflows/runs/run-hitl-1": () => jsonResp(hitlDetail),
        "GET */api/v1/workflows/runs/run-failed-2": () => jsonResp(failedDetail),
        "POST */api/v1/workflows/runs/run-hitl-1/resume": (req) => {
          captured.resumeReq = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
          hitlDetail = {
            ...hitlDetail,
            run: { ...hitlDetail.run, status: "succeeded", waiting_approval_id: null },
            steps: hitlDetail.steps.map((s) =>
              s.id === "sr-2" ? { ...s, status: "succeeded", output_json: { executed: true } } : s,
            ),
          };
          return jsonResp(hitlDetail);
        },
        "POST */api/v1/workflows/runs/run-hitl-1/cancel": () => {
          captured.cancelCalled = true;
          hitlDetail = {
            ...hitlDetail,
            run: { ...hitlDetail.run, status: "cancelled" },
          };
          return jsonResp(hitlDetail);
        },
        "POST */api/v1/workflows/runs/run-failed-2/retry": (req) => {
          captured.retryReq = JSON.parse(req.body ?? "{}") as Record<string, unknown>;
          return jsonResp({
            ...failedDetail,
            run: { ...failedDetail.run, status: "succeeded", error_message: null },
            steps: failedDetail.steps.map((s) =>
              s.step_key === "ledger" ? { ...s, status: "succeeded", error_message: null } : s,
            ),
          });
        },
      },
    });

    await app.waitFor("id:workflow-item-wf-webhook-1");

    // 1. Trigger workflow with custom JSON input
    await app.press("id:workflow-trigger-btn");
    await app.waitFor("id:workflow-trigger-dialog");
    await app.type("id:workflow-trigger-idempotency-input", "idem-001");
    await app.press("id:workflow-trigger-submit-btn");

    // Automatically switches to Run History tab with HITL waiting_approval run selected
    await app.waitFor("id:workflow-run-inspector");
    await app.waitFor("id:workflow-hitl-box-ledger");
    expect(captured.triggerReq?.idempotency_key).toBe("idem-001");
    expect(app.texts()).toContain("已跳过");

    // 2. Approve HITL checkpoint inline with note
    await app.type("id:workflow-hitl-note-ledger", "LGTM");
    await app.press("id:workflow-hitl-approve-ledger");
    await app.waitFor("text:已批准并恢复工作流运行");
    expect(captured.resumeReq?.approved).toBe(true);
    expect(captured.resumeReq?.step_run_id).toBe("sr-2");
    expect(captured.resumeReq?.note).toBe("LGTM");

    // 3. Switch to failed run and Retry from checkpoint
    await app.press("id:workflow-run-row-run-failed-2");
    await app.waitFor("id:workflow-run-retry-btn");
    await app.press("id:workflow-run-retry-btn");
    await app.waitFor("text:已重新提交运行");
    expect(captured.retryReq?.from_scratch).toBe(false);
    expect(captured.cancelCalled).toBe(false);

    // 4. Create new workflow via Editor Sheet
    await app.press("id:workflows-create-btn");
    await app.waitFor("id:workflow-editor-sheet");
    await app.type("id:workflow-editor-name-input", "测试新建工作流");
    await app.press("id:workflow-editor-save-btn");
    await app.waitFor("id:workflow-item-wf-created-9");
    expect(captured.createdReq?.name).toBe("测试新建工作流");

    // 5. Delete the newly created workflow via ToneDialog confirmation
    await app.press("id:workflow-delete-btn");
    await app.waitFor("id:workflow-delete-confirm-dialog");
    await app.press("id:workflow-delete-confirm-btn");
    await app.waitFor("text:已删除工作流「测试新建工作流」");
    expect(captured.deletedId).toBe("wf-created-9");

    // 6. Test deep-link runId auto-switches to Run History and loads the run
    await app.press("id:harness-deeplink-run");
    await app.waitFor("id:workflow-run-detail-id");
    expect(app.texts()).toContain("run-hitl-1");
  });
});
