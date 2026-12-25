export interface ClientCrashFrame {
  file?: string;
  fn?: string;
  line?: number;
  col?: number;
}

export interface ClientCrashBreadcrumb {
  ts: string;
  cat: string;
  msg: string;
}

export interface ClientCrashReportInput {
  crash_id?: string;
  client?: "web" | "desktop";
  app_version?: string;
  os?: string;
  os_version?: string;
  arch?: string;
  fatal?: boolean;
  source?: string;
  error: {
    type: string;
    message: string;
    frames?: ClientCrashFrame[];
  };
  breadcrumbs?: ClientCrashBreadcrumb[];
  user_note?: string;
  contact?: string;
  triggered_by?: "user_confirmed" | "auto_background";
}

const MAX_BREADCRUMBS = 20;
const MAX_FRAMES = 20;

const RE_PRIVATE_KEY =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const RE_CONN_URI =
  /\b(postgres(?:ql)?|mysql|mariadb|redis|rediss|mongodb(?:\+srv)?|amqps?):\/\/[^\s"'`<>)}\]\\]+/gi;
const RE_HTTP_USERINFO = /\b(https?:\/\/)[^:\s/@"'`]+:[^@\s/@"'`]+@/gi;
const RE_ENV_SECRET =
  /\b(FDBASE_MASTER_KEY(?:_PREV)?|FDBASE_DATABASE(?:_DIRECT)?_URL|DATABASE(?:_DIRECT)?_URL|FDBASE_S3_SECRET(?:_ACCESS)?_KEY|FDBASE_CLUSTER_SECRET|FDBASE_SETUP_TOKEN|FDBASE_BOOTSTRAP_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|DEEPSEEK_API_KEY|OPENROUTER_API_KEY|AWS_SECRET_ACCESS_KEY|POSTGRES_PASSWORD|PGPASSWORD)\s*([:=])\s*("[^"]*"|'[^']*'|[^\s,;}]+)/gi;
const RE_ENC_CIPHERTEXT = /\benc:v1:[A-Za-z0-9_.:+/-]+/g;
const RE_SK_KEY = /\bsk-[A-Za-z0-9_-]{8,}/g;
const RE_FDB_TOKEN = /\bfdb_[A-Za-z0-9_-]{6,}/g;
const RE_GH_TOKEN = /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{10,}/g;
const RE_GOOGLE_KEY = /\bAIza[0-9A-Za-z_-]{20,}/g;
const RE_SLACK_TOKEN = /\bxox[baprs]-[0-9A-Za-z-]{10,}/g;
const RE_BEARER = /\b(Bearer)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const RE_BASIC = /\b(Basic)\s+[A-Za-z0-9+/=]{8,}/gi;
const RE_ARGON2 = /\$argon2(?:id|i|d)\$[^\s"'`<>}]+/g;
const RE_BCRYPT = /\$2[aby]\$[0-9]{2}\$[./A-Za-z0-9]{53}/g;
const RE_JWT = /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
const RE_JSON_SECRET_OBJ = /("(?:credentials?|secrets?)"\s*:\s*)\{[^{}]*\}/gi;
const RE_JSON_SECRET_FIELD =
  /("(?:[^"]*(?:password|passwd|secret|api_?key|credentials?|private_?key|master_?key|access_?key|auth_?token|refresh_?token|access_?token|session_?token|run_?token|api_?token|webhook_?secret|hmac_?secret|dsn|authorization|cookie|token_?hash)[^"]*|token)"\s*:\s*)"(?:\\.|[^"\\])*"/gi;
const RE_UNIX_HOME = /\/(?:Users|home)\/[^/\s"'`<>)}\]\\]+\//g;
const RE_WIN_HOME = /[A-Za-z]:\\Users\\[^\\\s"'`<>)}\]\\]+\\/g;

/**
 * Redacts credentials, tokens, DSNs, ciphertexts, private keys, and local home directory paths.
 * Must stay 100% aligned with docs/contracts/diagnostics-redaction-golden.json.
 */
export function redactSensitiveText(input: string): string {
  if (!input) return input;
  let out = input;
  if (out.includes("-----BEGIN ")) {
    out = out.replace(RE_PRIVATE_KEY, "[REDACTED_PRIVATE_KEY]");
  }
  if (out.includes("://")) {
    out = out.replace(RE_CONN_URI, "$1://[REDACTED_DSN]");
    if (out.includes("@")) {
      out = out.replace(RE_HTTP_USERINFO, "$1[REDACTED_CREDENTIALS]@");
    }
  }
  out = out.replace(RE_ENV_SECRET, "$1$2[REDACTED]");
  if (out.includes("enc:v1:")) out = out.replace(RE_ENC_CIPHERTEXT, "[REDACTED_CIPHERTEXT]");
  if (out.includes("sk-")) out = out.replace(RE_SK_KEY, "[REDACTED_API_KEY]");
  if (out.includes("fdb_")) out = out.replace(RE_FDB_TOKEN, "[REDACTED_FDBASE_TOKEN]");
  if (out.includes("_")) out = out.replace(RE_GH_TOKEN, "[REDACTED_TOKEN]");
  if (out.includes("AIza")) out = out.replace(RE_GOOGLE_KEY, "[REDACTED_API_KEY]");
  if (out.includes("xox")) out = out.replace(RE_SLACK_TOKEN, "[REDACTED_TOKEN]");
  out = out.replace(RE_BEARER, "$1 [REDACTED]");
  out = out.replace(RE_BASIC, "$1 [REDACTED]");
  if (out.includes("$")) {
    out = out.replace(RE_ARGON2, "[REDACTED_HASH]").replace(RE_BCRYPT, "[REDACTED_HASH]");
  }
  if (out.includes("eyJ")) out = out.replace(RE_JWT, "[REDACTED_JWT]");
  if (out.includes(":") && out.includes('"')) {
    out = out.replace(RE_JSON_SECRET_OBJ, '$1"[REDACTED]"');
    out = out.replace(RE_JSON_SECRET_FIELD, '$1"[REDACTED]"');
  }
  if (out.includes("/Users/") || out.includes("/home/")) {
    out = out.replace(RE_UNIX_HOME, "<HOME>/");
  }
  if (out.includes(":\\Users\\")) {
    out = out.replace(RE_WIN_HOME, "<HOME>\\");
  }
  return out;
}

const breadcrumbs: ClientCrashBreadcrumb[] = [];

export function recordBreadcrumb(cat: string, msg: string): void {
  breadcrumbs.push({
    ts: new Date().toISOString(),
    cat: cat.slice(0, 32),
    msg: redactSensitiveText(msg).slice(0, 240),
  });
  if (breadcrumbs.length > MAX_BREADCRUMBS) {
    breadcrumbs.splice(0, breadcrumbs.length - MAX_BREADCRUMBS);
  }
}

export function getBreadcrumbs(): ClientCrashBreadcrumb[] {
  return breadcrumbs.slice();
}

export function clearBreadcrumbs(): void {
  breadcrumbs.length = 0;
}

export function parseStackFrames(stack?: string): ClientCrashFrame[] {
  if (!stack) return [];
  const frames: ClientCrashFrame[] = [];
  const lines = stack.split("\n");
  for (const rawLine of lines) {
    if (frames.length >= MAX_FRAMES) break;
    const line = rawLine.trim();
    if (!line) continue;
    // Match Chrome/V8: "at fn (file:line:col)" or "at file:line:col"
    const v8 = line.match(/^at\s+(?:(.+?)\s+\()?(.+?):(\d+):(\d+)\)?$/);
    if (v8) {
      frames.push({
        fn: redactSensitiveText(v8[1] || "<anonymous>").slice(0, 160),
        file: redactSensitiveText(v8[2] || "").slice(0, 240),
        line: Number(v8[3]) || undefined,
        col: Number(v8[4]) || undefined,
      });
      continue;
    }
    // Match Firefox/Safari: "fn@file:line:col"
    const gecko = line.match(/^([^@]*)@(.+?):(\d+):(\d+)$/);
    if (gecko) {
      frames.push({
        fn: redactSensitiveText(gecko[1] || "<anonymous>").slice(0, 160),
        file: redactSensitiveText(gecko[2] || "").slice(0, 240),
        line: Number(gecko[3]) || undefined,
        col: Number(gecko[4]) || undefined,
      });
    }
  }
  return frames;
}

export function generateClientUuid(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `fb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function detectBrowserOs(): string {
  if (typeof navigator === "undefined") return "browser";
  const ua = navigator.userAgent || "";
  if (/Mac OS X|Macintosh/i.test(ua)) return "macos";
  if (/Windows/i.test(ua)) return "windows";
  if (/Android/i.test(ua)) return "android";
  if (/iPhone|iPad|iOS/i.test(ua)) return "ios";
  if (/Linux/i.test(ua)) return "linux";
  return "browser";
}

export function buildClientCrashPayload(params: {
  crashId?: string;
  error: unknown;
  source: string;
  fatal?: boolean;
  userNote?: string;
  contact?: string;
  triggeredBy?: "user_confirmed" | "auto_background";
}): ClientCrashReportInput {
  const errObj = params.error instanceof Error ? params.error : null;
  const errType = errObj?.name || "Error";
  const errMsg = errObj?.message || String(params.error || "Unknown error");
  const isDesktop =
    typeof window !== "undefined" &&
    Boolean((window as unknown as Record<string, unknown>).fdbaseDesktop);

  return {
    crash_id: params.crashId || generateClientUuid(),
    client: isDesktop ? "desktop" : "web",
    os: detectBrowserOs(),
    fatal: params.fatal ?? true,
    source: params.source,
    error: {
      type: redactSensitiveText(errType).slice(0, 100),
      message: redactSensitiveText(errMsg).slice(0, 800),
      frames: parseStackFrames(errObj?.stack),
    },
    breadcrumbs: getBreadcrumbs(),
    user_note: params.userNote ? redactSensitiveText(params.userNote).slice(0, 2000) : undefined,
    contact: params.contact ? params.contact.trim().slice(0, 160) : undefined,
    triggered_by: params.triggeredBy ?? "auto_background",
  };
}

let lastAutoSentKey = "";
let lastAutoSentAt = 0;

/**
 * Best-effort submission to /api/v1/ops/crashes. Never throws so crash capture never loops.
 */
export async function sendClientCrashReport(
  payload: ClientCrashReportInput,
): Promise<{ ok: boolean; crashId: string; offline?: boolean; forwarded?: boolean }> {
  const crashId = payload.crash_id || generateClientUuid();
  try {
    const res = await fetch("/api/v1/ops/crashes", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...payload, crash_id: crashId }),
    });
    if (!res.ok) {
      return { ok: false, crashId };
    }
    const data = (await res.json().catch(() => ({}))) as {
      crash_id?: string;
      offline?: boolean;
      forwarded?: boolean;
    };
    return {
      ok: true,
      crashId: data.crash_id || crashId,
      offline: Boolean(data.offline),
      forwarded: Boolean(data.forwarded),
    };
  } catch {
    return { ok: false, crashId };
  }
}

let globalCaptureInstalled = false;

export function installGlobalCrashCapture(): void {
  if (globalCaptureInstalled || typeof window === "undefined") return;
  globalCaptureInstalled = true;

  const sendThrottled = (error: unknown, source: string) => {
    const payload = buildClientCrashPayload({
      error,
      source,
      fatal: false,
      triggeredBy: "auto_background",
    });
    const dedupeKey = `${source}:${payload.error.type}:${payload.error.message.slice(0, 80)}`;
    const now = Date.now();
    if (dedupeKey === lastAutoSentKey && now - lastAutoSentAt < 15_000) {
      return;
    }
    lastAutoSentKey = dedupeKey;
    lastAutoSentAt = now;
    void sendClientCrashReport(payload);
  };

  window.addEventListener("error", (ev) => {
    recordBreadcrumb("error", ev.message || "window.error");
    sendThrottled(
      ev.error ?? new Error(ev.message || "Unhandled window error"),
      "web_window_error",
    );
  });

  window.addEventListener("unhandledrejection", (ev) => {
    recordBreadcrumb("promise", String(ev.reason || "unhandledrejection"));
    sendThrottled(ev.reason, "web_unhandled_rejection");
  });
}
