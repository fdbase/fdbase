import { CheckCircle2, ExternalLink, Plus, Save, Settings2, ShieldAlert } from "lucide-react";
import { useMemo, useState } from "react";

import { api } from "@/api";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneCollapse } from "@/components/ui/presence";
import { ToneTextarea } from "@/components/ui/textarea";
import { toneToast } from "@/components/ui/toaster";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { TableField, TableRecord, TableView } from "@/types";
import { isEmailField, isFormulaField, isUrlField, sanitizeExternalUrl } from "./table-format";
import { TableFieldEditor } from "./TableFieldEditor";

export interface TableFormConfig {
  title?: string;
  description?: string;
  submit_label?: string;
  success_message?: string;
  visible_fields?: string[];
  hidden_fields?: string[];
  required_fields?: string[];
}

export interface TablesFormViewProps {
  spaceSlug: string;
  tableId: string;
  tableName: string;
  tableDescription?: string;
  fields: TableField[];
  activeView?: TableView | null;
  canConfigure?: boolean;
  onSubmitted: (record: TableRecord) => void;
  onOpenRecord?: (record: TableRecord) => void;
  onSaveFormConfig?: (nextConfig: TableFormConfig) => Promise<void>;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function extractFormConfig(view?: TableView | null): TableFormConfig {
  const cfg = view?.config;
  if (!cfg || typeof cfg !== "object") return {};
  const raw = (cfg.form_settings ?? cfg.form) as TableFormConfig | undefined;
  if (!raw || typeof raw !== "object") return {};
  return raw;
}

function isEmptyFieldValue(value: unknown): boolean {
  if (value === null || value === undefined || value === "") return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "string") return value.trim() === "";
  return false;
}

