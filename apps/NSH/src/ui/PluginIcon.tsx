/**
 * PluginIcon — Unified App Store icon renderer for all FDBase plugins (Core modules,
 * Extensions, Theme packs, Language packs, and Engine adapters).
 *
 * Every plugin shares the exact same 48×48 Apple Classic bold flat-gradient dual-layer glass
 * vector App icon language (`rx=11.2`, pure optical gradients, subtle top sheen, 1.2px specular rim):
 * 1. Exact 48×48 vector SVG asset for Core modules & Theme packs (solid-white + frosted-glass layers).
 * 2. Apple Translate-style luminous glass-gradient locale SVG base + crisp centered pure-white
 *    native script glyph (`简` / `En` / `繁` / `あ` / `한`) for all official & community Language packs.
 * 3. Category-aware `<ToneIcon />` fallback inside a matching rounded App icon container.
 */
import { Image, type ImageAsset, type JSX, Text, View, type ViewStyle } from "nsh";
import coreBotsSvg from "../../assets/icons/extensions/core-bots.svg";
import coreCalendarSvg from "../../assets/icons/extensions/core-calendar.svg";
import coreChatSvg from "../../assets/icons/extensions/core-chat.svg";
import coreHarnessSvg from "../../assets/icons/extensions/core-harness.svg";
import coreMeetingsSvg from "../../assets/icons/extensions/core-meetings.svg";
import coreTablesSvg from "../../assets/icons/extensions/core-tables.svg";
import coreWorkflowsSvg from "../../assets/icons/extensions/core-workflows.svg";
import coreWorkspaceSvg from "../../assets/icons/extensions/core-workspace.svg";
import crmPipelineSvg from "../../assets/icons/extensions/crm-pipeline.svg";
import financeApprovalSvg from "../../assets/icons/extensions/finance-approval.svg";
import kbWikiOpsSvg from "../../assets/icons/extensions/kb-wiki-ops.svg";
import localeCommunitySvg from "../../assets/icons/extensions/locale-community.svg";
import localeEnSvg from "../../assets/icons/extensions/locale-en.svg";
import localeJaSvg from "../../assets/icons/extensions/locale-ja.svg";
import localeKoSvg from "../../assets/icons/extensions/locale-ko.svg";
import localeZhCnSvg from "../../assets/icons/extensions/locale-zh-cn.svg";
import localeZhTwSvg from "../../assets/icons/extensions/locale-zh-tw.svg";
import projectSprintSvg from "../../assets/icons/extensions/project-sprint.svg";
import toneObsidianDarkSvg from "../../assets/icons/extensions/tone-obsidian-dark.svg";
import tonePaperLightSvg from "../../assets/icons/extensions/tone-paper-light.svg";
import toneSlateProSvg from "../../assets/icons/extensions/tone-slate-pro.svg";
import { EngineIcon, resolveEngineIconKey } from "./EngineIcon";
import { G2 } from "./motion";
import { ToneIcon, type ToneIconName } from "./ToneIcon";

export type PluginIconSize = "sm" | "md" | "lg";

export type PluginIconKey =
  | "crm-pipeline"
  | "project-sprint"
  | "kb-wiki-ops"
  | "finance-approval"
  | "tone-paper-light"
  | "tone-obsidian-dark"
  | "tone-slate-pro"
  | "core-chat"
  | "core-workspace"
  | "core-tables"
  | "core-calendar"
  | "core-meetings"
  | "core-workflows"
  | "core-bots"
  | "core-harness";

