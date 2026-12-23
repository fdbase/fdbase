import { ApiError, isAbortError, type ValidationErrorItem } from "./http.ts";
import type { TranslationKey } from "./locales/zh-CN.ts";

export type HumanErrorTranslateFn = (
  key: TranslationKey,
  vars?: Record<string, string | number>,
) => string;

export type HumaValidationIssue = ValidationErrorItem;

export interface HumanErrorDescriptor {
  titleKey: TranslationKey;
  summaryKey: TranslationKey;
  summaryVars?: Record<string, string | number>;
  retryable: boolean;
  technicalDetail?: string;
}

export interface PresentedHumanError {
  title: string;
  message: string;
  retryable: boolean;
  technicalDetail?: string;
}

const VALIDATION_FIELD_KEYS: Record<string, TranslationKey> = {
  name: "humanError.field.name",
  display_name: "humanError.field.name",
  displayname: "humanError.field.name",
  org_name: "humanError.field.orgName",
  slug: "humanError.field.slug",
  space_slug: "humanError.field.slug",
  table_slug: "humanError.field.slug",
  channel_slug: "humanError.field.slug",
  node_slug: "humanError.field.slug",
  field_key: "humanError.field.slug",
  key: "humanError.field.slug",
  alias: "humanError.field.slug",
  username: "humanError.field.username",
  password: "humanError.field.password",
  current_password: "humanError.field.currentPassword",
  new_password: "humanError.field.newPassword",
  email: "humanError.field.email",
  title: "humanError.field.title",
  url: "humanError.field.url",
  base_url: "humanError.field.url",
  remote_url: "humanError.field.url",
  issuer_url: "humanError.field.url",
  webhook_url: "humanError.field.url",
  api_key: "humanError.field.apiKey",
  description: "humanError.field.description",
  cron_expr: "humanError.field.schedule",
  client_id: "humanError.field.clientId",
  client_secret: "humanError.field.clientSecret",
  provider: "humanError.field.provider",
  model: "humanError.field.model",
};

type CodeEntry = readonly [
  (
    | "network"
    | "auth"
    | "permission"
    | "notFound"
    | "conflict"
    | "validation"
    | "rateLimit"
    | "server"
  ),
  string,
  boolean,
];

const ERROR_CODE_MAP: Record<string, CodeEntry> = {
  AUTH_INVALID_CREDENTIALS: ["auth", "code.invalidCredentials", false],
  AUTH_USER_DISABLED: ["permission", "code.userDisabled", false],
  AUTH_UNAUTHORIZED: ["auth", "unauthorized", false],
  AUTH_PASSWORD_CHANGE_REQUIRED: ["auth", "code.passwordChangeRequired", false],
  AUTH_CSRF_MISMATCH: ["auth", "code.csrfMismatch", true],
  AUTH_OIDC_DISABLED: ["permission", "code.oidcDisabled", false],
  AUTH_PASSWORD_NOT_CONFIGURED: ["auth", "code.passwordNotConfigured", false],
  ALREADY_INITIALIZED: ["conflict", "code.alreadyInitialized", false],
  FORBIDDEN: ["permission", "forbidden", false],
  QUOTA_EXCEEDED: ["rateLimit", "code.quotaExceeded", false],
  PII_BLOCKED: ["permission", "code.piiBlocked", false],
  RATE_LIMITED: ["rateLimit", "rateLimited", true],
  APPROVAL_TIMEOUT: ["network", "code.approvalTimeout", true],
  APPROVAL_ALREADY_DECIDED: ["conflict", "code.approvalAlreadyDecided", false],
  APPROVAL_EXPIRED: ["conflict", "code.approvalExpired", false],
  NOT_FOUND: ["notFound", "notFound", false],
  VERSION_CONFLICT: ["conflict", "code.versionConflict", false],
  FIELD_HAS_DEPENDENTS: ["conflict", "code.fieldHasDependents", false],
  RECORD_LOCKED: ["permission", "code.recordLocked", false],
  CONFLICT: ["conflict", "conflict", false],
  STORAGE_FULL: ["server", "code.storageFull", false],
  PAYLOAD_TOO_LARGE: ["validation", "payloadTooLarge", false],
  UNSUPPORTED_FORMAT: ["validation", "code.unsupportedFormat", false],
  FORMULA_INVALID: ["validation", "code.formulaInvalid", false],
  RISK_ACK_REQUIRED: ["validation", "code.riskAckRequired", false],
  INVALID_INPUT: ["validation", "validation.generic", false],
  UPSTREAM_UNAVAILABLE: ["server", "code.upstreamUnavailable", true],
  DATABASE_REQUIRED: ["server", "code.databaseRequired", false],
  SERVICE_UNAVAILABLE: ["server", "serverBusy", true],
  INTERNAL_ERROR: ["server", "serverBusy", true],
};

