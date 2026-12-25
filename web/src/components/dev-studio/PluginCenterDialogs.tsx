import { CheckCircle2, ShieldAlert, Upload } from "lucide-react";
import type { ChangeEvent, RefObject } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCodeBlock } from "@/components/ui/code-block";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneSelect } from "@/components/ui/select";
import { ToneTextarea } from "@/components/ui/textarea";
import type { ExtensionScaffoldResponse } from "@/lib/api-workflows-studio";
import { useI18n } from "@/lib/i18n";
import type { ExtensionCatalogItem, ValidateExtensionManifestResponse } from "@/types";

import {
  buildInitialSchemaValues,
  ConfigSchemaForm,
  type SchemaFormValues,
} from "./ConfigSchemaForm";
import {
  formatArtifactTargets,
  getWsEndpoint,
  localizedTitle,
  SAMPLE_CHANNEL_MANIFEST,
  SAMPLE_PACK_MANIFEST,
} from "./plugin-center-helpers";

export interface PluginCenterDialogsProps {
  inspectItem: ExtensionCatalogItem | null;
  onCloseInspect: () => void;
  onOpenSqpkg: () => void;

  configTarget: ExtensionCatalogItem | null;
  onCloseConfig: () => void;
  configSlug: string;
  onConfigSlugChange: (val: string) => void;
  configName: string;
  onConfigNameChange: (val: string) => void;
  configValues: SchemaFormValues;
  onConfigValueChange: (key: string, val: string | boolean | number) => void;
  configWebhookSecret: string;
  onConfigWebhookSecretChange: (val: string) => void;
  savingConfig: boolean;
  configError: string | null;
  onDismissConfigError: () => void;
  onSaveChannelPlugin: () => void;

  validateOpen: boolean;
  onCloseValidate: () => void;
  fileInputRef: RefObject<HTMLInputElement | null>;
  manifestDraft: string;
  onManifestDraftChange: (val: string) => void;
  onManifestFileChange: (e: ChangeEvent<HTMLInputElement>) => void;
  validating: boolean;
  validationRes: ValidateExtensionManifestResponse | null;
  onClearValidation: () => void;
  validatePreviewValues: SchemaFormValues;
  onValidatePreviewValueChange: (key: string, val: string | boolean | number) => void;
  registeringCustom: boolean;
  onValidateManifest: () => void;
  onRegisterValidatedChannel: () => void;

  scaffoldOpen: boolean;
  onCloseScaffold: () => void;
  scaffoldTemplate: "channel_sidecar" | "declarative_pack" | "mcp_bridge";
  onScaffoldTemplateChange: (val: "channel_sidecar" | "declarative_pack" | "mcp_bridge") => void;
  scaffoldSlug: string;
  onScaffoldSlugChange: (val: string) => void;
  scaffoldName: string;
  onScaffoldNameChange: (val: string) => void;
  scaffoldDesc: string;
  onScaffoldDescChange: (val: string) => void;
  scaffoldLoading: boolean;
  scaffoldResult: ExtensionScaffoldResponse | null;
  onGenerateScaffold: () => void;
}

