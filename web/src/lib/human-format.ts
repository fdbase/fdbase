import type { TranslationKey } from "./locales/zh-CN.ts";

export type HumanFormatTranslateFn = (
  key: TranslationKey,
  vars?: Record<string, string | number>,
) => string;

const RUN_STATUS_KEYS: Record<string, TranslationKey> = {
  succeeded: "humanFormat.status.succeeded",
  partial_succeeded: "humanFormat.status.partialSucceeded",
  success: "humanFormat.status.succeeded",
  completed: "humanFormat.status.succeeded",
  done: "humanFormat.status.succeeded",
  ok: "humanFormat.status.succeeded",
  running: "humanFormat.status.running",
  in_progress: "humanFormat.status.running",
  processing: "humanFormat.status.running",
  active: "humanFormat.status.running",
  pending: "humanFormat.status.pending",
  queued: "humanFormat.status.pending",
  scheduled: "humanFormat.status.pending",
  waiting: "humanFormat.status.pending",
  waiting_approval: "humanFormat.status.waitingApproval",
  awaiting_approval: "humanFormat.status.waitingApproval",
  failed: "humanFormat.status.failed",
  error: "humanFormat.status.failed",
  errored: "humanFormat.status.failed",
  cancelled: "humanFormat.status.cancelled",
  canceled: "humanFormat.status.cancelled",
  aborted: "humanFormat.status.cancelled",
  skipped: "humanFormat.status.skipped",
  timed_out: "humanFormat.status.timedOut",
  timeout: "humanFormat.status.timedOut",
  paused: "humanFormat.status.paused",
  approved: "humanFormat.status.approved",
  rejected: "humanFormat.status.rejected",
  expired: "humanFormat.status.expired",
  online: "humanFormat.status.online",
  connected: "humanFormat.status.online",
  healthy: "humanFormat.status.online",
  offline: "humanFormat.status.offline",
  disconnected: "humanFormat.status.offline",
  stopped: "humanFormat.status.offline",
};

const ENTITY_KIND_KEYS: Record<string, TranslationKey> = {
  document: "humanFormat.entity.document",
  doc: "humanFormat.entity.document",
  file: "humanFormat.entity.file",
  note: "humanFormat.entity.note",
  space: "humanFormat.entity.space",
  vault: "humanFormat.entity.space",
  table: "humanFormat.entity.table",
  record: "humanFormat.entity.record",
  row: "humanFormat.entity.record",
  meeting: "humanFormat.entity.meeting",
  project: "humanFormat.entity.project",
  approval: "humanFormat.entity.approval",
  workflow: "humanFormat.entity.workflow",
  agent: "humanFormat.entity.agent",
  conversation: "humanFormat.entity.conversation",
  chat: "humanFormat.entity.conversation",
  channel: "humanFormat.entity.channel",
  user: "humanFormat.entity.member",
  member: "humanFormat.entity.member",
  skill: "humanFormat.entity.skill",
  plugin: "humanFormat.entity.plugin",
  extension: "humanFormat.entity.plugin",
  task: "humanFormat.entity.task",
};

const AUDIT_ACTION_KEYS: Record<string, TranslationKey> = {
  "auth.login": "humanFormat.audit.authLogin",
  "auth.login.succeeded": "humanFormat.audit.authLogin",
  "auth.login.failed": "humanFormat.audit.authLoginFailed",
  "auth.logout": "humanFormat.audit.authLogout",
  "auth.password.changed": "humanFormat.audit.authPasswordChanged",
  "auth.token.created": "humanFormat.audit.authTokenCreated",
  "auth.token.revoked": "humanFormat.audit.authTokenRevoked",
  "user.created": "humanFormat.audit.userCreated",
  "user.updated": "humanFormat.audit.userUpdated",
  "user.disabled": "humanFormat.audit.userDisabled",
  "user.role.updated": "humanFormat.audit.userRoleUpdated",
  "oidc.provider.created": "humanFormat.audit.ssoUpdated",
  "oidc.provider.updated": "humanFormat.audit.ssoUpdated",
  "oidc.provider.deleted": "humanFormat.audit.ssoDeleted",
  "space.created": "humanFormat.audit.spaceCreated",
  "space.updated": "humanFormat.audit.spaceUpdated",
  "space.deleted": "humanFormat.audit.spaceDeleted",
  "table.created": "humanFormat.audit.tableCreated",
  "table.updated": "humanFormat.audit.tableUpdated",
  "table.deleted": "humanFormat.audit.tableDeleted",
  "record.created": "humanFormat.audit.recordCreated",
  "record.updated": "humanFormat.audit.recordUpdated",
  "record.deleted": "humanFormat.audit.recordDeleted",
  "approval.approved": "humanFormat.audit.approvalApproved",
  "approval.rejected": "humanFormat.audit.approvalRejected",
  "workflow.triggered": "humanFormat.audit.workflowTriggered",
  "workflow.updated": "humanFormat.audit.workflowUpdated",
  "settings.updated": "humanFormat.audit.settingsUpdated",
  "ops.backup.created": "humanFormat.audit.backupCreated",
  "ops.backup.restored": "humanFormat.audit.backupRestored",
  "channel.updated": "humanFormat.audit.channelUpdated",
  "gateway.updated": "humanFormat.audit.gatewayUpdated",
};

