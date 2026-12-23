import { Activity, Mail, MessageSquare, Pencil, Plug, Plus, Trash2 } from "lucide-react";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api } from "@/api";
import { ChannelLogo } from "@/components/ProviderLogo";
import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneAccordion, type ToneAccordionItem } from "@/components/ui/accordion";
import { ToneAlert } from "@/components/ui/alert";
import { ToneAnimatedItem, ToneAnimatedList } from "@/components/ui/animated-list";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneListCell, ToneListGroup } from "@/components/ui/list-cell";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneStatefulButton } from "@/components/ui/stateful-button";
import { ToneSwitch } from "@/components/ui/switch";
import { toneToast } from "@/components/ui/toaster";
import { ChannelsBridgeIllustration } from "@/components/visuals/WorkspaceIllustrations";
import { useOpsT } from "@/lib/api-ops";
import type { ChannelDiagnosticSnapshot } from "@/lib/api-settings-ops";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { ExtraOpsKey } from "@/lib/locales/extra-ops";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import type {
  ChannelDriver,
  ChannelItem,
  ChannelKind,
  ChannelRiskLevel,
  ChannelTestResult,
  ChannelTransport,
  ExtensionConfigSchema,
  ExtensionConfigSchemaProperty,
} from "@/types";

import {
  buildInitialSchemaValues,
  collectSchemaStringValues,
  ConfigSchemaForm,
  type SchemaFormValues,
} from "./dev-studio/ConfigSchemaForm";

export interface SettingsChannelsTabProps {
  refreshTick?: number;
}

interface BuiltinPreset {
  slug: string;
  driver: ChannelDriver;
  titleKey: TranslationKey;
  descKey: TranslationKey;
  badge: string;
  icon: typeof MessageSquare;
}

interface PluginSchemaField {
  key: string;
  label: string;
  placeholder?: string;
  secret?: boolean;
  required?: boolean;
}

interface OfficialPluginPreset {
  id: string;
  slug: string;
  provider: string;
  titleKey: ExtraOpsKey;
  descKey: ExtraOpsKey;
  cardTierKey: ExtraOpsKey;
  badge: string;
  fields: ReadonlyArray<PluginSchemaField>;
}

const BUILTIN_PRESETS: ReadonlyArray<BuiltinPreset> = [
  {
    slug: "feishu-main",
    driver: "feishu_larkws",
    titleKey: "settings.channels.feishu.name",
    descKey: "settings.channels.feishu.desc",
    badge: "larkws",
    icon: MessageSquare,
  },
  {
    slug: "wecom-main",
    driver: "wecom_openws",
    titleKey: "settings.channels.wecom.name",
    descKey: "settings.channels.wecom.desc",
    badge: "openws",
    icon: MessageSquare,
  },
  {
    slug: "corp-email",
    driver: "email_imap_smtp",
    titleKey: "settings.channels.email.name",
    descKey: "settings.channels.email.desc",
    badge: "IMAP·SMTP",
    icon: Mail,
  },
];

