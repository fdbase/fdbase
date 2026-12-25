import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DocGovernanceHeader } from "@/components/spaces/DocGovernanceHeader";
import { resolveDocGovernanceSignal } from "@/components/spaces/doc-governance-signal";
import { FolderStorefrontView } from "@/components/spaces/FolderStorefrontView";
import { KbHealthPanel } from "@/components/spaces/KbHealthPanel";
import type { KBDocGovernance } from "@/lib/api-kb-governance";
import { apiKbLiving, type FolderStorefrontResponse } from "@/lib/api-kb-living";
import { I18nProvider } from "@/lib/i18n";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  window.localStorage.clear();
});

function makeGov(overrides: Partial<KBDocGovernance> = {}): KBDocGovernance {
  return {
    file_id: "f-1",
    space_id: "sp-1",
    space_slug: "sales",
    rel_path: "pricing/guide.md",
    canonical_uri: "fdb://sales/vfs/file/pricing/guide.md",
    lifecycle_status: "published",
    published_version_no: 3,
    candidate_version_no: 3,
    review_state: "ok",
    authority_tier: "standard",
    updated_at: "2026-12-25T00:00:00Z",
    ...overrides,
  };
}

function makeStorefront(
  overrides: Partial<FolderStorefrontResponse> = {},
): FolderStorefrontResponse {
  return {
    space_slug: "sales",
    folder_path: "pricing",
    folder_name: "pricing",
    is_root: false,
    view: "published",
    can_edit: true,
    display_title: "2026 华东区报价体系",
    summary: "汇总标准刊例价与审批规则",
    storefront_file_path: "pricing/README.md",
    portal_visible: true,
    portal_sort_order: 0,
    has_storefront: true,
    storefront_file: {
      file_id: "f-readme",
      rel_path: "pricing/README.md",
      name: "README.md",
      sha256: "abc123",
      size_bytes: 256,
      updated_at: "2026-12-25T00:00:00Z",
      lifecycle_status: "published",
      published_version_no: 2,
      candidate_version_no: 2,
      review_state: "ok",
      authority_tier: "canonical",
    },
    content_md: "## 核心口径\n标准版年费 128,000 元。",
    subfolders: [
      {
        rel_path: "pricing/channel",
        name: "channel",
        display_title: "渠道折扣政策",
        summary: "代理商阶梯返点说明",
        child_count: 3,
        has_storefront: true,
        pinned: false,
        portal_visible: true,
        portal_sort_order: 0,
        updated_at: "2026-12-25T00:00:00Z",
      },
    ],
    handbooks: [
      {
        id: "h-1",
        name: "大客户特批流程.md",
        rel_path: "pricing/大客户特批流程.md",
        item_kind: "handbook",
        mime_type: "text/markdown",
        size_bytes: 1024,
        pinned: false,
        lifecycle_status: "published",
        review_state: "ok",
        authority_tier: "standard",
        published_version_no: 1,
        acl_restricted: false,
        updated_at: "2026-12-25T00:00:00Z",
      },
    ],
    source_files: [
      {
        id: "s-1",
        name: "2026_Q2报价表.xlsx",
        rel_path: "pricing/2026_Q2报价表.xlsx",
        item_kind: "source_file",
        mime_type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        size_bytes: 20480,
        pinned: false,
        lifecycle_status: "published",
        review_state: "ok",
        authority_tier: "reference",
        published_version_no: 1,
        acl_restricted: true,
        updated_at: "2026-12-25T00:00:00Z",
      },
    ],
    ...overrides,
  };
}

describe("DocGovernanceHeader calm single-signal refinement", () => {
  it("classifies governance signal priority accurately", () => {
    expect(resolveDocGovernanceSignal(makeGov())).toBe("healthy_live");
    expect(
      resolveDocGovernanceSignal(makeGov({ published_version_no: 2, candidate_version_no: 3 })),
    ).toBe("draft");
    expect(resolveDocGovernanceSignal(makeGov({ lifecycle_status: "draft" }))).toBe("draft");
    expect(resolveDocGovernanceSignal(makeGov({ lifecycle_status: "in_review" }))).toBe(
      "in_review",
    );
    expect(resolveDocGovernanceSignal(makeGov({ lifecycle_status: "deprecated" }))).toBe(
      "deprecated",
    );
    expect(resolveDocGovernanceSignal(makeGov({ review_state: "overdue" }))).toBe("review_overdue");
    expect(resolveDocGovernanceSignal(makeGov({ review_state: "due_soon" }))).toBe(
      "review_due_soon",
    );
    expect(resolveDocGovernanceSignal(makeGov({ acl_scope_id: "acl-1" }))).toBe("restricted");
  });

  it("renders zero heavy banner or badge stack when document is healthy live, keeping actions in overflow menu", async () => {
    window.localStorage.setItem("fdbase-locale", "en");
    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify(makeGov()), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const { container } = render(
      <I18nProvider>
        <DocGovernanceHeader
          spaceSlug="sales"
          relPath="pricing/guide.md"
          isZh={false}
          onOpenAcl={vi.fn()}
          onOpenVersions={vi.fn()}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-slot="doc-governance-quiet"]')).not.toBeNull();
    });
    expect(container.querySelector('[data-slot="doc-governance-signal"]')).toBeNull();
    expect(screen.queryByText(/Live v3|Verified/)).toBeNull();
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Document governance & more actions" }),
      ).toBeTruthy();
    });
  });

  it("renders a single lightweight signal banner with primary action when draft or review overdue", async () => {
    window.localStorage.setItem("fdbase-locale", "en");
    globalThis.fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify(
          makeGov({
            lifecycle_status: "published",
            published_version_no: 2,
            candidate_version_no: 4,
          }),
        ),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const { container } = render(
      <I18nProvider>
        <DocGovernanceHeader
          spaceSlug="sales"
          relPath="pricing/guide.md"
          isZh={false}
          onOpenAcl={vi.fn()}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-slot="doc-governance-signal"]')).not.toBeNull();
    });
    await waitFor(() => {
      expect(screen.getByText("Draft")).toBeTruthy();
    });
    expect(screen.getByRole("button", { name: /Publish/ })).toBeTruthy();
  });
});

