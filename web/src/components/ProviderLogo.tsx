import type * as React from "react";
import { useState } from "react";

import { extractProviderInitial, resolveProviderLogoMode } from "@/lib/gateway-presets";
import { toneCn } from "@/lib/tone-cn";
import type { CatalogIconFrame, CatalogIconTone } from "@/types";

export const BUILTIN_LLM_LOGO_KEYS = [
  "openai",
  "anthropic",
  "google",
  "deepseek",
  "qwen",
  "mistral",
  "xai",
  "groq",
  "openrouter",
  "bedrock",
  "azure",
  "moonshot",
  "zhipu",
  "minimax",
  "ollama",
  "lmstudio",
  "vllm",
  "mlx",
  "custom",
] as const;

export const BUILTIN_CHANNEL_LOGO_KEYS = [
  "dingtalk",
  "discord",
  "slack",
  "teams",
  "telegram",
  "wechat",
  "whatsapp",
  "feishu",
  "wecom",
  "email",
] as const;

export const BUILTIN_ECOSYSTEM_LOGO_KEYS = [
  "github",
  "gitlab",
  "gitea",
  "s3",
  "r2",
  "webdav",
  "postgres",
  "kreuzberg",
  "docling",
  "mcp",
  "pi",
  "codex",
  "claude-code",
  "acp",
  "rust",
] as const;

export const ALL_BUILTIN_LOGO_KEYS = [
  ...BUILTIN_LLM_LOGO_KEYS,
  ...BUILTIN_CHANNEL_LOGO_KEYS,
  ...BUILTIN_ECOSYSTEM_LOGO_KEYS,
] as const;

export type LlmLogoKey = (typeof BUILTIN_LLM_LOGO_KEYS)[number];
export type ChannelLogoKey = (typeof BUILTIN_CHANNEL_LOGO_KEYS)[number];
export type EcosystemLogoKey = (typeof BUILTIN_ECOSYSTEM_LOGO_KEYS)[number];
export type BuiltinLogoKey = (typeof ALL_BUILTIN_LOGO_KEYS)[number];
export type ProviderLogoVariant = "mono" | "duotone";

export interface ProviderLogoProps {
  /** Display name or canonical key (e.g. "OpenAI", "deepseek", "dingtalk", "github", "mcp"). */
  name: string;
  /** Optional explicit canonical key override (takes precedence over fuzzy name matching). */
  providerKey?: string | null;
  iconPath?: string | null;
  iconTone?: CatalogIconTone | string;
  iconFrame?: CatalogIconFrame | string;
  size?: number;
  /** "mono" uses currentColor/--tone-ink; "duotone" adds a restrained <=1% --tone-accent-solid focal detail. */
  variant?: ProviderLogoVariant;
  className?: string;
}

export interface ChannelLogoProps {
  channel: string;
  name?: string;
  size?: number;
  variant?: ProviderLogoVariant;
  className?: string;
}

export interface EcosystemLogoProps {
  tool: string;
  name?: string;
  size?: number;
  variant?: ProviderLogoVariant;
  className?: string;
}

