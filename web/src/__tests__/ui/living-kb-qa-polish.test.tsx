import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ErrorBoundary,
  isChunkLoadError,
  tryAutoReloadOnceForChunkError,
} from "@/components/ErrorBoundary";
import { formatApprovalKind } from "@/components/approvals/approval-utils";
import { SharePortalDialog } from "@/components/spaces/SharePortalDialog";
import { SpacesHeaderActions } from "@/components/spaces/SpacesHeaderActions";
import { WashOnIngestModal } from "@/components/spaces/WashOnIngestModal";
import { WashTablePlanPreview } from "@/components/spaces/WashTablePlanPreview";
import { deriveWashTargetPath } from "@/components/spaces/wash-format";
import { TonePageHeader } from "@/components/tone/page-header";
import type { TableWashPlan, WashPreviewResponse } from "@/lib/api-kb-living";
import { I18nProvider } from "@/lib/i18n";
import { en } from "@/lib/locales/en";
import { zhCN } from "@/lib/locales/zh-CN";
import { stripLeadingDuplicateHeading } from "@/lib/markdown";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Living KB QA Polish Regression Suite (P1-1..P1-3 & P2-1..P2-4)", () => {
  it("P1-1: SharePortalDialog blocks browser password autofill and reserves bottom breathing room for empty state", async () => {
    window.localStorage.setItem("fdbase-locale", "zh-CN");
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/kb/portals")) {
        return jsonResponse({ items: [], total: 0 });
      }
      return jsonResponse({}, 404);
    }) as unknown as typeof fetch;

    const { container } = render(
      <I18nProvider initialLocale="zh-CN">
        <SharePortalDialog
          open={true}
          spaceSlug="personal-admin"
          spaceName="admin 的个人空间"
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("还没有创建对外阅读门户链接")).toBeTruthy();
    });

    const form = container.ownerDocument.querySelector("form");
    expect(form?.getAttribute("autocomplete")).toBe("off");

    const titleInput = screen.getByLabelText("对外展示标题") as HTMLInputElement;
    expect(titleInput.getAttribute("autocomplete")).toBe("off");
    expect(titleInput.getAttribute("name")).toBe("portal-display-heading");
    expect(titleInput.value).toBe("");

    const passcodeInput = screen.getByLabelText("访问口令（可选）") as HTMLInputElement;
    expect(passcodeInput.getAttribute("autocomplete")).toBe("new-password");
    expect(passcodeInput.getAttribute("name")).toBe("portal-access-code");
    expect(passcodeInput.value).toBe("");

    const dialogBody = container.ownerDocument.querySelector('[data-slot="share-portal-dialog"]');
    expect(dialogBody?.className).toContain("pb-4");
    expect(container.ownerDocument.querySelector('[data-slot="portal-links-empty"]')).toBeTruthy();
  });

  it("P1-2: TonePageHeader and SpacesHeaderActions wrap cleanly without crushing title or clipping actions", async () => {
    window.localStorage.setItem("fdbase-locale", "zh-CN");
    const { container } = render(
      <I18nProvider initialLocale="zh-CN">
        <TonePageHeader
          title={<span className="block min-w-0 truncate whitespace-nowrap">全员空间</span>}
          bordered={false}
          actions={
            <SpacesHeaderActions
              hasDirtyTextDraft={false}
              uploading={false}
              refreshing={false}
              hubEnabled={false}
              onUpload={vi.fn()}
              onNewFolder={vi.fn()}
              onNewDoc={vi.fn()}
              onAskAssistant={vi.fn()}
              onOpenProposals={vi.fn()}
              onOpenHealth={vi.fn()}
              onOpenSharePortal={vi.fn()}
              onRefresh={vi.fn()}
            />
          }
        />
      </I18nProvider>,
    );

    const header = container.querySelector('[data-slot="tone-page-header"]');
    expect(header?.innerHTML).not.toContain("sm:shrink-0");
    const actionsRow = container.querySelector('[data-slot="spaces-header-actions"]');
    expect(actionsRow?.className).toContain("flex-wrap");
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "上传文件" })).toBeTruthy();
    });
    const uploadBtn = screen.getByRole("button", { name: "上传文件" });
    expect(uploadBtn.className).toContain("whitespace-nowrap");
  });

  it("P1-3: vault.ext.copyUri uses pure L0 copy without fdb:// jargon in zh-CN and en", () => {
    expect(zhCN["vault.ext.copyUri"]).toBe("复制文档链接");
    expect(en["vault.ext.copyUri"]).toBe("Copy document link");
    expect(zhCN["vault.ext.copyUri"]).not.toContain("fdb://");
    expect(en["vault.ext.copyUri"]).not.toContain("fdb://");
  });

  it("P2-1: ErrorBoundary renders zero-lazy inline fallback and guards chunk-load auto-reload to once per window", () => {
    const chunkErr = new TypeError(
      "Failed to fetch dynamically imported module: https://box.fdbase.com/assets/SpacesView-abc.js",
    );
    const regularErr = new Error("Ordinary render bug");

    expect(isChunkLoadError(chunkErr)).toBe(true);
    expect(isChunkLoadError(regularErr)).toBe(false);

    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
    };
    const reloadSpy = vi.fn();

    // First attempt triggers exactly one reload
    expect(
      tryAutoReloadOnceForChunkError(chunkErr, {
        storage,
        routeKey: "/#/spaces/org-all",
        nowMs: 1_000,
        reload: reloadSpy,
      }),
    ).toBe(true);
    expect(reloadSpy).toHaveBeenCalledTimes(1);

    // Second attempt within 60s window is suppressed to prevent reload loops
    expect(
      tryAutoReloadOnceForChunkError(chunkErr, {
        storage,
        routeKey: "/#/spaces/org-all",
        nowMs: 10_000,
        reload: reloadSpy,
      }),
    ).toBe(false);
    expect(reloadSpy).toHaveBeenCalledTimes(1);

    // Render ErrorBoundary synchronously with a crashing child (must work without Suspense/lazy)
    const consoleErrSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    function Boom(): never {
      throw new Error("boom-inline");
    }
    render(
      <ErrorBoundary locale="zh">
        <Boom />
      </ErrorBoundary>,
    );
    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.getByText("页面暂时无法显示")).toBeTruthy();
    consoleErrSpy.mockRestore();
  });

  it("P2-3: WashTablePlanPreview only shows summary-excluded badge when dropped_summary_rows > 0, hides bogus irregular warning, and syncs title -> target path", async () => {
    window.localStorage.setItem("fdbase-locale", "zh-CN");

    const basePlan: TableWashPlan = {
      sheet_name: "Sheet1",
      sheets: ["Sheet1"],
      table_name: "qa-orders",
      recommended_mode: "table",
      merged_cell_count: 0,
      total_rows_estimate: 3,
      header_row_index: 0,
      skip_rows: [],
      exclude_summary_rows: true,
      dropped_summary_rows: 0,
      columns: [{ source_idx: 0, key: "order_id", name: "订单号", field_type: "text" }],
      sample_before: [["订单号"], ["ORD-001"]],
      sample_after: [{ order_id: "ORD-001" }],
    };

    const { rerender } = render(
      <I18nProvider initialLocale="zh-CN">
        <WashTablePlanPreview tablePlan={basePlan} />
      </I18nProvider>,
    );
    expect(screen.queryByText(zhCN["kbLiving.wash.summaryExcludedHint"])).toBeNull();
    expect(screen.getByText(/约 3 行/)).toBeTruthy();

    rerender(
      <I18nProvider initialLocale="zh-CN">
        <WashTablePlanPreview tablePlan={{ ...basePlan, dropped_summary_rows: 1 }} />
      </I18nProvider>,
    );
    expect(screen.getByText(zhCN["kbLiving.wash.summaryExcludedHint"])).toBeTruthy();

    // Helper unit check
    expect(deriveWashTargetPath("销售订单汇总", "docs/qa-orders.md")).toBe("docs/销售订单汇总.md");
    expect(deriveWashTargetPath("qa-tweak-test", "qa-orders.md")).toBe("qa-tweak-test.md");

    // Modal integration: clean CSV switched to summary_card has zero irregular alert & links title -> target path
    const summaryPreview: WashPreviewResponse = {
      wash_id: "wash-clean-csv",
      space_slug: "personal-admin",
      source_rel_path: "reports/qa-orders.csv",
      source_sha256: "abc",
      source_uri: "fdb://personal-admin/vfs/file/reports/qa-orders.csv",
      source_format: "csv",
      recommended_mode: "summary_card",
      recommendation_reason: "已按指定模式生成结构化摘要手册卡，原始表格将保留为只读凭证",
      wash_mode: "deterministic",
      suggested_title: "qa-orders",
      suggested_target_path: "reports/qa-orders.md",
      summary_points: ["已从表格（约 3 行、1 列）提炼核心指标与摘要手册卡"],
      warnings: [],
      table_plan: { ...basePlan, recommended_mode: "table" },
      markdown_preview: {
        raw_excerpt: "订单号",
        cleaned_markdown: "# qa-orders\n\n摘要正文",
        page_count: 1,
        numeric_audit: {
          passed: true,
          source_token_count: 1,
          cleaned_token_count: 1,
          unmatched_tokens: [],
          added_tokens: [],
          warnings: [],
        },
      },
    };

    globalThis.fetch = vi.fn(async () => jsonResponse(summaryPreview)) as unknown as typeof fetch;

    const { container } = render(
      <I18nProvider initialLocale="zh-CN">
        <WashOnIngestModal
          open={true}
          spaceSlug="personal-admin"
          relPath="reports/qa-orders.csv"
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect((screen.getByLabelText("目标名称") as HTMLInputElement).value).toBe("qa-orders");
    });
    // Must NOT show bogus merged-cell irregular alert
    expect(container.ownerDocument.querySelector('[data-slot="wash-irregular-alert"]')).toBeNull();

    const titleEl = screen.getByLabelText("目标名称") as HTMLInputElement;
    const pathEl = screen.getByLabelText("保存路径") as HTMLInputElement;
    expect(pathEl.value).toBe("reports/qa-orders.md");

    // Editing title updates target path automatically
    fireEvent.change(titleEl, { target: { value: "华东订单摘要" } });
    expect(pathEl.value).toBe("reports/华东订单摘要.md");

    // Once user manually edits target path, further title changes preserve custom path
    fireEvent.change(pathEl, { target: { value: "custom/my-orders.md" } });
    fireEvent.change(titleEl, { target: { value: "新标题" } });
    expect(pathEl.value).toBe("custom/my-orders.md");
  });

  it("P2-4: deduplicates matching leading H1 headings and maps kb approval kinds to L0 Chinese labels", () => {
    expect(stripLeadingDuplicateHeading("\n# 全员空间\n\n这里是简介正文。", "全员空间")).toBe(
      "这里是简介正文。",
    );
    expect(
      stripLeadingDuplicateHeading(
        "# qa-orders（表格指标摘要卡）\n\n> 说明内容",
        "qa-orders（表格指标摘要卡）",
      ),
    ).toBe("> 说明内容");
    expect(stripLeadingDuplicateHeading("# 不同的标题\n\n正文", "全员空间")).toBe(
      "# 不同的标题\n\n正文",
    );

    expect(formatApprovalKind("kb:doc_publish", true)).toBe("发布正式版手册");
    expect(formatApprovalKind("kb:doc_publish", false)).toBe("Publish Handbook");
    expect(formatApprovalKind("kb:proposal_apply", true)).toBe("采纳知识更新建议");
    expect(formatApprovalKind("kb:proposal_apply", false)).toBe("Apply KB Update");
  });
});