describe("FolderStorefrontView topic home & materials", () => {
  it("renders markdown storefront without exposing README.md, distinguishes handbooks & source files, and opens targets on click", async () => {
    window.localStorage.setItem("fdbase-locale", "en");
    globalThis.fetch = vi.fn(async () => {
      return new Response(JSON.stringify(makeStorefront()), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const onOpenFolder = vi.fn();
    const onOpenFile = vi.fn();
    const onUploadToFolder = vi.fn();

    const { container } = render(
      <I18nProvider>
        <FolderStorefrontView
          spaceSlug="sales"
          spaceName="Sales Knowledge Space"
          folderPath="pricing"
          onOpenFolder={onOpenFolder}
          onOpenFile={onOpenFile}
          onUploadToFolder={onUploadToFolder}
          onCreateHandbook={vi.fn()}
          onCreateStorefront={vi.fn(async () => undefined)}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "2026 华东区报价体系" })).toBeTruthy();
    });

    expect(container.textContent).not.toContain("README.md");
    expect(screen.getByText(/标准版年费 128,000 元/)).toBeTruthy();
    expect(screen.getByText("渠道折扣政策")).toBeTruthy();
    expect(screen.getByText("大客户特批流程")).toBeTruthy();
    expect(screen.getByText("2026_Q2报价表.xlsx")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /渠道折扣政策/ }));
    expect(onOpenFolder).toHaveBeenCalledWith("pricing/channel");

    fireEvent.click(screen.getByRole("button", { name: /大客户特批流程/ }));
    expect(onOpenFile).toHaveBeenCalledWith("pricing/大客户特批流程.md");

    fireEvent.click(screen.getByRole("button", { name: /Edit Topic Home/ }));
    expect(onOpenFile).toHaveBeenCalledWith("pricing/README.md", { enterEdit: true });
  });

  it("shows Create Topic Home when storefront is missing and hides edit buttons when can_edit is false", async () => {
    window.localStorage.setItem("fdbase-locale", "en");
    const onCreateStorefront = vi.fn(async () => undefined);
    globalThis.fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify(
          makeStorefront({
            has_storefront: false,
            storefront_file: undefined,
            content_md: "",
            can_edit: true,
          }),
        ),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const { unmount } = render(
      <I18nProvider>
        <FolderStorefrontView
          spaceSlug="sales"
          spaceName="Sales Knowledge Space"
          folderPath="pricing"
          onOpenFolder={vi.fn()}
          onOpenFile={vi.fn()}
          onUploadToFolder={vi.fn()}
          onCreateHandbook={vi.fn()}
          onCreateStorefront={onCreateStorefront}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("No topic home yet")).toBeTruthy();
    });
    const createButtons = screen.getAllByRole("button", { name: /Create Topic Home/ });
    fireEvent.click(createButtons[0]!);
    await waitFor(() => {
      expect(onCreateStorefront).toHaveBeenCalledWith("pricing", "2026 华东区报价体系");
    });

    unmount();

    globalThis.fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify(
          makeStorefront({
            has_storefront: false,
            storefront_file: undefined,
            content_md: "",
            can_edit: false,
          }),
        ),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    render(
      <I18nProvider>
        <FolderStorefrontView
          spaceSlug="sales"
          spaceName="Sales Knowledge Space"
          folderPath="pricing"
          onOpenFolder={vi.fn()}
          onOpenFile={vi.fn()}
          onUploadToFolder={vi.fn()}
          onCreateHandbook={vi.fn()}
          onCreateStorefront={onCreateStorefront}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("No topic home yet")).toBeTruthy();
    });
    expect(screen.queryByRole("button", { name: /Create Topic Home/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Edit Summary/ })).toBeNull();
  });
});

