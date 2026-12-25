import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Globe,
  Plus,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import {
  Component,
  type ErrorInfo,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneLocaleSwitcher } from "@/components/ui/locale-switcher";
import { ToneSelect } from "@/components/ui/select";
import { ToneSpinner } from "@/components/ui/spinner";
import { ToneSwitch } from "@/components/ui/switch";
import { ToneTextarea } from "@/components/ui/textarea";
import { useI18n } from "@/lib/i18n";

export interface PublicFormFieldSpec {
  field_key: string;
  name: string;
  type: string;
  required?: boolean;
  options?: Record<string, unknown>;
}

export interface PublicFormConditionalRule {
  id?: string;
  target_field?: string;
  when_field?: string;
  equals_value?: string;
}

export interface PublicFormDefinition {
  form_id: string;
  title: string;
  description: string;
  submit_label?: string;
  success_message?: string;
  rate_limit_per_min: number;
  fields: PublicFormFieldSpec[];
  conditional_rules?: PublicFormConditionalRule[];
}

export interface PublicFormSubmissionResult {
  submitted: boolean;
  submission_id: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SAFE_HTTP_RE = /^https?:\/\/.+/i;

function isEmptyValue(value: unknown): boolean {
  if (value === null || value === undefined || value === "") return true;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === "string") return value.trim() === "";
  return false;
}

function extractChoices(
  options?: Record<string, unknown>,
  locale?: string,
): Array<{ value: string; label: string }> {
  const raw = options?.choices ?? options?.options;
  if (!Array.isArray(raw)) return [];
  const preferZh = Boolean(locale?.startsWith("zh"));
  const out: Array<{ value: string; label: string }> = [];
  for (const item of raw) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed) out.push({ value: trimmed, label: trimmed });
    } else if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const val =
        (typeof obj.value === "string" && obj.value.trim()) ||
        (typeof obj.name === "string" && obj.name.trim()) ||
        (typeof obj.label === "string" && obj.label.trim()) ||
        "";
      if (!val) continue;
      const rawLabel =
        (typeof obj.label === "string" && obj.label.trim()) ||
        (typeof obj.name === "string" && obj.name.trim()) ||
        val;
      const parts = rawLabel.split(/\s*\/\s*/);
      const label =
        parts.length === 2 ? (preferZh ? parts[1] : parts[0])?.trim() || rawLabel : rawLabel;
      out.push({ value: val, label });
    }
  }
  return out;
}

function coercePublicFieldValue(field: PublicFormFieldSpec, value: unknown): unknown {
  if (field.type === "checkbox") {
    return Boolean(value);
  }
  if (field.type === "number" || field.type === "currency" || field.type === "percent") {
    if (value === "" || value === null || value === undefined) return undefined;
    const num = Number(value);
    return Number.isFinite(num) ? num : value;
  }
  if (field.type === "multi_select") {
    return Array.isArray(value) ? value : [];
  }
  return typeof value === "string" ? value.trim() : value;
}

function parseErrorBody(rawText: string, status: number): { message: string; code?: string } {
  const trimmed = rawText.trim();
  if (!trimmed) return { message: `HTTP ${status}` };
  try {
    const parsed = JSON.parse(trimmed) as {
      message?: string;
      detail?: string;
      error?: string;
      code?: string;
    };
    return {
      message: parsed.message || parsed.detail || parsed.error || `HTTP ${status}`,
      code: typeof parsed.code === "string" ? parsed.code : undefined,
    };
  } catch {
    return { message: trimmed };
  }
}

interface ErrorBoundaryProps {
  fallbackTitle: string;
  fallbackDesc: string;
  retryLabel: string;
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
}

class PublicFormErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(_err: Error, _info: ErrorInfo) {
    // Isolated public form render boundary.
  }

  render() {
    if (this.state.hasError) {
      return (
        <main className="flex min-h-screen items-center justify-center bg-[var(--tone-bg)] px-4 py-10">
          <ToneCard radius="lg" className="w-full max-w-md p-6">
            <ToneEmptyState
              icon={
                <AlertTriangle
                  className="h-8 w-8 text-[var(--tone-danger-ink)]"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              }
              title={this.props.fallbackTitle}
              description={this.props.fallbackDesc}
              action={
                <ToneButton
                  variant="secondary"
                  size="sm"
                  onClick={() => this.setState({ hasError: false })}
                >
                  <RefreshCw
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {this.props.retryLabel}
                </ToneButton>
              }
            />
          </ToneCard>
        </main>
      );
    }
    return this.props.children;
  }
}

function PublicFormInner({ token }: { token: string }) {
  const { locale, toneLocale, setLocale, t } = useI18n();
  const [reloadTick, setReloadTick] = useState(0);
  const requestKey = `${token}\0${reloadTick}`;
  const [loadState, setLoadState] = useState<{
    key: string;
    definition: PublicFormDefinition | null;
    error: { kind: "not_found" | "rate_limit" | "error"; message?: string } | null;
  }>({
    key: "",
    definition: null,
    error: null,
  });

  const loading = Boolean(token) && loadState.key !== requestKey;
  const definition = loadState.key === requestKey ? loadState.definition : null;
  const loadError = !token
    ? ({ kind: "not_found" } as const)
    : loadState.key === requestKey
      ? loadState.error
      : null;

  const [values, setValues] = useState<Record<string, unknown>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [retryAfterSec, setRetryAfterSec] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [submission, setSubmission] = useState<PublicFormSubmissionResult | null>(null);
  const submitLockRef = useRef(false);

  useEffect(() => {
    if (!token) return;
    let active = true;
    const controller = new AbortController();
    const key = requestKey;
    fetch(`/api/v1/public/forms/${encodeURIComponent(token)}`, {
      method: "GET",
      credentials: "omit",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!active) return;
        if (res.status === 404) {
          setLoadState({ key, definition: null, error: { kind: "not_found" } });
          return;
        }
        if (res.status === 429) {
          const retry = Number(res.headers.get("Retry-After") || "30");
          setRetryAfterSec(Number.isFinite(retry) && retry > 0 ? Math.ceil(retry) : 30);
          setLoadState({ key, definition: null, error: { kind: "rate_limit" } });
          return;
        }
        if (!res.ok) {
          const body = parseErrorBody(await res.text().catch(() => ""), res.status);
          setLoadState({ key, definition: null, error: { kind: "error", message: body.message } });
          return;
        }
        const data = (await res.json()) as PublicFormDefinition;
        setLoadState({ key, definition: data, error: null });
      })
      .catch((err: unknown) => {
        if (!active || (err instanceof Error && err.name === "AbortError")) return;
        setLoadState({
          key,
          definition: null,
          error: { kind: "error" },
        });
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [requestKey, token]);

  useEffect(() => {
    if (retryAfterSec <= 0) return;
    const timer = window.setInterval(() => {
      setRetryAfterSec((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [retryAfterSec]);

  const rawConditionalRules = definition?.conditional_rules;
  const conditionalRules = useMemo(() => {
    if (!Array.isArray(rawConditionalRules)) return [];
    return rawConditionalRules.filter(
      (
        r,
      ): r is Required<
        Pick<PublicFormConditionalRule, "target_field" | "when_field" | "equals_value">
      > => Boolean(r && typeof r.target_field === "string" && typeof r.when_field === "string"),
    );
  }, [rawConditionalRules]);

  const visibleFields = useMemo(() => {
    const rawFields = (definition?.fields ?? []).filter((f) => f.type !== "attachment");
    return rawFields.filter((f) => {
      const rules = conditionalRules.filter((r) => r.target_field === f.field_key);
      if (rules.length === 0) return true;
      return rules.every((rule) => {
        const cur = values[rule.when_field];
        const curStr = cur === null || cur === undefined ? "" : String(cur).trim().toLowerCase();
        return (
          curStr ===
          String(rule.equals_value ?? "")
            .trim()
            .toLowerCase()
        );
      });
    });
  }, [conditionalRules, definition?.fields, values]);

  function validate(): boolean {
    const nextErrors: Record<string, string> = {};
    let hasAnyValue = false;

    for (const field of visibleFields) {
      const val = values[field.field_key];
      const empty = isEmptyValue(val);
      if (!empty || field.type === "checkbox") {
        if (!empty || val === true) hasAnyValue = true;
      }

      if (field.required && empty) {
        nextErrors[field.field_key] = t("tables.editor.requiredError", { name: field.name });
        continue;
      }

      if (
        !empty &&
        (field.type === "number" || field.type === "currency" || field.type === "percent")
      ) {
        const num = Number(val);
        if (!Number.isFinite(num)) {
          nextErrors[field.field_key] = t("tables.publicForm.invalidNumber");
        }
      }

      if (!empty && field.type === "email" && typeof val === "string") {
        if (!EMAIL_RE.test(val.trim())) {
          nextErrors[field.field_key] = t("tables.editor.invalidEmail");
        }
      }

      if (!empty && field.type === "url" && typeof val === "string") {
        if (!SAFE_HTTP_RE.test(val.trim())) {
          nextErrors[field.field_key] = t("tables.editor.invalidUrl");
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

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!definition || submitting || submitLockRef.current || retryAfterSec > 0) return;
    setSubmitError(null);
    if (!validate()) return;

    const payload: Record<string, unknown> = {};
    for (const field of visibleFields) {
      const val = values[field.field_key];
      if (!isEmptyValue(val) || field.type === "checkbox") {
        const coerced = coercePublicFieldValue(field, val);
        if (coerced !== undefined) payload[field.field_key] = coerced;
      }
    }

    submitLockRef.current = true;
    setSubmitting(true);
    try {
      const res = await fetch(`/api/v1/public/forms/${encodeURIComponent(token)}`, {
        method: "POST",
        credentials: "omit",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ data: payload }),
      });
      if (res.status === 429) {
        const retry = Number(res.headers.get("Retry-After") || "30");
        const sec = Number.isFinite(retry) && retry > 0 ? Math.ceil(retry) : 30;
        setRetryAfterSec(sec);
        setSubmitError(t("tables.publicForm.rateLimited", { seconds: sec }));
        return;
      }
      if (!res.ok) {
        const errInfo = parseErrorBody(await res.text().catch(() => ""), res.status);
        setSubmitError(errInfo.message || t("tables.publicForm.submitFailed"));
        return;
      }
      const receipt = (await res.json()) as PublicFormSubmissionResult;
      setSubmission(receipt);
      setValues({});
      setFieldErrors({});
      setSubmitError(null);
    } catch {
      setSubmitError(t("tables.publicForm.networkError"));
    } finally {
      setSubmitting(false);
      submitLockRef.current = false;
    }
  }

  function updateField(fieldKey: string, nextVal: unknown) {
    setValues((prev) => ({ ...prev, [fieldKey]: nextVal }));
    if (fieldErrors[fieldKey]) {
      setFieldErrors((prev) => {
        const copy = { ...prev };
        delete copy[fieldKey];
        return copy;
      });
    }
    if (submitError) setSubmitError(null);
  }

  function renderFieldInput(field: PublicFormFieldSpec) {
    const inputId = `pub-form-${field.field_key}`;
    const val = values[field.field_key];
    const placeholder =
      typeof field.options?.placeholder === "string" ? field.options.placeholder : undefined;

    if (field.type === "checkbox") {
      return (
        <div className="pt-1">
          <ToneSwitch
            checked={Boolean(val)}
            disabled={submitting}
            onCheckedChange={(checked) => updateField(field.field_key, checked)}
            label={field.name}
          />
        </div>
      );
    }

    if (field.type === "single_select") {
      const choices = extractChoices(field.options, locale);
      return (
        <ToneSelect
          size="md"
          locale={toneLocale}
          disabled={submitting}
          value={typeof val === "string" ? val : ""}
          placeholder={placeholder || t("tables.publicForm.selectPlaceholder")}
          options={choices}
          onValueChange={(next) => updateField(field.field_key, next)}
        />
      );
    }

    if (field.type === "multi_select") {
      const choices = extractChoices(field.options, locale);
      const selected = Array.isArray(val) ? (val as string[]) : [];
      return (
        <div className="space-y-1.5 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-2.5">
          {choices.length === 0 ? (
            <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
              {t("tables.editor.multiSelectEmpty")}
            </p>
          ) : (
            choices.map((choice) => {
              const checked = selected.includes(choice.value);
              return (
                <ToneCheckbox
                  key={choice.value}
                  size="sm"
                  disabled={submitting}
                  checked={checked}
                  label={choice.label}
                  onCheckedChange={(nextChecked) => {
                    const nextList = nextChecked
                      ? Array.from(new Set([...selected, choice.value]))
                      : selected.filter((v) => v !== choice.value);
                    updateField(field.field_key, nextList);
                  }}
                />
              );
            })
          )}
        </div>
      );
    }

    if (field.type === "long_text") {
      return (
        <ToneTextarea
          id={inputId}
          rows={3}
          disabled={submitting}
          value={typeof val === "string" ? val : ""}
          placeholder={placeholder}
          onChange={(e) => updateField(field.field_key, e.target.value)}
        />
      );
    }

    const inputType =
      field.type === "number" || field.type === "currency" || field.type === "percent"
        ? "number"
        : field.type === "date"
          ? "date"
          : field.type === "datetime"
            ? "datetime-local"
            : field.type === "email"
              ? "email"
              : field.type === "url"
                ? "url"
                : field.type === "phone"
                  ? "tel"
                  : "text";

    return (
      <ToneInput
        id={inputId}
        size="md"
        type={inputType}
        step={inputType === "number" ? "any" : undefined}
        disabled={submitting}
        value={val === undefined || val === null ? "" : String(val)}
        placeholder={placeholder}
        onChange={(e) => updateField(field.field_key, e.target.value)}
      />
    );
  }

  return (
    <main className="min-h-screen bg-[var(--tone-bg)] px-4 py-8 sm:py-12">
      <div className="mx-auto max-w-2xl space-y-4">
        <div className="flex items-center justify-between gap-2">
          <ToneBadge tone="neutral" size="sm">
            <Globe className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("tables.publicForm.badge")}
          </ToneBadge>
          <ToneLocaleSwitcher
            value={toneLocale}
            onValueChange={(next) => setLocale(next === "zh" ? "zh-CN" : "en")}
            size="sm"
          />
        </div>

        <ToneCard radius="lg" className="p-5 sm:p-7">
          {loading ? (
            <div className="flex flex-col items-center justify-center gap-3 py-12 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
              <ToneSpinner size="md" />
              <span>{t("tables.publicForm.loading")}</span>
            </div>
          ) : loadError ? (
            <ToneEmptyState
              icon={
                loadError.kind === "rate_limit" ? (
                  <Clock
                    className="h-8 w-8 text-[var(--tone-warning-ink)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                ) : (
                  <AlertTriangle
                    className="h-8 w-8 text-[var(--tone-ink-muted)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                )
              }
              title={
                loadError.kind === "not_found"
                  ? t("tables.publicForm.notFoundTitle")
                  : loadError.kind === "rate_limit"
                    ? t("tables.publicForm.rateLimitedTitle")
                    : t("tables.publicForm.loadErrorTitle")
              }
              description={
                loadError.kind === "not_found"
                  ? t("tables.publicForm.notFoundDesc")
                  : loadError.kind === "rate_limit"
                    ? t("tables.publicForm.rateLimited", { seconds: retryAfterSec || 30 })
                    : loadError.message || t("tables.publicForm.loadErrorDesc")
              }
              action={
                loadError.kind !== "not_found" ? (
                  <ToneButton
                    variant="secondary"
                    size="sm"
                    disabled={retryAfterSec > 0}
                    onClick={() => setReloadTick((n) => n + 1)}
                  >
                    <RefreshCw
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {retryAfterSec > 0
                      ? t("tables.publicForm.retryCountdown", { seconds: retryAfterSec })
                      : t("common.retry")}
                  </ToneButton>
                ) : undefined
              }
            />
          ) : submission ? (
            <div className="space-y-5 py-6 text-center">
              <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-full bg-[var(--tone-success-soft)] text-[var(--tone-success)]">
                <CheckCircle2
                  className="h-6 w-6"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </div>
              <div className="space-y-1.5">
                <h1 className="text-[length:var(--tone-text-lg)] font-semibold text-[var(--tone-ink)]">
                  {t("tables.publicForm.submittedTitle")}
                </h1>
                <p className="tn-prose-cjk mx-auto max-w-md text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)]">
                  {definition?.success_message?.trim() || t("tables.form.successDefaultMsg")}
                </p>
                {submission.submission_id && (
                  <p className="tone-tabular font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    {t("tables.publicForm.receiptId", { id: submission.submission_id })}
                  </p>
                )}
              </div>
              <div className="pt-2">
                <ToneButton
                  variant="primary"
                  size="sm"
                  onClick={() => {
                    setSubmission(null);
                    setSubmitError(null);
                  }}
                >
                  <Plus
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("tables.form.submitAnother")}
                </ToneButton>
              </div>
            </div>
          ) : definition ? (
            <form onSubmit={(e) => void handleSubmit(e)} className="space-y-6" noValidate>
              <div className="space-y-1.5 border-b border-[var(--tone-border-subtle)] pb-4">
                <h1 className="text-[length:var(--tone-text-lg)] font-semibold text-[var(--tone-ink)]">
                  {definition.title || t("tables.formTitle")}
                </h1>
                {definition.description && (
                  <p className="tn-prose-cjk text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)]">
                    {definition.description}
                  </p>
                )}
              </div>

              {submitError && (
                <ToneAlert
                  tone={retryAfterSec > 0 ? "warning" : "destructive"}
                  locale={toneLocale}
                  title={
                    retryAfterSec > 0
                      ? t("tables.publicForm.rateLimitedTitle")
                      : t("tables.form.submitFailedTitle")
                  }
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
                  title={t("tables.publicForm.emptyFieldsTitle")}
                />
              ) : (
                <div className="space-y-4">
                  {visibleFields.map((field) => {
                    const errMsg = fieldErrors[field.field_key];
                    const helpText =
                      typeof field.options?.help_text === "string"
                        ? field.options.help_text.trim()
                        : "";
                    return (
                      <div key={field.field_key} className="space-y-1.5">
                        {field.type !== "checkbox" && (
                          <ToneLabel
                            htmlFor={`pub-form-${field.field_key}`}
                            required={Boolean(field.required)}
                            optionalLabel={!field.required ? t("common.optional") : undefined}
                          >
                            {field.name}
                          </ToneLabel>
                        )}
                        {renderFieldInput(field)}
                        {errMsg ? (
                          <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-danger-ink)]">
                            {errMsg}
                          </p>
                        ) : helpText ? (
                          <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                            {helpText}
                          </p>
                        ) : null}
                      </div>
                    );
                  })}

                  <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tone-border-subtle)] pt-4">
                    <span className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                      <ShieldCheck
                        className="h-3.5 w-3.5 shrink-0"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {t("tables.publicForm.isolatedHint")}
                    </span>
                    <ToneButton
                      type="submit"
                      variant="primary"
                      size="sm"
                      loading={submitting}
                      disabled={submitting || retryAfterSec > 0}
                    >
                      {retryAfterSec > 0
                        ? t("tables.publicForm.retryCountdown", { seconds: retryAfterSec })
                        : definition.submit_label?.trim() || t("tables.formSubmit")}
                    </ToneButton>
                  </div>
                </div>
              )}
            </form>
          ) : null}
        </ToneCard>
      </div>
    </main>
  );
}

export function PublicFormPage({ token }: { token: string }) {
  const { t } = useI18n();
  return (
    <PublicFormErrorBoundary
      fallbackTitle={t("tables.publicForm.boundaryTitle")}
      fallbackDesc={t("tables.publicForm.boundaryDesc")}
      retryLabel={t("common.retry")}
    >
      <PublicFormInner token={token} />
    </PublicFormErrorBoundary>
  );
}

export default PublicFormPage;
