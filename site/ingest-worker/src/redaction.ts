/**
 * Defense-in-depth sensitive data redactor aligned 100% with
 * fdbase/docs/contracts/diagnostics-redaction-golden.json (ADR-0009).
 */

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
const RE_UNIX_HOME = /\/(?:Users|home)\/[^/\s"'`<>)}\]\\]+\/?/g;
const RE_WIN_HOME = /[A-Za-z]:\\Users\\[^\\\s"'`<>)}\]\\]+(?:\\|(?=$|[^A-Za-z0-9._-]))/g;
const RE_AWS_ACCESS_KEY = /\bAKIA[0-9A-Z]{16}\b/g;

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
  if (out.includes("AKIA")) out = out.replace(RE_AWS_ACCESS_KEY, "[REDACTED_AWS_ACCESS_KEY]");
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
