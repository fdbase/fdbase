import type { ToneDiffHunk, ToneDiffLine } from "@/components/tone/diff-viewer";
import type { EvidenceRef, ProposalRiskLevel } from "@/lib/api-kb-living";
import type { TranslationKey } from "@/lib/locales/zh-CN";

type LivingTranslateFn = (key: TranslationKey, vars?: Record<string, string | number>) => string;

const WASHABLE_EXTS = new Set([
  "docx",
  "doc",
  "pdf",
  "pptx",
  "ppt",
  "xlsx",
  "xls",
  "xlsm",
  "csv",
  "tsv",
]);

const TABULAR_EXTS = new Set(["xlsx", "xls", "xlsm", "csv", "tsv"]);

function extractLowerExt(nameOrPath: string): string {
  const base = (nameOrPath.trim().split(/[\\/]/).pop() ?? "").toLowerCase();
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot + 1) : "";
}

export function isWashableSourceFile(nameOrPath: string, mimeType = ""): boolean {
  const ext = extractLowerExt(nameOrPath);
  if (ext && WASHABLE_EXTS.has(ext)) return true;
  const mime = mimeType.trim().toLowerCase();
  if (!mime) return false;
  return (
    mime === "application/pdf" ||
    mime.includes("wordprocessingml") ||
    mime.includes("msword") ||
    mime.includes("presentationml") ||
    mime.includes("ms-powerpoint") ||
    mime.includes("spreadsheetml") ||
    mime.includes("ms-excel") ||
    mime === "text/csv" ||
    mime === "text/tab-separated-values"
  );
}

export function isTabularSourceFile(nameOrPath: string, mimeType = ""): boolean {
  const ext = extractLowerExt(nameOrPath);
  if (ext && TABULAR_EXTS.has(ext)) return true;
  const mime = mimeType.trim().toLowerCase();
  return (
    mime.includes("spreadsheetml") ||
    mime.includes("ms-excel") ||
    mime === "text/csv" ||
    mime === "text/tab-separated-values"
  );
}

export function isHighRiskProposal(riskLevel?: ProposalRiskLevel | string): boolean {
  return riskLevel !== "low" && riskLevel !== "medium";
}

export function extractParentFolderPath(relPath?: string): string {
  const clean = (relPath ?? "").trim().replace(/^\/+/, "");
  const slashIdx = clean.lastIndexOf("/");
  return slashIdx > 0 ? clean.slice(0, slashIdx) : "";
}

