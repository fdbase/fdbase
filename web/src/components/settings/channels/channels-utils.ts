import type { ExtraOpsKey } from "../../../lib/locales/extra-ops.ts";
import type { TranslationKey } from "../../../lib/locales/zh-CN.ts";
import type {
  ChannelDriver,
  ChannelItem,
  ChannelKind,
  ChannelRiskLevel,
  ChannelTransport,
  ExtensionConfigSchema,
  ExtensionConfigSchemaProperty,
} from "../../../types.ts";

export interface BuiltinPreset {
  slug: string;
  driver: ChannelDriver;
  titleKey: TranslationKey;
  descKey: TranslationKey;
  badge: string;
  iconKind: "message" | "mail";
}

export interface PluginSchemaField {
  key: string;
  label: string;
  placeholder?: string;
  secret?: boolean;
  required?: boolean;
}

export interface OfficialPluginPreset {
  id: string;
  slug: string;
  provider: string;
  titleKey: ExtraOpsKey;
  descKey: ExtraOpsKey;
  cardTierKey: ExtraOpsKey;
  badge: string;
  fields: ReadonlyArray<PluginSchemaField>;
}

export interface ChannelCredentialDraft {
  driver: ChannelDriver;
  appId: string;
  appSecret: string;
  corpId: string;
  agentId: string;
  wecomSecret: string;
  emailPreset: string;
  emailUser: string;
  emailPass: string;
  imapHost: string;
  smtpHost: string;
  oauthClientId: string;
  oauthClientSecret: string;
  oauthRefreshToken: string;
}

export interface ChannelUrlLocation {
  protocol: string;
  host: string;
  origin: string;
}

export interface CatalogChannelEntry {
  slug: string;
  provider?: string;
  config_schema?: ExtensionConfigSchema;
}

export const BUILTIN_PRESETS: ReadonlyArray<BuiltinPreset> = [
  {
    slug: "feishu-main",
    driver: "feishu_larkws",
    titleKey: "settings.channels.feishu.name",
    descKey: "settings.channels.feishu.desc",
    badge: "larkws",
    iconKind: "message",
  },
  {
    slug: "wecom-main",
    driver: "wecom_openws",
    titleKey: "settings.channels.wecom.name",
    descKey: "settings.channels.wecom.desc",
    badge: "openws",
    iconKind: "message",
  },
  {
    slug: "corp-email",
    driver: "email_imap_smtp",
    titleKey: "settings.channels.email.name",
    descKey: "settings.channels.email.desc",
    badge: "IMAP·SMTP",
    iconKind: "mail",
  },
];

