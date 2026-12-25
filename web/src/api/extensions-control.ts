import {
  ApiError,
  clearEtagCache,
  requestJSON,
  signalInit,
  unwrapItems,
  type ApiRequestOptions,
} from "../lib/http.ts";
import { shellPluginRegistry, type ShellPluginRegistry } from "../shell/plugin-registry.ts";
import type { OrgMode } from "../types.ts";
import { shellApi, type UIManifestResponse } from "./shell.ts";

export interface BuiltinModuleItem {
  slug: string;
  name?: string;
  name_zh?: string;
  description?: string;
  description_zh?: string;
  category?: string;
  enabled: boolean;
  core_locked: boolean;
  source?: string;
  updated_at?: string;
}

export interface BuiltinModulesListResponse {
  items: BuiltinModuleItem[];
  active_preset_id?: string;
  profile?: string;
  degraded?: boolean;
}

export interface BuiltinModuleToggleResult {
  slug: string;
  enabled: boolean;
  module?: BuiltinModuleItem;
}

export interface ExtensionPresetLocalizedText {
  en?: string;
  "zh-CN"?: string;
}

export interface ExtensionPresetBuiltinModules {
  enable: string[];
  disable: string[];
}

export interface ExtensionPreset {
  id: string;
  version?: string;
  mode: OrgMode | string;
  name: ExtensionPresetLocalizedText;
  description?: ExtensionPresetLocalizedText;
  builtin_modules: ExtensionPresetBuiltinModules;
  plugins: string[];
  templates: string[];
  theme?: string;
  installed?: boolean;
  active?: boolean;
  recommended?: boolean;
}

export interface ExtensionPresetsListResponse {
  items: ExtensionPreset[];
  active_preset_id?: string;
  degraded?: boolean;
}

export interface PresetApplyRequest {
  preset_id: string;
  dry_run?: boolean;
}

export interface PresetApplyPlan {
  preset_id: string;
  dry_run: boolean;
  applied: boolean;
  enable_builtin: string[];
  disable_builtin: string[];
  install_plugins: string[];
  install_templates: string[];
  apply_theme?: string;
  skipped_builtin: string[];
  skipped: string[];
  missing: string[];
  warnings: string[];
  preserves_data: boolean;
  degraded?: boolean;
}

export interface RegistryInstallRequest {
  slug: string;
  auto_start?: boolean;
}

export interface RegistryInstallResult {
  slug: string;
  installed: boolean;
  started?: boolean;
  installed_dependencies: string[];
  warnings: string[];
}

export interface RegistryUninstallRequest {
  slug: string;
}

export interface RegistryUninstallResult {
  slug: string;
  removed: boolean;
  data_preserved: boolean;
}

/**
 * Client-side sentinel for the "Minimal Base" choice during initial setup.
 * Keeps only the core workspace without applying extra preset modules or plugins.
 */
export const MINIMAL_BASE_PRESET_ID = "__minimal_base__";

/**
 * Built-in fallback metadata for the 4 official presets (ADR-0014 / fdbase-registry/presets/).
 * Used gracefully when older backends return 404/405 or before initial setup completes.
 */