export function PluginCenterDialogs({
  inspectItem,
  onCloseInspect,
  onOpenSqpkg,
  configTarget,
  onCloseConfig,
  configSlug,
  onConfigSlugChange,
  configName,
  onConfigNameChange,
  configValues,
  onConfigValueChange,
  configWebhookSecret,
  onConfigWebhookSecretChange,
  savingConfig,
  configError,
  onDismissConfigError,
  onSaveChannelPlugin,
  validateOpen,
  onCloseValidate,
  fileInputRef,
  manifestDraft,
  onManifestDraftChange,
  onManifestFileChange,
  validating,
  validationRes,
  onClearValidation,
  validatePreviewValues,
  onValidatePreviewValueChange,
  registeringCustom,
  onValidateManifest,
  onRegisterValidatedChannel,
  scaffoldOpen,
  onCloseScaffold,
  scaffoldTemplate,
  onScaffoldTemplateChange,
  scaffoldSlug,
  onScaffoldSlugChange,
  scaffoldName,
  onScaffoldNameChange,
  scaffoldDesc,
  onScaffoldDescChange,
  scaffoldLoading,
  scaffoldResult,
  onGenerateScaffold,
}: PluginCenterDialogsProps) {
  const { toneLocale, t } = useI18n();

  return (
    <>
      {/* Inspect Extension Manifest & Schema Dialog */}
      <ToneDialog
        open={inspectItem !== null}
        onClose={onCloseInspect}
        title={
          inspectItem
            ? `${localizedTitle(inspectItem, toneLocale)} · ${t("ext.center.inspectTitle")}`
            : t("ext.center.inspectTitle")
        }
        maxWidth="lg"
        locale={toneLocale}
        footer={
          <>
            {inspectItem?.category === "pack" && (
              <ToneButton variant="secondary" size="sm" onClick={onOpenSqpkg}>
                SQPKG
              </ToneButton>
            )}
            <ToneButton variant="secondary" size="sm" onClick={onCloseInspect}>
              {t("common.close")}
            </ToneButton>
          </>
        }
      >
        {inspectItem && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-2">
              <ToneBadge tone="neutral" className="font-mono">
                {inspectItem.id || inspectItem.slug}
              </ToneBadge>
              {inspectItem.tier && (
                <ToneBadge tone="neutral" className="font-mono">
                  {inspectItem.tier}
                </ToneBadge>
              )}
              {inspectItem.transport && (
                <ToneBadge tone="neutral" className="font-mono">
                  {inspectItem.transport}
                </ToneBadge>
              )}
              {inspectItem.license && (
                <ToneBadge tone="neutral">
                  {t("ext.center.licenseLabel")}: {inspectItem.license}
                </ToneBadge>
              )}
              {inspectItem.min_host_version && (
                <ToneBadge tone="neutral" className="tone-tabular">
                  {t("ext.center.minHostLabel")}: v{inspectItem.min_host_version}
                </ToneBadge>
              )}
            </div>

            {inspectItem.egress_domains && inspectItem.egress_domains.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-secondary)]">
                  {t("ext.center.egressDomainsLabel")}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {inspectItem.egress_domains.map((domain) => (
                    <ToneBadge key={domain} tone="neutral" className="font-mono">
                      {domain}
                    </ToneBadge>
                  ))}
                </div>
              </div>
            )}

            {formatArtifactTargets(inspectItem).length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-secondary)]">
                  {t("ext.center.artifactsLabel")}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {formatArtifactTargets(inspectItem).map((target) => (
                    <ToneBadge key={target} tone="neutral" className="font-mono">
                      {target}
                    </ToneBadge>
                  ))}
                </div>
              </div>
            )}

            {inspectItem.permissions && inspectItem.permissions.length > 0 && (
              <div className="space-y-1.5">
                <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-secondary)]">
                  {t("ext.center.permissionsLabel")}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {inspectItem.permissions.map((perm) => (
                    <ToneBadge key={perm} tone="neutral" className="font-mono">
                      {perm}
                    </ToneBadge>
                  ))}
                </div>
              </div>
            )}

            <div className="space-y-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] p-3.5">
              <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink)]">
                {t("ext.center.configPreviewTitle")}
              </div>
              <ConfigSchemaForm
                schema={inspectItem.config_schema}
                values={buildInitialSchemaValues(inspectItem.config_schema)}
                onChange={() => {}}
                readOnly
                collapseOptional={false}
                idPrefix="inspect-schema"
              />
            </div>
          </div>
        )}
      </ToneDialog>

      {/* Configure Channel Plugin Dialog */}
      <ToneDialog
        open={configTarget !== null}
        onClose={() => {
          if (!savingConfig) onCloseConfig();
        }}
        closeDisabled={savingConfig}
        title={
          configTarget
            ? `${t("ext.center.configureChannelBtn")} · ${localizedTitle(configTarget, toneLocale)}`
            : t("ext.center.configureChannelBtn")
        }
        maxWidth="lg"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={savingConfig}
              onClick={onCloseConfig}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={savingConfig}
              onClick={onSaveChannelPlugin}
            >
              {t("ext.center.registerChannelBtn")}
            </ToneButton>
          </>
        }
      >
        {configTarget && (
          <div className="space-y-4">
            {configError && (
              <ToneAlert
                tone="destructive"
                title={t("devStudio.plugins.saveConfigFailedTitle")}
                dismissible
                onDismiss={onDismissConfigError}
              >
                {configError}
              </ToneAlert>
            )}

            <div className="grid gap-3 sm:grid-cols-2">
              <ToneField controlId="pc-ch-name" label={t("settings.channels.dialog.name")} required>
                <ToneInput
                  id="pc-ch-name"
                  size="sm"
                  value={configName}
                  onChange={(e) => onConfigNameChange(e.target.value)}
                />
              </ToneField>
              <ToneField controlId="pc-ch-slug" label={t("settings.channels.dialog.slug")} required>
                <ToneInput
                  id="pc-ch-slug"
                  size="sm"
                  value={configSlug}
                  onChange={(e) => onConfigSlugChange(e.target.value)}
                  className="font-mono"
                />
              </ToneField>
            </div>

            <div className="rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] p-3.5">
              <ConfigSchemaForm
                schema={configTarget.config_schema}
                values={configValues}
                onChange={onConfigValueChange}
                idPrefix={`pc-${configTarget.slug}`}
              />
            </div>

            <ToneField
              controlId="pc-wh-secret"
              label={t("settings.channels.dialog.webhookSecret")}
              optionalLabel={t("common.optional")}
            >
              <ToneInput
                id="pc-wh-secret"
                size="sm"
                type="password"
                togglePassword
                autoComplete="off"
                value={configWebhookSecret}
                onChange={(e) => onConfigWebhookSecretChange(e.target.value)}
                className="font-mono"
              />
            </ToneField>

            <div className="flex min-w-0 max-w-full items-center justify-between gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2">
              <code className="min-w-0 flex-1 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                {getWsEndpoint(configSlug.trim() || configTarget.slug)}
              </code>
              <ToneCopyButton
                value={getWsEndpoint(configSlug.trim() || configTarget.slug)}
                label={t("settings.ops.copy")}
                copiedLabel={t("settings.ops.copied")}
                size="sm"
                locale={toneLocale}
                className="shrink-0"
              />
            </div>
          </div>
        )}
      </ToneDialog>

      {/* Import & Validate fdbase-extension.json Manifest Dialog */}
      <ToneDialog
        open={validateOpen}
        onClose={() => {
          if (!validating && !registeringCustom) onCloseValidate();
        }}
        closeDisabled={validating || registeringCustom}
        title={t("ext.center.validateTitle")}
        maxWidth="lg"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={validating || registeringCustom}
              onClick={onCloseValidate}
            >
              {t("common.cancel")}
            </ToneButton>
            {validationRes?.valid && validationRes.slots?.includes("channel") && (
              <ToneButton
                variant="secondary"
                size="sm"
                loading={registeringCustom}
                onClick={onRegisterValidatedChannel}
              >
                {t("ext.center.registerChannelBtn")}
              </ToneButton>
            )}
            <ToneButton
              variant="primary"
              size="sm"
              loading={validating}
              disabled={!manifestDraft.trim()}
              onClick={onValidateManifest}
            >
              {validating ? t("ext.center.validating") : t("ext.center.validateBtn")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          <p className="tn-prose-cjk text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
            {t("ext.center.validateDesc")}
          </p>

          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              aria-hidden="true"
              tabIndex={-1}
              className="hidden"
              onChange={onManifestFileChange}
            />
            <ToneButton variant="secondary" size="xs" onClick={() => fileInputRef.current?.click()}>
              <Upload className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("ext.center.uploadJsonBtn")}
            </ToneButton>
            <ToneButton
              variant="ghost"
              size="xs"
              onClick={() => {
                onManifestDraftChange(SAMPLE_CHANNEL_MANIFEST);
                onClearValidation();
              }}
            >
              {t("ext.center.sampleChannelBtn")}
            </ToneButton>
            <ToneButton
              variant="ghost"
              size="xs"
              onClick={() => {
                onManifestDraftChange(SAMPLE_PACK_MANIFEST);
                onClearValidation();
              }}
            >
              {t("ext.center.samplePackBtn")}
            </ToneButton>
          </div>

          <ToneTextarea
            rows={9}
            value={manifestDraft}
            onChange={(e) => {
              onManifestDraftChange(e.target.value);
              if (validationRes) onClearValidation();
            }}
            aria-label="fdbase-extension.json"
            className="font-mono! sm:text-[length:var(--tone-text-xs)]"
          />

          {validationRes && (
            <div className="space-y-3">
              <ToneCallout
                tone={validationRes.valid ? "success" : "destructive"}
                title={
                  validationRes.valid
                    ? t("ext.center.validationPass")
                    : t("ext.center.validationFail")
                }
                locale={toneLocale}
              >
                {validationRes.valid ? (
                  <div className="space-y-2 text-[length:var(--tone-text-xs)]">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <CheckCircle2
                        className="h-3.5 w-3.5 text-[var(--tone-success-ink)]"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      <span className="font-mono font-semibold text-[var(--tone-ink)]">
                        {validationRes.slug}
                      </span>
                      {validationRes.version && (
                        <ToneBadge tone="neutral" className="tone-tabular font-mono">
                          v{validationRes.version}
                        </ToneBadge>
                      )}
                      {validationRes.profile && (
                        <ToneBadge tone="neutral" className="font-mono">
                          {validationRes.profile}
                        </ToneBadge>
                      )}
                    </div>

                    {validationRes.slots && validationRes.slots.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[var(--tone-ink-muted)]">
                          {t("ext.center.slotsLabel")}:
                        </span>
                        {validationRes.slots.map((slot) => (
                          <ToneBadge key={slot} tone="neutral" className="font-mono">
                            {slot}
                          </ToneBadge>
                        ))}
                      </div>
                    )}

                    {validationRes.secret_fields && validationRes.secret_fields.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[var(--tone-ink-muted)]">
                          {t("ext.center.secretsLabel")}:
                        </span>
                        {validationRes.secret_fields.map((sf) => (
                          <ToneBadge key={sf} tone="warning" className="font-mono">
                            {sf}
                          </ToneBadge>
                        ))}
                      </div>
                    )}

                    {validationRes.permissions && validationRes.permissions.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[var(--tone-ink-muted)]">
                          {t("ext.center.permissionsLabel")}:
                        </span>
                        {validationRes.permissions.map((perm) => (
                          <ToneBadge key={perm} tone="neutral" className="font-mono">
                            {perm}
                          </ToneBadge>
                        ))}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="flex items-start gap-2 text-[length:var(--tone-text-xs)]">
                    <ShieldAlert
                      className="mt-0.5 h-4 w-4 shrink-0"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    <ul className="list-disc space-y-1 pl-4">
                      {(validationRes.errors ?? ["Invalid manifest"]).map((errMsg, idx) => (
                        <li key={idx}>{errMsg}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </ToneCallout>

              {validationRes.valid && validationRes.config_schema && (
                <div className="space-y-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] p-3.5">
                  <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink)]">
                    {t("ext.center.configPreviewTitle")}
                  </div>
                  <ConfigSchemaForm
                    schema={validationRes.config_schema}
                    values={validatePreviewValues}
                    onChange={onValidatePreviewValueChange}
                    collapseOptional={false}
                    idPrefix="val-preview"
                  />
                </div>
              )}
            </div>
          )}
        </div>
      </ToneDialog>

      {/* Extension Manifest Scaffold Generator Dialog */}
      <ToneDialog
        open={scaffoldOpen}
        onClose={onCloseScaffold}
        title={t("devStudio.plugins.scaffoldTitle")}
        maxWidth="lg"
        locale={toneLocale}
        footer={
          <>
            <ToneButton variant="secondary" size="sm" onClick={onCloseScaffold}>
              {t("common.close")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={scaffoldLoading}
              onClick={onGenerateScaffold}
            >
              {t("devStudio.plugins.scaffoldGenerateBtn")}
            </ToneButton>
          </>
        }
      >
        <div className="min-w-0 max-w-full space-y-4">
          <div className="grid min-w-0 gap-3 sm:grid-cols-3">
            <ToneField
              controlId="scaffold-tpl"
              label={t("devStudio.plugins.scaffoldTemplateLabel")}
            >
              <ToneSelect
                id="scaffold-tpl"
                value={scaffoldTemplate}
                onValueChange={(v) =>
                  onScaffoldTemplateChange(
                    v as "channel_sidecar" | "declarative_pack" | "mcp_bridge",
                  )
                }
                options={[
                  {
                    value: "channel_sidecar",
                    label: t("devStudio.plugins.scaffoldTplChannel"),
                  },
                  {
                    value: "declarative_pack",
                    label: t("devStudio.plugins.scaffoldTplPack"),
                  },
                  {
                    value: "mcp_bridge",
                    label: t("devStudio.plugins.scaffoldTplMcp"),
                  },
                ]}
              />
            </ToneField>
            <ToneField controlId="scaffold-slug" label="Slug">
              <ToneInput
                id="scaffold-slug"
                value={scaffoldSlug}
                onChange={(e) => onScaffoldSlugChange(e.target.value)}
                className="font-mono sm:text-xs"
              />
            </ToneField>
            <ToneField controlId="scaffold-name" label={t("devStudio.plugins.scaffoldNameLabel")}>
              <ToneInput
                id="scaffold-name"
                value={scaffoldName}
                onChange={(e) => onScaffoldNameChange(e.target.value)}
                className="sm:text-xs"
              />
            </ToneField>
          </div>
          <ToneField controlId="scaffold-desc" label={t("devStudio.plugins.scaffoldDescLabel")}>
            <ToneInput
              id="scaffold-desc"
              value={scaffoldDesc}
              onChange={(e) => onScaffoldDescChange(e.target.value)}
              className="sm:text-xs"
            />
          </ToneField>

          {scaffoldResult && (
            <div className="min-w-0 max-w-full space-y-3 border-t border-[var(--tone-border-subtle)] pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <ToneBadge tone={scaffoldResult.validation.valid ? "success" : "destructive"}>
                    {scaffoldResult.validation.valid
                      ? t("devStudio.plugins.scaffoldValidBadge")
                      : t("devStudio.plugins.scaffoldInvalidBadge")}
                  </ToneBadge>
                  <span className="font-mono text-xs text-[var(--tone-ink-muted)]">
                    {scaffoldResult.template}
                  </span>
                </div>
              </div>

              <ToneCodeBlock
                title="manifest.json"
                language="json"
                code={scaffoldResult.manifest_json}
                showLineNumbers={false}
                maxHeight={240}
                locale={toneLocale}
                className="min-w-0 max-w-full"
              />

              {scaffoldResult.checklist?.length > 0 && (
                <div className="min-w-0 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3 text-xs">
                  <p className="mb-1.5 font-semibold text-[var(--tone-ink)]">
                    {t("devStudio.plugins.scaffoldChecklistTitle")}
                  </p>
                  <ul className="list-disc space-y-1 break-words pl-4 text-[var(--tone-ink-secondary)]">
                    {scaffoldResult.checklist.map((item, idx) => (
                      <li key={idx}>{item}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>
      </ToneDialog>
    </>
  );
}
