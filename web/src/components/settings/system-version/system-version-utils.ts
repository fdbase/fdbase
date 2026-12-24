import type { TranslationKey } from "../../../lib/locales/zh-CN.ts";
import { buildFallbackUpgradeCommands } from "../../../lib/system-update.ts";
import type {
  OfflineBundleImportResult,
  SystemSecurityAdvisory,
  SystemUpdateStatus,
  SystemUpgradeCommand,
  SystemUpgradeEvent,
  SystemUpgradeHop,
  SystemUpgradePlan,
  UpdateChannel,
} from "../../../types.ts";
import type { ToneBadgeTone } from "../../ui/badge.tsx";
import type { ToneProgressTone } from "../../ui/progress.tsx";

export type SystemVersionTranslateFn = (key: TranslationKey) => string;

export function formatBytes(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatDateTime(raw?: string | null, locale = "zh-CN"): string {
  if (!raw) return "—";
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return raw;
  try {
    return new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    }).format(d);
  } catch {
    return d.toISOString();
  }
}

export function riskTone(risk?: string): ToneBadgeTone {
  switch ((risk ?? "").toLowerCase()) {
    case "breaking":
      return "destructive";
    case "backup_recommended":
      return "warning";
    case "safe":
      return "success";
    default:
      return "neutral";
  }
}

export function severityTone(sev?: string): ToneBadgeTone {
  switch ((sev ?? "").toLowerCase()) {
    case "critical":
    case "high":
      return "destructive";
    case "medium":
      return "warning";
    case "low":
      return "info";
    default:
      return "neutral";
  }
}

export function urgencyTone(urgency?: string): ToneBadgeTone {
  switch ((urgency ?? "").toLowerCase()) {
    case "immediate":
      return "destructive";
    case "recommended":
      return "warning";
    case "routine":
      return "info";
    default:
      return "neutral";
  }
}

export function eventStatusTone(status?: string): ToneBadgeTone {
  switch ((status ?? "").toLowerCase()) {
    case "completed":
    case "ok":
      return "success";
    case "warn":
    case "rolled_back":
      return "warning";
    case "failed":
      return "destructive";
    default:
      return "info";
  }
}

export function progressBarTone(ev?: SystemUpgradeEvent | null): ToneProgressTone {
  if (!ev) return "accent";
  const st = (ev.status ?? "").toLowerCase();
  const ph = (ev.phase ?? "").toLowerCase();
  if (st === "failed" || ph === "failed") return "destructive";
  if (st === "rolled_back" || ph === "rolled_back" || st === "warn") return "warning";
  if (st === "completed" || ph === "completed") return "success";
  return "accent";
}

export function stripLeadingV(ver?: string): string {
  return (ver ?? "").trim().replace(/^v/i, "");
}

export function resolveDeployModeKey(mode: string): TranslationKey {
  const norm = (mode || "binary").trim().toLowerCase();
  switch (norm) {
    case "docker":
      return "update.deployMode.docker";
    case "1panel":
      return "update.deployMode.1panel";
    case "casaos":
      return "update.deployMode.casaos";
    case "kubernetes":
      return "update.deployMode.kubernetes";
    case "helm":
      return "update.deployMode.helm";
    case "systemd":
      return "update.deployMode.systemd";
    case "oem":
      return "update.deployMode.oem";
    default:
      return "update.deployMode.binary";
  }
}

export function resolveDeployModeLabel(mode: string, t: SystemVersionTranslateFn): string {
  return t(resolveDeployModeKey(mode));
}

export function resolveVariantKey(variant: string): TranslationKey {
  const norm = (variant || "native").trim().toLowerCase();
  if (norm === "full") return "update.variant.full";
  if (norm === "slim") return "update.variant.slim";
  return "update.variant.native";
}

export function resolveVariantLabel(variant: string, t: SystemVersionTranslateFn): string {
  return t(resolveVariantKey(variant));
}

export function resolveRiskKey(risk: string): TranslationKey {
  const norm = (risk || "safe").trim().toLowerCase();
  if (norm === "breaking") return "update.risk.breaking";
  if (norm === "backup_recommended") return "update.risk.backup_recommended";
  return "update.risk.safe";
}