export const FALLBACK_EXTENSION_PRESETS: ReadonlyArray<ExtensionPreset> = Object.freeze([
  {
    id: "personal-ai-starter",
    version: "1.0.0",
    mode: "opc",
    recommended: true,
    name: {
      "zh-CN": "个人 AI 知识中枢",
      en: "Personal AI Knowledge Hub",
    },
    description: {
      "zh-CN": "专注个人资料库、智能问答与多维表，界面清爽零干扰。",
      en: "Personal knowledge base, AI Q&A, and tables with a clean, quiet workspace.",
    },
    builtin_modules: {
      enable: ["kb", "tables", "ragpgvector"],
      disable: ["meetings", "calendar", "projects"],
    },
    plugins: [],
    templates: [],
  },
  {
    id: "personal-workspace",
    version: "1.0.0",
    mode: "opc",
    name: {
      "zh-CN": "个人全能工作台",
      en: "Personal All-in-One Workspace",
    },
    description: {
      "zh-CN": "集齐资料库、多维表、流程自动化、日程与个人项目管理。",
      en: "Knowledge base, tables, workflow automations, calendar, and personal projects.",
    },
    builtin_modules: {
      enable: ["kb", "tables", "workflows", "calendar", "projects"],
      disable: [],
    },
    plugins: [],
    templates: [],
  },
  {
    id: "enterprise-collab-suite",
    version: "1.0.0",
    mode: "enterprise",
    recommended: true,
    name: {
      "zh-CN": "团队协作工作台",
      en: "Team Collaboration Workspace",
    },
    description: {
      "zh-CN": "知识共享、多维表、会议日程、项目协同与团队审批一站配齐。",
      en: "Shared knowledge, tables, meetings, calendar, projects, and team approvals.",
    },
    builtin_modules: {
      enable: ["kb", "tables", "meetings", "calendar", "projects", "workflows"],
      disable: [],
    },
    plugins: [],
    templates: [],
  },
  {
    id: "enterprise-ontology-fde",
    version: "1.0.0",
    mode: "enterprise",
    name: {
      "zh-CN": "企业数据与自动化底座",
      en: "Enterprise Data & Automation Base",
    },
    description: {
      "zh-CN": "聚焦业务数据建模、自动化工作流与外部系统集成，按需扩展模块。",
      en: "Focused on structured data modeling, workflow automation, and external integrations.",
    },
    builtin_modules: {
      enable: ["kb", "tables", "workflows", "ontology"],
      disable: ["meetings", "calendar", "projects"],
    },
    plugins: [],
    templates: [],
  },
]);

function asStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.trim()) {
      out.push(item.trim());
    }
  }
  return out;
}

function normalizeSkippedItems(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.trim()) {
      out.push(item.trim());
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      const slug = typeof rec.slug === "string" ? rec.slug.trim() : "";
      const reason = typeof rec.reason === "string" ? rec.reason.trim() : "";
      if (slug && reason) {
        out.push(`${slug} (${reason})`);
      } else if (slug) {
        out.push(slug);
      } else if (reason) {
        out.push(reason);
      }
    }
  }
  return out;
}

function normalizeLocalizedText(
  raw: unknown,
  fallbackEn?: string,
  fallbackZh?: string,
): ExtensionPresetLocalizedText {
  if (typeof raw === "string" && raw.trim()) {
    return {
      en: raw.trim(),
      ...(fallbackZh ? { "zh-CN": fallbackZh.trim() } : {}),
    };
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    const en = typeof rec.en === "string" && rec.en.trim() ? rec.en.trim() : fallbackEn;
    const zh =
      typeof rec["zh-CN"] === "string" && rec["zh-CN"].trim()
        ? rec["zh-CN"].trim()
        : typeof rec.zh === "string" && rec.zh.trim()
          ? rec.zh.trim()
          : fallbackZh;
    return {
      ...(en ? { en } : {}),
      ...(zh ? { "zh-CN": zh } : {}),
    };
  }
  return {
    ...(fallbackEn ? { en: fallbackEn } : {}),
    ...(fallbackZh ? { "zh-CN": fallbackZh } : {}),
  };
}