const HTTP_STATUS_MAP: Record<number, CodeEntry> = {
  401: ["auth", "unauthorized", false],
  403: ["permission", "forbidden", false],
  404: ["notFound", "notFound", false],
  409: ["conflict", "conflict", false],
  413: ["validation", "payloadTooLarge", false],
  429: ["rateLimit", "rateLimited", true],
};

function descriptorFromEntry(entry: CodeEntry, technicalDetail?: string): HumanErrorDescriptor {
  return {
    titleKey: `humanError.title.${entry[0]}` as TranslationKey,
    summaryKey: `humanError.${entry[1]}` as TranslationKey,
    retryable: entry[2],
    technicalDetail,
  };
}

function isNetworkFailure(err: unknown): boolean {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return true;
  if (!(err instanceof Error)) return false;
  if (err instanceof TypeError) return true;
  const msg = err.message.toLowerCase();
  return (
    msg.includes("failed to fetch") ||
    msg.includes("load failed") ||
    msg.includes("networkerror") ||
    msg.includes("network request failed") ||
    msg.includes("econnrefused") ||
    msg.includes("err_connection") ||
    msg.includes("err_internet_disconnected")
  );
}

function isTimeoutFailure(err: unknown): boolean {
  if (err instanceof ApiError && (err.status === 408 || err.status === 504)) return true;
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  return msg.includes("timeout") || msg.includes("timed out");
}

function extractHumaIssues(err: unknown): HumaValidationIssue[] {
  if (!err || typeof err !== "object") return [];
  if (err instanceof ApiError && err.validationErrors && err.validationErrors.length > 0) {
    return [...err.validationErrors];
  }
  const rec = err as {
    validationErrors?: unknown;
    errors?: unknown;
    params?: Record<string, unknown>;
  };
  const rawList = Array.isArray(rec.validationErrors)
    ? rec.validationErrors
    : Array.isArray(rec.errors)
      ? rec.errors
      : Array.isArray(rec.params?.errors)
        ? rec.params.errors
        : undefined;
  if (!rawList) return [];
  const issues: HumaValidationIssue[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const entry = item as Record<string, unknown>;
    const location = typeof entry.location === "string" ? entry.location.trim() : undefined;
    const message = typeof entry.message === "string" ? entry.message.trim() : undefined;
    if (location || message) {
      issues.push({
        location,
        message,
        ...(entry.value !== undefined ? { value: entry.value } : {}),
      });
    }
  }
  return issues;
}

