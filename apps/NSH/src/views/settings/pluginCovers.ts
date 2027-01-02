/**
 * pluginCovers — Static asset imports and canonical resolver for all 16 official
 * FDBase Plugin Marketplace editorial covers (East Asian ink-and-wash watercolor on
 * Xuan paper, 1200×675 optimized JPEGs).
 *
 * Covers are mapped across all 3 official plugin families:
 * - Official Language Packs (5): zh-cn, en, zh-tw, ja, ko
 * - Official Core Plugins (8): chat, workspace, tables, calendar, meetings, workflows, bots, harness
 * - Official Theme Packs (3): tone-paper-light, tone-obsidian-dark, tone-slate-pro
 */
import type { ImageAsset } from "nsh";
import coverCoreBots from "../../../assets/illustrations/cover-core-bots.jpg";
import coverCoreCalendar from "../../../assets/illustrations/cover-core-calendar.jpg";
import coverCoreChat from "../../../assets/illustrations/cover-core-chat.jpg";
import coverCoreHarness from "../../../assets/illustrations/cover-core-harness.jpg";
import coverCoreMeetings from "../../../assets/illustrations/cover-core-meetings.jpg";
import coverCoreTables from "../../../assets/illustrations/cover-core-tables.jpg";
import coverCoreWorkflows from "../../../assets/illustrations/cover-core-workflows.jpg";
import coverCoreWorkspace from "../../../assets/illustrations/cover-core-workspace.jpg";
import coverThemeObsidianDark from "../../../assets/illustrations/cover-theme-obsidian-dark.jpg";
import coverThemePaperLight from "../../../assets/illustrations/cover-theme-paper-light.jpg";
import coverThemeSlatePro from "../../../assets/illustrations/cover-theme-slate-pro.jpg";
import localePostcardEn from "../../../assets/illustrations/locale-postcard-en.jpg";
import localePostcardJa from "../../../assets/illustrations/locale-postcard-ja.jpg";
import localePostcardKo from "../../../assets/illustrations/locale-postcard-ko.jpg";
import localePostcardZhCn from "../../../assets/illustrations/locale-postcard-zh-cn.jpg";
import localePostcardZhTw from "../../../assets/illustrations/locale-postcard-zh-tw.jpg";

export type PluginCoverTone = "warm" | "dark" | "cool";

export type OfficialPluginCoverKey =
  | "zh-cn"
  | "en"
  | "zh-tw"
  | "ja"
  | "ko"
  | "core.chat"
  | "core.workspace"
  | "core.tables"
  | "core.calendar"
  | "core.meetings"
  | "core.workflows"
  | "core.bots"
  | "core.harness"
  | "tone-paper-light"
  | "tone-obsidian-dark"
  | "tone-slate-pro";

export interface PluginCoverMeta {
  readonly key: OfficialPluginCoverKey;
  readonly image: ImageAsset;
  readonly captionZh: string;
  readonly captionEn: string;
  readonly tone: PluginCoverTone;
}

export const OFFICIAL_PLUGIN_COVERS: Readonly<Record<OfficialPluginCoverKey, PluginCoverMeta>> = {
  "zh-cn": {
    key: "zh-cn",
    image: localePostcardZhCn,
    captionZh: "祈年飞檐 · 丹檐松影",
    captionEn: "Hall of Prayer · Timber Eaves",
    tone: "warm",
  },
  en: {
    key: "en",
    image: localePostcardEn,
    captionZh: "古典书阁 · 拱廊晨光",
    captionEn: "Classical Library · Colonnade",
    tone: "warm",
  },
  "zh-tw": {
    key: "zh-tw",
    image: localePostcardZhTw,
    captionZh: "江南园林 · 月洞翠竹",
    captionEn: "Jiangnan Garden · Moon Gate",
    tone: "warm",
  },
  ja: {
    key: "ja",
    image: localePostcardJa,
    captionZh: "富士雪顶 · 静湖淡樱",
    captionEn: "Mount Fuji · Still Lake & Blossoms",
    tone: "warm",
  },
  ko: {
    key: "ko",
    image: localePostcardKo,
    captionZh: "青瓷松月 · 远山云岚",
    captionEn: "Celadon Vase · Pine & Moon",
    tone: "warm",
  },
  "core.chat": {
    key: "core.chat",
    image: coverCoreChat,
    captionZh: "竹窗夜话 · 清茶素笺",
    captionEn: "Bamboo Window · Evening Tea",
    tone: "warm",
  },
  "core.workspace": {
    key: "core.workspace",
    image: coverCoreWorkspace,
    captionZh: "藏书画卷 · 案头书阁",
    captionEn: "Scholar's Archive · Morning Light",
    tone: "warm",
  },
  "core.tables": {
    key: "core.tables",
    image: coverCoreTables,
    captionZh: "算筹格律 · 墨尺规矩",
    captionEn: "Bamboo Slips · Cabinet of Order",
    tone: "warm",
  },
  "core.calendar": {
    key: "core.calendar",
    image: coverCoreCalendar,
    captionZh: "日晷节气 · 四时流转",
    captionEn: "Garden Sundial · Passing Seasons",
    tone: "warm",
  },
  "core.meetings": {
    key: "core.meetings",
    image: coverCoreMeetings,
    captionZh: "圆亭雅集 · 屏风清议",
    captionEn: "Lakeside Pavilion · Quiet Council",
    tone: "warm",
  },
  "core.workflows": {
    key: "core.workflows",
    image: coverCoreWorkflows,
    captionZh: "曲水流觞 · 叠石引泉",
    captionEn: "Winding Stream · Garden Flow",
    tone: "warm",
  },
  "core.bots": {
    key: "core.bots",
    image: coverCoreBots,
    captionZh: "匠人雅室 · 印章文房",
    captionEn: "Artisan's Studio · Carved Seals",
    tone: "warm",
  },
  "core.harness": {
    key: "core.harness",
    image: coverCoreHarness,
    captionZh: "星象浑仪 · 铜枢机巧",
    captionEn: "Armillary Sphere · Local Compute",
    tone: "warm",
  },
  "tone-paper-light": {
    key: "tone-paper-light",
    image: coverThemePaperLight,
    captionZh: "宣纸晨光 · 素雪微尘",
    captionEn: "Handmade Paper · Morning Light",
    tone: "warm",
  },
  "tone-obsidian-dark": {
    key: "tone-obsidian-dark",
    image: coverThemeObsidianDark,
    captionZh: "徽墨夜色 · 静水星灯",
    captionEn: "Huizhou Ink Night · Warm Lantern",
    tone: "dark",
  },
  "tone-slate-pro": {
    key: "tone-slate-pro",
    image: coverThemeSlatePro,
    captionZh: "青石松岚 · 远岫烟青",
    captionEn: "Blue-Slate Pavilion · Mountain Mist",
    tone: "cool",
  },
};