function normalizePreset(raw: Record<string, unknown>): ExtensionPreset | null {
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!id) return null;

  const rawBuiltin = raw.builtin_modules;
  let enable: string[] = [];
  let disable: string[] = [];
  if (Array.isArray(rawBuiltin)) {
    enable = asStringList(rawBuiltin);
  } else if (rawBuiltin && typeof rawBuiltin === "object") {
    const rec = rawBuiltin as Record<string, unknown>;
    enable = asStringList(rec.enable);
    disable = asStringList(rec.disable);
  }

  const nameEn = typeof raw.name_en === "string" ? raw.name_en : undefined;
  const nameZh = typeof raw.name_zh === "string" ? raw.name_zh : undefined;
  const descEn = typeof raw.description_en === "string" ? raw.description_en : undefined;
  const descZh = typeof raw.description_zh === "string" ? raw.description_zh : undefined;

  return {
    id,
    ...(typeof raw.version === "string" && raw.version.trim()
      ? { version: raw.version.trim() }
      : {}),
    mode: typeof raw.mode === "string" && raw.mode.trim() ? raw.mode.trim() : "opc",
    name: normalizeLocalizedText(raw.name, nameEn ?? id, nameZh),
    description: normalizeLocalizedText(raw.description, descEn, descZh),
    builtin_modules: { enable, disable },
    plugins: asStringList(raw.plugins),
    templates: asStringList(raw.templates),
    ...(typeof raw.theme === "string" && raw.theme.trim() ? { theme: raw.theme.trim() } : {}),
    ...(typeof raw.installed === "boolean" ? { installed: raw.installed } : {}),
    ...(typeof raw.active === "boolean" ? { active: raw.active } : {}),
    ...(typeof raw.recommended === "boolean" ? { recommended: raw.recommended } : {}),
  };
}

function normalizeBuiltinModule(raw: Record<string, unknown>): BuiltinModuleItem | null {
  const slug = typeof raw.slug === "string" ? raw.slug.trim() : "";
  if (!slug) return null;
  return {
    slug,
    ...(typeof raw.name === "string" && raw.name.trim() ? { name: raw.name.trim() } : {}),
    ...(typeof raw.name_zh === "string" && raw.name_zh.trim()
      ? { name_zh: raw.name_zh.trim() }
      : {}),
    ...(typeof raw.description === "string" && raw.description.trim()
      ? { description: raw.description.trim() }
      : {}),
    ...(typeof raw.description_zh === "string" && raw.description_zh.trim()
      ? { description_zh: raw.description_zh.trim() }
      : {}),
    ...(typeof raw.category === "string" && raw.category.trim()
      ? { category: raw.category.trim() }
      : {}),
    enabled: Boolean(raw.enabled),
    core_locked: Boolean(raw.core_locked),
    ...(typeof raw.source === "string" && raw.source.trim() ? { source: raw.source.trim() } : {}),
    ...(typeof raw.updated_at === "string" && raw.updated_at.trim()
      ? { updated_at: raw.updated_at.trim() }
      : {}),
  };
}

export function normalizePresetApplyPlan(
  raw: Record<string, unknown> | null | undefined,
  presetId: string,
  dryRun: boolean,
): PresetApplyPlan {
  const root = raw ?? {};
  const planObj =
    root.plan && typeof root.plan === "object" && !Array.isArray(root.plan)
      ? (root.plan as Record<string, unknown>)
      : root;

  const enableBuiltin = asStringList(
    planObj.enable_builtin_modules ??
      planObj.enable_builtin ??
      planObj.builtin_enable ??
      planObj.builtin_modules_to_enable ??
      planObj.enabled_builtin ??
      planObj.modules_to_enable ??
      (planObj.builtin_modules as Record<string, unknown> | undefined)?.enable,
  );
  const disableBuiltin = asStringList(
    planObj.disable_builtin_modules ??
      planObj.disable_builtin ??
      planObj.builtin_disable ??
      planObj.builtin_modules_to_disable ??
      planObj.disabled_builtin ??
      planObj.modules_to_disable ??
      (planObj.builtin_modules as Record<string, unknown> | undefined)?.disable,
  );
  const installPlugins = asStringList(
    planObj.install_plugins ??
      planObj.plugins_to_install ??
      planObj.installed_plugins ??
      planObj.plugins,
  );
  const installTemplates = asStringList(
    planObj.install_templates ??
      planObj.templates_to_install ??
      planObj.installed_templates ??
      planObj.templates,
  );
  const themeRaw = planObj.apply_theme ?? planObj.theme;
  const applyTheme = typeof themeRaw === "string" && themeRaw.trim() ? themeRaw.trim() : undefined;

  return {
    preset_id:
      typeof root.preset_id === "string" && root.preset_id.trim()
        ? root.preset_id.trim()
        : presetId,
    dry_run: typeof root.dry_run === "boolean" ? root.dry_run : dryRun,
    applied: typeof root.applied === "boolean" ? root.applied : !dryRun,
    enable_builtin: enableBuiltin,
    disable_builtin: disableBuiltin,
    install_plugins: installPlugins,
    install_templates: installTemplates,
    ...(applyTheme ? { apply_theme: applyTheme } : {}),
    skipped_builtin: asStringList(root.skipped_builtin ?? planObj.skipped_builtin),
    skipped: normalizeSkippedItems(
      root.skipped_items ?? planObj.skipped_items ?? root.skipped ?? planObj.skipped,
    ),
    missing: asStringList(root.missing ?? planObj.missing),
    warnings: asStringList(root.warnings ?? planObj.warnings),
    preserves_data: typeof root.preserves_data === "boolean" ? root.preserves_data : true,
  };
}

