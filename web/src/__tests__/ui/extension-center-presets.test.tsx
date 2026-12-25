import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { FALLBACK_EXTENSION_PRESETS, MINIMAL_BASE_PRESET_ID } from "@/api/extensions-control";
import { PluginCenterTab } from "@/components/dev-studio/PluginCenterTab";
import { PluginPresetsSection } from "@/components/dev-studio/PluginPresetsSection";
import { SetupStepPreset } from "@/components/setup/SetupStepPreset";
import { clearEtagCache } from "@/lib/http";
import { I18nProvider } from "@/lib/i18n";
import { shellPluginRegistry } from "@/shell/plugin-registry";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearEtagCache();
  window.localStorage.clear();
  shellPluginRegistry.reset();
  vi.restoreAllMocks();
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("Wave 2 Extension & Preset Center UI (SetupStepPreset, PluginPresetsSection, PluginCenterTab)", () => {
  it("renders mode-matching starter presets in SetupStepPreset and updates selection cleanly", async () => {
    window.localStorage.setItem("fdbase-locale", "zh-CN");
    const onSelect = vi.fn();

    const { rerender } = render(
      <I18nProvider initialLocale="zh-CN">
        <SetupStepPreset
          mode="opc"
          presets={FALLBACK_EXTENSION_PRESETS}
          selectedPresetId="personal-ai-starter"
          onSelectPreset={onSelect}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("个人 AI 知识中枢")).toBeTruthy();
      expect(screen.getByText("个人全能工作台")).toBeTruthy();
      expect(screen.getByText("极简空底座")).toBeTruthy();
    });

    fireEvent.click(screen.getByText("极简空底座"));
    expect(onSelect).toHaveBeenCalledWith(MINIMAL_BASE_PRESET_ID);

    rerender(
      <I18nProvider initialLocale="zh-CN">
        <SetupStepPreset
          mode="enterprise"
          presets={FALLBACK_EXTENSION_PRESETS}
          selectedPresetId="enterprise-collab-suite"
          onSelectPreset={onSelect}
        />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("团队协作工作台")).toBeTruthy();
      expect(screen.getByText("企业数据与自动化底座")).toBeTruthy();
      expect(screen.getByText("极简空底座")).toBeTruthy();
    });
  });

  it("runs dry-run preview before applying a preset and actively refreshes ui-manifest on confirm", async () => {
    window.localStorage.setItem("fdbase-locale", "zh-CN");
    const applyManifestSpy = vi.spyOn(shellPluginRegistry, "applyUIManifest");
    const onPresetApplied = vi.fn();
    const seenApplyBodies: Array<{ preset_id: string; dry_run: boolean }> = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (
        url.startsWith("/api/v1/extensions/presets") &&
        (!init?.method || init.method === "GET")
      ) {
        return jsonResponse({
          items: [
            {
              id: "personal-workspace",
              mode: "opc",
              recommended: true,
              name: { "zh-CN": "个人全能工作台", en: "Personal All-in-One Workspace" },
              description: {
                "zh-CN": "集齐资料库、多维表、流程自动化与日程项目。",
                en: "Notes, tables, automations, and projects.",
              },
              builtin_modules: { enable: ["workflows", "projects"], disable: [] },
              plugins: ["ext-conn-notion"],
              templates: [],
            },
          ],
        });
      }
      if (url === "/api/v1/extensions/presets/apply" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { preset_id: string; dry_run: boolean };
        seenApplyBodies.push(body);
        return jsonResponse({
          preset_id: body.preset_id,
          dry_run: body.dry_run,
          applied: !body.dry_run,
          enable_builtin: ["workflows", "projects"],
          disable_builtin: [],
          install_plugins: ["ext-conn-notion"],
          preserves_data: true,
        });
      }
      if (url === "/api/v1/extensions/ui-manifest") {
        return jsonResponse({
          profile: "personal",
          capabilities: { workflows: true },
          extensions: [{ slug: "workflows", enabled: true }],
          slots: [],
        });
      }
      return jsonResponse({}, 404);
    }) as typeof fetch;

    render(
      <I18nProvider initialLocale="zh-CN">
        <PluginPresetsSection refreshTick={0} canManage onPresetApplied={onPresetApplied} />
      </I18nProvider>,
    );

    const previewBtn = await screen.findByRole("button", { name: "预览并应用" });
    fireEvent.click(previewBtn);

    await waitFor(() => {
      expect(screen.getByText("变更预览：个人全能工作台")).toBeTruthy();
      expect(screen.getByText("自动化流程")).toBeTruthy();
      expect(screen.getByText("项目管理")).toBeTruthy();
      expect(screen.getByText("ext-conn-notion")).toBeTruthy();
      expect(screen.getByText(/不会删除你的现有数据/)).toBeTruthy();
    });

    expect(seenApplyBodies).toEqual([{ preset_id: "personal-workspace", dry_run: true }]);
    expect(applyManifestSpy).not.toHaveBeenCalled();

    const confirmBtn = screen.getByRole("button", { name: "确认应用" });
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(seenApplyBodies).toEqual([
        { preset_id: "personal-workspace", dry_run: true },
        { preset_id: "personal-workspace", dry_run: false },
      ]);
      expect(applyManifestSpy).toHaveBeenCalledTimes(1);
      expect(onPresetApplied).toHaveBeenCalledTimes(1);
    });
  });

  it("toggles builtin core modules, enforces core_locked, installs plugins, and shows data-safe uninstall confirmation", async () => {
    window.localStorage.setItem("fdbase-locale", "zh-CN");
    const applyManifestSpy = vi.spyOn(shellPluginRegistry, "applyUIManifest");
    const onWorkspaceChanged = vi.fn();
    const calledEndpoints: string[] = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      calledEndpoints.push(`${method} ${url}`);

      if (url === "/api/v1/extensions/builtin" && method === "GET") {
        return jsonResponse({
          items: [
            { slug: "kb", enabled: true, core_locked: true },
            { slug: "workflows", enabled: false, core_locked: false },
          ],
        });
      }
      if (url === "/api/v1/extensions/builtin/workflows/enable" && method === "POST") {
        return jsonResponse({ module: { slug: "workflows", enabled: true, core_locked: false } });
      }
      if (url === "/api/v1/extensions/catalog" && method === "GET") {
        return jsonResponse({
          items: [
            {
              slug: "ext-conn-notion",
              name: "Notion",
              name_zh: "Notion 连接器",
              description_zh: "同步 Notion 页面。",
              category: "connector",
              species: "plugin",
              tier: "sidecar",
              requires_plugins: ["ext-auth-core"],
              installed: false,
              connected: false,
              enabled: false,
            },
            {
              slug: "ext-conn-confluence",
              name: "Confluence",
              name_zh: "Confluence 连接器",
              description_zh: "同步 Confluence 文档。",
              category: "connector",
              species: "plugin",
              tier: "sidecar",
              installed: true,
              connected: true,
              enabled: true,
            },
          ],
        });
      }
      if (url === "/api/v1/extensions/registry/install" && method === "POST") {
        return jsonResponse({ slug: "ext-conn-notion", installed: true, started: true });
      }
      if (url === "/api/v1/extensions/registry/uninstall" && method === "POST") {
        return jsonResponse({ slug: "ext-conn-confluence", removed: true, data_preserved: true });
      }
      if (url === "/api/v1/extensions/ui-manifest" && method === "GET") {
        return jsonResponse({ profile: "enterprise", extensions: [], slots: [] });
      }
      return jsonResponse({}, 404);
    }) as typeof fetch;

    render(
      <I18nProvider initialLocale="zh-CN">
        <PluginCenterTab
          spaces={[]}
          selectedSpaceSlug="eng"
          onSelectSpace={() => {}}
          refreshTick={0}
          onOpenSkillsMcp={() => {}}
          onOpenSqpkg={() => {}}
          onWorkspaceChanged={onWorkspaceChanged}
        />
      </I18nProvider>,
    );

    // Built-in core modules section renders core_locked + unlocked switch
    await waitFor(() => {
      expect(screen.getByText("内置核心模块")).toBeTruthy();
      expect(screen.getByText("底座必需")).toBeTruthy();
      expect(screen.getByText("依赖：ext-auth-core")).toBeTruthy();
    });

    const kbSwitch = screen.getByRole("switch", { name: "切换 资料库 模块开关" });
    expect(
      (kbSwitch as HTMLButtonElement).disabled || kbSwitch.getAttribute("aria-disabled") === "true",
    ).toBe(true);

    const wfSwitch = screen.getByRole("switch", { name: "切换 自动化流程 模块开关" });
    fireEvent.click(wfSwitch);

    await waitFor(() => {
      expect(calledEndpoints).toContain("POST /api/v1/extensions/builtin/workflows/enable");
      expect(applyManifestSpy).toHaveBeenCalledTimes(1);
    });

    // Install single plugin
    const installBtn = screen.getByRole("button", { name: "安装" });
    fireEvent.click(installBtn);

    await waitFor(() => {
      expect(calledEndpoints).toContain("POST /api/v1/extensions/registry/install");
      expect(applyManifestSpy).toHaveBeenCalledTimes(2);
    });

    // Uninstall single plugin opens confirmation dialog reassuring data preservation
    const uninstallBtn = screen.getByRole("button", { name: "卸载" });
    fireEvent.click(uninstallBtn);

    await waitFor(() => {
      expect(screen.getByText("卸载「Confluence 连接器」？")).toBeTruthy();
      expect(
        screen.getByText("仅移除功能模块，你的历史数据仍安全保留，重装即可恢复。"),
      ).toBeTruthy();
    });

    const confirmUninstallBtn = screen.getByRole("button", { name: "确认卸载" });
    fireEvent.click(confirmUninstallBtn);

    await waitFor(() => {
      expect(calledEndpoints).toContain("POST /api/v1/extensions/registry/uninstall");
      expect(applyManifestSpy).toHaveBeenCalledTimes(3);
      expect(onWorkspaceChanged).toHaveBeenCalled();
    });
  });

  it("gracefully degrades on HTTP 404 for presets without crashing or leaking raw errors", async () => {
    window.localStorage.setItem("fdbase-locale", "zh-CN");
    globalThis.fetch = vi.fn(async () =>
      jsonResponse({ detail: "Not Found" }, 404),
    ) as typeof fetch;

    render(
      <I18nProvider initialLocale="zh-CN">
        <PluginPresetsSection refreshTick={0} canManage />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText("个人 AI 知识中枢")).toBeTruthy();
      expect(screen.getByText("团队协作工作台")).toBeTruthy();
      expect(screen.getByText(/当前服务端暂未开启组合管理接口/)).toBeTruthy();
    });
    expect(screen.queryByText(/Not Found/)).toBeNull();
  });
});
