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
import { useI18n } from "@/lib/i18n";
import type {
  ChannelDriver,
  ChannelRiskLevel,
  ChannelTransport,
  ExtensionConfigSchema,
} from "@/types";

import { getPluginUrls, type OfficialPluginPreset } from "./channels-utils";

export interface ChannelEditorDialogProps {
  open: boolean;
  isEditing: boolean;
  saving: boolean;
  formError: string | null;
  formDriver: ChannelDriver;
  formTransport: ChannelTransport;
  formRiskLevel: ChannelRiskLevel;
  formRiskAck: boolean;
  formName: string;
  formSlug: string;
  formEndpointUrl: string;
  formWebhookSecret: string;
  activePluginPreset: OfficialPluginPreset | null;
  activePluginSchema: ExtensionConfigSchema | null;
  pluginFields: SchemaFormValues;
  transportOptions: ReadonlyArray<ToneSelectOption>;
  riskOptions: ReadonlyArray<ToneSelectOption>;
  onClose: () => void;
  onDismissError: () => void;
  onChangeName: (v: string) => void;
  onChangeSlug: (v: string) => void;
  onChangeTransport: (next: ChannelTransport) => void;
  onChangeRiskLevel: (next: ChannelRiskLevel) => void;
  onChangeRiskAck: (checked: boolean) => void;
  onChangeEndpointUrl: (v: string) => void;
  onChangeWebhookSecret: (v: string) => void;
  onChangePluginField: (key: string, val: string | number | boolean) => void;
  onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => void;
  onSave: () => void;
}

export function ChannelEditorDialog({
  open,
  isEditing,
  saving,
  formError,
  formDriver,
  formTransport,
  formRiskLevel,
  formRiskAck,
  formName,
  formSlug,
  formEndpointUrl,
  formWebhookSecret,
  activePluginPreset,
  activePluginSchema,
  pluginFields,
  transportOptions,
  riskOptions,
  onClose,
  onDismissError,
  onChangeName,
  onChangeSlug,
  onChangeTransport,
  onChangeRiskLevel,
  onChangeRiskAck,
  onChangeEndpointUrl,
  onChangeWebhookSecret,
  onChangePluginField,
  onKeyDown,
  onSave,
}: ChannelEditorDialogProps) {
  const { toneLocale, t } = useI18n();

  const isLegacyBuiltin = formDriver !== "plugin";
  const secretKeepPlaceholder = isEditing
    ? t("ops.settings.channels.field.keepSecretPlaceholder")
    : undefined;

  const dialogUrls = useMemo(() => getPluginUrls(formSlug.trim() || "<slug>"), [formSlug]);

  return (
    <ToneDialog
      open={open}
      onClose={() => {
        if (!saving) onClose();
      }}
      closeDisabled={saving}
      title={isEditing ? t("ops.settings.channels.editTitle") : t("settings.channels.dialog.title")}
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

        {isLegacyBuiltin && (
          <ToneCallout tone="warning" title={null} locale={toneLocale}>
            {toneLocale === "zh"
              ? "内置通道驱动已迁移为独立 channel-* 外置插件。请从通道目录重新接入对应的外置插件。"
              : "Built-in channel drivers have migrated to standalone channel-* external plugins. Reconnect via the Channel Plugin Directory."}
          </ToneCallout>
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
          <ToneField controlId="ch-transport" label={t("settings.channels.dialog.transport")}>
            <ToneSelect
              id="ch-transport"
              value={formTransport === "builtin" ? "reverse_ws" : formTransport}
              disabled={isEditing}
              onValueChange={(v) => onChangeTransport(v as ChannelTransport)}
              options={transportOptions}
              aria-label={t("settings.channels.dialog.transport")}
            />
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
        </div>

        {/* External Channel Plugin Protocol (Official channel-* Sidecars + Generic v1.0) */}
        <div className="space-y-4">
          {activePluginSchema && (
            <div className="space-y-3 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3.5">
              {activePluginPreset && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink)]">
                    {t(activePluginPreset.titleKey)}
                  </span>
                  <ToneBadge tone="neutral">{t(activePluginPreset.cardTierKey)}</ToneBadge>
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
              formTransport === "webhook"
                ? t("settings.channels.webhookEndpoint")
                : t("settings.channels.wsEndpoint")
            }
          >
            <div className="flex min-w-0 items-center justify-between gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2">
              <code className="min-w-0 flex-1 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]">
                {formTransport === "webhook" ? dialogUrls.webhookUrl : dialogUrls.wsUrl}
              </code>
              <div className="shrink-0">
                <ToneCopyButton
                  value={formTransport === "webhook" ? dialogUrls.webhookUrl : dialogUrls.wsUrl}
                  label={t("settings.ops.copy")}
                  copiedLabel={t("settings.ops.copied")}
                  size="sm"
                  locale={toneLocale}
                />
              </div>
            </div>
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

        <ToneCallout tone="neutral" title={null} locale={toneLocale}>
          {t("settings.providers.apiKeyHint")}
        </ToneCallout>
      </div>
    </ToneDialog>
  );
}
