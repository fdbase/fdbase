/**
 * PluginIcon — Unified App Store icon renderer for FDBase plugins, templates, themes,
 * built-in core modules, and local CLI Agent Harnesses.
 *
 * Resolution order:
 * 1. Exact 48×48 SVG asset for all 15 built-in Core modules & 10 official Registry entries.
 * 2. Official brand mark via `<EngineIcon />` inside a matching G² App icon container for CLI Harnesses.
 * 3. Category-aware `<ToneIcon />` fallback inside a rounded App icon container (never bare text).
 */
import { Image, type ImageAsset, type JSX, View, type ViewStyle } from "nsh";
import coreBotsSvg from "../../assets/icons/extensions/core-bots.svg";
import coreCalendarSvg from "../../assets/icons/extensions/core-calendar.svg";
import coreChannelsSvg from "../../assets/icons/extensions/core-channels.svg";
import coreChatSvg from "../../assets/icons/extensions/core-chat.svg";
import coreCollabSvg from "../../assets/icons/extensions/core-collab.svg";
import coreConnectorsSvg from "../../assets/icons/extensions/core-connectors.svg";
import coreDevstudioSvg from "../../assets/icons/extensions/core-devstudio.svg";
import coreGitkbSvg from "../../assets/icons/extensions/core-gitkb.svg";
import coreKbSvg from "../../assets/icons/extensions/core-kb.svg";
import coreMeetingsSvg from "../../assets/icons/extensions/core-meetings.svg";
import coreOntologySvg from "../../assets/icons/extensions/core-ontology.svg";
import coreProjectsSvg from "../../assets/icons/extensions/core-projects.svg";
import coreRefinerySvg from "../../assets/icons/extensions/core-refinery.svg";
import coreTablesSvg from "../../assets/icons/extensions/core-tables.svg";
import coreWorkflowsSvg from "../../assets/icons/extensions/core-workflows.svg";
import coreWorkspaceSvg from "../../assets/icons/extensions/core-workspace.svg";
import crmPipelineSvg from "../../assets/icons/extensions/crm-pipeline.svg";
import extMatrixExtractorSvg from "../../assets/icons/extensions/ext-matrix-extractor.svg";
import extOfficeRefinerySvg from "../../assets/icons/extensions/ext-office-refinery.svg";
import extWebhookIngestSvg from "../../assets/icons/extensions/ext-webhook-ingest.svg";
import financeApprovalSvg from "../../assets/icons/extensions/finance-approval.svg";
import kbWikiOpsSvg from "../../assets/icons/extensions/kb-wiki-ops.svg";
import projectSprintSvg from "../../assets/icons/extensions/project-sprint.svg";
import toneObsidianDarkSvg from "../../assets/icons/extensions/tone-obsidian-dark.svg";
import tonePaperLightSvg from "../../assets/icons/extensions/tone-paper-light.svg";
import toneSlateProSvg from "../../assets/icons/extensions/tone-slate-pro.svg";
import { EngineIcon, resolveEngineIconKey } from "./EngineIcon";
import { G2 } from "./motion";
import { ToneIcon, type ToneIconName } from "./ToneIcon";

export type PluginIconSize = "sm" | "md" | "lg";

export type PluginIconKey =
  | "ext-office-refinery"
  | "ext-matrix-extractor"
  | "ext-webhook-ingest"
  | "crm-pipeline"
  | "project-sprint"
  | "kb-wiki-ops"
  | "finance-approval"
  | "tone-paper-light"
  | "tone-obsidian-dark"
  | "tone-slate-pro"
  | "core-chat"
  | "core-workspace"
  | "core-kb"
  | "core-tables"
  | "core-calendar"
  | "core-meetings"
  | "core-projects"
  | "core-collab"
  | "core-refinery"
  | "core-gitkb"
  | "core-workflows"
  | "core-ontology"
  | "core-connectors"
  | "core-channels"
  | "core-devstudio"
  | "core-bots";

export const PLUGIN_ICON_ASSETS: Record<PluginIconKey, ImageAsset> = {
  "ext-office-refinery": extOfficeRefinerySvg,
  "ext-matrix-extractor": extMatrixExtractorSvg,
  "ext-webhook-ingest": extWebhookIngestSvg,
  "crm-pipeline": crmPipelineSvg,
  "project-sprint": projectSprintSvg,
  "kb-wiki-ops": kbWikiOpsSvg,
  "finance-approval": financeApprovalSvg,
  "tone-paper-light": tonePaperLightSvg,
  "tone-obsidian-dark": toneObsidianDarkSvg,
  "tone-slate-pro": toneSlateProSvg,
  "core-chat": coreChatSvg,
  "core-workspace": coreWorkspaceSvg,
  "core-kb": coreKbSvg,
  "core-tables": coreTablesSvg,
  "core-calendar": coreCalendarSvg,
  "core-meetings": coreMeetingsSvg,
  "core-projects": coreProjectsSvg,
  "core-collab": coreCollabSvg,
  "core-refinery": coreRefinerySvg,
  "core-gitkb": coreGitkbSvg,
  "core-workflows": coreWorkflowsSvg,
  "core-ontology": coreOntologySvg,
  "core-connectors": coreConnectorsSvg,
  "core-channels": coreChannelsSvg,
  "core-devstudio": coreDevstudioSvg,
  "core-bots": coreBotsSvg,
};

const CORE_MODULE_ICON_MAP: Record<string, PluginIconKey> = {
  chat: "core-chat",
  workspace: "core-workspace",
  kb: "core-kb",
  tables: "core-tables",
  calendar: "core-calendar",
  meetings: "core-meetings",
  projects: "core-projects",
  collab: "core-collab",
  refinery: "core-refinery",
  gitkb: "core-gitkb",
  workflows: "core-workflows",
  ontology: "core-ontology",
  connectors: "core-connectors",
  channels: "core-channels",
  devstudio: "core-devstudio",
  bots: "core-bots",
};

const SIZE_SPECS: Record<PluginIconSize, { box: number; radiusClass: string; innerIcon: number }> = {
  sm: { box: 32, radiusClass: "rounded-[8px]", innerIcon: 16 },
  md: { box: 40, radiusClass: "rounded-[10px]", innerIcon: 20 },
  lg: { box: 64, radiusClass: "rounded-[15px]", innerIcon: 32 },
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

  return (
    <If
      when={assetKey() !== null}
      else={
        <If
          when={engineKey() !== null}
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
        class={`${spec().radiusClass} border border-border overflow-hidden shrink-0 bg-surface ${props.class ?? ""}`}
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
