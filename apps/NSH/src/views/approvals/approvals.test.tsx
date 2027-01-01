/**
 * Unit & headless UI tests for ApprovalsView (ROADMAP §7 P1-2).
 */
import { describe, expect, open, type StubResponse, test } from "nsh/test";
import { pendingApprovalsCount, syncApprovalsPendingState } from "../../lib/store";
import {
  APPROVAL_PAYLOAD_DISPLAY_MAX_BYTES,
  classifyApprovalCategory,
  filterApprovals,
  formatApprovalPayload,
  fromServerApproval,
  fromShimSessions,
  normalizeRiskLevel,
  redactSensitivePayload,
} from "./approvalsModel";

function jsonResp(body: unknown, status = 200): StubResponse {
  return {
    status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

function buildApprovalsNetwork(): Record<string, StubResponse> {
  return {
    "GET */api/v1/approvals*": jsonResp({
      approvals: [
        {
          id: "apr-bot-01",
          tool_name: "table_bulk_write",
          title: "批量更新 CRM 客户状态",
          status: "pending",
          risk_level: "medium",
          payload_preview: JSON.stringify({ table_id: "tbl-crm", rows: 18, op: "update" }),
          conversation_id: "conv-101",
          run_id: "run-991",
          created_at: "2026-01-01T10:00:00Z",
        },
        {
          id: "apr-mem-01",
          tool_name: "memory_propose_commit",
          title: "写入核心架构记忆提案",
          status: "pending",
          risk_level: "low",
          payload_preview: JSON.stringify({ kind: "decision", content: "统一使用 ManifestV2 声明式插槽" }),
          created_at: "2026-01-01T10:05:00Z",
        },
        {
          id: "apr-plug-01",
          tool_name: "plugin_permission_grant",
          title: "授权 ext-im-bridge 外联白名单",
          status: "pending",
          risk_level: "high",
          payload_preview: JSON.stringify({ plugin_id: "ext-im-bridge", domains: ["open.feishu.cn"] }),
          created_at: "2026-01-01T10:10:00Z",
        },
        {
          id: "apr-done-01",
          tool_name: "kb_write_page",
          title: "历史已批准文档写入",
          status: "approved",
          risk_level: "low",
          payload_preview: JSON.stringify({ page_id: "p-1" }),
          created_at: "2026-01-01T08:00:00Z",
        },
      ],
    }),
    "POST */api/v1/approvals/*/decide*": jsonResp({
      ok: true,
    }),
  };
}

describe("approvalsModel classification & filtering", () => {
  test("classifies all 4 approval categories and risk levels accurately", () => {
    expect(classifyApprovalCategory("node_run_task", "")).toBe("local_exec");
    expect(classifyApprovalCategory("memory_propose_commit", "")).toBe("memory_proposal");
    expect(classifyApprovalCategory("plugin_permission_grant", "")).toBe("plugin_permission");
    expect(classifyApprovalCategory("table_bulk_write", "")).toBe("bot_write");

    expect(normalizeRiskLevel("high")).toBe("high");
    expect(normalizeRiskLevel("low")).toBe("low");
    expect(normalizeRiskLevel(undefined)).toBe("medium");

    const rec = fromServerApproval({
      id: "a1",
      tool_name: "table_bulk_write",
      title: "Update rows",
      status: "pending",
      risk_level: "medium",
      payload_preview: "{\"count\":5}",
      created_at: "2026-01-01T10:00:00Z",
    });
    expect(rec.category).toBe("bot_write");
    expect(rec.riskLevel).toBe("medium");

    const hits = filterApprovals([rec], {
      category: "bot_write",
      risk: "medium",
      status: "pending",
      query: "table_bulk",
    });
    expect(hits.length).toBe(1);

    const shimZh = fromShimSessions(
      [
        {
          session_id: "s-1",
          pid: 1234,
          socket_path: "/tmp/s-1.sock",
          state: "awaiting_hitl",
          latest_seq: 1,
          last_acked_seq: 1,
          pending_hitl_count: 1,
        },
      ],
      true,
    );
    const shimEn = fromShimSessions(
      [
        {
          session_id: "s-1",
          pid: 1234,
          socket_path: "/tmp/s-1.sock",
          state: "awaiting_hitl",
          latest_seq: 1,
          last_acked_seq: 1,
          pending_hitl_count: 1,
        },
      ],
      false,
    );
    expect(shimZh[0].title).toContain("本机高危委托 HITL");
    expect(shimEn[0].title).toContain("Local High-Risk HITL");

    syncApprovalsPendingState([
      { id: rec.id, title: rec.title, summary: rec.toolName },
      { id: shimZh[0].id, title: shimZh[0].title, summary: shimZh[0].toolName },
    ]);
    expect(pendingApprovalsCount()).toBe(2);

    // U4: shim_only scope MUST preserve server approval notifications while updating shim records
    syncApprovalsPendingState([], { scope: "shim_only" });
    expect(pendingApprovalsCount()).toBe(1);
    syncApprovalsPendingState(
      [{ id: shimZh[0].id, title: shimZh[0].title, summary: shimZh[0].toolName }],
      { scope: "shim_only" },
    );
    expect(pendingApprovalsCount()).toBe(2);

    syncApprovalsPendingState([]);
    expect(pendingApprovalsCount()).toBe(0);
  });

  test("redacts sensitive fields and truncates oversized approval payloads (U5)", () => {
    const raw = JSON.stringify({
      url: "https://api.example.com",
      api_key: "sk-live-secret-123456",
      nested: {
        authorization: "Bearer eyJhbGciOiJIUzI1NiJ9.secret",
        password: "super-secret-password",
      },
      safe_note: "keep this visible",
    });
    const formatted = formatApprovalPayload(raw);
    expect(formatted).toContain("keep this visible");
    expect(formatted).not.toContain("sk-live-secret-123456");
    expect(formatted).not.toContain("eyJhbGciOiJIUzI1NiJ9.secret");
    expect(formatted).not.toContain("super-secret-password");
    expect(formatted).toContain("••••");

    const redactedObj = redactSensitivePayload({ token: "tok_999", ok: true }) as Record<
      string,
      unknown
    >;
    expect(redactedObj.token).toBe("••••");
    expect(redactedObj.ok).toBe(true);

    // Large payload is truncated to byte ceiling instead of blowing up the popover/drawer
    const huge = JSON.stringify({ blob: "A".repeat(APPROVAL_PAYLOAD_DISPLAY_MAX_BYTES * 3) });
    const truncated = formatApprovalPayload(huge);
    expect(truncated.length).toBeLessThan(APPROVAL_PAYLOAD_DISPLAY_MAX_BYTES + 200);
    expect(truncated).toContain("已省略");
  });
});

describe("ApprovalsView headless UI", () => {
  test("loads server + local Shim HITL approvals, filters by risk/status, hides empty detail pane, and executes Approve/Reject with note", async () => {
    const app = await open("./ApprovalsTestHarness.tsx", {
      width: 1280,
      height: 860,
      locale: "zh-Hans-CN",
      network: buildApprovalsNetwork(),
    });

    await app.waitFor("id:approvals-view");
    await app.waitFor("id:approval-row-shim:shim-sess-01");
    await app.waitFor("id:approval-row-apr-bot-01");
    await app.waitFor("id:approval-row-apr-mem-01");
    await app.waitFor("id:approval-row-apr-plug-01");

    expect(app.texts()).toContain("审批记录");
    expect(app.texts()).toContain("本机高危委托 HITL (shim-sess-01)");
    expect(app.texts()).toContain("批量更新 CRM 客户状态");

    // Filter by High risk
    await app.press("id:approvals-risk-high");
    await app.waitFor("id:approval-row-apr-plug-01");
    expect(app.texts()).not.toContain("批量更新 CRM 客户状态");

    // Reset risk filter to All Risks
    await app.press("id:approvals-risk-all");
    await app.waitFor("id:approval-row-apr-bot-01");

    // Select Bot Write approval, add review note, and Approve
    await app.press("id:approval-row-apr-bot-01");
    await app.waitFor("id:approvals-detail-payload");
    expect(app.texts()).toContain("table_bulk_write");
    await app.type("id:approvals-note-input", "核对行数无误，允许执行");
    await app.press("id:approvals-approve-btn");
    await app.waitFor("text:已批准「批量更新 CRM 客户状态」");

    // Select Local Shim HITL approval and Reject
    await app.press("id:approval-row-shim:shim-sess-01");
    await app.press("id:approvals-reject-btn");
    await app.waitFor("text:已拒绝「本机高危委托 HITL (shim-sess-01)」");

    // Switch status filter to Approved and verify approved item is listed
    await app.press("id:approvals-status-approved");
    await app.waitFor("id:approval-row-apr-bot-01");
    await app.waitFor("id:approval-row-apr-done-01");

    // Empty state (high-risk + approved -> 0 items) hides the detail drawer
    await app.press("id:approvals-risk-high");
    await app.waitFor("text:暂无匹配的审批记录");
    expect(app.texts()).not.toContain("选择一条审批单查看详情");
  });

  test("preserves pending notifications on transient fetch error, re-fetches on space switch, and preserves noteDraft on decision failure (U2/U3/U8)", async () => {
    // 1. U2: Transient 500 error MUST show error/retry banner and NOT wipe preexisting server pending notifications.
    const appErr = await open("./ApprovalsTestHarness.tsx", {
      width: 1280,
      height: 860,
      locale: "zh-Hans-CN",
      network: {
        "GET */api/v1/approvals*": jsonResp({ error: "gateway timeout" }, 500),
      },
    });
    await appErr.waitFor("id:approvals-error-banner");
    await appErr.waitFor("id:approvals-retry-btn");
    await appErr.press("id:approvals-seed-pending");
    await appErr.waitFor("text:pendingCount:1");
    // Retry still gets 500 -> server notification must NOT be wiped to 0!
    await appErr.press("id:approvals-retry-btn");
    await appErr.waitFor("id:approvals-error-banner");
    expect(appErr.texts()).not.toContain("pendingCount:0");

    // 2. U3 + U8: Switching activeSpaceId reloads approvals; failed decision keeps noteDraft intact.
    const appSwitch = await open("./ApprovalsTestHarness.tsx", {
      width: 1280,
      height: 860,
      locale: "zh-Hans-CN",
      network: {
        "GET */api/v1/approvals?space_id=default": jsonResp({
          approvals: [
            {
              id: "apr-space-a",
              tool_name: "kb_write",
              title: "Space A 审批单",
              status: "pending",
              risk_level: "medium",
              payload_preview: JSON.stringify({ space: "default" }),
              created_at: "2026-01-01T10:00:00Z",
            },
          ],
        }),
        "GET */api/v1/approvals?space_id=space-b": jsonResp({
          approvals: [
            {
              id: "apr-space-b",
              tool_name: "table_write",
              title: "Space B 专属审批单",
              status: "pending",
              risk_level: "high",
              payload_preview: JSON.stringify({ space: "space-b" }),
              created_at: "2026-01-01T11:00:00Z",
            },
          ],
        }),
        "POST */api/v1/approvals/apr-space-b/decide*": jsonResp({ error: "server busy" }, 500),
      },
    });

    await appSwitch.waitFor("id:approval-row-apr-space-a");
    await appSwitch.press("id:approvals-switch-space-b");
    await appSwitch.waitFor("id:approval-row-apr-space-b");
    expect(appSwitch.texts()).not.toContain("Space A 审批单");

    // Type note, submit decision against 500 -> note draft MUST NOT be cleared!
    let decideAttempts = 0;
    const appFailThenOk = await open("./ApprovalsTestHarness.tsx", {
      width: 1280,
      height: 860,
      locale: "zh-Hans-CN",
      network: {
        "GET */api/v1/approvals?space_id=default": jsonResp({
          approvals: [
            {
              id: "apr-retry-note",
              tool_name: "table_write",
              title: "备注保留验证审批单",
              status: "pending",
              risk_level: "high",
              payload_preview: JSON.stringify({ space: "default" }),
              created_at: "2026-01-01T11:00:00Z",
            },
          ],
        }),
        "POST */api/v1/approvals/apr-retry-note/decide*": (req) => {
          decideAttempts += 1;
          if (decideAttempts === 1) {
            return jsonResp({ error: "server busy" }, 500);
          }
          const body = JSON.parse(req.body || "{}") as { note?: string };
          expect(body.note).toBe("请勿清空这条备注");
          return jsonResp({ ok: true });
        },
      },
    });
    await appFailThenOk.waitFor("id:approval-row-apr-retry-note");
    await appFailThenOk.press("id:approval-row-apr-retry-note");
    await appFailThenOk.type("id:approvals-note-input", "请勿清空这条备注");
    await appFailThenOk.press("id:approvals-approve-btn");
    await appFailThenOk.waitFor("text:审批提交失败");
    // Retry immediately WITHOUT re-typing -> server receives the preserved note!
    await appFailThenOk.press("id:approvals-approve-btn");
    await appFailThenOk.waitFor("text:已批准「备注保留验证审批单」");
    expect(decideAttempts).toBe(2);
  });
});