describe("KbHealthPanel freshness, attention docs & k-anonymous gaps", () => {
  it("renders freshness, opens attention doc, and resolves k-anonymous gaps for admins", async () => {
    window.localStorage.setItem("fdbase-locale", "en");
    const patchedBodies: Array<{ url: string; body: unknown }> = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/kb/health")) {
        return new Response(
          JSON.stringify({
            space_slug: "sales",
            total_docs: 12,
            published_docs: 10,
            draft_docs: 2,
            in_review_docs: 0,
            deprecated_docs: 0,
            freshness_rate: 83,
            review_due_count: 1,
            review_overdue_count: 1,
            open_gaps_count: 1,
            attention_docs: [
              {
                file_id: "doc-1",
                rel_path: "pricing/old-policy.md",
                name: "old-policy.md",
                lifecycle_status: "published",
                review_state: "overdue",
                authority_tier: "canonical",
                updated_at: "2026-01-01T00:00:00Z",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/kb/gaps/") && init?.method === "PATCH") {
        const body = typeof init.body === "string" ? JSON.parse(init.body) : {};
        patchedBodies.push({ url, body });
        return new Response(
          JSON.stringify({
            id: "gap-1",
            space_id: "sp-1",
            sample_query: "海外电汇税号要求",
            reason: "zero_hit",
            hit_count: 5,
            unique_askers: 4,
            status: "resolved",
            resolved_target_uri: "",
            pinned_answer_md: "",
            last_seen_at: "2026-12-25T00:00:00Z",
            created_at: "2026-12-24T00:00:00Z",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/kb/gaps")) {
        return new Response(
          JSON.stringify({
            space_slug: "sales",
            k_threshold: 3,
            suppressed_count: 2,
            items: [
              {
                id: "gap-1",
                space_id: "sp-1",
                sample_query: "海外电汇税号要求",
                reason: "zero_hit",
                hit_count: 5,
                unique_askers: 4,
                status: "open",
                resolved_target_uri: "",
                pinned_answer_md: "",
                last_seen_at: "2026-12-25T00:00:00Z",
                created_at: "2026-12-24T00:00:00Z",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const onOpenDocument = vi.fn();
    const onClose = vi.fn();

    render(
      <I18nProvider>
        <KbHealthPanel
          open={true}
          spaceSlug="sales"
          onClose={onClose}
          onOpenDocument={onOpenDocument}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("83%")).toBeTruthy();
    });
    expect(screen.getByText("海外电汇税号要求")).toBeTruthy();
    expect(screen.getByText(/2 low-frequency queries are hidden to protect privacy/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Mark Resolved/ }));
    await waitFor(() => {
      expect(patchedBodies).toHaveLength(1);
    });
    expect(patchedBodies[0]?.url).toBe("/api/v1/spaces/sales/kb/gaps/gap-1");
    expect(patchedBodies[0]?.body).toEqual({ status: "resolved" });

    fireEvent.click(screen.getByRole("button", { name: /old-policy/ }));
    expect(onOpenDocument).toHaveBeenCalledWith("pricing/old-policy.md");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("hides gaps section cleanly without error banner when /kb/gaps returns 403 for non-admin users", async () => {
    window.localStorage.setItem("fdbase-locale", "en");
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/kb/health")) {
        return new Response(
          JSON.stringify({
            space_slug: "sales",
            total_docs: 5,
            published_docs: 5,
            draft_docs: 0,
            in_review_docs: 0,
            deprecated_docs: 0,
            freshness_rate: 100,
            review_due_count: 0,
            review_overdue_count: 0,
            open_gaps_count: 0,
            attention_docs: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ detail: "forbidden", code: "FORBIDDEN" }), {
        status: 403,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const { container } = render(
      <I18nProvider>
        <KbHealthPanel open={true} spaceSlug="sales" onClose={vi.fn()} onOpenDocument={vi.fn()} />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("100%")).toBeTruthy();
    });
    expect(container.querySelector('[data-slot="kb-health-gaps"]')).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("verifies apiKbLiving routes patchFolderMeta cleanly", async () => {
    const seen: Array<{ url: string; method?: string; body?: string }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({
        url: typeof input === "string" ? input : input.toString(),
        method: init?.method,
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      return new Response(
        JSON.stringify({
          id: "fld-1",
          space_slug: "sales",
          rel_path: "pricing",
          parent_path: "",
          display_title: "华东报价",
          summary: "标准价格",
          storefront_file_path: "",
          portal_visible: true,
          portal_sort_order: 0,
          updated_at: "2026-12-25T00:00:00Z",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const res = await apiKbLiving.patchFolderMeta("sales", {
      path: "pricing",
      display_title: "华东报价",
      summary: "标准价格",
    });
    expect(res.display_title).toBe("华东报价");
    expect(seen[0]?.url).toBe("/api/v1/spaces/sales/folders/meta");
    expect(seen[0]?.method).toBe("PATCH");
  });
});
