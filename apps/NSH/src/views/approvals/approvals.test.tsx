/**
 * Unit & headless UI tests for ApprovalsView (ROADMAP §7 P1-2).
 */
import { describe, expect, open, type StubResponse, test } from "nsh/test";
import { pendingApprovalsCount, syncApprovalsPendingState } from "../../lib/store";
import {
  classifyApprovalCategory,
  filterApprovals,
  fromServerApproval,
  fromShimSessions,
  normalizeRiskLevel,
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
    syncApprovalsPendingState([]);
    expect(pendingApprovalsCount()).toBe(0);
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
});
