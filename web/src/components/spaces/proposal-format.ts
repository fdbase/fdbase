import type { ToneBadgeTone } from "@/components/ui/badge";
import type { KBProposal, ProposalRiskLevel, ProposalStatus } from "@/lib/api-kb-living";
import type { TranslationKey } from "@/lib/locales/zh-CN";

export type ProposalStatusFilter = "pending" | "conflict" | "quarantined" | "all";

export type TranslateFn = (key: TranslationKey, vars?: Record<string, string | number>) => string;

export function normalizeProposalStatusFilter(raw?: string | null): ProposalStatusFilter | null {
  switch ((raw ?? "").trim().toLowerCase()) {
    case "pending":
      return "pending";
    case "conflict":
      return "conflict";
    case "quarantined":
      return "quarantined";
    case "all":
      return "all";
    default:
      return null;
  }
}

export function resolveTriggerLabelKey(source: string): TranslationKey {
  const s = (source ?? "").toLowerCase();
  if (
    s.includes("manual") ||
    s.includes("capture") ||
    s.includes("conflict") ||
    s.includes("user")
  ) {
    return "kbLiving.proposals.triggerTeammate";
  }
  if (s.includes("review") || s.includes("sla") || s.includes("renew")) {
    return "kbLiving.proposals.triggerSla";
  }
  return "kbLiving.proposals.triggerAi";
}

export function resolveRiskBadge(risk: ProposalRiskLevel): {
  tone: ToneBadgeTone;
  key: TranslationKey;
} {
  switch (risk) {
    case "critical":
      return { tone: "destructive", key: "kbLiving.proposals.riskCritical" };
    case "high":
      return { tone: "warning", key: "kbLiving.proposals.riskHigh" };
    case "medium":
      return { tone: "info", key: "kbLiving.proposals.riskMedium" };
    default:
      return { tone: "neutral", key: "kbLiving.proposals.riskLow" };
  }
}

export function resolveStatusBadge(status: ProposalStatus): {
  tone: ToneBadgeTone;
  key: TranslationKey;
} {
  switch (status) {
    case "applied":
      return { tone: "success", key: "kbLiving.proposals.statusApplied" };
    case "approved":
      return { tone: "success", key: "kbLiving.proposals.statusApproved" };
    case "rejected":
      return { tone: "neutral", key: "kbLiving.proposals.statusRejected" };
    case "conflict":
      return { tone: "warning", key: "kbLiving.proposals.statusConflict" };
    case "quarantined":
      return { tone: "destructive", key: "kbLiving.proposals.statusQuarantined" };
    case "expired":
      return { tone: "neutral", key: "kbLiving.proposals.statusExpired" };
    case "superseded":
      return { tone: "neutral", key: "kbLiving.proposals.statusSuperseded" };
    default:
      return { tone: "accent", key: "kbLiving.proposals.statusPending" };
  }
}

export function formatTargetDisplay(relPath: string, topicHomeLabel: string): string {
  const clean = (relPath ?? "").replace(/^\/+/, "");
  if (!clean || clean.toLowerCase() === "readme.md") return topicHomeLabel;
  if (clean.toLowerCase().endsWith("/readme.md")) {
    const dir = clean.slice(0, -"/readme.md".length);
    return `${dir} · ${topicHomeLabel}`;
  }
  return clean.replace(/\.(md|markdown)$/i, "") || clean;
}

export function isProposalSummaryOnly(proposal: KBProposal): boolean {
  return !proposal.proposed_content && !proposal.unified_diff;
}

const TECHNICAL_JARGON_RE =
  /(?:^[a-z][a-z0-9_]{2,}:|\bfdb:\/\/|\bsha[-_]?256\b|\bacl\b|\brestricted\b|\betag\b|\bprompt[_ ]?injection\b|\bbase_sha256\b|\bexpected_sha256\b)/i;

export function formatSecurityAlert(raw: string, t: TranslateFn): string {
  const text = (raw ?? "").trim();
  if (!text) return t("kbLiving.proposals.alert.generic");
  const lower = text.toLowerCase();

  if (
    lower.includes("ignore_instructions") ||
    lower.includes("override_system") ||
    lower.includes("system_prompt") ||
    lower.includes("prompt_injection") ||
    lower.includes("disregard") ||
    lower.includes("jailbreak") ||
    lower.includes("指令")
  ) {
    return t("kbLiving.proposals.alert.promptInjection");
  }
  if (
    lower.includes("role_hijack") ||
    lower.includes("act_as") ||
    lower.includes("pretend") ||
    lower.includes("developer_mode") ||
    lower.includes("角色")
  ) {
    return t("kbLiving.proposals.alert.roleHijack");
  }
  if (
    lower.includes("exfiltrat") ||
    lower.includes("secret") ||
    lower.includes("credential") ||
    lower.includes("api_key") ||
    lower.includes("password") ||
    lower.includes("外泄")
  ) {
    return t("kbLiving.proposals.alert.dataExfiltration");
  }
  if (
    lower.includes("acl") ||
    lower.includes("restricted") ||
    lower.includes("dominance") ||
    lower.includes("visibility") ||
    lower.includes("权限") ||
    lower.includes("可见范围")
  ) {
    return t("kbLiving.proposals.alert.aclTightened");
  }
  if (
    lower.includes("unverified") ||
    lower.includes("evidence") ||
    lower.includes("sha256") ||
    lower.includes("mismatch") ||
    lower.includes("来源")
  ) {
    return t("kbLiving.proposals.alert.unverifiedSource");
  }
  if (TECHNICAL_JARGON_RE.test(text)) {
    return t("kbLiving.proposals.alert.generic");
  }
  return t("kbLiving.proposals.alert.generic");
}

export function formatSecurityAlertsList(
  alerts: ReadonlyArray<string> | undefined,
  t: TranslateFn,
): string[] {
  if (!alerts || alerts.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of alerts) {
    const label = formatSecurityAlert(item, t);
    if (!seen.has(label)) {
      seen.add(label);
      out.push(label);
    }
  }
  return out;
}

export function formatConflictReason(raw: string | undefined, t: TranslateFn): string {
  const text = (raw ?? "").trim();
  if (!text) return t("kbLiving.proposals.conflictDesc");
  const lower = text.toLowerCase();

  if (
    lower.includes("move") ||
    lower.includes("delete") ||
    lower.includes("not found") ||
    lower.includes("missing") ||
    lower.includes("移动") ||
    lower.includes("删除")
  ) {
    return t("kbLiving.proposals.conflictReason.sourceMovedOrDeleted");
  }
  if (
    lower.includes("acl") ||
    lower.includes("restricted") ||
    lower.includes("permission") ||
    lower.includes("visibility") ||
    lower.includes("权限") ||
    lower.includes("可见")
  ) {
    return t("kbLiving.proposals.conflictReason.visibilityChanged");
  }
  if (
    lower.includes("sha256") ||
    lower.includes("etag") ||
    lower.includes("base_") ||
    lower.includes("version") ||
    lower.includes("concurrent") ||
    lower.includes("conflict") ||
    lower.includes("stale") ||
    lower.includes("更新") ||
    lower.includes("版本") ||
    lower.includes("覆盖") ||
    lower.includes("冲突")
  ) {
    return t("kbLiving.proposals.conflictReason.concurrentEdit");
  }
  return t("kbLiving.proposals.conflictDesc");
}