export function extractRelPathFromEvidence(ev: EvidenceRef): string | null {
  if (ev.rel_path && ev.rel_path.trim()) {
    return ev.rel_path.trim().replace(/^\/+/, "");
  }
  const uri = (ev.uri ?? "").trim();
  if (!uri) return null;
  const m = uri.match(/^fdb:\/\/[^/]+\/(?:vfs\/file|file)\/(.+?)(?:[?#].*)?$/i);
  if (!m?.[1]) return null;
  try {
    return decodeURIComponent(m[1]).replace(/^\/+/, "");
  } catch {
    return m[1].replace(/^\/+/, "");
  }
}

export function parseUnifiedDiffToHunks(unifiedDiff: string): ToneDiffHunk[] {
  const raw = (unifiedDiff ?? "").replace(/\r\n/g, "\n");
  if (!raw.trim()) return [];
  const rawLines = raw.split("\n");
  const hunks: ToneDiffHunk[] = [];
  let current: { id: string; header: string; lines: ToneDiffLine[] } | null = null;
  let oldLine = 1;
  let newLine = 1;

  const ensureHunk = (header: string) => {
    if (current) hunks.push(current);
    current = { id: `hunk-${hunks.length + 1}`, header, lines: [] };
  };

  for (const line of rawLines) {
    if (
      line.startsWith("--- ") ||
      line.startsWith("+++ ") ||
      line.startsWith("diff --git") ||
      line.startsWith("index ")
    ) {
      continue;
    }
    const headerMatch = line.match(/^@@\s*-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s*@@(.*)$/);
    if (headerMatch) {
      oldLine = Number.parseInt(headerMatch[1] ?? "1", 10) || 1;
      newLine = Number.parseInt(headerMatch[2] ?? "1", 10) || 1;
      ensureHunk(line);
      continue;
    }
    if (line.startsWith("\\ No newline")) continue;

    if (!current) {
      if (line.startsWith("+") || line.startsWith("-") || line.startsWith(" ")) {
        ensureHunk("@@ -1 +1 @@");
      } else {
        continue;
      }
    }
    const active = current!;
    if (line.startsWith("+")) {
      active.lines.push({ kind: "add", newLine: newLine++, content: line.slice(1) });
    } else if (line.startsWith("-")) {
      active.lines.push({ kind: "del", oldLine: oldLine++, content: line.slice(1) });
    } else if (line.startsWith(" ")) {
      active.lines.push({
        kind: "context",
        oldLine: oldLine++,
        newLine: newLine++,
        content: line.slice(1),
      });
    }
  }

  if (current && (current as { lines: ToneDiffLine[] }).lines.length > 0) {
    hunks.push(current);
  }
  return hunks.filter((h) => h.lines.length > 0);
}

export function deriveDefaultCaptureTitle(content: string, fallbackTitle?: string): string {
  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (const line of lines) {
    const cleaned = line
      .replace(/^#+\s*/, "")
      .replace(/^[-*>\d.]+\s*/, "")
      .replace(/[*_`~]/g, "")
      .trim();
    if (cleaned.length >= 2) {
      return cleaned.length > 48 ? `${cleaned.slice(0, 48).trim()}…` : cleaned;
    }
  }
  return (fallbackTitle ?? "").trim();
}

const SECURITY_RULE_MAP: Readonly<Record<string, TranslationKey>> = {
  ignore_instructions_en: "kbLiving.security.alertIgnoreInstructions",
  ignore_instructions_zh: "kbLiving.security.alertIgnoreInstructions",
  auto_apply_bypass: "kbLiving.security.alertAutoApplyBypass",
  system_role_spoof: "kbLiving.security.alertSystemRoleSpoof",
  secret_exfiltration: "kbLiving.security.alertSecretExfiltration",
};

const CJK_RE = /[\u4e00-\u9fff]/;

export function formatSecurityAlertText(
  raw: string,
  t: LivingTranslateFn,
  locale?: "zh" | "en",
): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return t("kbLiving.security.alertGeneric");

  const rulePrefixMatch = trimmed.match(/^([a-z][a-z0-9_]{2,})\s*:\s*(.*)$/i);
  if (rulePrefixMatch) {
    const ruleId = (rulePrefixMatch[1] ?? "").toLowerCase();
    const mapped = SECURITY_RULE_MAP[ruleId];
    if (mapped) return t(mapped);
    return t("kbLiving.security.alertGeneric");
  }

  for (const [ruleId, key] of Object.entries(SECURITY_RULE_MAP)) {
    if (trimmed.toLowerCase().includes(ruleId)) {
      return t(key);
    }
  }

  if (
    /AUTO_APPLIED_META|ignore\/override|previous instructions|bypass\s+approval/i.test(trimmed) ||
    (locale === "en" && CJK_RE.test(trimmed))
  ) {
    return t("kbLiving.security.alertGeneric");
  }
  return trimmed;
}

export function formatHealthSecurityAlertReason(
  raw: string | undefined,
  t: LivingTranslateFn,
  locale?: "zh" | "en",
): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return t("kbLiving.health.securityAlertDefaultReason");
  if (
    /\b(?:ACL|Restricted|security_review)\b/i.test(trimmed) ||
    /收紧|可见范围|脱敏|受限/.test(trimmed) ||
    (locale === "en" && CJK_RE.test(trimmed))
  ) {
    return t("kbLiving.health.securityAlertDefaultReason");
  }
  return trimmed;
}
