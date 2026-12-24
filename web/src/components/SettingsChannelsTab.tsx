import { Plug } from "lucide-react";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api } from "@/api";
import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneAccordion, type ToneAccordionItem } from "@/components/ui/accordion";
import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import type { ToneSelectOption } from "@/components/ui/select";
import { toneToast } from "@/components/ui/toaster";
import { useOpsT } from "@/lib/api-ops";
import type { ChannelDiagnosticSnapshot } from "@/lib/api-settings-ops";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type {
  ChannelDriver,
  ChannelItem,
  ChannelKind,
  ChannelRiskLevel,
  ChannelTestResult,
  ChannelTransport,
  ExtensionConfigSchema,
} from "@/types";

import {
  buildInitialSchemaValues,
  collectSchemaStringValues,
  type SchemaFormValues,
} from "./dev-studio/ConfigSchemaForm";
import { ChannelCatalogDialog } from "./settings/channels/ChannelCatalogDialog";
import { ChannelEditorDialog } from "./settings/channels/ChannelEditorDialog";
import { ChannelListCard } from "./settings/channels/ChannelListCard";
import {
  type BuiltinPreset,
  collectChannelCredentials,
  findOfficialPluginPreset,
  getPluginUrls,
  indexCatalogChannelSchemas,
  nextAvailableSlug,
  type OfficialPluginPreset,
  presetFallbackSchema,
  resolveActivePluginSchema,
  resolveChannelKindForCreate,
} from "./settings/channels/channels-utils";

export interface SettingsChannelsTabProps {
  refreshTick?: number;
}

export function SettingsChannelsTab({ refreshTick = 0 }: SettingsChannelsTabProps) {
  const { toneLocale, t } = useI18n();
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
        setCatalogSchemas(indexCatalogChannelSchemas(cat.channels));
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
    setFormSlug(nextAvailableSlug(preset.slug, channels));
    if (preset.driver === "email_imap_smtp") {
      setFormImapHost("imap.exmail.qq.com");
      setFormSmtpHost("smtp.exmail.qq.com");
    }
    setDialogOpen(true);
  }

  const activePluginSchema = useMemo<ExtensionConfigSchema | null>(
    () => resolveActivePluginSchema(activePluginPreset, catalogSchemas, editingChannel),
    [activePluginPreset, catalogSchemas, editingChannel],
  );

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
    setFormSlug(nextAvailableSlug(preset.slug, channels));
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

    const pluginStringValues =
      formDriver === "plugin" && activePluginSchema
        ? collectSchemaStringValues(activePluginSchema, pluginFields)
        : undefined;
    const credentials = collectChannelCredentials(
      {
        driver: formDriver,
        appId: formAppId,
        appSecret: formAppSecret,
        corpId: formCorpId,
        agentId: formAgentId,
        wecomSecret: formWecomSecret,
        emailPreset: formEmailPreset,
        emailUser: formEmailUser,
        emailPass: formEmailPass,
        imapHost: formImapHost,
        smtpHost: formSmtpHost,
        oauthClientId: formOauthClientId,
        oauthClientSecret: formOauthClientSecret,
        oauthRefreshToken: formOauthRefreshToken,
      },
      pluginStringValues,
    );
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
        const kind = resolveChannelKindForCreate(formDriver, formRiskLevel);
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
      <ChannelListCard
        channels={channels}
        loading={loading}
        testingId={testingId}
        togglingId={togglingId}
        testResults={testResults}
        onOpenCatalog={() => setCatalogDialogOpen(true)}
        onOpenPluginDialog={openPluginDialog}
        onTestChannel={(ch) => void handleTestChannel(ch)}
        onToggleChannel={(ch) => void handleToggleChannel(ch)}
        onEditChannel={openEditDialog}
        onRequestDeleteChannel={setPendingDelete}
      />

      {/* Accordion Developer / Custom Plugin Protocol Section */}
      <ToneSettingsSection
        title={tOps("ops.settings.channels.devSectionToggle")}
        surface={false}
        bordered
      >
        <ToneAccordion type="multiple" items={protocolAccordionItems} />
      </ToneSettingsSection>

      {/* Channel Presets Directory Dialog */}
      <ChannelCatalogDialog
        open={catalogDialogOpen}
        onClose={() => setCatalogDialogOpen(false)}
        onSelectBuiltin={openBuiltinDialog}
        onSelectOfficialPlugin={openOfficialPluginDialog}
      />

      {/* Add / Edit Channel Dialog */}
      <ChannelEditorDialog
        open={dialogOpen}
        isEditing={editingChannel !== null}
        saving={saving}
        formError={formError}
        formKind={formKind}
        formDriver={formDriver}
        formTransport={formTransport}
        formRiskLevel={formRiskLevel}
        formRiskAck={formRiskAck}
        formName={formName}
        formSlug={formSlug}
        formEndpointUrl={formEndpointUrl}
        formWebhookSecret={formWebhookSecret}
        formAppId={formAppId}
        formAppSecret={formAppSecret}
        formCorpId={formCorpId}
        formAgentId={formAgentId}
        formWecomSecret={formWecomSecret}
        formEmailPreset={formEmailPreset}
        formEmailUser={formEmailUser}
        formEmailPass={formEmailPass}
        formImapHost={formImapHost}
        formSmtpHost={formSmtpHost}
        formOauthClientId={formOauthClientId}
        formOauthClientSecret={formOauthClientSecret}
        formOauthRefreshToken={formOauthRefreshToken}
        activePluginPreset={activePluginPreset}
        activePluginSchema={activePluginSchema}
        pluginFields={pluginFields}
        driverOptions={driverOptions}
        transportOptions={transportOptions}
        emailPresetOptions={emailPresetOptions}
        riskOptions={riskOptions}
        onClose={() => setDialogOpen(false)}
        onDismissError={() => setFormError(null)}
        onChangeName={(v) => {
          setFormName(v);
          if (formError) setFormError(null);
        }}
        onChangeSlug={(v) => {
          setFormSlug(v);
          if (formError) setFormError(null);
        }}
        onChangeDriver={(next) => {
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
        onChangeTransport={setFormTransport}
        onChangeRiskLevel={(next) => {
          setFormRiskLevel(next);
          if (next === "official_api") setFormRiskAck(false);
        }}
        onChangeRiskAck={(checked) => {
          setFormRiskAck(checked);
          if (checked && formError) setFormError(null);
        }}
        onChangeEndpointUrl={setFormEndpointUrl}
        onChangeWebhookSecret={setFormWebhookSecret}
        onChangeAppId={setFormAppId}
        onChangeAppSecret={setFormAppSecret}
        onChangeCorpId={setFormCorpId}
        onChangeAgentId={setFormAgentId}
        onChangeWecomSecret={setFormWecomSecret}
        onChangeEmailPreset={(val, hosts) => {
          setFormEmailPreset(val);
          if (hosts) {
            setFormImapHost(hosts.imapHost);
            setFormSmtpHost(hosts.smtpHost);
          }
        }}
        onChangeEmailUser={setFormEmailUser}
        onChangeEmailPass={setFormEmailPass}
        onChangeImapHost={setFormImapHost}
        onChangeSmtpHost={setFormSmtpHost}
        onChangeOauthClientId={setFormOauthClientId}
        onChangeOauthClientSecret={setFormOauthClientSecret}
        onChangeOauthRefreshToken={setFormOauthRefreshToken}
        onChangePluginField={(k, v) =>
          setPluginFields((prev) => ({
            ...prev,
            [k]: v,
          }))
        }
        onKeyDown={handleDialogKeyDown}
        onSave={() => void handleSaveChannel()}
      />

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