export function localizePresetText(
  text: ExtensionPresetLocalizedText | undefined,
  locale: string,
  fallback: string,
): string {
  if (!text) return fallback;
  const preferZh = locale === "zh-CN" || locale === "zh";
  const primary = preferZh ? text["zh-CN"] : text.en;
  const secondary = preferZh ? text.en : text["zh-CN"];
  if (primary && primary.trim()) return primary.trim();
  if (secondary && secondary.trim()) return secondary.trim();
  return fallback;
}

export function filterFallbackPresets(mode?: OrgMode | "all"): ExtensionPreset[] {
  if (!mode || mode === "all") return [...FALLBACK_EXTENSION_PRESETS];
  return FALLBACK_EXTENSION_PRESETS.filter((p) => p.mode === mode);
}

export function resolveRecommendedPresetId(
  presets: ReadonlyArray<ExtensionPreset>,
  mode: OrgMode,
): string {
  const modeMatches = presets.filter((p) => p.mode === mode);
  const recommended = modeMatches.find((p) => p.recommended);
  if (recommended) return recommended.id;
  if (modeMatches[0]) return modeMatches[0].id;
  return mode === "enterprise" ? "enterprise-collab-suite" : "personal-ai-starter";
}

function isUnavailableEndpointError(err: unknown, allowAuthError = false): boolean {
  if (!(err instanceof ApiError)) return false;
  if (err.status === 404 || err.status === 405) return true;
  if (allowAuthError && (err.status === 401 || err.status === 403)) return true;
  return false;
}

/**
 * Actively bypasses ETag cache to fetch the latest server UI manifest and immediately sync
 * the shell plugin registry (sidebar navigation + dynamic extension slots) without waiting for SSE.
 */
export async function refreshShellUIManifest(
  registry: Pick<ShellPluginRegistry, "applyUIManifest"> = shellPluginRegistry,
): Promise<UIManifestResponse | null> {
  clearEtagCache("/api/v1/extensions/ui-manifest");
  try {
    const manifest = await shellApi.getUIManifest({ etag: false });
    if (manifest) {
      registry.applyUIManifest(manifest);
    }
    return manifest;
  } catch {
    return null;
  }
}