export const PLUGIN_ICON_ASSETS: Record<PluginIconKey, ImageAsset> = {
  "crm-pipeline": crmPipelineSvg,
  "project-sprint": projectSprintSvg,
  "kb-wiki-ops": kbWikiOpsSvg,
  "finance-approval": financeApprovalSvg,
  "tone-paper-light": tonePaperLightSvg,
  "tone-obsidian-dark": toneObsidianDarkSvg,
  "tone-slate-pro": toneSlateProSvg,
  "core-chat": coreChatSvg,
  "core-workspace": coreWorkspaceSvg,
  "core-tables": coreTablesSvg,
  "core-calendar": coreCalendarSvg,
  "core-meetings": coreMeetingsSvg,
  "core-workflows": coreWorkflowsSvg,
  "core-bots": coreBotsSvg,
  "core-harness": coreHarnessSvg,
};

const LOCALE_BADGE_ASSETS: Record<string, ImageAsset> = {
  "zh-cn": localeZhCnSvg,
  en: localeEnSvg,
  "zh-tw": localeZhTwSvg,
  ja: localeJaSvg,
  ko: localeKoSvg,
};

const CORE_MODULE_ICON_MAP: Record<string, PluginIconKey> = {
  chat: "core-chat",
  agent: "core-chat",
  workspace: "core-workspace",
  tables: "core-tables",
  calendar: "core-calendar",
  meetings: "core-meetings",
  workflows: "core-workflows",
  "agent.workflows": "core-workflows",
  bots: "core-bots",
  "agent.bots": "core-bots",
  harness: "core-harness",
  "agent.harness": "core-harness",
};

const SIZE_SPECS: Record<
  PluginIconSize,
  { box: number; radiusClass: string; innerIcon: number; glyphClass: string }
> = {
  sm: { box: 32, radiusClass: "rounded-sm", innerIcon: 16, glyphClass: "text-sm font-medium" },
  md: { box: 40, radiusClass: "rounded-md", innerIcon: 20, glyphClass: "text-lg font-medium" },
  lg: { box: 64, radiusClass: "rounded-xl", innerIcon: 32, glyphClass: "text-3xl font-medium" },
};

function normalizeCandidate(raw: string | null | undefined): PluginIconKey | null {
  if (!raw) return null;
  let norm = raw.trim().toLowerCase();
  if (!norm) return null;

  if (Object.prototype.hasOwnProperty.call(PLUGIN_ICON_ASSETS, norm)) {
    return norm as PluginIconKey;
  }

  if (norm.startsWith("fdbase.template.")) {
    norm = norm.slice("fdbase.template.".length);
  } else if (norm.startsWith("fdbase.theme.")) {
    norm = norm.slice("fdbase.theme.".length);
  } else if (norm.startsWith("fdbase.plugin.")) {
    norm = norm.slice("fdbase.plugin.".length);
  }

  if (Object.prototype.hasOwnProperty.call(PLUGIN_ICON_ASSETS, norm)) {
    return norm as PluginIconKey;
  }

  if (norm.startsWith("core.") || norm.startsWith("core-") || norm.startsWith("core_")) {
    const mod = norm.slice(5);
    if (CORE_MODULE_ICON_MAP[mod]) return CORE_MODULE_ICON_MAP[mod];
  }

  if (CORE_MODULE_ICON_MAP[norm]) {
    return CORE_MODULE_ICON_MAP[norm];
  }

  return null;
}

function resolveLocaleBadgeAsset(
  id?: string | null,
  slug?: string | null,
): ImageAsset {
  const candidates = [slug, id]
    .filter((v): v is string => Boolean(v))
    .map((v) => v.trim().toLowerCase());
  for (const raw of candidates) {
    let key = raw;
    if (key.startsWith("fdbase.locale.")) key = key.slice("fdbase.locale.".length);
    else if (key.startsWith("locale-")) key = key.slice("locale-".length);
    if (LOCALE_BADGE_ASSETS[key]) return LOCALE_BADGE_ASSETS[key];
  }
  return localeCommunitySvg;
}