const EXACT_LOGO_ALIASES: Record<string, BuiltinLogoKey> = {
  // LLM Providers
  openai: "openai",
  "open-ai": "openai",
  open_ai: "openai",
  gpt: "openai",
  chatgpt: "openai",
  anthropic: "anthropic",
  "claude-api": "anthropic",
  google: "google",
  gemini: "google",
  "google-ai": "google",
  "google-gemini": "google",
  vertex: "google",
  "vertex-ai": "google",
  deepseek: "deepseek",
  "deep-seek": "deepseek",
  deep_seek: "deepseek",
  qwen: "qwen",
  dashscope: "qwen",
  alibaba: "qwen",
  aliyun: "qwen",
  tongyi: "qwen",
  mistral: "mistral",
  "mistral-ai": "mistral",
  xai: "xai",
  "x-ai": "xai",
  grok: "xai",
  groq: "groq",
  "groq-cloud": "groq",
  openrouter: "openrouter",
  "open-router": "openrouter",
  open_router: "openrouter",
  bedrock: "bedrock",
  aws: "bedrock",
  "aws-bedrock": "bedrock",
  "amazon-bedrock": "bedrock",
  azure: "azure",
  "azure-openai": "azure",
  azure_openai: "azure",
  "microsoft-azure": "azure",
  moonshot: "moonshot",
  "moonshot-ai": "moonshot",
  kimi: "moonshot",
  zhipu: "zhipu",
  zhipuai: "zhipu",
  "zhipu-ai": "zhipu",
  glm: "zhipu",
  bigmodel: "zhipu",
  zai: "zhipu",
  minimax: "minimax",
  "mini-max": "minimax",
  abab: "minimax",
  ollama: "ollama",
  "ollama-local": "ollama",
  lmstudio: "lmstudio",
  "lm-studio": "lmstudio",
  lm_studio: "lmstudio",
  vllm: "vllm",
  "v-llm": "vllm",
  mlx: "mlx",
  "apple-mlx": "mlx",
  custom: "custom",
  "custom-provider": "custom",
  "openai-compatible": "custom",
  compatible: "custom",

  // 7 Official IM Channels + Enterprise IM & Email
  dingtalk: "dingtalk",
  "ding-talk": "dingtalk",
  ding_talk: "dingtalk",
  dingding: "dingtalk",
  discord: "discord",
  "discord-bot": "discord",
  slack: "slack",
  "slack-app": "slack",
  "slack-bot": "slack",
  teams: "teams",
  ms_teams: "teams",
  "ms-teams": "teams",
  msteams: "teams",
  "microsoft-teams": "teams",
  telegram: "telegram",
  "telegram-bot": "telegram",
  tg: "telegram",
  wechat: "wechat",
  "wechat-clawbot": "wechat",
  wechat_clawbot: "wechat",
  weixin: "wechat",
  whatsapp: "whatsapp",
  "whatsapp-cloud": "whatsapp",
  whatsapp_cloud: "whatsapp",
  wa: "whatsapp",
  feishu: "feishu",
  lark: "feishu",
  "feishu-bot": "feishu",
  wecom: "wecom",
  wework: "wecom",
  qiwei: "wecom",
  email: "email",
  mail: "email",
  smtp: "email",
  imap: "email",

  // Cloud Storage, Code Repos & AI Tool Engines
  github: "github",
  gh: "github",
  "github-enterprise": "github",
  gitlab: "gitlab",
  gl: "gitlab",
  gitea: "gitea",
  forgejo: "gitea",
  s3: "s3",
  "aws-s3": "s3",
  "amazon-s3": "s3",
  minio: "s3",
  oss: "s3",
  r2: "r2",
  cloudflare: "r2",
  "cloudflare-r2": "r2",
  "cf-r2": "r2",
  webdav: "webdav",
  dav: "webdav",
  nextcloud: "webdav",
  postgres: "postgres",
  postgresql: "postgres",
  pg: "postgres",
  pg17: "postgres",
  kreuzberg: "kreuzberg",
  "kreuzberg-ocr": "kreuzberg",
  docling: "docling",
  "docling-parser": "docling",
  mcp: "mcp",
  "mcp-server": "mcp",
  "model-context-protocol": "mcp",
  pi: "pi",
  "pi-agent": "pi",
  "pi-mono": "pi",
  codex: "codex",
  "openai-codex": "codex",
  "codex-cli": "codex",
  "claude-code": "claude-code",
  claude_code: "claude-code",
  claudecode: "claude-code",
  claude: "claude-code",
  acp: "acp",
  "agent-client-protocol": "acp",
  rust: "rust",
  "fdbase-edge": "rust",
  fdbase_edge: "rust",
  "fdbase-node": "rust",
  fdbase_node: "rust",
  edge: "rust",
  cargo: "rust",
};

const FUZZY_LOGO_RULES: ReadonlyArray<readonly [RegExp, BuiltinLogoKey]> = [
  [/claude[\s_-]*code/i, "claude-code"],
  [/openai[\s_-]*codex|\bcodex\b/i, "codex"],
  [/\bclaude\b/i, "claude-code"],
  [/anthropic/i, "anthropic"],
  [/openai|chatgpt|\bgpt[-_\s]?[345o]/i, "openai"],
  [/gemini|vertex|\bgoogle\b/i, "google"],
  [/deep[\s_-]?seek/i, "deepseek"],
  [/qwen|dashscope|tongyi|千问|通义/i, "qwen"],
  [/mistral/i, "mistral"],
  [/\bgrok\b|\bx\.?ai\b/i, "xai"],
  [/\bgroq\b/i, "groq"],
  [/open[\s_-]?router/i, "openrouter"],
  [/bedrock/i, "bedrock"],
  [/azure/i, "azure"],
  [/moonshot|\bkimi\b|月之暗面/i, "moonshot"],
  [/zhipu|\bglm\b|bigmodel|智谱/i, "zhipu"],
  [/mini[\s_-]?max/i, "minimax"],
  [/ollama/i, "ollama"],
  [/lm[\s_-]?studio/i, "lmstudio"],
  [/vllm/i, "vllm"],
  [/\bmlx\b/i, "mlx"],
  [/ding[\s_-]?talk|钉钉/i, "dingtalk"],
  [/discord/i, "discord"],
  [/slack/i, "slack"],
  [/ms[\s_-]?teams|\bteams\b/i, "teams"],
  [/telegram/i, "telegram"],
  [/wechat|weixin|clawbot|微信/i, "wechat"],
  [/whats[\s_-]?app/i, "whatsapp"],
  [/feishu|\blark\b|飞书/i, "feishu"],
  [/wecom|wework|企微|企业微信/i, "wecom"],
  [/\bemail\b|\bsmtp\b|\bimap\b|邮件/i, "email"],
  [/github/i, "github"],
  [/gitlab/i, "gitlab"],
  [/gitea|forgejo/i, "gitea"],
  [/\bs3\b|minio/i, "s3"],
  [/cloudflare|\br2\b/i, "r2"],
  [/webdav/i, "webdav"],
  [/postgres|\bpg17\b/i, "postgres"],
  [/kreuzberg/i, "kreuzberg"],
  [/docling/i, "docling"],
  [/\bmcp\b|model context protocol/i, "mcp"],
  [/\bpi[\s_-]?(?:agent|mono)\b/i, "pi"],
  [/\bacp\b|agent client protocol/i, "acp"],
  [/fdbase[\s_-]?(?:edge|node)|\brust\b/i, "rust"],
  [/\baws\b|amazon/i, "bedrock"],
  [/custom|openai[\s_-]?compatible|自定义/i, "custom"],
];