function extractLeafFieldName(location?: string, message?: string): string {
  if (location) {
    const cleaned = location
      .replace(/^(body|query|path|header)\./i, "")
      .replace(/\[\d+\]/g, "")
      .trim();
    const parts = cleaned.split(".").filter(Boolean);
    const leaf = parts[parts.length - 1];
    if (leaf) return leaf.toLowerCase();
  }
  if (message) {
    const propMatch = message.match(
      /(?:required property|property|field)\s+["'`]?([a-zA-Z0-9_]+)["'`]?/i,
    );
    if (propMatch?.[1]) return propMatch[1].toLowerCase();
    const locMatch = message.match(/\b(?:body|query|path)\.([a-zA-Z0-9_]+)\b/i);
    if (locMatch?.[1]) return locMatch[1].toLowerCase();
  }
  return "";
}

export interface ParsedValidationSummary {
  fieldKey?: TranslationKey;
  summaryKey: TranslationKey;
  limit?: number;
}

export function parseHumaValidationIssue(err: unknown): ParsedValidationSummary | null {
  const isApi422 = err instanceof ApiError && (err.status === 422 || err.status === 400);
  const issues = extractHumaIssues(err);
  if (!isApi422 && issues.length === 0) return null;

  const first = issues[0];
  const rawMessage =
    first?.message ||
    (err instanceof ApiError ? err.detail || err.message : err instanceof Error ? err.message : "");
  const fieldName = extractLeafFieldName(first?.location, rawMessage);
  const fieldKey = fieldName ? VALIDATION_FIELD_KEYS[fieldName] : undefined;
  const lower = rawMessage.toLowerCase();

  if (
    lower.includes("required") ||
    lower.includes("must not be empty") ||
    lower.includes("cannot be empty")
  ) {
    return {
      fieldKey,
      summaryKey: fieldKey
        ? "humanError.validation.fieldRequired"
        : "humanError.validation.generic",
    };
  }

  const minMatch = rawMessage.match(/(?:length\s*>=\s*|at least\s+|minimum\s+)(\d+)/i);
  if (minMatch?.[1]) {
    return {
      fieldKey,
      summaryKey: fieldKey
        ? "humanError.validation.fieldMinLength"
        : "humanError.validation.minLength",
      limit: Number.parseInt(minMatch[1], 10),
    };
  }

  const maxMatch = rawMessage.match(/(?:length\s*<=\s*|at most\s+|maximum\s+)(\d+)/i);
  if (maxMatch?.[1]) {
    return {
      fieldKey,
      summaryKey: fieldKey
        ? "humanError.validation.fieldMaxLength"
        : "humanError.validation.maxLength",
      limit: Number.parseInt(maxMatch[1], 10),
    };
  }

  if (lower.includes("expected one of") || lower.includes("enum")) {
    return {
      fieldKey,
      summaryKey: fieldKey ? "humanError.validation.fieldOption" : "humanError.validation.generic",
    };
  }

  if (
    /expected\s+number\s*(?:>=|<=|>|<)/.test(lower) ||
    lower.includes("out of range") ||
    lower.includes("must be between")
  ) {
    return {
      fieldKey,
      summaryKey: fieldKey ? "humanError.validation.fieldRange" : "humanError.validation.generic",
    };
  }

  if (
    lower.includes("pattern") ||
    lower.includes("format") ||
    lower.includes("invalid") ||
    lower.includes("expected ")
  ) {
    return {
      fieldKey,
      summaryKey: fieldKey ? "humanError.validation.fieldInvalid" : "humanError.validation.generic",
    };
  }

  if (err instanceof ApiError && err.status === 422) {
    return {
      fieldKey,
      summaryKey: fieldKey ? "humanError.validation.fieldInvalid" : "humanError.validation.generic",
    };
  }

  return null;
}

export function extractTechnicalDetail(err: unknown): string | undefined {
  if (err instanceof ApiError) {
    const parts: string[] = [];
    if (err.status) parts.push(`HTTP ${err.status}`);
    if (err.code) parts.push(err.code);
    const firstIssue = err.validationErrors?.[0];
    if (firstIssue?.location || firstIssue?.message) {
      parts.push([firstIssue.location, firstIssue.message].filter(Boolean).join(": "));
    }
    const detail =
      err.detail && err.detail !== err.message ? `${err.message} (${err.detail})` : err.message;
    if (detail && detail !== `HTTP ${err.status}` && !parts.some((p) => p.includes(detail))) {
      parts.push(detail);
    }
    return parts.length > 0 ? parts.join(" | ") : undefined;
  }
  if (err instanceof Error) {
    const name = err.name && err.name !== "Error" ? `${err.name}: ` : "";
    const msg = err.message.trim();
    return msg ? `${name}${msg}` : err.name || undefined;
  }
  if (typeof err === "string" && err.trim()) return err.trim();
  return undefined;
}

export function isConflictError(err: unknown): boolean {
  return err instanceof ApiError && err.status === 409;
}

export function classifyHumanError(
  err: unknown,
  fallbackKey: TranslationKey = "humanError.unknown",
): HumanErrorDescriptor {
  const technicalDetail = extractTechnicalDetail(err);

  if (isAbortError(err)) {
    return {
      titleKey: "humanError.title.cancelled",
      summaryKey: "humanError.cancelled",
      retryable: false,
      technicalDetail,
    };
  }

  if (isTimeoutFailure(err)) {
    return {
      titleKey: "humanError.title.network",
      summaryKey: "humanError.timeout",
      retryable: true,
      technicalDetail,
    };
  }

  if (isNetworkFailure(err)) {
    return {
      titleKey: "humanError.title.network",
      summaryKey: "humanError.offline",
      retryable: true,
      technicalDetail,
    };
  }

  if (err instanceof ApiError) {
    const hasExplicitValidation =
      Boolean(err.validationErrors && err.validationErrors.length > 0) ||
      (err.status === 422 && err.code !== "PII_BLOCKED");
    if (hasExplicitValidation) {
      const parsed = parseHumaValidationIssue(err);
      if (parsed) {
        return {
          titleKey: "humanError.title.validation",
          summaryKey: parsed.summaryKey,
          summaryVars: {
            ...(parsed.fieldKey ? { __fieldKey: parsed.fieldKey } : {}),
            ...(parsed.limit !== undefined ? { count: parsed.limit } : {}),
          },
          retryable: false,
          technicalDetail,
        };
      }
    }

    const normalizedCode = err.code?.trim().toUpperCase();
    if (normalizedCode && ERROR_CODE_MAP[normalizedCode]) {
      return descriptorFromEntry(ERROR_CODE_MAP[normalizedCode], technicalDetail);
    }

    const byStatus = HTTP_STATUS_MAP[err.status];
    if (byStatus) {
      return descriptorFromEntry(byStatus, technicalDetail);
    }
    if (err.status === 422 || err.status === 400) {
      const parsed = parseHumaValidationIssue(err);
      if (parsed) {
        return {
          titleKey: "humanError.title.validation",
          summaryKey: parsed.summaryKey,
          summaryVars: {
            ...(parsed.fieldKey ? { __fieldKey: parsed.fieldKey } : {}),
            ...(parsed.limit !== undefined ? { count: parsed.limit } : {}),
          },
          retryable: false,
          technicalDetail,
        };
      }
      return descriptorFromEntry(["validation", "validation.generic", false], technicalDetail);
    }
    if (err.status >= 500) {
      return descriptorFromEntry(["server", "serverBusy", true], technicalDetail);
    }
  }

  return {
    titleKey: "humanError.title.generic",
    summaryKey: fallbackKey,
    retryable: true,
    technicalDetail,
  };
}

export function formatHumanError(
  err: unknown,
  t: HumanErrorTranslateFn,
  fallbackKey: TranslationKey = "humanError.unknown",
): PresentedHumanError {
  const desc = classifyHumanError(err, fallbackKey);
  const vars: Record<string, string | number> = {};
  if (desc.summaryVars) {
    for (const [k, v] of Object.entries(desc.summaryVars)) {
      if (k === "__fieldKey" && typeof v === "string") {
        vars.field = t(v as TranslationKey);
      } else {
        vars[k] = v;
      }
    }
  }
  return {
    title: t(desc.titleKey),
    message: t(desc.summaryKey, Object.keys(vars).length > 0 ? vars : undefined),
    retryable: desc.retryable,
    technicalDetail: desc.technicalDetail,
  };
}

function stableShortHash(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36).slice(0, 6).padStart(4, "0");
}

/**
 * Derives a clean, API-safe ASCII slug from any human display name (including pure CJK/non-ASCII).
 * Supports conflict retries by appending a short numeric suffix when `attempt > 0`.
 */
export function deriveSafeSlug(
  displayName: string,
  prefix: "space" | "agent" | "item" = "item",
  attempt = 0,
): string {
  const trimmed = displayName.trim();
  const ascii = trimmed
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);

  let base = ascii;
  if (base.length < 3 || !/^[a-z]/.test(base)) {
    const hash = stableShortHash(trimmed || prefix);
    base = ascii.length > 0 ? `${prefix}-${ascii}-${hash}`.slice(0, 42) : `${prefix}-${hash}`;
  }
  base = base.replace(/-+$/g, "");
  if (attempt <= 0) return base;
  return `${base.slice(0, 40)}-${attempt + 1}`;
}