// Mirrors plugins/channel-*/fdbase-extension.json manifests (7/7 official Tier C Sidecars)
export const OFFICIAL_PLUGIN_PRESETS: ReadonlyArray<OfficialPluginPreset> = [
  {
    id: "fdbase.channel-dingtalk",
    slug: "channel-dingtalk",
    provider: "dingtalk",
    titleKey: "ops.settings.channels.plugin.dingtalk.name",
    descKey: "ops.settings.channels.plugin.dingtalk.desc",
    cardTierKey: "ops.settings.channels.cardTier.native",
    badge: "ActionCard",
    fields: [
      { key: "app_key", label: "AppKey / Client ID", required: true },
      { key: "app_secret", label: "AppSecret / Client Secret", secret: true, required: true },
      {
        key: "robot_webhook_url",
        label: "Robot Webhook URL",
        placeholder: "https://oapi.dingtalk.com/robot/send?access_token=...",
      },
      { key: "robot_sign_secret", label: "Robot Signing Secret (SEC...)", secret: true },
    ],
  },
  {
    id: "fdbase.channel-discord",
    slug: "channel-discord",
    provider: "discord",
    titleKey: "ops.settings.channels.plugin.discord.name",
    descKey: "ops.settings.channels.plugin.discord.desc",
    cardTierKey: "ops.settings.channels.cardTier.native",
    badge: "Embed",
    fields: [
      { key: "bot_token", label: "Discord Bot Token", secret: true, required: true },
      {
        key: "public_key",
        label: "Application Public Key (Ed25519)",
        secret: true,
        required: true,
      },
      { key: "application_id", label: "Application ID" },
      { key: "default_channel_id", label: "Default Channel ID" },
    ],
  },
  {
    id: "fdbase.channel-slack",
    slug: "channel-slack",
    provider: "slack",
    titleKey: "ops.settings.channels.plugin.slack.name",
    descKey: "ops.settings.channels.plugin.slack.desc",
    cardTierKey: "ops.settings.channels.cardTier.native",
    badge: "Block Kit",
    fields: [
      {
        key: "bot_token",
        label: "Bot User OAuth Token (xoxb-...)",
        secret: true,
        required: true,
      },
      { key: "signing_secret", label: "Slack Signing Secret", secret: true, required: true },
      { key: "app_token", label: "App-Level Token (xapp-..., Socket Mode)", secret: true },
      { key: "default_channel", label: "Default Channel ID", placeholder: "C01234567" },
    ],
  },
  {
    id: "fdbase.channel-teams",
    slug: "channel-teams",
    provider: "teams",
    titleKey: "ops.settings.channels.plugin.teams.name",
    descKey: "ops.settings.channels.plugin.teams.desc",
    cardTierKey: "ops.settings.channels.cardTier.native",
    badge: "Adaptive 1.5",
    fields: [
      { key: "app_id", label: "Microsoft App ID", required: true },
      { key: "app_password", label: "Microsoft App Password", secret: true, required: true },
      { key: "tenant_id", label: "Microsoft Entra Tenant ID", required: true },
      { key: "default_conversation_id", label: "Default Conversation ID" },
    ],
  },
  {
    id: "fdbase.channel-telegram",
    slug: "channel-telegram",
    provider: "telegram",
    titleKey: "ops.settings.channels.plugin.telegram.name",
    descKey: "ops.settings.channels.plugin.telegram.desc",
    cardTierKey: "ops.settings.channels.cardTier.inline",
    badge: "InlineBtn",
    fields: [
      { key: "bot_token", label: "Telegram Bot Token (@BotFather)", secret: true, required: true },
      { key: "webhook_secret_token", label: "Webhook Secret Token", secret: true },
      { key: "default_chat_id", label: "Default Chat ID" },
    ],
  },
  {
    id: "fdbase.channel-wechat-clawbot",
    slug: "channel-wechat-clawbot",
    provider: "wechat_clawbot",
    titleKey: "ops.settings.channels.plugin.wechat_clawbot.name",
    descKey: "ops.settings.channels.plugin.wechat_clawbot.desc",
    cardTierKey: "ops.settings.channels.cardTier.degraded",
    badge: "1v1 ClawBot",
    fields: [
      { key: "clawbot_app_id", label: "Official ClawBot App ID", required: true },
      { key: "clawbot_api_token", label: "ClawBot API Access Token", secret: true, required: true },
      {
        key: "pwa_sign_secret",
        label: "Mobile PWA Link HMAC Secret",
        secret: true,
        required: true,
      },
      { key: "webhook_signing_secret", label: "Webhook HMAC Signing Secret", secret: true },
    ],
  },
  {
    id: "fdbase.channel-whatsapp-cloud",
    slug: "channel-whatsapp-cloud",
    provider: "whatsapp_cloud",
    titleKey: "ops.settings.channels.plugin.whatsapp_cloud.name",
    descKey: "ops.settings.channels.plugin.whatsapp_cloud.desc",
    cardTierKey: "ops.settings.channels.cardTier.inline",
    badge: "Cloud API",
    fields: [
      { key: "access_token", label: "Meta Graph API Access Token", secret: true, required: true },
      { key: "app_secret", label: "Meta App Secret", secret: true, required: true },
      { key: "verify_token", label: "Webhook Verify Token", secret: true, required: true },
      { key: "phone_number_id", label: "WhatsApp Phone Number ID", required: true },
    ],
  },
];