/**
 * Resolves any provider display name, slug, IM channel id, or ecosystem tool string
 * into one of the 44 built-in crisp geometric SVG logo keys.
 */
export function resolveBuiltinLogoKey(input?: string | null): BuiltinLogoKey | null {
  const raw = (input || "").trim();
  if (!raw) return null;

  const normalized = raw
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9_\-\u4e00-\u9fff.]/g, "");

  if (normalized in EXACT_LOGO_ALIASES) {
    return EXACT_LOGO_ALIASES[normalized];
  }

  const compact = normalized.replace(/[._]/g, "-");
  if (compact in EXACT_LOGO_ALIASES) {
    return EXACT_LOGO_ALIASES[compact];
  }

  for (const [pattern, key] of FUZZY_LOGO_RULES) {
    if (pattern.test(raw)) {
      return key;
    }
  }

  return null;
}

export function hasBuiltinLogo(nameOrKey?: string | null): boolean {
  return resolveBuiltinLogoKey(nameOrKey) !== null;
}

function renderBuiltinGlyph(key: BuiltinLogoKey, variant: ProviderLogoVariant): React.ReactNode {
  const accent = variant === "duotone" ? "var(--tone-accent-solid)" : "currentColor";
  const aiAccent = variant === "duotone" ? "var(--tone-ai)" : "currentColor";
  const subtleOpacity = variant === "duotone" ? 0.32 : 0.42;

  switch (key) {
    // ── LLM Providers ─────────────────────────────────────────────────────
    case "openai":
      return (
        <g
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        >
          <path d="M12 4.1a3.6 3.6 0 0 1 6.2 2.45l-.02 2.95" />
          <path d="M18.85 8.05a3.6 3.6 0 0 1 1 6.6l-2.55 1.48" />
          <path d="M18.85 15.95a3.6 3.6 0 0 1-5.22 4.15l-2.55-1.47" />
          <path d="M12 19.9a3.6 3.6 0 0 1-6.2-2.45l.02-2.95" />
          <path d="M5.15 15.95a3.6 3.6 0 0 1-1-6.6l2.55-1.48" />
          <path d="M5.15 8.05A3.6 3.6 0 0 1 10.37 3.9l2.55 1.47" />
          <polygon
            points="12,8.7 14.85,10.35 14.85,13.65 12,15.3 9.15,13.65 9.15,10.35"
            stroke={accent}
            strokeWidth="1.4"
          />
        </g>
      );

    case "anthropic":
      return (
        <g fill="currentColor">
          <path d="M13.65 4.5h2.75l5.1 15h-2.85l-5-15Z" fill={accent} />
          <path d="M7.65 4.5h2.75l5.1 15h-2.85l-1.05-3.25H6.45L5.4 19.5H2.55l5.1-15Zm-.38 9.25h3.5L9.02 8.2l-1.75 5.55Z" />
        </g>
      );

    case "google":
      return (
        <g>
          <path
            d="M12 2.4C12.76 7.5 16.5 11.24 21.6 12C16.5 12.76 12.76 16.5 12 21.6C11.24 16.5 7.5 12.76 2.4 12C7.5 11.24 11.24 7.5 12 2.4Z"
            fill="currentColor"
          />
          {variant === "duotone" && (
            <circle cx="12" cy="12" r="2.1" fill="var(--tone-bg-surface)" />
          )}
        </g>
      );

    case "deepseek":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path
            d="M4.2 13.8c.5-4.3 4.1-7.4 8.5-7.4 2.7 0 5.1 1.2 6.7 3.2-1.4 1.2-2.6 1.5-4.2 1.3 1.4 2.6-.3 6.2-3.9 6.7-3.4.5-6.6-1-7.1-3.8Z"
            fill="currentColor"
            fillOpacity={subtleOpacity}
          />
          <path d="M16.2 7.1c1.3-1.4 2.7-1.9 4.2-1.5-.3 1.5-1 2.7-2.2 3.6" stroke={accent} />
          <circle cx="9.6" cy="11.6" r="1.15" fill={accent} stroke="none" />
        </g>
      );

    case "qwen":
      return (
        <g fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinejoin="round">
          <polygon points="12,3 19.6,7.4 19.6,16.6 12,21 4.4,16.6 4.4,7.4" />
          <path
            d="M12 7.2 15.6 12 12 16.8 8.4 12 12 7.2Z"
            fill={aiAccent}
            fillOpacity={variant === "duotone" ? 0.92 : 0.85}
            stroke="none"
          />
          <line x1="14.6" y1="14.6" x2="18.4" y2="18.4" strokeLinecap="round" />
        </g>
      );

    case "mistral":
      return (
        <g fill="currentColor">
          <rect x="3.5" y="4.5" width="3.4" height="3" rx="0.5" />
          <rect x="17.1" y="4.5" width="3.4" height="3" rx="0.5" />
          <rect x="3.5" y="7.5" width="6.8" height="3" rx="0.5" />
          <rect x="13.7" y="7.5" width="6.8" height="3" rx="0.5" />
          <rect x="3.5" y="10.5" width="17" height="3" rx="0.5" fill={accent} />
          <rect x="3.5" y="13.5" width="3.4" height="3" rx="0.5" />
          <rect x="10.3" y="13.5" width="3.4" height="3" rx="0.5" />
          <rect x="17.1" y="13.5" width="3.4" height="3" rx="0.5" />
          <rect x="3.5" y="16.5" width="3.4" height="3" rx="0.5" />
          <rect x="17.1" y="16.5" width="3.4" height="3" rx="0.5" />
        </g>
      );

    case "xai":
      return (
        <g fill="currentColor">
          <path d="M4.2 19.5 14.3 4.5h3.1L7.3 19.5H4.2Z" />
          <path d="M4.6 4.5h3.2l4.1 6.1-1.6 2.3L4.6 4.5Z" opacity="0.88" />
          <path d="M13.6 13.4 15.2 11l4.6 8.5h-3.2l-3-6.1Z" fill={accent} />
        </g>
      );

    case "groq":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="2.1"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M18.4 8.2A7.5 7.5 0 1 0 19.5 12h-6.8" />
          <circle cx="12" cy="12" r="2.2" fill={accent} stroke="none" />
        </g>
      );

    case "openrouter":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M3.5 12h4.4c1.8 0 2.8-1 3.7-2.6l1.3-2.2c.7-1.1 1.7-1.7 3.1-1.7h4" />
          <path d="M3.5 12h4.4c1.8 0 2.8 1 3.7 2.6l1.3 2.2c.7 1.1 1.7 1.7 3.1 1.7h4" />
          <path d="M17.2 3.2 20.5 5.5l-3.3 2.3" stroke={accent} />
          <path d="M17.2 16.2 20.5 18.5l-3.3 2.3" />
          <circle cx="4.2" cy="12" r="1.5" fill="currentColor" stroke="none" />
        </g>
      );

    case "bedrock":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <polygon points="12,3.2 20,7.4 12,11.6 4,7.4" fill={accent} fillOpacity={subtleOpacity} />
          <polyline points="4,12 12,16.2 20,12" />
          <polyline points="4,16.5 12,20.7 20,16.5" />
        </g>
      );

    case "azure":
      return (
        <g fill="currentColor">
          <path d="M10.4 4.2 4 17.8h4.2l5-10.6-2.8-3Z" opacity="0.82" />
          <path d="M12.6 5.6 19.8 19.2H8.4l2.2-2.7h4.9l-3.8-7.4.9-3.5Z" fill={accent} />
        </g>
      );

    case "moonshot":
      return (
        <g>
          <path
            d="M15.8 4.4a7.8 7.8 0 1 0 3.8 12.6 6.4 6.4 0 0 1-8.6-8.6 6.5 6.5 0 0 1 4.8-4Z"
            fill="currentColor"
          />
          <circle cx="17.8" cy="7.2" r="2.1" fill={accent} />
        </g>
      );

    case "zhipu":
      return (
        <g fill="currentColor">
          <path d="M4.5 5h15l-2.2 3.2H4.5V5Z" />
          <path d="M19.5 5 8.8 19H4.5L15.2 5h4.3Z" fill={accent} />
          <path d="M6.7 15.8h12.8V19H4.5l2.2-3.2Z" />
        </g>
      );

    case "minimax":
      return (
        <g fill="currentColor">
          <rect x="3.4" y="10.2" width="2.4" height="5.6" rx="1.2" opacity="0.7" />
          <rect x="7.1" y="6.8" width="2.4" height="10.4" rx="1.2" />
          <rect x="10.8" y="4.2" width="2.4" height="15.6" rx="1.2" fill={accent} />
          <rect x="14.5" y="6.8" width="2.4" height="10.4" rx="1.2" />
          <rect x="18.2" y="10.2" width="2.4" height="5.6" rx="1.2" opacity="0.7" />
        </g>
      );

    case "ollama":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M8.5 9.2V5.3a1.5 1.5 0 0 1 3 0v3.1h1V5.3a1.5 1.5 0 0 1 3 0v3.9" />
          <path d="M6.6 12.6c0-2.5 2.4-4.2 5.4-4.2s5.4 1.7 5.4 4.2v3.3c0 2.3-2.2 3.9-5.4 3.9s-5.4-1.6-5.4-3.9v-3.3Z" />
          <circle cx="9.8" cy="13.2" r="1" fill="currentColor" stroke="none" />
          <circle cx="14.2" cy="13.2" r="1" fill="currentColor" stroke="none" />
          <path d="M10.7 16.3c.7.6 1.9.6 2.6 0" stroke={accent} />
        </g>
      );

    case "lmstudio":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <rect x="3.5" y="4.5" width="17" height="15" rx="3.2" />
          <path d="M7.4 9.2v5.6h3.2" />
          <path d="M12.8 14.8V9.2l2 2.8 2-2.8v5.6" stroke={accent} />
        </g>
      );

    case "vllm":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M4.2 5.2 11.4 19h1.2l7.2-13.8" />
          <path d="M8.4 5.2 12 12.2 15.6 5.2" stroke={accent} />
        </g>
      );

    case "mlx":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <rect x="6" y="6" width="12" height="12" rx="2.4" />
          <rect x="9.3" y="9.3" width="5.4" height="5.4" rx="1" fill={accent} stroke="none" />
          <path d="M9.5 3.2V6M14.5 3.2V6M9.5 18v2.8M14.5 18v2.8M3.2 9.5H6M3.2 14.5H6M18 9.5h2.8M18 14.5h2.8" />
        </g>
      );

    case "custom":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <line x1="4" y1="7.5" x2="20" y2="7.5" />
          <line x1="4" y1="12" x2="20" y2="12" />
          <line x1="4" y1="16.5" x2="20" y2="16.5" />
          <circle cx="8.5" cy="7.5" r="2" fill="var(--tone-bg-surface)" stroke="currentColor" />
          <circle cx="15.5" cy="12" r="2" fill={accent} stroke={accent} />
          <circle cx="10.5" cy="16.5" r="2" fill="var(--tone-bg-surface)" stroke="currentColor" />
        </g>
      );

    // ── 7 Official IM Channels + Feishu / WeCom / Email ───────────────────
    case "dingtalk":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <circle cx="12" cy="12" r="8.6" />
          <path
            d="M8.1 7.6c2.7 1.3 5.5 2.1 8.4 2.4l-2.3 2.5 2.1.4-5.4 4.8.9-3.6-2.8-.4 1.3-2.4-2.2-1.2V7.6Z"
            fill={accent}
            stroke="none"
          />
        </g>
      );

    case "discord":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M8.6 6.4c2.2-.5 4.6-.5 6.8 0l1.1 1.4c1.5.7 2.7 2.4 3.2 5.4.3 1.9-.1 3.7-1.1 4.9-1.2.9-2.7 1.4-4 1.6l-.9-1.7c-1.1.2-2.3.2-3.4 0l-.9 1.7c-1.3-.2-2.8-.7-4-1.6-1-1.2-1.4-3-1.1-4.9.5-3 1.7-4.7 3.2-5.4l1.1-1.4Z" />
          <circle cx="9.4" cy="12.6" r="1.25" fill={accent} stroke="none" />
          <circle cx="14.6" cy="12.6" r="1.25" fill={accent} stroke="none" />
        </g>
      );

    case "slack":
      return (
        <g fill="currentColor">
          <rect x="10.3" y="3.5" width="2.4" height="6.8" rx="1.2" />
          <circle cx="8" cy="9.1" r="1.2" />
          <rect x="13.7" y="10.3" width="6.8" height="2.4" rx="1.2" fill={accent} />
          <circle cx="14.9" cy="8" r="1.2" fill={accent} />
          <rect x="11.3" y="13.7" width="2.4" height="6.8" rx="1.2" />
          <circle cx="16" cy="14.9" r="1.2" />
          <rect x="3.5" y="11.3" width="6.8" height="2.4" rx="1.2" opacity="0.82" />
          <circle cx="9.1" cy="16" r="1.2" opacity="0.82" />
        </g>
      );

    case "teams":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <rect x="3.5" y="7.5" width="9.5" height="9.5" rx="2" fill={accent} stroke={accent} />
          <path
            d="M6.2 10.2h4.1M8.25 10.2v4.6"
            stroke="var(--tone-ink-on-accent)"
            strokeWidth="1.5"
          />
          <circle cx="16.4" cy="8.2" r="2.1" />
          <path d="M13.2 17.5h5.2a2.2 2.2 0 0 0 2.1-2.2v-1.2a2.4 2.4 0 0 0-2.4-2.4h-2.9" />
        </g>
      );

    case "telegram":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M20.4 4.8 3.6 11.4l5.4 2.1 2.2 5.6 3-3.2 4.3 3.1 1.9-14.2Z" />
          <path d="M9 13.5 19.6 5.6" stroke={accent} />
        </g>
      );

    case "wechat":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M9.6 5.2c-3.5 0-6.2 2.2-6.2 5 0 1.5.8 2.9 2.2 3.8l-.6 2.1 2.3-1c.7.2 1.5.3 2.3.3" />
          <path
            d="M15.4 9.8c3 0 5.4 1.9 5.4 4.3 0 1.3-.7 2.5-1.9 3.3l.5 1.8-2-.9c-.6.2-1.3.3-2 .3-3 0-5.4-1.9-5.4-4.4 0-2.4 2.4-4.4 5.4-4.4Z"
            fill="currentColor"
            fillOpacity={subtleOpacity}
          />
          <circle cx="13.8" cy="13.6" r="0.95" fill={accent} stroke="none" />
          <circle cx="17" cy="13.6" r="0.95" fill={accent} stroke="none" />
        </g>
      );

    case "whatsapp":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M4.2 19.8 5.6 15.9A7.9 7.9 0 1 1 8.1 18.4l-3.9 1.4Z" />
          <path
            d="M9.3 8.9c.3-.3.7-.3 1 .1l.9 1.2c.2.3.2.7 0 1l-.5.6c.6 1.1 1.5 2 2.6 2.6l.6-.5c.3-.2.7-.2 1 0l1.2.9c.4.3.4.7.1 1-.8.9-2.2 1.1-3.5.4-1.8-.9-3.3-2.4-4.2-4.2-.7-1.3-.5-2.7.8-3.1Z"
            stroke={accent}
            strokeWidth="1.45"
          />
        </g>
      );

    case "feishu":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M4.5 7.4 11.2 10l8.3-4.6-4.5 9.1-6.2 4.9-4.3-12Z" />
          <path d="M11.2 10 15 14.5 8.8 19.4l2.4-9.4Z" fill={accent} fillOpacity={subtleOpacity} />
        </g>
      );

    case "wecom":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <rect x="3.8" y="4.8" width="14.4" height="12" rx="3" />
          <path d="M8.5 16.8 6.4 19.6l4.6-2.8" />
          <path d="M13.2 8.8h7.2M15.4 12h5" stroke={accent} />
          <circle cx="8.6" cy="10.8" r="1.2" fill="currentColor" stroke="none" />
        </g>
      );

    case "email":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <rect x="3.5" y="5.5" width="17" height="13" rx="2.4" />
          <path d="M4.4 6.8 12 12.6l7.6-5.8" stroke={accent} />
        </g>
      );

    // ── Cloud Storage, Code Repos & AI Tool Engines ───────────────────────
    case "github":
      return (
        <path
          d="M12 3.2A8.8 8.8 0 0 0 9.2 20.3c.44.08.6-.19.6-.42v-1.6c-2.45.53-2.97-1.05-2.97-1.05-.4-1.02-.98-1.29-.98-1.29-.8-.55.06-.54.06-.54.89.06 1.36.91 1.36.91.79 1.35 2.07.96 2.58.73.08-.57.31-.96.56-1.18-1.96-.22-4.02-.98-4.02-4.35 0-.96.34-1.75.91-2.36-.09-.22-.39-1.12.09-2.33 0 0 .74-.24 2.42.9a8.4 8.4 0 0 1 4.4 0c1.68-1.14 2.42-.9 2.42-.9.48 1.21.18 2.11.09 2.33.57.61.91 1.4.91 2.36 0 3.38-2.06 4.13-4.03 4.35.32.27.6.81.6 1.64v2.43c0 .24.16.51.61.42A8.8 8.8 0 0 0 12 3.2Z"
          fill="currentColor"
        />
      );

    case "gitlab":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M12 19.8 4 13.6l1.7-8.4 2.8 5.6h7l2.8-5.6 1.7 8.4-8 6.2Z" />
          <path d="M8.5 10.8 12 19.8l3.5-9H8.5Z" fill={accent} fillOpacity={subtleOpacity} />
        </g>
      );

    case "gitea":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M5.5 8.5h10.5v6.2a4.2 4.2 0 0 1-4.2 4.2H9.7a4.2 4.2 0 0 1-4.2-4.2V8.5Z" />
          <path d="M16 9.8h1.8a2.2 2.2 0 0 1 0 4.4H16" />
          <circle cx="10.8" cy="13.8" r="1.2" fill={accent} stroke="none" />
          <path d="M10.8 12.6V5.5" stroke={accent} />
        </g>
      );

    case "s3":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <ellipse cx="12" cy="6.6" rx="6.8" ry="2.6" />
          <path d="M5.2 6.6 6.8 17.6c.2 1.4 2.5 2.4 5.2 2.4s5-1 5.2-2.4l1.6-11" />
          <path d="M6.2 12.2c1.4 1 3.5 1.5 5.8 1.5s4.4-.5 5.8-1.5" stroke={accent} />
        </g>
      );

    case "r2":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M6.4 16.8h11.4a3.2 3.2 0 0 0 .4-6.38 4.8 4.8 0 0 0-9.1-1.32A3.6 3.6 0 0 0 6.4 16.8Z" />
          <line x1="5" y1="19.6" x2="19" y2="19.6" stroke={accent} />
        </g>
      );

    case "webdav":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M3.8 7.6a2 2 0 0 1 2-2h4.1l1.8 2h6.5a2 2 0 0 1 2 2v7.8a2 2 0 0 1-2 2H5.8a2 2 0 0 1-2-2V7.6Z" />
          <circle cx="12" cy="13.4" r="2.7" stroke={accent} />
          <line x1="9.4" y1="13.4" x2="14.6" y2="13.4" stroke={accent} />
        </g>
      );

    case "postgres":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <ellipse cx="12" cy="6.2" rx="6.5" ry="2.5" />
          <path d="M5.5 6.2v11.6c0 1.4 2.9 2.5 6.5 2.5s6.5-1.1 6.5-2.5V6.2" />
          <path d="M5.5 10.4c0 1.4 2.9 2.5 6.5 2.5s6.5-1.1 6.5-2.5" stroke={accent} />
          <path d="M5.5 14.3c0 1.4 2.9 2.5 6.5 2.5s6.5-1.1 6.5-2.5" />
        </g>
      );

    case "kreuzberg":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M6.2 4h7.4l4.2 4.2V20H6.2V4Z" />
          <path d="M13.6 4v4.2h4.2" />
          <line x1="4" y1="12.5" x2="20" y2="12.5" stroke={accent} strokeWidth="1.75" />
          <line x1="8.8" y1="15.8" x2="15.2" y2="15.8" />
        </g>
      );

    case "docling":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <rect x="4.2" y="4.2" width="15.6" height="15.6" rx="2.4" />
          <rect x="7.2" y="7.2" width="4.4" height="4.4" rx="0.8" fill={accent} stroke="none" />
          <line x1="13.6" y1="8.2" x2="16.8" y2="8.2" />
          <line x1="13.6" y1="10.8" x2="16.8" y2="10.8" />
          <line x1="7.2" y1="14.5" x2="16.8" y2="14.5" />
          <line x1="7.2" y1="17" x2="13.4" y2="17" />
        </g>
      );

    case "mcp":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M5.2 14.2 11.4 8a2.9 2.9 0 0 1 4.1 4.1l-4.2 4.2" />
          <path d="M8.6 17.6 14.8 11.4a2.9 2.9 0 0 1 4.1 4.1l-4.2 4.2" stroke={accent} />
          <path d="M14.2 5.2 8 11.4" />
        </g>
      );

    case "pi":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.85"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M4.8 7.4h14.4" />
          <path d="M8.6 7.4v9.8c0 1-.4 1.6-1.2 2" />
          <path d="M15.4 7.4v9.4c0 1.4.7 2.2 2 2.2" stroke={accent} />
        </g>
      );

    case "codex":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <polygon points="12,3.2 19.6,7.6 19.6,16.4 12,20.8 4.4,16.4 4.4,7.6" />
          <polyline points="8.6,9.8 11.2,12 8.6,14.2" stroke={accent} />
          <line x1="12.6" y1="14.2" x2="15.8" y2="14.2" />
        </g>
      );

    case "claude-code":
      return (
        <g fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round">
          <line x1="12" y1="3.8" x2="12" y2="8.2" stroke={accent} />
          <line x1="12" y1="15.8" x2="12" y2="20.2" />
          <line x1="3.8" y1="12" x2="8.2" y2="12" />
          <line x1="15.8" y1="12" x2="20.2" y2="12" stroke={accent} />
          <line x1="6.2" y1="6.2" x2="9.3" y2="9.3" />
          <line x1="14.7" y1="14.7" x2="17.8" y2="17.8" />
          <line x1="17.8" y1="6.2" x2="14.7" y2="9.3" />
          <line x1="9.3" y1="14.7" x2="6.2" y2="17.8" />
          <circle cx="12" cy="12" r="2" fill={accent} stroke="none" />
        </g>
      );

    case "acp":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <circle cx="6.2" cy="12" r="2.6" />
          <circle cx="17.8" cy="12" r="2.6" stroke={accent} />
          <path d="M9.6 9.8h5.2l-1.5-1.6" />
          <path d="M14.4 14.2H9.2l1.5 1.6" stroke={accent} />
        </g>
      );

    case "rust":
      return (
        <g
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <circle cx="12" cy="12" r="6.8" />
          <path d="M12 3.2V5.2M12 18.8v2M3.2 12H5.2M18.8 12h2M5.8 5.8l1.4 1.4M16.8 16.8l1.4 1.4M18.2 5.8l-1.4 1.4M7.2 16.8l-1.4 1.4" />
          <path d="M9.8 15.2V8.8h2.9a1.8 1.8 0 0 1 0 3.6H9.8m2.5 0 2.1 2.8" stroke={accent} />
        </g>
      );
  }
}

