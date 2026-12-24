import { type KeyboardEvent, useMemo } from "react";

import { ConfigSchemaForm, type SchemaFormValues } from "@/components/dev-studio/ConfigSchemaForm";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneField } from "@/components/ui/field";
import { ToneInput } from "@/components/ui/input";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneStatefulButton } from "@/components/ui/stateful-button";
import { useOpsT } from "@/lib/api-ops";
import { useI18n } from "@/lib/i18n";
import type {
  ChannelDriver,
  ChannelKind,
  ChannelRiskLevel,
  ChannelTransport,
  ExtensionConfigSchema,
} from "@/types";

import {
  getPluginUrls,
  type OfficialPluginPreset,
  resolveEmailPresetHosts,
} from "./channels-utils";

export interface ChannelEditorDialogProps {
  open: boolean;
  isEditing: boolean;
  saving: boolean;
  formError: string | null;
  formKind: ChannelKind;
  formDriver: ChannelDriver;
  formTransport: ChannelTransport;
  formRiskLevel: ChannelRiskLevel;
  formRiskAck: boolean;
  formName: string;
  formSlug: string;
  formEndpointUrl: string;
  formWebhookSecret: string;
  formAppId: string;
  formAppSecret: string;
  formCorpId: string;
  formAgentId: string;
  formWecomSecret: string;
  formEmailPreset: string;
  formEmailUser: string;
  formEmailPass: string;
  formImapHost: string;
  formSmtpHost: string;
  formOauthClientId: string;
  formOauthClientSecret: string;
  formOauthRefreshToken: string;
  activePluginPreset: OfficialPluginPreset | null;
  activePluginSchema: ExtensionConfigSchema | null;
  pluginFields: SchemaFormValues;
  driverOptions: ReadonlyArray<ToneSelectOption>;
  transportOptions: ReadonlyArray<ToneSelectOption>;
  emailPresetOptions: ReadonlyArray<ToneSelectOption>;
  riskOptions: ReadonlyArray<ToneSelectOption>;
  onClose: () => void;
  onDismissError: () => void;
  onChangeName: (v: string) => void;
  onChangeSlug: (v: string) => void;
  onChangeDriver: (next: ChannelDriver) => void;
  onChangeTransport: (next: ChannelTransport) => void;
  onChangeRiskLevel: (next: ChannelRiskLevel) => void;
  onChangeRiskAck: (checked: boolean) => void;
  onChangeEndpointUrl: (v: string) => void;
  onChangeWebhookSecret: (v: string) => void;
  onChangeAppId: (v: string) => void;
  onChangeAppSecret: (v: string) => void;
  onChangeCorpId: (v: string) => void;
  onChangeAgentId: (v: string) => void;
  onChangeWecomSecret: (v: string) => void;
  onChangeEmailPreset: (val: string, hosts: { imapHost: string; smtpHost: string } | null) => void;
  onChangeEmailUser: (v: string) => void;
  onChangeEmailPass: (v: string) => void;
  onChangeImapHost: (v: string) => void;
  onChangeSmtpHost: (v: string) => void;
  onChangeOauthClientId: (v: string) => void;
  onChangeOauthClientSecret: (v: string) => void;
  onChangeOauthRefreshToken: (v: string) => void;
  onChangePluginField: (key: string, val: string | number | boolean) => void;
  onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => void;
  onSave: () => void;
}