const CORE_MODULE_COVER_MAP: Readonly<Record<string, OfficialPluginCoverKey>> = {
  chat: "core.chat",
  agent: "core.chat",
  workspace: "core.workspace",
  tables: "core.tables",
  calendar: "core.calendar",
  meetings: "core.meetings",
  workflows: "core.workflows",
  "agent.workflows": "core.workflows",
  bots: "core.bots",
  "agent.bots": "core.bots",
  harness: "core.harness",
  "agent.harness": "core.harness",
};

const LOCALE_COVER_KEYS: Readonly<Record<string, OfficialPluginCoverKey>> = {
  "zh-cn": "zh-cn",
  en: "en",
  "zh-tw": "zh-tw",
  ja: "ja",
  ko: "ko",
};

function normalizeCoverKey(raw: string | null | undefined): OfficialPluginCoverKey | null {
  if (!raw) return null;
  let norm = raw.trim().toLowerCase();
  if (!norm) return null;

  if (Object.prototype.hasOwnProperty.call(OFFICIAL_PLUGIN_COVERS, norm)) {
    return norm as OfficialPluginCoverKey;
  }

  if (norm.startsWith("fdbase.locale.")) {
    norm = norm.slice("fdbase.locale.".length);
    if (LOCALE_COVER_KEYS[norm]) return LOCALE_COVER_KEYS[norm];
  } else if (norm.startsWith("locale-")) {
    norm = norm.slice("locale-".length);
    if (LOCALE_COVER_KEYS[norm]) return LOCALE_COVER_KEYS[norm];
  } else if (norm.startsWith("fdbase.theme.")) {
    norm = norm.slice("fdbase.theme.".length);
    if (Object.prototype.hasOwnProperty.call(OFFICIAL_PLUGIN_COVERS, norm)) {
      return norm as OfficialPluginCoverKey;
    }
  }

  if (norm.startsWith("core.") || norm.startsWith("core-") || norm.startsWith("core_")) {
    const mod = norm.slice(5);
    if (CORE_MODULE_COVER_MAP[mod]) return CORE_MODULE_COVER_MAP[mod];
  }

  if (CORE_MODULE_COVER_MAP[norm]) {
    return CORE_MODULE_COVER_MAP[norm];
  }

  return null;
}

export interface PluginCoverLookup {
  id?: string | null;
  slug?: string | null;
  moduleId?: string | null;
  localeId?: string | null;
  localePack?: { locale?: string | null } | null;
}

/** Resolves any official plugin identifier to its editorial watercolor cover metadata, or null for third-party plugins. */
export function resolvePluginCover(
  input: string | PluginCoverLookup | null | undefined,
): PluginCoverMeta | null {
  if (!input) return null;
  if (typeof input === "string") {
    const key = normalizeCoverKey(input);
    return key ? OFFICIAL_PLUGIN_COVERS[key] : null;
  }

  const key =
    normalizeCoverKey(input.localeId) ??
    normalizeCoverKey(input.localePack?.locale) ??
    normalizeCoverKey(input.id) ??
    normalizeCoverKey(input.slug) ??
    normalizeCoverKey(input.moduleId);

  return key ? OFFICIAL_PLUGIN_COVERS[key] : null;
}

export function pickPluginCoverCaption(cover: PluginCoverMeta, locale: string): string {
  const norm = locale.trim().toLowerCase();
  return norm.startsWith("zh") ? cover.captionZh : cover.captionEn;
}