const AUDIT_PREFIX_KEYS: ReadonlyArray<readonly [string, TranslationKey]> = [
  ["auth.", "humanFormat.audit.groupAuth"],
  ["user.", "humanFormat.audit.groupMember"],
  ["oidc.", "humanFormat.audit.groupAuth"],
  ["space.", "humanFormat.audit.groupSpace"],
  ["table.", "humanFormat.audit.groupTable"],
  ["record.", "humanFormat.audit.groupTable"],
  ["approval.", "humanFormat.audit.groupApproval"],
  ["workflow.", "humanFormat.audit.groupWorkflow"],
  ["settings.", "humanFormat.audit.groupSettings"],
  ["ops.", "humanFormat.audit.groupSystem"],
  ["channel.", "humanFormat.audit.groupSettings"],
  ["gateway.", "humanFormat.audit.groupSettings"],
];

const RELATION_TYPE_KEYS: Record<string, TranslationKey> = {
  references: "humanFormat.relation.references",
  referenced_by: "humanFormat.relation.referencedBy",
  mentions: "humanFormat.relation.mentions",
  mentioned_by: "humanFormat.relation.mentionedBy",
  derived_from: "humanFormat.relation.derivedFrom",
  derives: "humanFormat.relation.derives",
  blocks: "humanFormat.relation.blocks",
  blocked_by: "humanFormat.relation.blockedBy",
  parent_of: "humanFormat.relation.parentOf",
  child_of: "humanFormat.relation.childOf",
  attached_to: "humanFormat.relation.attachedTo",
  belongs_to: "humanFormat.relation.belongsTo",
  depends_on: "humanFormat.relation.dependsOn",
  supersedes: "humanFormat.relation.supersedes",
  related_to: "humanFormat.relation.related",
  related: "humanFormat.relation.related",
  linked: "humanFormat.relation.related",
};

const WEEKDAY_KEYS: Record<string, TranslationKey> = {
  "0": "humanFormat.weekday.sun",
  "7": "humanFormat.weekday.sun",
  sun: "humanFormat.weekday.sun",
  "1": "humanFormat.weekday.mon",
  mon: "humanFormat.weekday.mon",
  "2": "humanFormat.weekday.tue",
  tue: "humanFormat.weekday.tue",
  "3": "humanFormat.weekday.wed",
  wed: "humanFormat.weekday.wed",
  "4": "humanFormat.weekday.thu",
  thu: "humanFormat.weekday.thu",
  "5": "humanFormat.weekday.fri",
  fri: "humanFormat.weekday.fri",
  "6": "humanFormat.weekday.sat",
  sat: "humanFormat.weekday.sat",
};

