import { CheckCircle2, Clock, FlaskConical, Play, ShieldCheck } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  ontologyApi,
  type OntologyActionExecuteResponse,
  type OntologyActionTypeDef,
} from "@/api/ontology";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneInput } from "@/components/ui/input";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { ToneTextarea } from "@/components/ui/textarea";
import { createAbortRegistry, isAbortError } from "@/lib/http";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { toneCn } from "@/lib/tone-cn";
import { buildSafeApprovalUri } from "@/shell/tone-ir-ontology";

import {
  actionEffectLabelKey,
  buildActionPayload,
  pickLocalizedName,
  riskLevelMeta,
} from "./ontology-helpers";

function formatDiffValue(val: unknown): string {
  if (val === null || val === undefined) return "—";
  if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
    return String(val);
  }
  try {
    return JSON.stringify(val);
  } catch {
    return "—";
  }
}

export interface OntologyActionsTabProps {
  spaceSlug: string;
  namespace: string;
  actionTypes: ReadonlyArray<OntologyActionTypeDef>;
  selectedActionId: string;
  onSelectActionId: (id: string) => void;
  onNavigateUri?: FdbNavigateHandler;
}

export function OntologyActionsTab({
  spaceSlug,
  namespace,
  actionTypes,
  selectedActionId,
  onSelectActionId,
  onNavigateUri,
}: OntologyActionsTabProps) {
  const { locale, toneLocale, t } = useI18n();
  const activeAction = useMemo(
    () => actionTypes.find((a) => a.id === selectedActionId) ?? actionTypes[0],
    [actionTypes, selectedActionId],
  );

  const actionScopeKey = `${spaceSlug}:${namespace}:${activeAction?.id ?? ""}`;
  const defaultParamValues = useMemo(() => {
    const defaults: Record<string, string> = {};
    for (const p of activeAction?.parameters ?? []) {
      if (p.default !== undefined && p.default !== null) {
        defaults[p.name] = typeof p.default === "string" ? p.default : JSON.stringify(p.default);
      }
    }
    return defaults;
  }, [activeAction]);

  const [formState, setFormState] = useState<{
    scopeKey: string;
    paramValues: Record<string, string>;
    reason: string;
    lastResult: OntologyActionExecuteResponse | null;
    execError: { message: string; diagnostic?: string } | null;
  }>({
    scopeKey: "",
    paramValues: {},
    reason: "",
    lastResult: null,
    execError: null,
  });
  const [submittingState, setSubmittingState] = useState<{
    scopeKey: string;
    mode: "dry_run" | "execute";
  } | null>(null);
  const abortRef = useRef(createAbortRegistry());

  useEffect(() => {
    const reg = abortRef.current;
    return () => {
      reg.abortAll();
    };
  }, []);

  useEffect(() => {
    abortRef.current.abort("execute");
  }, [actionScopeKey]);

  const submittingMode = submittingState?.scopeKey === actionScopeKey ? submittingState.mode : null;
  const paramValues =
    formState.scopeKey === actionScopeKey ? formState.paramValues : defaultParamValues;
  const reason = formState.scopeKey === actionScopeKey ? formState.reason : "";
  const lastResult = formState.scopeKey === actionScopeKey ? formState.lastResult : null;
  const execError = formState.scopeKey === actionScopeKey ? formState.execError : null;

  const runAction = useCallback(
    async (dryRun: boolean) => {
      if (!activeAction) return;
      const signal = abortRef.current.next("execute");
      const trimmedReason = reason.trim();
      setSubmittingState({ scopeKey: actionScopeKey, mode: dryRun ? "dry_run" : "execute" });
      setFormState((prev) => ({
        scopeKey: actionScopeKey,
        paramValues: prev.scopeKey === actionScopeKey ? prev.paramValues : defaultParamValues,
        reason: prev.scopeKey === actionScopeKey ? prev.reason : "",
        lastResult: prev.scopeKey === actionScopeKey ? prev.lastResult : null,
        execError: null,
      }));
      try {
        const params = buildActionPayload(activeAction.parameters, paramValues);
        const res = await ontologyApi.executeAction(
          {
            space_slug: spaceSlug,
            namespace,
            action_type: activeAction.id,
            params,
            dry_run: dryRun,
            ...(trimmedReason ? { reason: trimmedReason } : {}),
          },
          { signal },
        );
        if (signal.aborted) return;
        setFormState((prev) => ({
          scopeKey: actionScopeKey,
          paramValues: prev.scopeKey === actionScopeKey ? prev.paramValues : paramValues,
          reason: prev.scopeKey === actionScopeKey ? prev.reason : reason,
          lastResult: res,
          execError: null,
        }));
      } catch (err) {
        if (signal.aborted || isAbortError(err)) return;
        const presented = formatHumanError(err, t);
        setFormState((prev) => ({
          scopeKey: actionScopeKey,
          paramValues: prev.scopeKey === actionScopeKey ? prev.paramValues : paramValues,
          reason: prev.scopeKey === actionScopeKey ? prev.reason : reason,
          lastResult: null,
          execError: {
            message: presented.message,
            diagnostic: presented.technicalDetail,
          },
        }));
      } finally {
        if (!signal.aborted) {
          setSubmittingState((prev) => (prev?.scopeKey === actionScopeKey ? null : prev));
        }
      }
    },
    [
      actionScopeKey,
      activeAction,
      defaultParamValues,
      namespace,
      paramValues,
      reason,
      spaceSlug,
      t,
    ],
  );

  if (actionTypes.length === 0) {
    return <ToneEmptyState title={t("ontology.actions.empty")} />;
  }

  return (
    <div className="grid gap-5 lg:grid-cols-12">
      <aside className="divide-y divide-[var(--tone-border)] self-start rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] lg:col-span-4">
        {actionTypes.map((act) => {
          const isSelected = act.id === activeAction?.id;
          const risk = riskLevelMeta(act.riskLevel);
          const hasHitl = Boolean(act.hitl?.alwaysRequire || act.hitl?.requireApprovalWhen);
          return (
            <button
              key={act.id}
              type="button"
              onClick={() => onSelectActionId(act.id)}
              className={toneCn(
                "tone-focus flex w-full flex-col gap-1.5 px-3.5 py-3 text-left transition-colors",
                isSelected
                  ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)]"
                  : "text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-subtle)] hover:text-[var(--tone-ink)]",
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="truncate text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                  {pickLocalizedName(act.displayName, act.id, locale)}
                </span>
                <ToneBadge tone={risk.tone}>{t(risk.labelKey)}</ToneBadge>
              </div>
              {hasHitl && (
                <div className="flex items-center gap-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                  <ShieldCheck
                    className="h-3.5 w-3.5 shrink-0"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span className="truncate">
                    {act.hitl?.alwaysRequire
                      ? t("ontology.actions.hitlAlways")
                      : t("ontology.actions.hitlConditional")}
                  </span>
                </div>
              )}
            </button>
          );
        })}
      </aside>

      <section className="min-w-0 space-y-5 lg:col-span-8">
        {!activeAction ? (
          <ToneEmptyState title={t("ontology.actions.selectHint")} />
        ) : (
          <>
            <div className="space-y-3 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <h2 className="text-[length:var(--tone-text-lg)] font-semibold text-[var(--tone-ink)]">
                    {pickLocalizedName(activeAction.displayName, activeAction.id, locale)}
                  </h2>
                  {activeAction.description && (
                    <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-secondary)]">
                      {activeAction.description}
                    </p>
                  )}
                </div>
                <ToneBadge tone={riskLevelMeta(activeAction.riskLevel).tone}>
                  {t(riskLevelMeta(activeAction.riskLevel).labelKey)}
                </ToneBadge>
              </div>

              <div className="flex flex-wrap items-center gap-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                <ShieldCheck
                  className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                <span>
                  {activeAction.hitl?.alwaysRequire
                    ? t("ontology.actions.hitlAlways")
                    : activeAction.hitl?.requireApprovalWhen
                      ? t("ontology.actions.hitlConditional")
                      : t("ontology.actions.hitlNone")}
                </span>
              </div>

              {(activeAction.validations?.length ?? 0) > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                    {t("ontology.actions.validationsTitle")}
                  </div>
                  <ul className="space-y-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                    {activeAction.validations?.map((v, idx) => (
                      <li key={idx} className="flex items-start gap-2">
                        <CheckCircle2
                          className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        <span>{v.message}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              <div className="space-y-1.5">
                <div className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                  {t("ontology.actions.effectsTitle")}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {activeAction.effects.map((eff, idx) => (
                    <ToneBadge key={idx} tone="neutral">
                      {t(actionEffectLabelKey(eff.kind))}
                    </ToneBadge>
                  ))}
                </div>
              </div>

              <ToneL2Disclosure
                label={t("ontology.actions.l2.rulesDetails")}
                locale={toneLocale}
                copyValue={JSON.stringify(
                  {
                    action_uri: `action://${namespace}/${activeAction.id}`,
                    validations: activeAction.validations ?? [],
                    hitl: activeAction.hitl ?? null,
                    effects: activeAction.effects,
                  },
                  null,
                  2,
                )}
              >
                <div className="space-y-1.5 font-mono text-[length:var(--tone-text-xs)]">
                  <div>
                    action://{namespace}/{activeAction.id}
                  </div>
                  {activeAction.hitl?.requireApprovalWhen && (
                    <div>requireApprovalWhen: {activeAction.hitl.requireApprovalWhen}</div>
                  )}
                  {activeAction.validations?.map((v, i) => (
                    <div key={i}>expr: {v.expr}</div>
                  ))}
                </div>
              </ToneL2Disclosure>
            </div>

            <div className="space-y-4 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4">
              <h3 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                {t("ontology.actions.paramsTitle")}
              </h3>

              {(activeAction.parameters?.length ?? 0) === 0 ? (
                <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                  {t("ontology.actions.noParams")}
                </p>
              ) : (
                <div className="grid gap-3 sm:grid-cols-2">
                  {activeAction.parameters?.map((param) => {
                    const label = pickLocalizedName(param.displayName, param.name, locale);
                    const val = paramValues[param.name] ?? "";
                    const isLong = param.type === "json";
                    return (
                      <ToneField
                        key={param.name}
                        label={label}
                        required={param.required}
                        hint={param.description}
                        className={isLong ? "sm:col-span-2" : undefined}
                      >
                        {isLong ? (
                          <ToneTextarea
                            rows={3}
                            value={val}
                            onChange={(e) => {
                              const nextVal = e.target.value;
                              setFormState((prev) => ({
                                scopeKey: actionScopeKey,
                                paramValues: {
                                  ...(prev.scopeKey === actionScopeKey
                                    ? prev.paramValues
                                    : defaultParamValues),
                                  [param.name]: nextVal,
                                },
                                reason: prev.scopeKey === actionScopeKey ? prev.reason : "",
                                lastResult:
                                  prev.scopeKey === actionScopeKey ? prev.lastResult : null,
                                execError: prev.scopeKey === actionScopeKey ? prev.execError : null,
                              }));
                            }}
                          />
                        ) : (
                          <ToneInput
                            type={
                              param.type === "number" ||
                              param.type === "integer" ||
                              param.type === "currency" ||
                              param.type === "percent"
                                ? "number"
                                : param.type === "date"
                                  ? "date"
                                  : "text"
                            }
                            className={
                              param.type === "number" ||
                              param.type === "integer" ||
                              param.type === "currency" ||
                              param.type === "percent" ||
                              param.type === "date"
                                ? "tone-tabular"
                                : undefined
                            }
                            value={val}
                            onChange={(e) => {
                              const nextVal = e.target.value;
                              setFormState((prev) => ({
                                scopeKey: actionScopeKey,
                                paramValues: {
                                  ...(prev.scopeKey === actionScopeKey
                                    ? prev.paramValues
                                    : defaultParamValues),
                                  [param.name]: nextVal,
                                },
                                reason: prev.scopeKey === actionScopeKey ? prev.reason : "",
                                lastResult:
                                  prev.scopeKey === actionScopeKey ? prev.lastResult : null,
                                execError: prev.scopeKey === actionScopeKey ? prev.execError : null,
                              }));
                            }}
                          />
                        )}
                      </ToneField>
                    );
                  })}
                </div>
              )}

              <ToneField label={t("ontology.actions.reasonLabel")}>
                <ToneInput
                  value={reason}
                  onChange={(e) => {
                    const nextReason = e.target.value;
                    setFormState((prev) => ({
                      scopeKey: actionScopeKey,
                      paramValues:
                        prev.scopeKey === actionScopeKey ? prev.paramValues : defaultParamValues,
                      reason: nextReason,
                      lastResult: prev.scopeKey === actionScopeKey ? prev.lastResult : null,
                      execError: prev.scopeKey === actionScopeKey ? prev.execError : null,
                    }));
                  }}
                  placeholder={t("ontology.actions.reasonPlaceholder")}
                />
              </ToneField>

              <div className="flex flex-wrap items-center gap-2.5 pt-1">
                <ToneButton
                  variant="secondary"
                  loading={submittingMode === "dry_run"}
                  disabled={submittingMode !== null}
                  onClick={() => void runAction(true)}
                >
                  <FlaskConical
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {submittingMode === "dry_run"
                    ? t("ontology.actions.simulating")
                    : t("ontology.actions.simulate")}
                </ToneButton>
                <ToneButton
                  variant="primary"
                  loading={submittingMode === "execute"}
                  disabled={submittingMode !== null}
                  onClick={() => void runAction(false)}
                >
                  <Play
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {submittingMode === "execute"
                    ? t("ontology.actions.executing")
                    : t("ontology.actions.execute")}
                </ToneButton>
              </div>

              {execError && (
                <ToneAlert tone="destructive" variant="outline" title={execError.message}>
                  {execError.diagnostic && (
                    <ToneL2Disclosure
                      locale={toneLocale}
                      copyValue={execError.diagnostic}
                      className="mt-2"
                    >
                      <pre className="overflow-x-auto whitespace-pre-wrap font-mono text-[length:var(--tone-text-xs)]">
                        {execError.diagnostic}
                      </pre>
                    </ToneL2Disclosure>
                  )}
                </ToneAlert>
              )}

              {lastResult && lastResult.status === "pending_approval" && (
                <ToneAlert
                  tone="warning"
                  variant="outline"
                  icon={
                    <Clock
                      className="h-4 w-4 text-[var(--tone-warning)]"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  }
                  title={t("ontology.actions.pendingApprovalTitle")}
                  action={
                    onNavigateUri ? (
                      <ToneButton
                        size="sm"
                        variant="secondary"
                        onClick={() =>
                          onNavigateUri(buildSafeApprovalUri(spaceSlug, lastResult.approval_id))
                        }
                      >
                        {t("ontology.actions.openApprovals")}
                      </ToneButton>
                    ) : undefined
                  }
                >
                  <p>{t("ontology.actions.pendingApprovalDesc")}</p>
                  <ToneL2Disclosure
                    label={t("ontology.actions.l2.responseDetails")}
                    locale={toneLocale}
                    copyValue={JSON.stringify(lastResult, null, 2)}
                    className="mt-2"
                  >
                    <pre className="overflow-x-auto whitespace-pre-wrap font-mono text-[length:var(--tone-text-xs)]">
                      {JSON.stringify(lastResult, null, 2)}
                    </pre>
                  </ToneL2Disclosure>
                </ToneAlert>
              )}

              {lastResult && lastResult.status === "dry_run" && (
                <ToneAlert tone="info" variant="outline" title={t("ontology.actions.dryRunTitle")}>
                  {(lastResult.diff?.length ?? 0) === 0 ? (
                    <p>{t("ontology.actions.dryRunNoDiff")}</p>
                  ) : (
                    <div className="mt-2 space-y-1.5">
                      {lastResult.diff?.map((d, idx) => (
                        <div
                          key={idx}
                          className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2.5 py-1.5 text-[length:var(--tone-text-xs)]"
                        >
                          <span className="font-medium text-[var(--tone-ink)]">
                            {d.field || d.target || d.operation || `#${idx + 1}`}
                          </span>
                          <span className="tone-tabular break-all text-[var(--tone-ink-secondary)]">
                            {formatDiffValue(d.before)} → {formatDiffValue(d.after)}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </ToneAlert>
              )}

              {lastResult &&
                (lastResult.status === "succeeded" || lastResult.status === "executed") && (
                  <ToneAlert
                    tone="success"
                    variant="outline"
                    title={t("ontology.actions.executedTitle")}
                  >
                    <p>{t("ontology.actions.executedDesc")}</p>
                    <ToneL2Disclosure
                      label={t("ontology.actions.l2.responseDetails")}
                      locale={toneLocale}
                      copyValue={JSON.stringify(lastResult, null, 2)}
                      className="mt-2"
                    >
                      <pre className="overflow-x-auto whitespace-pre-wrap font-mono text-[length:var(--tone-text-xs)]">
                        {JSON.stringify(lastResult, null, 2)}
                      </pre>
                    </ToneL2Disclosure>
                  </ToneAlert>
                )}
            </div>
          </>
        )}
      </section>
    </div>
  );
}