export const extensionsControlApi = {
  async listBuiltinModules(options?: ApiRequestOptions): Promise<BuiltinModulesListResponse> {
    try {
      const raw = await requestJSON<
        | {
            items?: Array<Record<string, unknown>>;
            modules?: Array<Record<string, unknown>>;
            active_preset_id?: string;
            profile?: string;
          }
        | Array<Record<string, unknown>>
      >("/api/v1/extensions/builtin", signalInit(options), {
        signal: options?.signal,
        broadcastUnauthorized: false,
      });
      const rawList = Array.isArray(raw)
        ? raw
        : unwrapItems({
            items: Array.isArray(raw?.items)
              ? raw.items
              : Array.isArray(raw?.modules)
                ? raw.modules
                : [],
          });
      const items = rawList
        .map((entry) => normalizeBuiltinModule(entry))
        .filter((item): item is BuiltinModuleItem => item !== null);
      return {
        items,
        ...(!Array.isArray(raw) && typeof raw?.active_preset_id === "string"
          ? { active_preset_id: raw.active_preset_id }
          : {}),
        ...(!Array.isArray(raw) && typeof raw?.profile === "string"
          ? { profile: raw.profile }
          : {}),
      };
    } catch (err) {
      if (isUnavailableEndpointError(err)) {
        return { items: [], degraded: true };
      }
      throw err;
    }
  },

  async setBuiltinModuleEnabled(
    slug: string,
    enabled: boolean,
    options?: ApiRequestOptions & {
      registry?: Pick<ShellPluginRegistry, "applyUIManifest">;
    },
  ): Promise<BuiltinModuleToggleResult> {
    const action = enabled ? "enable" : "disable";
    const raw = await requestJSON<Record<string, unknown>>(
      `/api/v1/extensions/builtin/${encodeURIComponent(slug)}/${action}`,
      {
        ...signalInit(options),
        method: "POST",
      },
      { signal: options?.signal },
    );
    const modRaw =
      raw?.module && typeof raw.module === "object" && !Array.isArray(raw.module)
        ? (raw.module as Record<string, unknown>)
        : raw;
    const mod = normalizeBuiltinModule({ slug, enabled, ...modRaw });
    await refreshShellUIManifest(options?.registry);
    return {
      slug: mod?.slug ?? slug,
      enabled: mod?.enabled ?? enabled,
      ...(mod ? { module: mod } : {}),
    };
  },

  enableBuiltinModule(
    slug: string,
    options?: ApiRequestOptions & {
      registry?: Pick<ShellPluginRegistry, "applyUIManifest">;
    },
  ): Promise<BuiltinModuleToggleResult> {
    return this.setBuiltinModuleEnabled(slug, true, options);
  },

  disableBuiltinModule(
    slug: string,
    options?: ApiRequestOptions & {
      registry?: Pick<ShellPluginRegistry, "applyUIManifest">;
    },
  ): Promise<BuiltinModuleToggleResult> {
    return this.setBuiltinModuleEnabled(slug, false, options);
  },

  async listExtensionPresets(
    mode?: OrgMode | "all",
    options?: ApiRequestOptions & { allowAuthFallback?: boolean },
  ): Promise<ExtensionPresetsListResponse> {
    const qs = mode && mode !== "all" ? `?mode=${encodeURIComponent(mode)}` : "";
    try {
      const raw = await requestJSON<
        | {
            items?: Array<Record<string, unknown>>;
            presets?: Array<Record<string, unknown>>;
            active_preset_id?: string;
          }
        | Array<Record<string, unknown>>
      >(`/api/v1/extensions/presets${qs}`, signalInit(options), {
        signal: options?.signal,
        broadcastUnauthorized: !options?.allowAuthFallback,
      });
      const rawList = Array.isArray(raw)
        ? raw
        : Array.isArray(raw?.items)
          ? raw.items
          : Array.isArray(raw?.presets)
            ? raw.presets
            : [];
      const items = rawList
        .map((entry) => normalizePreset(entry))
        .filter((item): item is ExtensionPreset => item !== null);
      if (items.length === 0) {
        return {
          items: filterFallbackPresets(mode),
          ...(!Array.isArray(raw) && typeof raw?.active_preset_id === "string"
            ? { active_preset_id: raw.active_preset_id }
            : {}),
          degraded: true,
        };
      }
      return {
        items,
        ...(!Array.isArray(raw) && typeof raw?.active_preset_id === "string"
          ? { active_preset_id: raw.active_preset_id }
          : {}),
      };
    } catch (err) {
      if (isUnavailableEndpointError(err, Boolean(options?.allowAuthFallback))) {
        return {
          items: filterFallbackPresets(mode),
          degraded: true,
        };
      }
      throw err;
    }
  },

  async applyExtensionPreset(
    input: PresetApplyRequest,
    options?: ApiRequestOptions & {
      fallbackPreset?: ExtensionPreset;
      registry?: Pick<ShellPluginRegistry, "applyUIManifest">;
    },
  ): Promise<PresetApplyPlan> {
    const dryRun = Boolean(input.dry_run);
    try {
      const raw = await requestJSON<Record<string, unknown>>(
        "/api/v1/extensions/presets/apply",
        {
          ...signalInit(options),
          method: "POST",
          body: JSON.stringify({
            preset_id: input.preset_id,
            dry_run: dryRun,
          }),
        },
        { signal: options?.signal },
      );
      const plan = normalizePresetApplyPlan(raw, input.preset_id, dryRun);
      if (!dryRun) {
        await refreshShellUIManifest(options?.registry);
      }
      return plan;
    } catch (err) {
      if (dryRun && isUnavailableEndpointError(err)) {
        const fallback =
          options?.fallbackPreset ??
          FALLBACK_EXTENSION_PRESETS.find((p) => p.id === input.preset_id);
        return {
          preset_id: input.preset_id,
          dry_run: true,
          applied: false,
          enable_builtin: fallback?.builtin_modules.enable ?? [],
          disable_builtin: fallback?.builtin_modules.disable ?? [],
          install_plugins: fallback?.plugins ?? [],
          install_templates: fallback?.templates ?? [],
          ...(fallback?.theme ? { apply_theme: fallback.theme } : {}),
          skipped_builtin: [],
          skipped: [],
          missing: [],
          warnings: [],
          preserves_data: true,
          degraded: true,
        };
      }
      throw err;
    }
  },

  async installRegistryPlugin(
    input: RegistryInstallRequest,
    options?: ApiRequestOptions & {
      registry?: Pick<ShellPluginRegistry, "applyUIManifest">;
    },
  ): Promise<RegistryInstallResult> {
    const raw = await requestJSON<Record<string, unknown>>(
      "/api/v1/extensions/registry/install",
      {
        ...signalInit(options),
        method: "POST",
        body: JSON.stringify({
          slug: input.slug,
          auto_start: input.auto_start ?? true,
        }),
      },
      { signal: options?.signal },
    );
    await refreshShellUIManifest(options?.registry);
    const resolvedSlug =
      typeof raw?.slug === "string" && raw.slug.trim() ? raw.slug.trim() : input.slug;
    const explicitDeps = asStringList(raw?.installed_dependencies ?? raw?.dependencies);
    const orderDeps =
      explicitDeps.length > 0
        ? explicitDeps
        : asStringList(raw?.install_order).filter((s) => s !== resolvedSlug);
    return {
      slug: resolvedSlug,
      installed: typeof raw?.installed === "boolean" ? raw.installed : true,
      ...(typeof raw?.started === "boolean" ? { started: raw.started } : {}),
      installed_dependencies: orderDeps,
      warnings: asStringList(raw?.warnings),
    };
  },

  async uninstallRegistryPlugin(
    input: RegistryUninstallRequest,
    options?: ApiRequestOptions & {
      registry?: Pick<ShellPluginRegistry, "applyUIManifest">;
    },
  ): Promise<RegistryUninstallResult> {
    const raw = await requestJSON<Record<string, unknown>>(
      "/api/v1/extensions/registry/uninstall",
      {
        ...signalInit(options),
        method: "POST",
        body: JSON.stringify({ slug: input.slug }),
      },
      { signal: options?.signal },
    );
    await refreshShellUIManifest(options?.registry);
    const dataPreserved =
      typeof raw?.data_preserved === "boolean"
        ? raw.data_preserved
        : typeof raw?.schema_preserved === "boolean"
          ? raw.schema_preserved
          : true;
    return {
      slug: typeof raw?.slug === "string" && raw.slug.trim() ? raw.slug.trim() : input.slug,
      removed:
        typeof raw?.removed === "boolean"
          ? raw.removed
          : typeof raw?.uninstalled === "boolean"
            ? raw.uninstalled
            : true,
      data_preserved: dataPreserved,
    };
  },
};