function normalizeKey(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function formatMsToTimecode(
  ms: number,
  opts?: { alwaysHours?: boolean; msSeparator?: "." | "," | null },
): string {
  const safe = Number.isFinite(ms) && ms > 0 ? Math.round(ms) : 0;
  const totalSec = Math.floor(safe / 1000);
  const remMs = safe % 1000;
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;

  const base =
    opts?.alwaysHours || hrs > 0
      ? `${pad2(hrs)}:${pad2(mins)}:${pad2(secs)}`
      : `${pad2(mins)}:${pad2(secs)}`;

  if (opts?.msSeparator) {
    return `${base}${opts.msSeparator}${String(remMs).padStart(3, "0")}`;
  }
  return base;
}

function parseIntInRange(part: string, min: number, max: number): number | null {
  if (!/^\d{1,2}$/.test(part)) return null;
  const n = Number.parseInt(part, 10);
  if (n < min || n > max) return null;
  return n;
}

export function formatRunStatus(
  status: string | null | undefined,
  t: HumanFormatTranslateFn,
): string {
  const key = RUN_STATUS_KEYS[normalizeKey(status)];
  return t(key ?? "humanFormat.status.unknown");
}

export function formatEntityKind(
  kind: string | null | undefined,
  t: HumanFormatTranslateFn,
): string {
  const key = ENTITY_KIND_KEYS[normalizeKey(kind)];
  return t(key ?? "humanFormat.entity.item");
}

export function formatAuditAction(
  action: string | null | undefined,
  t: HumanFormatTranslateFn,
): string {
  const cleaned = action?.trim().toLowerCase() ?? "";
  if (!cleaned) return t("humanFormat.audit.unknown");
  const exact = AUDIT_ACTION_KEYS[cleaned];
  if (exact) return t(exact);
  for (const [prefix, fallbackKey] of AUDIT_PREFIX_KEYS) {
    if (cleaned.startsWith(prefix)) return t(fallbackKey);
  }
  return t("humanFormat.audit.unknown");
}

export function formatRelationType(
  rel: string | null | undefined,
  t: HumanFormatTranslateFn,
): string {
  const key = RELATION_TYPE_KEYS[normalizeKey(rel)];
  return t(key ?? "humanFormat.relation.related");
}

export function formatCronExpression(
  cron: string | null | undefined,
  t: HumanFormatTranslateFn,
): string {
  const trimmed = cron?.trim() ?? "";
  if (!trimmed) return t("humanFormat.cron.custom");

  const parts = trimmed.split(/\s+/);
  if (parts.length !== 5) return t("humanFormat.cron.custom");

  const [minStr, hourStr, domStr, monStr, dowRaw] = parts;
  const dowStr = dowRaw.toLowerCase();

  if (minStr === "*" && hourStr === "*" && domStr === "*" && monStr === "*" && dowStr === "*") {
    return t("humanFormat.cron.everyMinute");
  }

  const stepMinMatch = minStr.match(/^\*\/(\d+)$/);
  if (stepMinMatch && hourStr === "*" && domStr === "*" && monStr === "*" && dowStr === "*") {
    const minutes = Number.parseInt(stepMinMatch[1], 10);
    if (minutes > 0 && minutes <= 59) {
      return t("humanFormat.cron.everyNMinutes", { count: minutes });
    }
  }

  const stepHourMatch = hourStr.match(/^\*\/(\d+)$/);
  if (minStr === "0" && stepHourMatch && domStr === "*" && monStr === "*" && dowStr === "*") {
    const hours = Number.parseInt(stepHourMatch[1], 10);
    if (hours > 0 && hours <= 23) {
      return t("humanFormat.cron.everyNHours", { count: hours });
    }
  }

  const minute = parseIntInRange(minStr, 0, 59);
  if (minute !== null && hourStr === "*" && domStr === "*" && monStr === "*" && dowStr === "*") {
    return minute === 0
      ? t("humanFormat.cron.hourly")
      : t("humanFormat.cron.hourlyAt", { minute: pad2(minute) });
  }

  const hour = parseIntInRange(hourStr, 0, 23);
  if (minute !== null && hour !== null && monStr === "*") {
    const time = `${pad2(hour)}:${pad2(minute)}`;
    if (domStr === "*" && dowStr === "*") {
      return t("humanFormat.cron.daily", { time });
    }
    if (domStr === "*" && (dowStr === "1-5" || dowStr === "mon-fri")) {
      return t("humanFormat.cron.weekdays", { time });
    }
    if (domStr === "*" && (dowStr === "0,6" || dowStr === "6,0" || dowStr === "sat,sun")) {
      return t("humanFormat.cron.weekends", { time });
    }
    if (domStr === "*" && WEEKDAY_KEYS[dowStr]) {
      return t("humanFormat.cron.weekly", { day: t(WEEKDAY_KEYS[dowStr]), time });
    }
    const dayOfMonth = parseIntInRange(domStr, 1, 31);
    if (dayOfMonth !== null && dowStr === "*") {
      return t("humanFormat.cron.monthly", { day: dayOfMonth, time });
    }
  }

  return t("humanFormat.cron.custom");
}