export function TablesFormView({
  spaceSlug,
  tableId,
  tableName,
  tableDescription,
  fields,
  activeView,
  canConfigure = true,
  onSubmitted,
  onOpenRecord,
  onSaveFormConfig,
}: TablesFormViewProps) {
  const { toneLocale, t } = useI18n();

  const savedConfig = useMemo(() => extractFormConfig(activeView), [activeView]);
  const configKey = `${tableId}:${activeView?.id ?? "__default__"}`;

  const writableFields = useMemo(
    () => fields.filter((f) => !isFormulaField(f) && f.type !== "auto_number"),
    [fields],
  );

  // Sensitive columns are ALWAYS hidden by default unless explicitly opted-in via visible_fields
  const defaultVisibleKeys = useMemo(() => {
    if (Array.isArray(savedConfig.visible_fields)) {
      return savedConfig.visible_fields;
    }
    const hiddenSet = new Set(savedConfig.hidden_fields ?? []);
    return writableFields
      .filter((f) => !f.sensitive && !hiddenSet.has(f.field_key))
      .map((f) => f.field_key);
  }, [savedConfig.hidden_fields, savedConfig.visible_fields, writableFields]);

  const defaultRequiredKeys = useMemo(() => {
    if (Array.isArray(savedConfig.required_fields)) {
      return savedConfig.required_fields;
    }
    return writableFields.filter((f) => Boolean(f.options?.required)).map((f) => f.field_key);
  }, [savedConfig.required_fields, writableFields]);

  const [configOpen, setConfigOpen] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [draftConfigState, setDraftConfigState] = useState<{
    key: string;
    title: string;
    description: string;
    submitLabel: string;
    successMessage: string;
    visibleKeys: string[];
    requiredKeys: string[];
  }>({
    key: "",
    title: "",
    description: "",
    submitLabel: "",
    successMessage: "",
    visibleKeys: [],
    requiredKeys: [],
  });

  const activeConfig =
    draftConfigState.key === configKey
      ? draftConfigState
      : {
          key: configKey,
          title: savedConfig.title ?? "",
          description: savedConfig.description ?? "",
          submitLabel: savedConfig.submit_label ?? "",
          successMessage: savedConfig.success_message ?? "",
          visibleKeys: defaultVisibleKeys,
          requiredKeys: defaultRequiredKeys,
        };

  const patchConfig = (patch: Partial<typeof activeConfig>) => {
    setDraftConfigState({ ...activeConfig, ...patch, key: configKey });
  };

  const visibleKeySet = useMemo(
    () => new Set(activeConfig.visibleKeys),
    [activeConfig.visibleKeys],
  );
  const requiredKeySet = useMemo(
    () => new Set(activeConfig.requiredKeys),
    [activeConfig.requiredKeys],
  );

  const visibleFields = useMemo(
    () => writableFields.filter((f) => visibleKeySet.has(f.field_key)),
    [visibleKeySet, writableFields],
  );

  const [values, setValues] = useState<Record<string, unknown>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submittedRecord, setSubmittedRecord] = useState<TableRecord | null>(null);

  const formShareUrl = useMemo(() => {
    const hashPath = `#/tables/${encodeURIComponent(spaceSlug)}/${encodeURIComponent(tableId)}?view=form`;
    if (typeof window !== "undefined" && window.location?.origin) {
      return `${window.location.origin}${window.location.pathname}${hashPath}`;
    }
    return hashPath;
  }, [spaceSlug, tableId]);

  const resolvedTitle = activeConfig.title.trim() || tableName || t("tables.formTitle");
  const resolvedDesc = activeConfig.description.trim() || tableDescription || t("tables.formDesc");
  const resolvedSubmitLabel = activeConfig.submitLabel.trim() || t("tables.formSubmit");
  const resolvedSuccessMsg =
    activeConfig.successMessage.trim() || t("tables.form.successDefaultMsg");

  function validateForm(): boolean {
    const nextErrors: Record<string, string> = {};
    let hasAnyValue = false;

    for (const field of visibleFields) {
      const val = values[field.field_key];
      const empty = isEmptyFieldValue(val);
      if (!empty) hasAnyValue = true;

      if (requiredKeySet.has(field.field_key) && empty) {
        nextErrors[field.field_key] = t("tables.editor.requiredError", { name: field.name });
        continue;
      }

      if (!empty && isUrlField(field) && typeof val === "string") {
        if (!sanitizeExternalUrl(val)) {
          nextErrors[field.field_key] = t("tables.editor.invalidUrl");
        }
      }

      if (!empty && isEmailField(field) && typeof val === "string") {
        if (!EMAIL_RE.test(val.trim())) {
          nextErrors[field.field_key] = t("tables.editor.invalidEmail");
        }
      }
    }

    setFieldErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) return false;
    if (!hasAnyValue) {
      setSubmitError(t("tables.form.emptySubmitError"));
      return false;
    }
    return true;
  }

  async function handleSubmit() {
    if (!tableId || submitting) return;
    setSubmitError(null);
    if (!validateForm()) return;

    setSubmitting(true);
    try {
      const payload: Record<string, unknown> = {};
      for (const field of visibleFields) {
        const val = values[field.field_key];
        if (!isEmptyFieldValue(val) || field.type === "checkbox") {
          if (val !== undefined) payload[field.field_key] = val;
        }
      }
      const created = await api.createTableRecord(tableId, payload);
      setSubmittedRecord(created);
      setValues({});
      setFieldErrors({});
      toneToast.success(t("tables.recordCreatedToast"));
      onSubmitted(created);
    } catch (err) {
      setSubmitError(formatHumanError(err, t, "tables.recordCreateFailed").message);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleSaveConfig() {
    if (!onSaveFormConfig || savingConfig) return;
    setSavingConfig(true);
    try {
      const hiddenKeys = writableFields
        .filter((f) => !visibleKeySet.has(f.field_key))
        .map((f) => f.field_key);
      await onSaveFormConfig({
        title: activeConfig.title.trim() || undefined,
        description: activeConfig.description.trim() || undefined,
        submit_label: activeConfig.submitLabel.trim() || undefined,
        success_message: activeConfig.successMessage.trim() || undefined,
        visible_fields: activeConfig.visibleKeys,
        hidden_fields: hiddenKeys,
        required_fields: activeConfig.requiredKeys,
      });
      toneToast.success(t("tables.form.configSaved"));
      setConfigOpen(false);
    } finally {
      setSavingConfig(false);
    }
  }

  return (
    <div className="mx-auto max-w-2xl space-y-4 py-2 sm:py-4">
      {/* Top Form Utility Bar */}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <ToneCopyButton
          value={formShareUrl}
          label={t("tables.form.copyLink")}
          copiedLabel={t("tables.form.copiedLink")}
          variant="secondary"
          size="xs"
          locale={toneLocale}
        />
        {canConfigure && (
          <ToneButton
            variant={configOpen ? "secondary" : "ghost"}
            size="xs"
            aria-expanded={configOpen}
            onClick={() => setConfigOpen((v) => !v)}
          >
            <Settings2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("tables.form.settingsBtn")}
          </ToneButton>
        )}
      </div>

      {/* Collapsible Form Builder Settings Panel */}
      <ToneCollapse open={configOpen} unmountOnExit>
        <ToneCard variant="subtle" radius="lg" className="space-y-4 p-4">
          <div className="space-y-1">
            <h3 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
              {t("tables.form.settingsTitle")}
            </h3>
            <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
              {t("tables.form.settingsDesc")}
            </p>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <ToneLabel htmlFor="form-cfg-title">{t("tables.form.customTitle")}</ToneLabel>
              <ToneInput
                id="form-cfg-title"
                size="sm"
                value={activeConfig.title}
                placeholder={tableName}
                onChange={(e) => patchConfig({ title: e.target.value })}
              />
            </div>
            <div className="space-y-1">
              <ToneLabel htmlFor="form-cfg-submit">{t("tables.form.submitLabel")}</ToneLabel>
              <ToneInput
                id="form-cfg-submit"
                size="sm"
                value={activeConfig.submitLabel}
                placeholder={t("tables.formSubmit")}
                onChange={(e) => patchConfig({ submitLabel: e.target.value })}
              />
            </div>
          </div>

          <div className="space-y-1">
            <ToneLabel htmlFor="form-cfg-desc">{t("tables.form.customDesc")}</ToneLabel>
            <ToneTextarea
              id="form-cfg-desc"
              rows={2}
              value={activeConfig.description}
              placeholder={tableDescription || t("tables.formDesc")}
              onChange={(e) => patchConfig({ description: e.target.value })}
            />
          </div>

          <div className="space-y-1">
            <ToneLabel htmlFor="form-cfg-success">{t("tables.form.successMsg")}</ToneLabel>
            <ToneInput
              id="form-cfg-success"
              size="sm"
              value={activeConfig.successMessage}
              placeholder={t("tables.form.successDefaultMsg")}
              onChange={(e) => patchConfig({ successMessage: e.target.value })}
            />
          </div>

          <div className="space-y-2">
            <ToneLabel>{t("tables.form.fieldsVisibility")}</ToneLabel>
            <div className="divide-y divide-[var(--tone-border-subtle)] rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]">
              {writableFields.map((field) => {
                const isVis = visibleKeySet.has(field.field_key);
                const isReq = requiredKeySet.has(field.field_key);
                return (
                  <div
                    key={field.id}
                    className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-[length:var(--tone-text-xs)]"
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="truncate font-medium text-[var(--tone-ink)]">
                        {field.name}
                      </span>
                      {field.sensitive && (
                        <ToneBadge tone="warning">
                          <ShieldAlert
                            className="h-3 w-3"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                          {t("tables.form.sensitiveHiddenHint")}
                        </ToneBadge>
                      )}
                    </div>
                    <div className="flex items-center gap-4">
                      <ToneCheckbox
                        size="sm"
                        checked={isVis}
                        label={t("tables.form.visible")}
                        onCheckedChange={(checked) => {
                          const nextVis = checked
                            ? Array.from(new Set([...activeConfig.visibleKeys, field.field_key]))
                            : activeConfig.visibleKeys.filter((k) => k !== field.field_key);
                          const nextReq = checked
                            ? activeConfig.requiredKeys
                            : activeConfig.requiredKeys.filter((k) => k !== field.field_key);
                          patchConfig({ visibleKeys: nextVis, requiredKeys: nextReq });
                        }}
                      />
                      <ToneCheckbox
                        size="sm"
                        disabled={!isVis}
                        checked={isReq}
                        label={t("tables.form.required")}
                        onCheckedChange={(checked) => {
                          const nextReq = checked
                            ? Array.from(new Set([...activeConfig.requiredKeys, field.field_key]))
                            : activeConfig.requiredKeys.filter((k) => k !== field.field_key);
                          patchConfig({ requiredKeys: nextReq });
                        }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {onSaveFormConfig && (
            <div className="flex justify-end">
              <ToneButton
                variant="secondary"
                size="sm"
                loading={savingConfig}
                onClick={() => void handleSaveConfig()}
              >
                <Save className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {t("tables.form.saveConfig")}
              </ToneButton>
            </div>
          )}
        </ToneCard>
      </ToneCollapse>

      {/* Main Centered Tone Form Surface */}
      <ToneCard radius="lg" className="p-5 sm:p-7">
        {submittedRecord ? (
          <div className="space-y-5 py-6 text-center">
            <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-full bg-[var(--tone-success-soft)] text-[var(--tone-success)]">
              <CheckCircle2
                className="h-6 w-6"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            </div>
            <div className="space-y-1.5">
              <h2 className="tone-tabular text-[length:var(--tone-text-lg)] font-semibold text-[var(--tone-ink)]">
                {t("tables.form.successTitle", { num: submittedRecord.auto_number })}
              </h2>
              <p className="tn-prose-cjk mx-auto max-w-md text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)]">
                {resolvedSuccessMsg}
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2.5 pt-2">
              {onOpenRecord && (
                <ToneButton
                  variant="secondary"
                  size="sm"
                  onClick={() => onOpenRecord(submittedRecord)}
                >
                  <ExternalLink
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("tables.form.viewRecord")}
                </ToneButton>
              )}
              <ToneButton
                variant="primary"
                size="sm"
                onClick={() => {
                  setSubmittedRecord(null);
                  setSubmitError(null);
                }}
              >
                <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {t("tables.form.submitAnother")}
              </ToneButton>
            </div>
          </div>
        ) : (
          <div className="space-y-6">
            {/* Paper Header */}
            <div className="space-y-1.5 border-b border-[var(--tone-border-subtle)] pb-4">
              <h2 className="text-[length:var(--tone-text-lg)] font-semibold text-[var(--tone-ink)]">
                {resolvedTitle}
              </h2>
              <p className="tn-prose-cjk text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)]">
                {resolvedDesc}
              </p>
            </div>

            {submitError && (
              <ToneAlert
                tone="destructive"
                locale={toneLocale}
                title={toneLocale === "zh" ? "表单提交失败" : "Submission failed"}
                dismissible
                onDismiss={() => setSubmitError(null)}
              >
                {submitError}
              </ToneAlert>
            )}

            {visibleFields.length === 0 ? (
              <ToneEmptyState
                compact
                illustration="empty"
                title={t("tables.form.noVisibleFields")}
                action={
                  canConfigure ? (
                    <ToneButton variant="secondary" size="sm" onClick={() => setConfigOpen(true)}>
                      <Settings2
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {t("tables.form.settingsBtn")}
                    </ToneButton>
                  ) : undefined
                }
              />
            ) : (
              <div className="space-y-4">
                {visibleFields.map((field) => {
                  const isReq = requiredKeySet.has(field.field_key);
                  const helpText =
                    typeof field.options?.description === "string"
                      ? field.options.description.trim()
                      : "";
                  const errMsg = fieldErrors[field.field_key];

                  return (
                    <div key={field.id} className="space-y-1.5">
                      <ToneLabel
                        htmlFor={`collect-form-${field.field_key}`}
                        required={isReq}
                        optionalLabel={!isReq ? t("common.optional") : undefined}
                      >
                        {field.name}
                      </ToneLabel>

                      <TableFieldEditor
                        id={`collect-form-${field.field_key}`}
                        tableId={tableId}
                        field={field}
                        value={values[field.field_key]}
                        size="md"
                        disabled={submitting}
                        error={errMsg}
                        onChange={(next) => {
                          setValues((prev) => ({ ...prev, [field.field_key]: next }));
                          if (fieldErrors[field.field_key]) {
                            setFieldErrors((prev) => {
                              const copy = { ...prev };
                              delete copy[field.field_key];
                              return copy;
                            });
                          }
                          if (submitError) setSubmitError(null);
                        }}
                      />

                      {helpText && !errMsg && (
                        <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                          {helpText}
                        </p>
                      )}
                    </div>
                  );
                })}

                <div className="flex flex-wrap items-center justify-end gap-2 border-t border-[var(--tone-border-subtle)] pt-4">
                  <ToneButton
                    variant="secondary"
                    size="sm"
                    disabled={submitting}
                    onClick={() => {
                      setValues({});
                      setFieldErrors({});
                      setSubmitError(null);
                    }}
                  >
                    {t("tables.formReset")}
                  </ToneButton>
                  <ToneButton
                    variant="primary"
                    size="sm"
                    loading={submitting}
                    onClick={() => void handleSubmit()}
                  >
                    {resolvedSubmitLabel}
                  </ToneButton>
                </div>
              </div>
            )}
          </div>
        )}
      </ToneCard>
    </div>
  );
}