export function resolveRiskLabel(risk: string, t: SystemVersionTranslateFn): string {
  return t(resolveRiskKey(risk));
}

export function resolveUrgencyKey(urgency: string): TranslationKey {
  const norm = (urgency || "none").trim().toLowerCase();
  if (norm === "immediate") return "update.urgency.immediate";
  if (norm === "recommended") return "update.urgency.recommended";
  if (norm === "routine") return "update.urgency.routine";
  return "update.urgency.none";
}

export function resolveUrgencyLabel(urgency: string, t: SystemVersionTranslateFn): string {
  return t(resolveUrgencyKey(urgency));
}

export function normalizeChannel(ch?: string): UpdateChannel {
  const norm = (ch ?? "").trim().toLowerCase();
  if (norm === "beta") return "beta";
  if (norm === "lts") return "lts";
  return "stable";
}

export function selectLocalizedReleaseNotes(
  releaseNotes: SystemUpdateStatus["release_notes"] | null | undefined,
  lang: "zh" | "en",
): {
  summary: string | undefined;
  highlights: string[];
  breaking: string[];
} {
  const summary =
    lang === "zh"
      ? releaseNotes?.summary_zh || releaseNotes?.summary_en
      : releaseNotes?.summary_en || releaseNotes?.summary_zh;
  const highlights =
    lang === "zh"
      ? ((releaseNotes?.highlights_zh?.length
          ? releaseNotes.highlights_zh
          : releaseNotes?.highlights_en) ?? [])
      : ((releaseNotes?.highlights_en?.length
          ? releaseNotes.highlights_en
          : releaseNotes?.highlights_zh) ?? []);
  const breaking =
    lang === "zh"
      ? ((releaseNotes?.breaking_zh?.length
          ? releaseNotes.breaking_zh
          : releaseNotes?.breaking_en) ?? [])
      : ((releaseNotes?.breaking_en?.length
          ? releaseNotes.breaking_en
          : releaseNotes?.breaking_zh) ?? []);
  return { summary, highlights, breaking };
}

export function resolveBundleSummary(
  bundleResult: OfflineBundleImportResult | null,
  activeChannel: UpdateChannel,
  status: SystemUpdateStatus | null,
): {
  stagedVersion: string;
  seq: number | undefined;
  fileCount: number;
} {
  const stagedVersion = stripLeadingV(
    bundleResult?.version ||
      bundleResult?.staged_version ||
      bundleResult?.manifest?.channels?.[activeChannel]?.latest ||
      bundleResult?.manifest?.channels?.stable?.latest ||
      status?.latest_version,
  );
  const seq = bundleResult?.manifest_seq ?? bundleResult?.manifest?.seq ?? status?.manifest_seq;
  const fileCount = bundleResult?.extracted_files
    ? Object.keys(bundleResult.extracted_files).length
    : 0;
  return { stagedVersion, seq, fileCount };
}

export function mergeUpgradeEvent(
  prev: ReadonlyArray<SystemUpgradeEvent>,
  next: SystemUpgradeEvent,
): SystemUpgradeEvent[] {
  if (next.id && prev.some((item) => item.id === next.id)) {
    return prev as SystemUpgradeEvent[];
  }
  return [...prev, next];
}

export function resolveEffectiveUpgradeArtifacts(
  status: SystemUpdateStatus | null,
  plan: SystemUpgradePlan | null,
): {
  commands: SystemUpgradeCommand[];
  hops: SystemUpgradeHop[];
  advisories: SystemSecurityAdvisory[];
} {
  const commands =
    plan?.commands && plan.commands.length > 0
      ? plan.commands
      : status?.commands && status.commands.length > 0
        ? status.commands
        : status && (status.update_available || status.current_yanked)
          ? buildFallbackUpgradeCommands(status)
          : [];
  const hops = plan?.hops && plan.hops.length > 0 ? plan.hops : (status?.hops ?? []);
  const advisories =
    plan?.advisories && plan.advisories.length > 0 ? plan.advisories : (status?.advisories ?? []);
  return { commands, hops, advisories };
}