/**
 * Unified full-ecosystem brand mark component for LLM providers, 7+ IM channels,
 * cloud storage, Git hosts, and AI tool engines.
 * 100% backward compatible with external catalog iconPath assets (mono CSS mask & color img)
 * with crisp geometric 24x24 SVG vector marks and graceful initial-letter fallback.
 */
export function ProviderLogo({
  name,
  providerKey,
  iconPath,
  iconTone = "",
  iconFrame = "none",
  size = 20,
  variant = "mono",
  className,
}: ProviderLogoProps) {
  const [failedPath, setFailedPath] = useState<string | null>(null);

  const normalizedPath = (iconPath || "").trim();
  const failed = Boolean(normalizedPath) && failedPath === normalizedPath;
  const mode = resolveProviderLogoMode({ iconPath: normalizedPath, iconTone, failed });

  if (mode === "mono-mask") {
    return (
      <span
        aria-hidden="true"
        style={{ width: size, height: size }}
        className={toneCn("relative inline-flex shrink-0 items-center justify-center", className)}
      >
        <img
          src={normalizedPath}
          alt=""
          width={1}
          height={1}
          aria-hidden="true"
          onError={() => setFailedPath(normalizedPath)}
          className="pointer-events-none absolute h-0 w-0 opacity-0"
        />
        <span
          className="block h-full w-full bg-[var(--tone-ink)]"
          style={{
            maskImage: `url("${normalizedPath}")`,
            WebkitMaskImage: `url("${normalizedPath}")`,
            maskRepeat: "no-repeat",
            WebkitMaskRepeat: "no-repeat",
            maskPosition: "center",
            WebkitMaskPosition: "center",
            maskSize: "contain",
            WebkitMaskSize: "contain",
          }}
        />
      </span>
    );
  }

  if (mode === "color-img") {
    const frameClass =
      iconFrame === "light"
        ? "rounded-[var(--tone-radius-sm)] dark:bg-[var(--tone-ink)] dark:p-0.5"
        : iconFrame === "dark"
          ? "rounded-[var(--tone-radius-sm)] bg-[var(--tone-ink)] p-0.5 dark:bg-transparent dark:p-0"
          : "";

    return (
      <span
        aria-hidden="true"
        style={{ width: size, height: size }}
        className={toneCn(
          "inline-flex shrink-0 items-center justify-center overflow-hidden",
          frameClass,
          className,
        )}
      >
        <img
          src={normalizedPath}
          alt=""
          width={size}
          height={size}
          loading="lazy"
          decoding="async"
          onError={() => setFailedPath(normalizedPath)}
          className="h-full w-full object-contain select-none"
        />
      </span>
    );
  }

  const builtinKey = resolveBuiltinLogoKey(providerKey) ?? resolveBuiltinLogoKey(name);
  if (builtinKey) {
    return (
      <span
        aria-hidden="true"
        data-provider-logo={builtinKey}
        data-logo-variant={variant}
        style={{ width: size, height: size }}
        className={toneCn(
          "inline-flex shrink-0 items-center justify-center text-[var(--tone-ink)]",
          className,
        )}
      >
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className="h-full w-full"
        >
          {renderBuiltinGlyph(builtinKey, variant)}
        </svg>
      </span>
    );
  }

  return (
    <span
      aria-hidden="true"
      data-provider-logo="initial"
      style={{ width: size, height: size }}
      className={toneCn(
        "inline-flex shrink-0 items-center justify-center rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] text-[length:var(--tone-text-xs)] leading-none font-semibold text-[var(--tone-ink-secondary)] select-none",
        className,
      )}
    >
      {extractProviderInitial(name)}
    </span>
  );
}

/**
 * Convenience semantic wrapper for official IM & messaging channel logos.
 */
export function ChannelLogo({
  channel,
  name,
  size = 20,
  variant = "duotone",
  className,
}: ChannelLogoProps) {
  return (
    <ProviderLogo
      name={name || channel}
      providerKey={channel}
      size={size}
      variant={variant}
      className={className}
    />
  );
}

/**
 * Convenience semantic wrapper for cloud storage, Git hosts, and AI tool/runtime logos.
 */
export function EcosystemLogo({
  tool,
  name,
  size = 20,
  variant = "duotone",
  className,
}: EcosystemLogoProps) {
  return (
    <ProviderLogo
      name={name || tool}
      providerKey={tool}
      size={size}
      variant={variant}
      className={className}
    />
  );
}
