import { Mail, MessageSquare, Plug, Plus, RefreshCw, Trash2 } from "lucide-react";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api } from "@/api";
import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneAccordion, type ToneAccordionItem } from "@/components/ui/accordion";
import { ToneAlert } from "@/components/ui/alert";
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
import { toneToast } from "@/components/ui/toaster";
import { useOpsT } from "@/lib/api-ops";
import { useI18n } from "@/lib/i18n";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import type {
  ChannelDriver,
  ChannelItem,
  ChannelKind,
  ChannelRiskLevel,
  ChannelTransport,
} from "@/types";

interface BuiltinPreset {
  slug: string;
  driver: ChannelDriver;
  titleKey: TranslationKey;
  descKey: TranslationKey;
  badge: string;
  icon: typeof MessageSquare;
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

export function SettingsChannelsTab() {
  const { toneLocale, t } = useI18n();
  const tOps = useOpsT();

  const [channels, setChannels] = useState<ChannelItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // Add channel dialog state
  const [dialogOpen, setDialogOpen] = useState(false);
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
  const [formAppId, setFormAppId] = useState("");
  const [formAppSecret, setFormAppSecret] = useState("");
  const [formImapHost, setFormImapHost] = useState("");
  const [formWebhookSecret, setFormWebhookSecret] = useState("");

  // Delete confirm state
  const [pendingDelete, setPendingDelete] = useState<ChannelItem | null>(null);
  const [deleting, setDeleting] = useState(false);

  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  const loadChannels = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const list = await api.listChannels();
      setChannels(list);
    } catch (err) {
      setError(err instanceof Error ? err.message : tRef.current("settings.loadFailed"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    api
      .listChannels()
      .then((list) => {
        if (!active) return;
        setChannels(list);
        setError(null);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setError(err instanceof Error ? err.message : tRef.current("settings.loadFailed"));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const driverOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "feishu_larkws", label: "Feishu / Lark (feishu_larkws)" },
      { value: "wecom_openws", label: "WeCom OpenWS (wecom_openws)" },
      { value: "email_imap_smtp", label: "Email IMAP / SMTP (email_imap_smtp)" },
      { value: "email_oauth2", label: "Email XOAUTH2 Gmail/M365 (email_oauth2)" },
      { value: "plugin", label: "Channel Plugin Protocol v1.0 (plugin)" },
    ],
    [],
  );

  const transportOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "builtin", label: "Built-in (in-process)" },
      { value: "reverse_ws", label: "Reverse WebSocket (Mode A)" },
      { value: "webhook", label: "Signed HMAC Webhook (Mode B)" },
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
          <div className="flex items-center justify-between gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2">
            <code className="min-w-0 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]">
              {sampleUrls.wsUrl}
            </code>
            <ToneCopyButton
              value={sampleUrls.wsUrl}
              label={t("settings.ops.copy")}
              copiedLabel={t("settings.ops.copied")}
              size="sm"
              locale={toneLocale}
            />
          </div>
        ),
      },
      {
        id: "webhook-endpoint",
        title: t("settings.channels.webhookEndpoint"),
        meta: "Mode B · HMAC Webhook",
        icon: <Plug className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
        content: (
          <div className="flex items-center justify-between gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2">
            <code className="min-w-0 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]">
              {sampleUrls.webhookUrl}
            </code>
            <ToneCopyButton
              value={sampleUrls.webhookUrl}
              label={t("settings.ops.copy")}
              copiedLabel={t("settings.ops.copied")}
              size="sm"
              locale={toneLocale}
            />
          </div>
        ),
      },
    ],
    [sampleUrls.webhookUrl, sampleUrls.wsUrl, t, toneLocale],
  );

  function openBuiltinDialog(preset: BuiltinPreset) {
    setFormError(null);
    setFormKind("official_builtin");
    setFormDriver(preset.driver);
    setFormTransport("builtin");
    setFormRiskLevel("official_api");
    setFormRiskAck(false);
    setFormName(t(preset.titleKey));
    const existingCount = channels.filter((c) => c.slug.startsWith(preset.slug)).length;
    setFormSlug(existingCount === 0 ? preset.slug : `${preset.slug}-${existingCount + 1}`);
    setFormEndpointUrl("");
    setFormAppId("");
    setFormAppSecret("");
    setFormImapHost(preset.driver.startsWith("email") ? "imap.exmail.qq.com:993" : "");
    setFormWebhookSecret("");
    setDialogOpen(true);
  }

  function openPluginDialog() {
    setFormError(null);
    setFormKind("external_plugin");
    setFormDriver("plugin");
    setFormTransport("reverse_ws");
    setFormRiskLevel("official_api");
    setFormRiskAck(false);
    setFormName("");
    setFormSlug("");
    setFormEndpointUrl("");
    setFormAppId("");
    setFormAppSecret("");
    setFormImapHost("");
    setFormWebhookSecret("");
    setDialogOpen(true);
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

    const credentials: Record<string, string> = {};
    if (formAppId.trim()) credentials.app_id = formAppId.trim();
    if (formAppSecret.trim()) credentials.app_secret = formAppSecret.trim();
    if (formImapHost.trim()) credentials.imap_host = formImapHost.trim();

    const kind: ChannelKind =
      formDriver === "plugin"
        ? formRiskLevel === "unofficial_bridge"
          ? "external_plugin"
          : "official_plugin"
        : "official_builtin";

    setSaving(true);
    setFormError(null);
    try {
      await api.createChannel({
        kind,
        driver: formDriver,
        transport: formDriver === "plugin" ? formTransport : "builtin",
        slug,
        name,
        ...(formEndpointUrl.trim() ? { plugin_endpoint_url: formEndpointUrl.trim() } : {}),
        ...(Object.keys(credentials).length > 0 ? { credentials } : {}),
        ...(formWebhookSecret.trim() ? { webhook_secret: formWebhookSecret.trim() } : {}),
        risk_level: formRiskLevel,
        risk_ack: formRiskLevel === "unofficial_bridge" ? formRiskAck : false,
        enabled: true,
      });
      setDialogOpen(false);
      toneToast.success(t("settings.channels.addedToast", { name }));
      await loadChannels();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : t("settings.saveFailed"));
    } finally {
      setSaving(false);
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
      const msg = err instanceof Error ? err.message : t("settings.deleteFailed");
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

  const isEmailDriver = formDriver === "email_imap_smtp" || formDriver === "email_oauth2";
  const isPluginDriver = formDriver === "plugin";

  return (
    <div className="space-y-5">
      {error && (
        <ToneAlert
          tone="destructive"
          dismissible
          onDismiss={() => setError(null)}
          action={
            <ToneButton variant="ghost" size="xs" onClick={() => void loadChannels()}>
              {toneLocale === "zh" ? "重试" : "Retry"}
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
          <div className="flex w-full items-center justify-between gap-2">
            <ToneButton
              variant="ghost"
              size="icon-sm"
              loading={loading}
              aria-label={t("common.refresh")}
              onClick={() => void loadChannels()}
            >
              <RefreshCw
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            </ToneButton>
            <ToneButton variant="primary" size="sm" onClick={openPluginDialog}>
              <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("settings.channels.addPlugin")}
            </ToneButton>
          </div>
        }
      >
        {channels.length === 0 ? (
          <div className="p-5">
            <ToneEmptyState
              compact
              illustration="empty"
              title={t("settings.channels.empty")}
              description={t("settings.channels.emptyDesc")}
            />
          </div>
        ) : (
          <div className="divide-y divide-[var(--tone-border-subtle)]">
            {channels.map((ch) => {
              const urls = getPluginUrls(ch.slug);
              const metaParts = [
                ch.driver,
                ch.transport,
                ch.slug,
                ch.transport === "reverse_ws" ? urls.wsUrl : null,
                ch.plugin_endpoint_url || null,
              ].filter(Boolean);
              return (
                <ToneListCell
                  key={ch.id}
                  showChevron={false}
                  title={
                    <span className="inline-flex flex-wrap items-center gap-2">
                      <span className="text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                        {ch.name || ch.slug}
                      </span>
                      <ToneBadge tone={ch.enabled ? "success" : "neutral"}>
                        {ch.enabled ? t("common.enabled") : t("common.disabled")}
                      </ToneBadge>
                      {ch.risk_level === "unofficial_bridge" && (
                        <ToneBadge tone="warning">
                          {t("settings.channels.risk.unofficial_bridge")}
                        </ToneBadge>
                      )}
                    </span>
                  }
                  description={
                    <span className="font-mono text-[length:var(--tone-text-xs)]">
                      {metaParts.join(" · ")}
                    </span>
                  }
                  trailing={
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
                  }
                />
              );
            })}
          </div>
        )}
      </ToneSettingsSection>

      {/* Built-in Official Channels */}
      <ToneSettingsSection title={t("settings.channels.builtinTitle")} surface={false} bordered>
        <ToneListGroup>
          {BUILTIN_PRESETS.map((preset) => {
            const Icon = preset.icon;
            return (
              <ToneListCell
                key={preset.slug}
                onClick={() => openBuiltinDialog(preset)}
                leadingIcon={
                  <Icon className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                }
                title={t(preset.titleKey)}
                description={t(preset.descKey)}
                value={
                  <span className="font-mono text-[length:var(--tone-text-xs)]">
                    {preset.badge}
                  </span>
                }
              />
            );
          })}
        </ToneListGroup>
      </ToneSettingsSection>

      {/* Accordion Developer / Custom Plugin Protocol Section */}
      <ToneSettingsSection
        title={tOps("ops.settings.channels.devSectionToggle")}
        surface={false}
        bordered
      >
        <ToneAccordion type="multiple" items={protocolAccordionItems} />
      </ToneSettingsSection>

      {/* Add Channel Dialog */}
      <ToneDialog
        open={dialogOpen}
        onClose={() => {
          if (!saving) setDialogOpen(false);
        }}
        closeDisabled={saving}
        title={t("settings.channels.dialog.title")}
        maxWidth="md"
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
            <ToneButton
              variant="primary"
              size="sm"
              loading={saving}
              disabled={formRiskLevel === "unofficial_bridge" && !formRiskAck}
              onClick={() => void handleSaveChannel()}
            >
              {t("settings.channels.dialog.submit")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          {formError && <ToneAlert tone="destructive">{formError}</ToneAlert>}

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
                onChange={(e) => {
                  setFormSlug(e.target.value);
                  if (formError) setFormError(null);
                }}
                onKeyDown={handleDialogKeyDown}
                placeholder="slack-ops"
                className="font-mono"
              />
            </ToneField>
          </div>

          <div className="grid gap-4 sm:grid-cols-2">
            <ToneField controlId="ch-driver" label={t("settings.channels.dialog.driver")}>
              <ToneSelect
                id="ch-driver"
                value={formDriver}
                onValueChange={(v) => {
                  const next = v as ChannelDriver;
                  setFormDriver(next);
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
                  onValueChange={(v) => setFormTransport(v as ChannelTransport)}
                  options={transportOptions.filter((o) => o.value !== "builtin")}
                  aria-label={t("settings.channels.dialog.transport")}
                />
              </ToneField>
            ) : (
              <ToneField controlId="ch-app-id" label={t("settings.channels.dialog.appId")}>
                <ToneInput
                  id="ch-app-id"
                  value={formAppId}
                  onChange={(e) => setFormAppId(e.target.value)}
                  onKeyDown={handleDialogKeyDown}
                  className="font-mono"
                />
              </ToneField>
            )}
          </div>

          {!isPluginDriver && (
            <div className="space-y-4">
              <ToneField controlId="ch-app-secret" label={t("settings.channels.dialog.appSecret")}>
                <ToneInput
                  id="ch-app-secret"
                  type="password"
                  togglePassword
                  value={formAppSecret}
                  onChange={(e) => setFormAppSecret(e.target.value)}
                  onKeyDown={handleDialogKeyDown}
                  className="font-mono"
                />
              </ToneField>
              {isEmailDriver && (
                <ToneField controlId="ch-imap" label={t("settings.channels.dialog.imapHost")}>
                  <ToneInput
                    id="ch-imap"
                    value={formImapHost}
                    onChange={(e) => setFormImapHost(e.target.value)}
                    onKeyDown={handleDialogKeyDown}
                    placeholder="imap.gmail.com:993"
                    className="font-mono"
                  />
                </ToneField>
              )}
            </div>
          )}

          {isPluginDriver && (
            <div className="space-y-4">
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
                defaultOpen={Boolean(formWebhookSecret)}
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
                    value={formWebhookSecret}
                    onChange={(e) => setFormWebhookSecret(e.target.value)}
                    onKeyDown={handleDialogKeyDown}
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

          {formKind === "official_builtin" && (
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
