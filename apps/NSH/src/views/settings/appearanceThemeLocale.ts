/**
 * Localized copy for the two-layer Appearance Theme Pack & Accent Color UI across all 5
 * FDBase G0 desktop locales (`zh-CN`, `en`, `zh-TW`, `ja`, `ko`).
 */
import type { LocaleId } from "../../lib/i18n";
import type { StoreThemeSlug } from "../../lib/store";
import type { AccentColor } from "../../lib/types";

export interface AppearanceThemeCopy {
  readonly accentLabel: string;
  readonly accentA11y: string;
  readonly accentHint: string;
  readonly accents: Readonly<Record<AccentColor, string>>;
  readonly accentPreviewPrimary: string;
  readonly accentPreviewBadge: string;
  readonly accentPreviewSemantic: string;
  readonly themePackLabel: string;
  readonly themePackHint: string;
  readonly themePackManage: string;
  readonly themePacks: Readonly<Record<StoreThemeSlug, string>>;
}

const COPY_BY_LOCALE: Readonly<Record<LocaleId, AppearanceThemeCopy>> = {
  "zh-CN": {
    accentLabel: "强调色",
    accentA11y: "选择界面强调色",
    accentHint: "仅用于主按钮、开关、焦点环与交互高亮，绝不改变语义状态色",
    accents: {
      default: "跟随主题",
      monochrome: "纯墨",
      cobalt: "钴蓝",
      indigo: "靛紫",
      emerald: "翠绿",
      terracotta: "陶红",
      rose: "玫瑰",
    },
    accentPreviewPrimary: "主操作",
    accentPreviewBadge: "交互高亮",
    accentPreviewSemantic: "语义色保持不变",
    themePackLabel: "当前主题包",
    themePackHint: "主题包作为声明式插件控制画布、表面与墨阶，可前往插件市场切换",
    themePackManage: "在插件中切换",
    themePacks: {
      "tone-paper-light": "Tone 纸白浅色",
      "tone-obsidian-dark": "Tone 黑曜深色",
      "tone-slate-pro": "Tone 专业石板",
    },
  },
  en: {
    accentLabel: "Accent Color",
    accentA11y: "Choose interface accent color",
    accentHint:
      "Applies to primary buttons, switches, focus rings & highlights; semantic status colors stay unchanged",
    accents: {
      default: "Follow theme",
      monochrome: "Monochrome",
      cobalt: "Cobalt",
      indigo: "Indigo",
      emerald: "Emerald",
      terracotta: "Terracotta",
      rose: "Rose",
    },
    accentPreviewPrimary: "Primary",
    accentPreviewBadge: "Highlight",
    accentPreviewSemantic: "Semantic colors locked",
    themePackLabel: "Active Theme Pack",
    themePackHint: "Theme packs are declarative plugins controlling canvas, surface & ink tokens",
    themePackManage: "Browse Themes",
    themePacks: {
      "tone-paper-light": "Tone Paper Light",
      "tone-obsidian-dark": "Tone Obsidian Dark",
      "tone-slate-pro": "Tone Slate Pro",
    },
  },
  "zh-TW": {
    accentLabel: "強調色",
    accentA11y: "選擇介面強調色",
    accentHint: "僅用於主按鈕、開關、焦點環與互動高亮，絕不改變語意狀態色",
    accents: {
      default: "跟隨主題",
      monochrome: "純墨",
      cobalt: "鈷藍",
      indigo: "靛紫",
      emerald: "翠綠",
      terracotta: "陶紅",
      rose: "玫瑰",
    },
    accentPreviewPrimary: "主操作",
    accentPreviewBadge: "互動高亮",
    accentPreviewSemantic: "語意色保持不變",
    themePackLabel: "目前主題包",
    themePackHint: "主題包作為宣告式外掛控制畫布、表面與墨階，可前往外掛市集切換",
    themePackManage: "在外掛中切換",
    themePacks: {
      "tone-paper-light": "Tone 紙白淺色",
      "tone-obsidian-dark": "Tone 黑曜深色",
      "tone-slate-pro": "Tone 專業石板",
    },
  },
  ja: {
    accentLabel: "アクセントカラー",
    accentA11y: "UIアクセントカラーを選択",
    accentHint:
      "主ボタン・スイッチ・フォーカスリング・強調表示のみに適用され、意味ステータス色は変更されません",
    accents: {
      default: "テーマに従う",
      monochrome: "モノクロ",
      cobalt: "コバルト",
      indigo: "インディゴ",
      emerald: "エメラルド",
      terracotta: "テラコッタ",
      rose: "ローズ",
    },
    accentPreviewPrimary: "主要操作",
    accentPreviewBadge: "強調表示",
    accentPreviewSemantic: "ステータス色は固定",
    themePackLabel: "現在のテーマパック",
    themePackHint: "テーマパックはキャンバスやサーフェス色を定義する宣言型プラグインです",
    themePackManage: "プラグインで切替",
    themePacks: {
      "tone-paper-light": "Tone Paper Light",
      "tone-obsidian-dark": "Tone Obsidian Dark",
      "tone-slate-pro": "Tone Slate Pro",
    },
  },
  ko: {
    accentLabel: "강조 색상",
    accentA11y: "인터페이스 강조 색상 선택",
    accentHint:
      "기본 버튼, 스위치, 포커스 링 및 강조 표시만 변경하며 상태 의미 색상은 유지됩니다",
    accents: {
      default: "테마 따르기",
      monochrome: "모노크롬",
      cobalt: "코발트",
      indigo: "인디고",
      emerald: "에메랄드",
      terracotta: "테라코타",
      rose: "로즈",
    },
    accentPreviewPrimary: "기본 작업",
    accentPreviewBadge: "강조 표시",
    accentPreviewSemantic: "상태 색상 고정",
    themePackLabel: "현재 테마 팩",
    themePackHint: "테마 팩은 캔버스와 표면 토큰을 제어하는 선언형 플러그인입니다",
    themePackManage: "플러그인에서 전환",
    themePacks: {
      "tone-paper-light": "Tone Paper Light",
      "tone-obsidian-dark": "Tone Obsidian Dark",
      "tone-slate-pro": "Tone Slate Pro",
    },
  },
};

export function appearanceThemeCopy(locale: LocaleId): AppearanceThemeCopy {
  return COPY_BY_LOCALE[locale] ?? COPY_BY_LOCALE.en;
}