export function resolveChannelLogoKey(input: {
  driver?: string;
  slug?: string;
  name?: string;
}): string {
  const hint = `${input.driver || ""} ${input.slug || ""} ${input.name || ""}`.toLowerCase();
  if (hint.includes("feishu") || hint.includes("lark")) return "feishu";
  if (hint.includes("wecom")) return "wecom";
  if (hint.includes("email") || hint.includes("imap") || hint.includes("smtp")) return "email";
  if (hint.includes("dingtalk")) return "dingtalk";
  if (hint.includes("discord")) return "discord";
  if (hint.includes("slack")) return "slack";
  if (hint.includes("teams")) return "teams";
  if (hint.includes("telegram")) return "telegram";
  if (hint.includes("whatsapp")) return "whatsapp";
  if (hint.includes("wechat") || hint.includes("clawbot")) return "wechat";
  return input.slug || input.driver || "slack";
}

export function getPluginUrls(
  slug = "<slug>",
  locationOverride?: ChannelUrlLocation | null,
): { wsUrl: string; webhookUrl: string } {
  const loc =
    locationOverride !== undefined
      ? locationOverride
      : typeof window !== "undefined"
        ? window.location
        : null;
  if (!loc) {
    return {
      wsUrl: `ws://127.0.0.1:8080/api/v1/channels/plugins/${slug}/ws`,
      webhookUrl: `http://127.0.0.1:8080/api/v1/channels/plugins/${slug}/events`,
    };
  }
  const wsProto = loc.protocol === "https:" ? "wss:" : "ws:";
  return {
    wsUrl: `${wsProto}//${loc.host}/api/v1/channels/plugins/${slug}/ws`,
    webhookUrl: `${loc.origin}/api/v1/channels/plugins/${slug}/events`,
  };
}

export function presetFallbackSchema(preset: OfficialPluginPreset): ExtensionConfigSchema {
  const properties: Record<string, ExtensionConfigSchemaProperty> = {};
  const required: string[] = [];
  for (const field of preset.fields) {
    properties[field.key] = {
      type: "string",
      title: field.label,
      ...(field.placeholder ? { description: field.placeholder } : {}),
      ...(field.secret ? { format: "password", "x-secret": true } : {}),
    };
    if (field.required) {
      required.push(field.key);
    }
  }
  return { type: "object", required, properties };
}

export function findOfficialPluginPreset(ch: ChannelItem): OfficialPluginPreset | null {
  const manifestProvider =
    typeof ch.manifest_json?.provider === "string" ? ch.manifest_json.provider : "";
  return (
    OFFICIAL_PLUGIN_PRESETS.find(
      (p) =>
        (manifestProvider && p.provider === manifestProvider) ||
        ch.slug === p.slug ||
        ch.slug.startsWith(`${p.slug}-`),
    ) ?? null
  );
}

export function resolveActivePluginSchema(
  activePluginPreset: OfficialPluginPreset | null,
  catalogSchemas: Record<string, ExtensionConfigSchema>,
  editingChannel: ChannelItem | null,
): ExtensionConfigSchema | null {
  if (activePluginPreset) {
    return (
      catalogSchemas[activePluginPreset.slug] ??
      catalogSchemas[activePluginPreset.provider] ??
      presetFallbackSchema(activePluginPreset)
    );
  }
  const rawSchema = editingChannel?.manifest_json?.configSchema;
  if (rawSchema && typeof rawSchema === "object" && !Array.isArray(rawSchema)) {
    return rawSchema as ExtensionConfigSchema;
  }
  return null;
}

export function indexCatalogChannelSchemas(
  channels?: ReadonlyArray<CatalogChannelEntry>,
): Record<string, ExtensionConfigSchema> {
  const map: Record<string, ExtensionConfigSchema> = {};
  for (const ch of channels ?? []) {
    if (ch.config_schema) {
      map[ch.slug] = ch.config_schema;
      if (typeof ch.provider === "string" && ch.provider) {
        map[ch.provider] = ch.config_schema;
      }
    }
  }
  return map;
}