// Mirrors plugins/channel-*/fdbase-extension.json manifests (7/7 official Tier C Sidecars)
const OFFICIAL_PLUGIN_PRESETS: ReadonlyArray<OfficialPluginPreset> = [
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

function resolveChannelLogoKey(input: { driver?: string; slug?: string; name?: string }): string {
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

function getPluginUrls(slug = "<slug>"): { wsUrl: string; webhookUrl: string } {
  if (typeof window === "undefined") {
    return {
      wsUrl: `ws://127.0.0.1:8080/api/v1/channels/plugins/${slug}/ws`,
      webhookUrl: `http://127.0.0.1:8080/api/v1/channels/plugins/${slug}/events`,
    };
  }
  const wsProto = window.location.protocol === "https:" ? "wss:" : "ws:";
  const host = window.location.host;
  const origin = window.location.origin;
  return {
    wsUrl: `${wsProto}//${host}/api/v1/channels/plugins/${slug}/ws`,
    webhookUrl: `${origin}/api/v1/channels/plugins/${slug}/events`,
  };
}

function presetFallbackSchema(preset: OfficialPluginPreset): ExtensionConfigSchema {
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

function findOfficialPluginPreset(ch: ChannelItem): OfficialPluginPreset | null {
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

export function SettingsChannelsTab({ refreshTick = 0 }: SettingsChannelsTabProps) {
  const { locale, toneLocale, t } = useI18n();
  const isZh = locale === "zh-CN";
  const tOps = useOpsT();

  const [channels, setChannels] = useState<ChannelItem[]>([]);
  const [catalogDialogOpen, setCatalogDialogOpen] = useState(false);
  const [localRefreshTick, setLocalRefreshTick] = useState(0);
  const [loadedTick, setLoadedTick] = useState(-1);
  const effectiveRefreshTick = refreshTick + localRefreshTick;
  const loading = loadedTick !== effectiveRefreshTick;
  const [error, setError] = useState<string | null>(null);

  // Add / Edit channel dialog state
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingChannel, setEditingChannel] = useState<ChannelItem | null>(null);
  const [activePluginPreset, setActivePluginPreset] = useState<OfficialPluginPreset | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [formKind, setFormKind] = useState<ChannelKind>("official_builtin");
  const [formDriver, setFormDriver] = useState<ChannelDriver>("feishu_larkws");
  const [formTransport, setFormTransport] = useState<ChannelTransport>("builtin");
  const [formRiskLevel, setFormRiskLevel] = useState<ChannelRiskLevel>("official_api");
  const [formRiskAck, setFormRiskAck] = useState(false);
  const [formName, setFormName] = useState("");
  const [formSlug, setFormSlug] = useState("");
  const [formEndpointUrl, setFormEndpointUrl] = useState("");
  const [formWebhookSecret, setFormWebhookSecret] = useState("");

  // Builtin driver fields (aligned with server/internal/core/channels/drivers_builtin.go)
  const [formAppId, setFormAppId] = useState("");
  const [formAppSecret, setFormAppSecret] = useState("");
  const [formCorpId, setFormCorpId] = useState("");
  const [formAgentId, setFormAgentId] = useState("");
  const [formWecomSecret, setFormWecomSecret] = useState("");
  const [formEmailPreset, setFormEmailPreset] = useState("generic");
  const [formEmailUser, setFormEmailUser] = useState("");
  const [formEmailPass, setFormEmailPass] = useState("");
  const [formImapHost, setFormImapHost] = useState("");
  const [formSmtpHost, setFormSmtpHost] = useState("");
  const [formOauthClientId, setFormOauthClientId] = useState("");
  const [formOauthClientSecret, setFormOauthClientSecret] = useState("");
  const [formOauthRefreshToken, setFormOauthRefreshToken] = useState("");

  // Official plugin schema field values & server-backed configSchema catalog
  const [pluginFields, setPluginFields] = useState<SchemaFormValues>({});
  const [catalogSchemas, setCatalogSchemas] = useState<Record<string, ExtensionConfigSchema>>({});

  // Per-channel toggle / test / delete state
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<
    Record<string, ChannelTestResult & Partial<ChannelDiagnosticSnapshot>>
  >({});
  const [pendingDelete, setPendingDelete] = useState<ChannelItem | null>(null);
  const [deleting, setDeleting] = useState(false);

  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  const loadChannels = useCallback(async () => {
    setError(null);
    setLocalRefreshTick((n) => n + 1);
  }, []);

  useEffect(() => {
    let active = true;
    const tick = effectiveRefreshTick;
    api
      .listChannels()
      .then((list) => {
        if (!active) return;
        setChannels(list);
        setError(null);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setError(formatHumanError(err, tRef.current, "settings.loadFailed").message);
      })
      .finally(() => {
        if (active) setLoadedTick(tick);
      });
    void api
      .getExtensionsCatalog()
      .then((cat) => {
        if (!active) return;
        const map: Record<string, ExtensionConfigSchema> = {};
        for (const ch of cat.channels ?? []) {
          if (ch.config_schema) {
            map[ch.slug] = ch.config_schema;
            if (typeof ch.provider === "string" && ch.provider) {
              map[ch.provider] = ch.config_schema;
            }
          }
        }
        setCatalogSchemas(map);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [effectiveRefreshTick]);

  const driverOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "feishu_larkws", label: tOps("ops.settings.channels.driver.feishu_larkws") },
      { value: "wecom_openws", label: tOps("ops.settings.channels.driver.wecom_openws") },
      { value: "email_imap_smtp", label: tOps("ops.settings.channels.driver.email_imap_smtp") },
      { value: "email_oauth2", label: tOps("ops.settings.channels.driver.email_oauth2") },
      { value: "plugin", label: tOps("ops.settings.channels.driver.plugin") },
    ],
    [tOps],
  );

  const transportOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "builtin", label: tOps("ops.settings.channels.transport.builtin") },
      { value: "reverse_ws", label: tOps("ops.settings.channels.transport.reverse_ws") },
      { value: "webhook", label: tOps("ops.settings.channels.transport.webhook") },
    ],
    [tOps],
  );

  const emailPresetOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "generic", label: "IMAP / SMTP" },
      { value: "gmail", label: "Gmail (XOAUTH2)" },
      { value: "microsoft365", label: "Microsoft 365 (XOAUTH2)" },
    ],
    [],
  );

  const riskOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "official_api", label: t("settings.channels.risk.official_api") },
      { value: "unofficial_bridge", label: t("settings.channels.risk.unofficial_bridge") },
    ],
    [t],
  );

  const sampleUrls = useMemo(() => getPluginUrls("<slug>"), []);

  const protocolAccordionItems = useMemo<ReadonlyArray<ToneAccordionItem>>(
    () => [
      {
        id: "ws-endpoint",
        title: t("settings.channels.wsEndpoint"),
        meta: "Mode A · Reverse WS",
        icon: <Plug className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
        content: (
          <div className="flex min-w-0 items-center justify-between gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2">
            <code className="min-w-0 flex-1 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]">
              {sampleUrls.wsUrl}
            </code>
            <div className="shrink-0">
              <ToneCopyButton
                value={sampleUrls.wsUrl}
                label={t("settings.ops.copy")}
                copiedLabel={t("settings.ops.copied")}
                size="sm"
                locale={toneLocale}
              />
            </div>
          </div>
        ),
      },
      {
        id: "webhook-endpoint",
        title: t("settings.channels.webhookEndpoint"),
        meta: "Mode B · HMAC Webhook",
        icon: <Plug className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
        content: (
          <div className="flex min-w-0 items-center justify-between gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2">
            <code className="min-w-0 flex-1 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]">
              {sampleUrls.webhookUrl}
            </code>
            <div className="shrink-0">
              <ToneCopyButton
                value={sampleUrls.webhookUrl}
                label={t("settings.ops.copy")}
                copiedLabel={t("settings.ops.copied")}
                size="sm"
                locale={toneLocale}
              />
            </div>
          </div>
        ),
      },
    ],
    [sampleUrls.webhookUrl, sampleUrls.wsUrl, t, toneLocale],
  );

  function resetAllCredentialFields() {
    setFormEndpointUrl("");
    setFormWebhookSecret("");
    setFormAppId("");
    setFormAppSecret("");
    setFormCorpId("");
    setFormAgentId("");
    setFormWecomSecret("");
    setFormEmailPreset("generic");
    setFormEmailUser("");
    setFormEmailPass("");
    setFormImapHost("");
    setFormSmtpHost("");
    setFormOauthClientId("");
    setFormOauthClientSecret("");
    setFormOauthRefreshToken("");
    setPluginFields({});
  }

  function nextAvailableSlug(base: string): string {
    const existingCount = channels.filter(
      (c) => c.slug === base || c.slug.startsWith(`${base}-`),
    ).length;
    return existingCount === 0 ? base : `${base}-${existingCount + 1}`;
  }

  function openBuiltinDialog(preset: BuiltinPreset) {
    resetAllCredentialFields();
    setEditingChannel(null);
    setActivePluginPreset(null);
    setFormError(null);
    setFormKind("official_builtin");
    setFormDriver(preset.driver);
    setFormTransport("builtin");
    setFormRiskLevel("official_api");
    setFormRiskAck(false);
    setFormName(t(preset.titleKey));
    setFormSlug(nextAvailableSlug(preset.slug));
    if (preset.driver === "email_imap_smtp") {
      setFormImapHost("imap.exmail.qq.com");
      setFormSmtpHost("smtp.exmail.qq.com");
    }
    setDialogOpen(true);
  }

  const activePluginSchema = useMemo<ExtensionConfigSchema | null>(() => {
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
  }, [activePluginPreset, catalogSchemas, editingChannel]);

  function openOfficialPluginDialog(preset: OfficialPluginPreset) {
    resetAllCredentialFields();
    setEditingChannel(null);
    setActivePluginPreset(preset);
    setFormError(null);
    setFormKind("official_plugin");
    setFormDriver("plugin");
    setFormTransport("reverse_ws");
    setFormRiskLevel("official_api");
    setFormRiskAck(false);
    setFormName(tOps(preset.titleKey));
    setFormSlug(nextAvailableSlug(preset.slug));
    const schema =
      catalogSchemas[preset.slug] ??
      catalogSchemas[preset.provider] ??
      presetFallbackSchema(preset);
    setPluginFields(buildInitialSchemaValues(schema));
    setDialogOpen(true);
  }

  function openPluginDialog() {
    resetAllCredentialFields();
    setEditingChannel(null);
    setActivePluginPreset(null);
    setFormError(null);
    setFormKind("external_plugin");
    setFormDriver("plugin");
    setFormTransport("reverse_ws");
    setFormRiskLevel("official_api");
    setFormRiskAck(false);
    setFormName("");
    setFormSlug("");
    setDialogOpen(true);
  }

  function openEditDialog(ch: ChannelItem) {
    resetAllCredentialFields();
    setEditingChannel(ch);
    setActivePluginPreset(ch.driver === "plugin" ? findOfficialPluginPreset(ch) : null);
    setFormError(null);
    setFormKind(ch.kind);
    setFormDriver(ch.driver);
    setFormTransport(ch.transport);
    setFormRiskLevel(ch.risk_level);
    setFormRiskAck(Boolean(ch.risk_ack_at));
    setFormName(ch.name || ch.slug);
    setFormSlug(ch.slug);
    setFormEndpointUrl(ch.plugin_endpoint_url || "");
    setDialogOpen(true);
  }

  function collectCredentials(): Record<string, string> {
    const credentials: Record<string, string> = {};
    if (formDriver === "feishu_larkws") {
      if (formAppId.trim()) credentials.app_id = formAppId.trim();
      if (formAppSecret.trim()) credentials.app_secret = formAppSecret.trim();
    } else if (formDriver === "wecom_openws" || formDriver === "wecom_app") {
      if (formCorpId.trim()) credentials.corp_id = formCorpId.trim();
      if (formAgentId.trim()) credentials.agent_id = formAgentId.trim();
      if (formWecomSecret.trim()) credentials.secret = formWecomSecret.trim();
    } else if (formDriver === "email_imap_smtp" || formDriver === "email_oauth2") {
      if (formEmailPreset && formEmailPreset !== "generic") {
        credentials.provider_preset = formEmailPreset;
      }
      if (formEmailUser.trim()) credentials.username = formEmailUser.trim();
      if (formImapHost.trim()) credentials.imap_host = formImapHost.trim();
      if (formSmtpHost.trim()) credentials.smtp_host = formSmtpHost.trim();
      if (formDriver === "email_imap_smtp") {
        if (formEmailPass.trim()) credentials.password = formEmailPass.trim();
      } else {
        if (formOauthClientId.trim()) credentials.oauth_client_id = formOauthClientId.trim();
        if (formOauthClientSecret.trim()) {
          credentials.oauth_client_secret = formOauthClientSecret.trim();
        }
        if (formOauthRefreshToken.trim()) {
          credentials.oauth_refresh_token = formOauthRefreshToken.trim();
        }
      }
    } else if (formDriver === "plugin" && activePluginSchema) {
      Object.assign(credentials, collectSchemaStringValues(activePluginSchema, pluginFields));
    }
    return credentials;
  }

  async function handleSaveChannel() {
    const name = formName.trim();
    const slug = formSlug.trim();
    if (!name || !slug) {
      setFormError(t("settings.channels.dialog.requiredError"));
      return;
    }
    if (formRiskLevel === "unofficial_bridge" && !formRiskAck) {
      setFormError(t("settings.channels.dialog.riskAckError"));
      return;
    }

    const credentials = collectCredentials();
    const manifestJson = activePluginPreset
      ? {
          plugin_id: activePluginPreset.id,
          provider: activePluginPreset.provider,
          badge: activePluginPreset.badge,
        }
      : undefined;

    setSaving(true);
    setFormError(null);
    try {
      if (editingChannel) {
        await api.updateChannel(editingChannel.id, {
          name,
          ...(formDriver === "plugin" ? { plugin_endpoint_url: formEndpointUrl.trim() } : {}),
          ...(manifestJson ? { manifest_json: manifestJson } : {}),
          ...(Object.keys(credentials).length > 0 ? { credentials } : {}),
          ...(formWebhookSecret.trim() ? { webhook_secret: formWebhookSecret.trim() } : {}),
          risk_level: formRiskLevel,
          ...(formRiskLevel === "unofficial_bridge" ? { risk_ack: formRiskAck } : {}),
        });
        setDialogOpen(false);
        toneToast.success(tOps("ops.settings.channels.updatedToast", { name }));
        await loadChannels();
      } else {
        const kind: ChannelKind =
          formDriver === "plugin"
            ? formRiskLevel === "unofficial_bridge"
              ? "external_plugin"
              : "official_plugin"
            : "official_builtin";
        await api.createChannel({
          kind,
          driver: formDriver,
          transport: formDriver === "plugin" ? formTransport : "builtin",
          slug,
          name,
          ...(formEndpointUrl.trim() ? { plugin_endpoint_url: formEndpointUrl.trim() } : {}),
          ...(manifestJson ? { manifest_json: manifestJson } : {}),
          ...(Object.keys(credentials).length > 0 ? { credentials } : {}),
          ...(formWebhookSecret.trim() ? { webhook_secret: formWebhookSecret.trim() } : {}),
          risk_level: formRiskLevel,
          risk_ack: formRiskLevel === "unofficial_bridge" ? formRiskAck : false,
          enabled: true,
        });
        setDialogOpen(false);
        toneToast.success(t("settings.channels.addedToast", { name }));
        await loadChannels();
      }
    } catch (err) {
      setFormError(formatHumanError(err, t, "settings.saveFailed").message);
    } finally {
      setSaving(false);
    }
  }

  async function handleToggleChannel(ch: ChannelItem) {
    if (togglingId) return;
    setTogglingId(ch.id);
    setError(null);
    try {
      const updated = await api.updateChannel(ch.id, { enabled: !ch.enabled });
      setChannels((prev) => prev.map((item) => (item.id === ch.id ? updated : item)));
      toneToast.success(tOps("ops.settings.channels.toggledToast", { name: ch.name || ch.slug }));
    } catch (err) {
      const msg = formatHumanError(err, t, "settings.saveFailed").message;
      setError(msg);
      toneToast.error(msg);
    } finally {
      setTogglingId(null);
    }
  }

  async function handleTestChannel(ch: ChannelItem) {
    if (testingId) return;
    setTestingId(ch.id);
    setError(null);
    try {
      const res = await api.testChannel(ch.id);
      setTestResults((prev) => ({ ...prev, [ch.id]: res }));
      if (res.ok) {
        toneToast.success(
          tOps("ops.settings.channels.testOk", { detail: res.detail || res.status }),
        );
      } else {
        toneToast.error(
          tOps("ops.settings.channels.testFail", { detail: res.detail || res.status }),
        );
      }
    } catch (err) {
      const msg = formatHumanError(err, t, "settings.loadFailed").message;
      setError(msg);
      toneToast.error(msg);
    } finally {
      setTestingId(null);
    }
  }

  async function handleDeleteChannel() {
    if (!pendingDelete) return;
    const target = pendingDelete;
    setDeleting(true);
    try {
      await api.deleteChannel(target.id);
      setPendingDelete(null);
      toneToast.success(t("settings.channels.deletedToast", { name: target.name || target.slug }));
      await loadChannels();
    } catch (err) {
      const msg = formatHumanError(err, t, "settings.deleteFailed").message;
      setError(msg);
      toneToast.error(msg);
      setPendingDelete(null);
    } finally {
      setDeleting(false);
    }
  }

  function handleDialogKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      if (!(formRiskLevel === "unofficial_bridge" && !formRiskAck)) {
        void handleSaveChannel();
      }
    }
  }

  const isEditing = editingChannel !== null;
  const isFeishuDriver = formDriver === "feishu_larkws";
  const isWeComDriver = formDriver === "wecom_openws" || formDriver === "wecom_app";
  const isEmailImapDriver = formDriver === "email_imap_smtp";
  const isEmailOauthDriver = formDriver === "email_oauth2";
  const isPluginDriver = formDriver === "plugin";
  const secretKeepPlaceholder = isEditing
    ? tOps("ops.settings.channels.field.keepSecretPlaceholder")
    : undefined;

  const dialogUrls = useMemo(() => getPluginUrls(formSlug.trim() || "<slug>"), [formSlug]);

  return (
    <div className="min-w-0 space-y-5">
      {error && (
        <ToneAlert
          tone="destructive"
          title={toneLocale === "zh" ? "加载消息通道失败" : "Failed to load channels"}
          dismissible
          onDismiss={() => setError(null)}
          action={
            <ToneButton variant="secondary" size="xs" onClick={() => void loadChannels()}>
              {tOps("ops.settings.ops.retryBtn")}
            </ToneButton>
          }
        >
          {error}
        </ToneAlert>
      )}

      {/* Configured Channels First */}
      <ToneSettingsSection
        title={t("settings.channels.listTitle")}
        status={
          <span className="tone-tabular text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
            {channels.length}
          </span>
        }
        contentClassName="p-0"
        footer={
          <div className="flex w-full flex-wrap items-center justify-end gap-2">
            <ToneButton variant="secondary" size="sm" onClick={() => setCatalogDialogOpen(true)}>
              <Plug className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {isZh ? "从通道目录添加" : "Browse Channel Directory"}
            </ToneButton>
            <ToneButton variant="primary" size="sm" onClick={openPluginDialog}>
              <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("settings.channels.addPlugin")}
            </ToneButton>
          </div>
        }
      >
        {loading && channels.length === 0 ? (
          <div className="space-y-2.5 p-5">
            <ToneSkeleton variant="text" className="h-10 w-full" />
            <ToneSkeleton variant="text" className="h-10 w-full" />
          </div>
        ) : channels.length === 0 ? (
          <div className="p-5">
            <ToneEmptyState
              compact
              illustration={<ChannelsBridgeIllustration size="md" animated />}
              title={t("settings.channels.empty")}
              description={
                isZh
                  ? "支持 3 个内置企业通道（飞书 / 企业微信 / 邮箱）与 7 个官方独立通道插件，点击下方按钮即可快速接入。"
                  : "Supports 3 official built-in channels and 7 standalone channel plugins. Add one from the directory below."
              }
              action={
                <ToneButton variant="primary" size="sm" onClick={() => setCatalogDialogOpen(true)}>
                  <Plus
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {isZh ? "选择并接入通道" : "Add Channel"}
                </ToneButton>
              }
            />
          </div>
        ) : (
          <ToneAnimatedList
            animateOnMount
            disableLayout
            className="divide-y divide-[var(--tone-border-subtle)]"
          >
            {channels.map((ch, idx) => {
              const urls = getPluginUrls(ch.slug);
              const persistedCheck = (
                ch as ChannelItem & { last_check?: ChannelDiagnosticSnapshot }
              ).last_check;
              const testRes = testResults[ch.id] ?? persistedCheck;
              const copyTargetUrl =
                ch.transport === "reverse_ws"
                  ? urls.wsUrl
                  : ch.transport === "webhook"
                    ? urls.webhookUrl
                    : null;
              const copyLabel =
                ch.transport === "reverse_ws"
                  ? tOps("ops.settings.channels.copyWsUrl")
                  : tOps("ops.settings.channels.copyWebhookUrl");
              const metaParts = [
                ch.driver,
                ch.transport,
                ch.slug,
                ch.credentials_masked
                  ? tOps("ops.settings.channels.credMasked", { mask: ch.credentials_masked })
                  : null,
                ch.webhook_secret_masked
                  ? tOps("ops.settings.channels.secretMasked", { mask: ch.webhook_secret_masked })
                  : null,
              ].filter(Boolean);
              return (
                <ToneAnimatedItem
                  key={ch.id}
                  staggerIndex={idx}
                  className="space-y-2.5 px-4 py-3.5 sm:px-5"
                >
                  <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <ChannelLogo
                          channel={resolveChannelLogoKey(ch)}
                          name={ch.name || ch.slug}
                          size={20}
                          variant="duotone"
                        />
                        <span className="break-words text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                          {ch.name || ch.slug}
                        </span>
                        <ToneBadge tone={ch.enabled ? "success" : "neutral"}>
                          {ch.enabled ? t("common.enabled") : t("common.disabled")}
                        </ToneBadge>
                        {ch.transport === "reverse_ws" && ch.enabled && (
                          <ToneBadge tone={ch.connected ? "success" : "neutral"}>
                            {ch.connected
                              ? tOps("ops.settings.channels.connectedBadge")
                              : tOps("ops.settings.channels.waitingBadge")}
                          </ToneBadge>
                        )}
                        {ch.risk_level === "unofficial_bridge" && (
                          <ToneBadge tone="warning">
                            {t("settings.channels.risk.unofficial_bridge")}
                          </ToneBadge>
                        )}
                      </div>
                      <div className="break-all font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] sm:break-words">
                        {metaParts.join(" · ")}
                      </div>
                    </div>

                    <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                      <ToneButton
                        variant="secondary"
                        size="xs"
                        loading={testingId === ch.id}
                        onClick={() => void handleTestChannel(ch)}
                      >
                        <Activity
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        {testingId === ch.id
                          ? tOps("ops.settings.channels.testing")
                          : tOps("ops.settings.channels.testBtn")}
                      </ToneButton>
                      <ToneSwitch
                        tone="primary"
                        checked={ch.enabled}
                        disabled={togglingId === ch.id}
                        aria-label={
                          ch.enabled
                            ? tOps("ops.settings.ops.disableBtn")
                            : tOps("ops.settings.ops.enableBtn")
                        }
                        onCheckedChange={() => void handleToggleChannel(ch)}
                        locale={toneLocale}
                      />
                      <ToneButton
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`${tOps("ops.settings.channels.editBtn")} ${ch.name || ch.slug}`}
                        className="tone-touch-target text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                        onClick={() => openEditDialog(ch)}
                      >
                        <Pencil
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      </ToneButton>
                      <ToneButton
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`${t("common.delete")} ${ch.name || ch.slug}`}
                        className="tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger-ink)]"
                        onClick={() => setPendingDelete(ch)}
                      >
                        <Trash2
                          className="h-4 w-4"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      </ToneButton>
                    </div>
                  </div>

                  {copyTargetUrl && (
                    <div className="flex min-w-0 items-center justify-between gap-2 rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] px-3 py-1.5">
                      <code className="min-w-0 flex-1 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                        {copyTargetUrl}
                      </code>
                      <div className="shrink-0">
                        <ToneCopyButton
                          value={copyTargetUrl}
                          label={copyLabel}
                          copiedLabel={t("settings.ops.copied")}
                          size="sm"
                          locale={toneLocale}
                        />
                      </div>
                    </div>
                  )}

                  {testRes && (
                    <ToneCallout
                      tone={testRes.ok ? "success" : "warning"}
                      title={null}
                      locale={toneLocale}
                    >
                      <div className="space-y-1.5">
                        <div>
                          {testRes.ok
                            ? tOps("ops.settings.channels.testOk", {
                                detail: testRes.detail || testRes.status,
                              })
                            : tOps("ops.settings.channels.testFail", {
                                detail: testRes.detail || testRes.status,
                              })}
                          {typeof testRes.latency_ms === "number" && (
                            <span className="tone-tabular ml-2 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                              {testRes.latency_ms}ms
                            </span>
                          )}
                        </div>
                        {Array.isArray(testRes.checks) && testRes.checks.length > 0 && (
                          <div className="flex flex-wrap gap-1.5">
                            {testRes.checks.map((ck) => (
                              <ToneBadge
                                key={ck.key}
                                tone={ck.ok ? "success" : "warning"}
                                className="font-mono"
                              >
                                {ck.key}: {ck.ok ? "OK" : "ERR"}
                              </ToneBadge>
                            ))}
                          </div>
                        )}
                      </div>
                    </ToneCallout>
                  )}
                </ToneAnimatedItem>
              );
            })}
          </ToneAnimatedList>
        )}
      </ToneSettingsSection>

      {/* Accordion Developer / Custom Plugin Protocol Section */}
      <ToneSettingsSection
        title={tOps("ops.settings.channels.devSectionToggle")}
        surface={false}
        bordered
      >
        <ToneAccordion type="multiple" items={protocolAccordionItems} />
      </ToneSettingsSection>

      {/* Channel Presets Directory Dialog (keeps main view focused & dense) */}
      <ToneDialog
        open={catalogDialogOpen}
        onClose={() => setCatalogDialogOpen(false)}
        title={isZh ? "选择消息通道模板" : "Channel Integration Directory"}
        maxWidth="lg"
        locale={toneLocale}
        footer={
          <ToneButton variant="secondary" size="sm" onClick={() => setCatalogDialogOpen(false)}>
            {t("common.close")}
          </ToneButton>
        }
      >
        <div className="tone-scrollbar max-h-[68vh] space-y-5 overflow-y-auto pr-1">
          <div className="space-y-2">
            <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-muted)]">
              {t("settings.channels.builtinTitle")}
            </div>
            <ToneListGroup>
              {BUILTIN_PRESETS.map((preset) => (
                <ToneListCell
                  key={preset.slug}
                  wrap
                  onClick={() => {
                    setCatalogDialogOpen(false);
                    openBuiltinDialog(preset);
                  }}
                  leadingIcon={
                    <ChannelLogo
                      channel={resolveChannelLogoKey(preset)}
                      name={t(preset.titleKey)}
                      size={20}
                      variant="duotone"
                    />
                  }
                  title={t(preset.titleKey)}
                  description={t(preset.descKey)}
                  value={
                    <span className="font-mono text-[length:var(--tone-text-xs)]">
                      {preset.badge}
                    </span>
                  }
                />
              ))}
            </ToneListGroup>
          </div>

          <div className="space-y-2">
            <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-muted)]">
              {tOps("ops.settings.channels.officialPluginsTitle")}
            </div>
            <ToneListGroup>
              {OFFICIAL_PLUGIN_PRESETS.map((preset) => (
                <ToneListCell
                  key={preset.id}
                  wrap
                  onClick={() => {
                    setCatalogDialogOpen(false);
                    openOfficialPluginDialog(preset);
                  }}
                  leadingIcon={
                    <ChannelLogo
                      channel={preset.provider}
                      name={tOps(preset.titleKey)}
                      size={20}
                      variant="duotone"
                    />
                  }
                  title={
                    <span className="inline-flex flex-wrap items-center gap-2">
                      <span>{tOps(preset.titleKey)}</span>
                      <ToneBadge tone="neutral">{tOps(preset.cardTierKey)}</ToneBadge>
                    </span>
                  }
                  description={tOps(preset.descKey)}
                  value={
                    <span className="font-mono text-[length:var(--tone-text-xs)]">
                      {preset.badge}
                    </span>
                  }
                />
              ))}
            </ToneListGroup>
          </div>
        </div>
      </ToneDialog>

      {/* Add / Edit Channel Dialog */}
      <ToneDialog
        open={dialogOpen}
        onClose={() => {
          if (!saving) setDialogOpen(false);
        }}
        closeDisabled={saving}
        title={
          isEditing ? tOps("ops.settings.channels.editTitle") : t("settings.channels.dialog.title")
        }
        maxWidth="md"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={saving}
              onClick={() => setDialogOpen(false)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneStatefulButton
              variant="primary"
              size="sm"
              locale={toneLocale}
              status={saving ? "loading" : formError ? "error" : "idle"}
              disabled={formRiskLevel === "unofficial_bridge" && !formRiskAck}
              idleLabel={t("settings.channels.dialog.submit")}
              loadingLabel={t("settings.channels.dialog.submit")}
              errorLabel={t("settings.channels.dialog.submit")}
              onClick={() => void handleSaveChannel()}
            />
          </>
        }
      >
        <div className="space-y-4">
          {formError && (
            <ToneAlert
              tone="destructive"
              title={toneLocale === "zh" ? "保存通道配置失败" : "Unable to save channel"}
              dismissible
              onDismiss={() => setFormError(null)}
            >
              {formError}
            </ToneAlert>
          )}

          <div className="grid gap-4 sm:grid-cols-2">
            <ToneField controlId="ch-name" label={t("settings.channels.dialog.name")} required>
              <ToneInput
                id="ch-name"
                value={formName}
                onChange={(e) => {
                  setFormName(e.target.value);
                  if (formError) setFormError(null);
                }}
                onKeyDown={handleDialogKeyDown}
                placeholder="Feishu / Slack Bridge"
              />
            </ToneField>

            <ToneField controlId="ch-slug" label={t("settings.channels.dialog.slug")} required>
              <ToneInput
                id="ch-slug"
                value={formSlug}
                disabled={isEditing}
                onChange={(e) => {
                  setFormSlug(e.target.value);
                  if (formError) setFormError(null);
                }}
                onKeyDown={handleDialogKeyDown}
                placeholder="channel-slack"
                className="font-mono"
              />
            </ToneField>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <ToneField controlId="ch-driver" label={t("settings.channels.dialog.driver")}>
              <ToneSelect
                id="ch-driver"
                value={formDriver}
                disabled={isEditing}
                onValueChange={(v) => {
                  const next = v as ChannelDriver;
                  setFormDriver(next);
                  setActivePluginPreset(null);
                  if (next === "plugin") {
                    setFormTransport("reverse_ws");
                    setFormKind("external_plugin");
                  } else {
                    setFormTransport("builtin");
                    setFormKind("official_builtin");
                    setFormRiskLevel("official_api");
                    setFormRiskAck(false);
                  }
                }}
                options={driverOptions}
                aria-label={t("settings.channels.dialog.driver")}
              />
            </ToneField>

            {isPluginDriver ? (
              <ToneField controlId="ch-transport" label={t("settings.channels.dialog.transport")}>
                <ToneSelect
                  id="ch-transport"
                  value={formTransport}
                  disabled={isEditing}
                  onValueChange={(v) => setFormTransport(v as ChannelTransport)}
                  options={transportOptions.filter((o) => o.value !== "builtin")}
                  aria-label={t("settings.channels.dialog.transport")}
                />
              </ToneField>
            ) : isEmailOauthDriver ? (
              <ToneField
                controlId="ch-email-preset"
                label={tOps("ops.settings.channels.field.emailPreset")}
              >
                <ToneSelect
                  id="ch-email-preset"
                  value={formEmailPreset}
                  onValueChange={(val) => {
                    setFormEmailPreset(val);
                    if (val === "gmail") {
                      setFormImapHost("imap.gmail.com");
                      setFormSmtpHost("smtp.gmail.com");
                    } else if (val === "microsoft365") {
                      setFormImapHost("outlook.office365.com");
                      setFormSmtpHost("smtp.office365.com");
                    }
                  }}
                  options={emailPresetOptions}
                  aria-label={tOps("ops.settings.channels.field.emailPreset")}
                />
              </ToneField>
            ) : null}
          </div>

          {/* Feishu Builtin Credentials */}
          {isFeishuDriver && (
            <div className="grid gap-4 sm:grid-cols-2">
              <ToneField controlId="ch-app-id" label="App ID" required={!isEditing}>
                <ToneInput
                  id="ch-app-id"
                  value={formAppId}
                  onChange={(e) => setFormAppId(e.target.value)}
                  onKeyDown={handleDialogKeyDown}
                  placeholder={secretKeepPlaceholder || "cli_..."}
                  className="font-mono"
                />
              </ToneField>
              <ToneField controlId="ch-app-secret" label="App Secret" required={!isEditing}>
                <ToneInput
                  id="ch-app-secret"
                  type="password"
                  togglePassword
                  autoComplete="off"
                  value={formAppSecret}
                  onChange={(e) => setFormAppSecret(e.target.value)}
                  onKeyDown={handleDialogKeyDown}
                  placeholder={secretKeepPlaceholder}
                  className="font-mono"
                />
              </ToneField>
            </div>
          )}

          {/* WeCom OpenWS Credentials (corp_id + agent_id + secret) */}
          {isWeComDriver && (
            <div className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <ToneField
                  controlId="ch-corp-id"
                  label={tOps("ops.settings.channels.field.corpId")}
                  required={!isEditing}
                >
                  <ToneInput
                    id="ch-corp-id"
                    value={formCorpId}
                    onChange={(e) => setFormCorpId(e.target.value)}
                    onKeyDown={handleDialogKeyDown}
                    placeholder={secretKeepPlaceholder || "ww..."}
                    className="font-mono"
                  />
                </ToneField>
                <ToneField
                  controlId="ch-agent-id"
                  label={tOps("ops.settings.channels.field.agentId")}
                  optionalLabel={t("common.optional")}
                >
                  <ToneInput
                    id="ch-agent-id"
                    value={formAgentId}
                    onChange={(e) => setFormAgentId(e.target.value)}
                    onKeyDown={handleDialogKeyDown}
                    placeholder="1000002"
                    className="font-mono"
                  />
                </ToneField>
              </div>
              <ToneField
                controlId="ch-wecom-secret"
                label={tOps("ops.settings.channels.field.wecomSecret")}
                required={!isEditing}
              >
                <ToneInput
                  id="ch-wecom-secret"
                  type="password"
                  togglePassword
                  autoComplete="off"
                  value={formWecomSecret}
                  onChange={(e) => setFormWecomSecret(e.target.value)}
                  onKeyDown={handleDialogKeyDown}
                  placeholder={secretKeepPlaceholder}
                  className="font-mono"
                />
              </ToneField>
            </div>
          )}

          {/* Email IMAP/SMTP & XOAUTH2 Credentials */}
          {(isEmailImapDriver || isEmailOauthDriver) && (
            <div className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <ToneField
                  controlId="ch-email-user"
                  label={tOps("ops.settings.channels.field.emailUsername")}
                  required={!isEditing}
                >
                  <ToneInput
                    id="ch-email-user"
                    type="email"
                    value={formEmailUser}
                    onChange={(e) => setFormEmailUser(e.target.value)}
                    onKeyDown={handleDialogKeyDown}
                    placeholder={secretKeepPlaceholder || "ops@company.com"}
                    className="font-mono"
                  />
                </ToneField>
                {isEmailImapDriver ? (
                  <ToneField
                    controlId="ch-email-pass"
                    label={tOps("ops.settings.channels.field.emailPassword")}
                    required={!isEditing}
                  >
                    <ToneInput
                      id="ch-email-pass"
                      type="password"
                      togglePassword
                      autoComplete="off"
                      value={formEmailPass}
                      onChange={(e) => setFormEmailPass(e.target.value)}
                      onKeyDown={handleDialogKeyDown}
                      placeholder={secretKeepPlaceholder}
                      className="font-mono"
                    />
                  </ToneField>
                ) : (
                  <ToneField
                    controlId="ch-oauth-client-id"
                    label={tOps("ops.settings.channels.field.oauthClientId")}
                    required={!isEditing}
                  >
                    <ToneInput
                      id="ch-oauth-client-id"
                      value={formOauthClientId}
                      onChange={(e) => setFormOauthClientId(e.target.value)}
                      onKeyDown={handleDialogKeyDown}
                      placeholder={secretKeepPlaceholder}
                      className="font-mono"
                    />
                  </ToneField>
                )}
              </div>

              {isEmailOauthDriver && (
                <div className="grid gap-4 sm:grid-cols-2">
                  <ToneField
                    controlId="ch-oauth-secret"
                    label={tOps("ops.settings.channels.field.oauthClientSecret")}
                    optionalLabel={t("common.optional")}
                  >
                    <ToneInput
                      id="ch-oauth-secret"
                      type="password"
                      togglePassword
                      autoComplete="off"
                      value={formOauthClientSecret}
                      onChange={(e) => setFormOauthClientSecret(e.target.value)}
                      onKeyDown={handleDialogKeyDown}
                      placeholder={secretKeepPlaceholder}
                      className="font-mono"
                    />
                  </ToneField>
                  <ToneField
                    controlId="ch-oauth-refresh"
                    label={tOps("ops.settings.channels.field.oauthRefreshToken")}
                    required={!isEditing}
                  >
                    <ToneInput
                      id="ch-oauth-refresh"
                      type="password"
                      togglePassword
                      autoComplete="off"
                      value={formOauthRefreshToken}
                      onChange={(e) => setFormOauthRefreshToken(e.target.value)}
                      onKeyDown={handleDialogKeyDown}
                      placeholder={secretKeepPlaceholder}
                      className="font-mono"
                    />
                  </ToneField>
                </div>
              )}

              <div className="grid gap-4 sm:grid-cols-2">
                <ToneField
                  controlId="ch-imap"
                  label={t("settings.channels.dialog.imapHost")}
                  required={!isEditing}
                >
                  <ToneInput
                    id="ch-imap"
                    value={formImapHost}
                    onChange={(e) => setFormImapHost(e.target.value)}
                    onKeyDown={handleDialogKeyDown}
                    placeholder="imap.gmail.com"
                    className="font-mono"
                  />
                </ToneField>
                <ToneField
                  controlId="ch-smtp"
                  label={tOps("ops.settings.channels.field.smtpHost")}
                  required={!isEditing}
                >
                  <ToneInput
                    id="ch-smtp"
                    value={formSmtpHost}
                    onChange={(e) => setFormSmtpHost(e.target.value)}
                    onKeyDown={handleDialogKeyDown}
                    placeholder="smtp.gmail.com"
                    className="font-mono"
                  />
                </ToneField>
              </div>
            </div>
          )}

          {/* Plugin Driver (7 Official Sidecars + Generic Protocol v1.0) */}
          {isPluginDriver && (
            <div className="space-y-4">
              {activePluginSchema && (
                <div className="space-y-3 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3.5">
                  {activePluginPreset && (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink)]">
                        {tOps(activePluginPreset.titleKey)}
                      </span>
                      <ToneBadge tone="neutral">{tOps(activePluginPreset.cardTierKey)}</ToneBadge>
                    </div>
                  )}
                  <ConfigSchemaForm
                    schema={activePluginSchema}
                    values={pluginFields}
                    onChange={(k, v) =>
                      setPluginFields((prev) => ({
                        ...prev,
                        [k]: v,
                      }))
                    }
                    isEditing={isEditing}
                    secretKeepPlaceholder={secretKeepPlaceholder}
                    idPrefix="ch-plugin"
                    onKeyDown={handleDialogKeyDown}
                  />
                  {activePluginPreset && (
                    <div className="flex min-w-0 items-center justify-between gap-2 rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-surface)] px-2.5 py-1.5">
                      <code className="min-w-0 flex-1 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                        {`fdbase-channel-plugin --provider ${activePluginPreset.provider}`}
                      </code>
                      <div className="shrink-0">
                        <ToneCopyButton
                          value={`fdbase-channel-plugin --provider ${activePluginPreset.provider}`}
                          label={t("settings.ops.copy")}
                          copiedLabel={t("settings.ops.copied")}
                          size="sm"
                          locale={toneLocale}
                        />
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* Live computed endpoint preview with copy */}
              <ToneField
                label={
                  formTransport === "reverse_ws"
                    ? t("settings.channels.wsEndpoint")
                    : t("settings.channels.webhookEndpoint")
                }
              >
                <div className="flex min-w-0 items-center justify-between gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2">
                  <code className="min-w-0 flex-1 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]">
                    {formTransport === "reverse_ws" ? dialogUrls.wsUrl : dialogUrls.webhookUrl}
                  </code>
                  <div className="shrink-0">
                    <ToneCopyButton
                      value={
                        formTransport === "reverse_ws" ? dialogUrls.wsUrl : dialogUrls.webhookUrl
                      }
                      label={t("settings.ops.copy")}
                      copiedLabel={t("settings.ops.copied")}
                      size="sm"
                      locale={toneLocale}
                    />
                  </div>
                </div>
              </ToneField>

              {!activePluginPreset && (
                <ToneField controlId="ch-risk" label={t("settings.channels.dialog.riskLevel")}>
                  <ToneSelect
                    id="ch-risk"
                    value={formRiskLevel}
                    onValueChange={(v) => {
                      const next = v as ChannelRiskLevel;
                      setFormRiskLevel(next);
                      if (next === "official_api") setFormRiskAck(false);
                    }}
                    options={riskOptions}
                    aria-label={t("settings.channels.dialog.riskLevel")}
                  />
                </ToneField>
              )}

              {formTransport === "webhook" && (
                <ToneField
                  controlId="ch-endpoint"
                  label={t("settings.channels.dialog.endpoint")}
                  optionalLabel={t("common.optional")}
                >
                  <ToneInput
                    id="ch-endpoint"
                    value={formEndpointUrl}
                    onChange={(e) => setFormEndpointUrl(e.target.value)}
                    onKeyDown={handleDialogKeyDown}
                    placeholder="https://plugin.internal/events"
                    className="font-mono"
                  />
                </ToneField>
              )}

              <ToneCollapsible
                defaultOpen={Boolean(formWebhookSecret) || formTransport === "webhook"}
                trigger={
                  <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                    {t("settings.channels.dialog.webhookSecret")}
                  </span>
                }
              >
                <ToneField
                  controlId="ch-wh-secret"
                  label={t("settings.channels.dialog.webhookSecret")}
                  optionalLabel={t("common.optional")}
                  className="pt-1"
                >
                  <ToneInput
                    id="ch-wh-secret"
                    type="password"
                    togglePassword
                    autoComplete="off"
                    value={formWebhookSecret}
                    onChange={(e) => setFormWebhookSecret(e.target.value)}
                    onKeyDown={handleDialogKeyDown}
                    placeholder={secretKeepPlaceholder}
                    className="font-mono"
                  />
                </ToneField>
              </ToneCollapsible>

              {formRiskLevel === "unofficial_bridge" && (
                <div className="space-y-3">
                  <ToneCallout tone="warning" title={null} locale={toneLocale}>
                    {t("settings.channels.dialog.riskWarning")}
                  </ToneCallout>
                  <div className="rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3.5 py-2.5">
                    <ToneCheckbox
                      checked={formRiskAck}
                      onCheckedChange={(checked) => {
                        setFormRiskAck(checked);
                        if (checked && formError) setFormError(null);
                      }}
                      label={t("settings.channels.dialog.riskAck")}
                      locale={toneLocale}
                    />
                  </div>
                </div>
              )}
            </div>
          )}

          {(formKind === "official_builtin" || isPluginDriver) && (
            <ToneCallout tone="neutral" title={null} locale={toneLocale}>
              {t("settings.providers.apiKeyHint")}
            </ToneCallout>
          )}
        </div>
      </ToneDialog>

      <ToneConfirmDialog
        open={pendingDelete !== null}
        onClose={() => {
          if (!deleting) setPendingDelete(null);
        }}
        onConfirm={() => void handleDeleteChannel()}
        title={t("settings.channels.deleteTitle")}
        message={
          pendingDelete
            ? t("settings.channels.deleteConfirm", {
                name: pendingDelete.name || pendingDelete.slug,
              })
            : undefined
        }
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={deleting}
        locale={toneLocale}
      />
    </div>
  );
}

export default SettingsChannelsTab;