export function ChannelEditorDialog({
  open,
  isEditing,
  saving,
  formError,
  formKind,
  formDriver,
  formTransport,
  formRiskLevel,
  formRiskAck,
  formName,
  formSlug,
  formEndpointUrl,
  formWebhookSecret,
  formAppId,
  formAppSecret,
  formCorpId,
  formAgentId,
  formWecomSecret,
  formEmailPreset,
  formEmailUser,
  formEmailPass,
  formImapHost,
  formSmtpHost,
  formOauthClientId,
  formOauthClientSecret,
  formOauthRefreshToken,
  activePluginPreset,
  activePluginSchema,
  pluginFields,
  driverOptions,
  transportOptions,
  emailPresetOptions,
  riskOptions,
  onClose,
  onDismissError,
  onChangeName,
  onChangeSlug,
  onChangeDriver,
  onChangeTransport,
  onChangeRiskLevel,
  onChangeRiskAck,
  onChangeEndpointUrl,
  onChangeWebhookSecret,
  onChangeAppId,
  onChangeAppSecret,
  onChangeCorpId,
  onChangeAgentId,
  onChangeWecomSecret,
  onChangeEmailPreset,
  onChangeEmailUser,
  onChangeEmailPass,
  onChangeImapHost,
  onChangeSmtpHost,
  onChangeOauthClientId,
  onChangeOauthClientSecret,
  onChangeOauthRefreshToken,
  onChangePluginField,
  onKeyDown,
  onSave,
}: ChannelEditorDialogProps) {
  const { toneLocale, t } = useI18n();
  const tOps = useOpsT();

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
    <ToneDialog
      open={open}
      onClose={() => {
        if (!saving) onClose();
      }}
      closeDisabled={saving}
      title={
        isEditing ? tOps("ops.settings.channels.editTitle") : t("settings.channels.dialog.title")
      }
      maxWidth="md"
      locale={toneLocale}
      footer={
        <>
          <ToneButton variant="secondary" size="sm" disabled={saving} onClick={onClose}>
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
            onClick={onSave}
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
            onDismiss={onDismissError}
          >
            {formError}
          </ToneAlert>
        )}

        <div className="grid gap-4 sm:grid-cols-2">
          <ToneField controlId="ch-name" label={t("settings.channels.dialog.name")} required>
            <ToneInput
              id="ch-name"
              value={formName}
              onChange={(e) => onChangeName(e.target.value)}
              onKeyDown={onKeyDown}
              placeholder="Feishu / Slack Bridge"
            />
          </ToneField>

          <ToneField controlId="ch-slug" label={t("settings.channels.dialog.slug")} required>
            <ToneInput
              id="ch-slug"
              value={formSlug}
              disabled={isEditing}
              onChange={(e) => onChangeSlug(e.target.value)}
              onKeyDown={onKeyDown}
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
              onValueChange={(v) => onChangeDriver(v as ChannelDriver)}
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
                onValueChange={(v) => onChangeTransport(v as ChannelTransport)}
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
                onValueChange={(val) => onChangeEmailPreset(val, resolveEmailPresetHosts(val))}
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
                onChange={(e) => onChangeAppId(e.target.value)}
                onKeyDown={onKeyDown}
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
                onChange={(e) => onChangeAppSecret(e.target.value)}
                onKeyDown={onKeyDown}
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
                  onChange={(e) => onChangeCorpId(e.target.value)}
                  onKeyDown={onKeyDown}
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
                  onChange={(e) => onChangeAgentId(e.target.value)}
                  onKeyDown={onKeyDown}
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
                onChange={(e) => onChangeWecomSecret(e.target.value)}
                onKeyDown={onKeyDown}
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
                  onChange={(e) => onChangeEmailUser(e.target.value)}
                  onKeyDown={onKeyDown}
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
                    onChange={(e) => onChangeEmailPass(e.target.value)}
                    onKeyDown={onKeyDown}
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
                    onChange={(e) => onChangeOauthClientId(e.target.value)}
                    onKeyDown={onKeyDown}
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
                    onChange={(e) => onChangeOauthClientSecret(e.target.value)}
                    onKeyDown={onKeyDown}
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
                    onChange={(e) => onChangeOauthRefreshToken(e.target.value)}
                    onKeyDown={onKeyDown}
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
                  onChange={(e) => onChangeImapHost(e.target.value)}
                  onKeyDown={onKeyDown}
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
                  onChange={(e) => onChangeSmtpHost(e.target.value)}
                  onKeyDown={onKeyDown}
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
                  onChange={onChangePluginField}
                  isEditing={isEditing}
                  secretKeepPlaceholder={secretKeepPlaceholder}
                  idPrefix="ch-plugin"
                  onKeyDown={onKeyDown}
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
                  onValueChange={(v) => onChangeRiskLevel(v as ChannelRiskLevel)}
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
                  onChange={(e) => onChangeEndpointUrl(e.target.value)}
                  onKeyDown={onKeyDown}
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
                  onChange={(e) => onChangeWebhookSecret(e.target.value)}
                  onKeyDown={onKeyDown}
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
                    onCheckedChange={onChangeRiskAck}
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
  );
}