export function nextAvailableSlug(
  base: string,
  channels: ReadonlyArray<Pick<ChannelItem, "slug">>,
): string {
  const existingCount = channels.filter(
    (c) => c.slug === base || c.slug.startsWith(`${base}-`),
  ).length;
  return existingCount === 0 ? base : `${base}-${existingCount + 1}`;
}

export function resolveEmailPresetHosts(
  preset: string,
): { imapHost: string; smtpHost: string } | null {
  if (preset === "gmail") {
    return { imapHost: "imap.gmail.com", smtpHost: "smtp.gmail.com" };
  }
  if (preset === "microsoft365") {
    return { imapHost: "outlook.office365.com", smtpHost: "smtp.office365.com" };
  }
  return null;
}

export function resolveChannelKindForCreate(
  driver: ChannelDriver,
  riskLevel: ChannelRiskLevel,
): ChannelKind {
  if (driver !== "plugin") return "official_builtin";
  return riskLevel === "unofficial_bridge" ? "external_plugin" : "official_plugin";
}

export function collectChannelCredentials(
  draft: ChannelCredentialDraft,
  pluginStringValues?: Record<string, string>,
): Record<string, string> {
  const credentials: Record<string, string> = {};
  if (draft.driver === "feishu_larkws") {
    if (draft.appId.trim()) credentials.app_id = draft.appId.trim();
    if (draft.appSecret.trim()) credentials.app_secret = draft.appSecret.trim();
  } else if (draft.driver === "wecom_openws" || draft.driver === "wecom_app") {
    if (draft.corpId.trim()) credentials.corp_id = draft.corpId.trim();
    if (draft.agentId.trim()) credentials.agent_id = draft.agentId.trim();
    if (draft.wecomSecret.trim()) credentials.secret = draft.wecomSecret.trim();
  } else if (draft.driver === "email_imap_smtp" || draft.driver === "email_oauth2") {
    if (draft.emailPreset && draft.emailPreset !== "generic") {
      credentials.provider_preset = draft.emailPreset;
    }
    if (draft.emailUser.trim()) credentials.username = draft.emailUser.trim();
    if (draft.imapHost.trim()) credentials.imap_host = draft.imapHost.trim();
    if (draft.smtpHost.trim()) credentials.smtp_host = draft.smtpHost.trim();
    if (draft.driver === "email_imap_smtp") {
      if (draft.emailPass.trim()) credentials.password = draft.emailPass.trim();
    } else {
      if (draft.oauthClientId.trim()) credentials.oauth_client_id = draft.oauthClientId.trim();
      if (draft.oauthClientSecret.trim()) {
        credentials.oauth_client_secret = draft.oauthClientSecret.trim();
      }
      if (draft.oauthRefreshToken.trim()) {
        credentials.oauth_refresh_token = draft.oauthRefreshToken.trim();
      }
    }
  } else if (draft.driver === "plugin" && pluginStringValues) {
    Object.assign(credentials, pluginStringValues);
  }
  return credentials;
}

export function buildChannelMetaParts(
  ch: Pick<
    ChannelItem,
    "driver" | "transport" | "slug" | "credentials_masked" | "webhook_secret_masked"
  >,
  formatters: {
    credMasked: (mask: string) => string;
    secretMasked: (mask: string) => string;
  },
): string[] {
  return [
    ch.driver,
    ch.transport,
    ch.slug,
    ch.credentials_masked ? formatters.credMasked(ch.credentials_masked) : null,
    ch.webhook_secret_masked ? formatters.secretMasked(ch.webhook_secret_masked) : null,
  ].filter((part): part is string => Boolean(part));
}

export function buildChannelCopyTarget(
  transport: ChannelTransport,
  urls: { wsUrl: string; webhookUrl: string },
): { url: string; kind: "ws" | "webhook" } | null {
  if (transport === "reverse_ws") return { url: urls.wsUrl, kind: "ws" };
  if (transport === "webhook") return { url: urls.webhookUrl, kind: "webhook" };
  return null;
}