/** Resolves any plugin `id`, `slug`, `moduleId`, or `iconKey` to a dedicated 48×48 SVG asset key. */
export function resolvePluginIconKey(
  input:
    | string
    | {
        id?: string | null;
        slug?: string | null;
        moduleId?: string | null;
        iconKey?: string | null;
      }
    | null
    | undefined,
): PluginIconKey | null {
  if (!input) return null;
  if (typeof input === "string") {
    return normalizeCandidate(input);
  }
  return (
    normalizeCandidate(input.iconKey) ??
    normalizeCandidate(input.slug) ??
    normalizeCandidate(input.id) ??
    normalizeCandidate(input.moduleId)
  );
}

function fallbackToneIcon(category?: string | null): ToneIconName {
  switch ((category ?? "").trim().toLowerCase()) {
    case "template":
      return "table-2";
    case "theme":
      return "sun";
    case "locale":
      return "globe";
    case "mcp":
      return "blocks";
    case "skill":
      return "brain";
    case "harness":
      return "terminal";
    case "plugin":
      return "blocks";
    default:
      return "settings";
  }
}

export interface PluginIconProps {
  id?: string | null;
  slug?: string | null;
  moduleId?: string | null;
  iconKey?: string | null;
  category?: string | null;
  glyph?: string | null;
  active?: boolean;
  size?: PluginIconSize;
  class?: string;
  style?: ViewStyle;
}

export function PluginIcon(props: PluginIconProps): JSX.Element {
  const spec = () => SIZE_SPECS[props.size ?? "md"];
  const assetKey = () =>
    resolvePluginIconKey({
      id: props.id,
      slug: props.slug,
      moduleId: props.moduleId,
      iconKey: props.iconKey,
    });
  const engineKey = () => {
    if (assetKey()) return null;
    const candidate = props.id ?? props.slug ?? props.moduleId ?? "";
    return resolveEngineIconKey(candidate);
  };
  const localeAsset = () => resolveLocaleBadgeAsset(props.id, props.slug);

  return (
    <If
      when={assetKey() !== null}
      else={
        <If
          when={engineKey() !== null}
          else={
            <If
              when={Boolean(props.glyph)}
              else={
                <View
                  style={{ ...G2, ...(props.style ?? {}), width: spec().box, height: spec().box }}
                  class={`${spec().radiusClass} bg-tint-field border border-border items-center justify-center shrink-0 ${props.class ?? ""}`}
                >
                  <ToneIcon
                    name={fallbackToneIcon(props.category)}
                    size={spec().innerIcon}
                    class="tint-ink-secondary"
                  />
                </View>
              }
            >
              {/* Apple Translate-style luminous glass-gradient base + crisp white native glyph overlay */}
              <View
                style={{ ...G2, ...(props.style ?? {}), width: spec().box, height: spec().box }}
                class={`relative ${spec().radiusClass} overflow-hidden shrink-0 ${props.class ?? ""}`}
              >
                <Image
                  src={localeAsset()}
                  style={{ width: spec().box, height: spec().box }}
                  class="object-contain"
                />
                <View class="absolute inset-0 items-center justify-center">
                  <Text
                    class={`${spec().glyphClass} leading-none`}
                    style={{ color: "#FFFFFF" }}
                  >
                    {props.glyph}
                  </Text>
                </View>
              </View>
            </If>
          }
        >
          <View
            style={{ ...G2, ...(props.style ?? {}), width: spec().box, height: spec().box }}
            class={`${spec().radiusClass} bg-background border border-border items-center justify-center shrink-0 ${props.class ?? ""}`}
          >
            <EngineIcon
              engineId={props.id ?? props.slug ?? props.moduleId ?? ""}
              size={spec().innerIcon}
            />
          </View>
        </If>
      }
    >
      <View
        style={{ ...G2, ...(props.style ?? {}), width: spec().box, height: spec().box }}
        class={`${spec().radiusClass} overflow-hidden shrink-0 ${props.class ?? ""}`}
      >
        <Image
          src={PLUGIN_ICON_ASSETS[assetKey()!]}
          style={{ width: spec().box, height: spec().box }}
          class="object-contain"
        />
      </View>
    </If>
  );
}
