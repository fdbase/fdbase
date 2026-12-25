import { ArrowRight, Database, FileText, GitBranch, Play, Search, Shield } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  ontologyApi,
  type OntologyLinkTypeDef,
  type OntologyObjectTypeDef,
  type OntologyQueryResponse,
} from "@/api/ontology";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneInput } from "@/components/ui/input";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { createAbortRegistry, isAbortError } from "@/lib/http";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing } from "@/lib/tone-runtime";

import {
  backingKindLabelKey,
  cardinalityLabelKey,
  pickLocalizedName,
  sensitivityMeta,
} from "./ontology-helpers";

export interface OntologyObjectExplorerTabProps {
  spaceSlug: string;
  namespace: string;
  objectTypes: ReadonlyArray<OntologyObjectTypeDef>;
  linkTypes: ReadonlyArray<OntologyLinkTypeDef>;
  selectedObjectId: string;
  onSelectObjectId: (id: string) => void;
}

function BackingIcon({ kind }: { kind: OntologyObjectTypeDef["backing"]["kind"] }) {
  if (kind === "vfs_asset") {
    return <FileText className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />;
  }
  return <Database className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />;
}

export function OntologyObjectExplorerTab({
  spaceSlug,
  namespace,
  objectTypes,
  linkTypes,
  selectedObjectId,
  onSelectObjectId,
}: OntologyObjectExplorerTabProps) {
  const { locale, toneLocale, t } = useI18n();
  const [search, setSearch] = useState("");
  const [previewState, setPreviewState] = useState<{
    scopeKey: string;
    search: string;
    result: OntologyQueryResponse | null;
    error: { message: string; diagnostic?: string } | null;
  }>({ scopeKey: "", search: "", result: null, error: null });
  const [queryingScopeKey, setQueryingScopeKey] = useState<string | null>(null);
  const abortRef = useRef(createAbortRegistry());

  useEffect(() => {
    const reg = abortRef.current;
    return () => {
      reg.abortAll();
    };
  }, []);

  const filteredObjects = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return objectTypes;
    return objectTypes.filter((obj) => {
      const label = pickLocalizedName(obj.displayName, obj.id, locale).toLowerCase();
      return label.includes(q) || obj.id.toLowerCase().includes(q);
    });
  }, [locale, objectTypes, search]);

  const activeObject = useMemo(
    () =>
      objectTypes.find((o) => o.id === selectedObjectId) ?? filteredObjects[0] ?? objectTypes[0],
    [filteredObjects, objectTypes, selectedObjectId],
  );

  const scopeKey = `${spaceSlug}:${namespace}:${activeObject?.id ?? ""}`;
  const querying = queryingScopeKey === scopeKey;
  const previewSearch = previewState.scopeKey === scopeKey ? previewState.search : "";
  const previewResult = previewState.scopeKey === scopeKey ? previewState.result : null;
  const previewError = previewState.scopeKey === scopeKey ? previewState.error : null;

  useEffect(() => {
    abortRef.current.abort("query");
  }, [scopeKey]);

  const relatedLinks = useMemo(() => {
    if (!activeObject) return [];
    return linkTypes.filter((lnk) => lnk.from === activeObject.id || lnk.to === activeObject.id);
  }, [activeObject, linkTypes]);

  const objectNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const obj of objectTypes) {
      map.set(obj.id, pickLocalizedName(obj.displayName, obj.id, locale));
    }
    return map;
  }, [locale, objectTypes]);

  const handleRunPreview = useCallback(async () => {
    if (!activeObject || !spaceSlug.trim()) return;
    const signal = abortRef.current.next("query");
    setQueryingScopeKey(scopeKey);
    setPreviewState((prev) => ({
      scopeKey,
      search: prev.scopeKey === scopeKey ? prev.search : "",
      result: prev.scopeKey === scopeKey ? prev.result : null,
      error: null,
    }));
    try {
      const trimmedSearch = previewSearch.trim();
      const filterProp =
        activeObject.titleProperty ||
        activeObject.properties.find((p) => p.type === "text")?.key ||
        activeObject.primaryKey ||
        activeObject.properties[0]?.key;
      const res = await ontologyApi.queryObjects(
        {
          space_slug: spaceSlug,
          namespace,
          object_type: activeObject.id,
          ...(trimmedSearch && filterProp
            ? { filters: [{ property: filterProp, op: "contains", value: trimmedSearch }] }
            : {}),
          limit: 12,
        },
        { signal },
      );
      if (signal.aborted) return;
      setPreviewState((prev) => ({
        scopeKey,
        search: prev.scopeKey === scopeKey ? prev.search : previewSearch,
        result: res,
        error: null,
      }));
    } catch (err) {
      if (signal.aborted || isAbortError(err)) return;
      const presented = formatHumanError(err, t);
      setPreviewState((prev) => ({
        scopeKey,
        search: prev.scopeKey === scopeKey ? prev.search : previewSearch,
        result: null,
        error: {
          message: presented.message,
          diagnostic: presented.technicalDetail,
        },
      }));
    } finally {
      if (!signal.aborted) {
        setQueryingScopeKey((prev) => (prev === scopeKey ? null : prev));
      }
    }
  }, [activeObject, namespace, previewSearch, scopeKey, spaceSlug, t]);

  const previewColumns = useMemo(() => {
    if (!activeObject) return [];
    return activeObject.properties.slice(0, 6);
  }, [activeObject]);

  const maskRuleByProp = useMemo(() => {
    const map = new Map<string, { allowWhen: string; maskValue?: unknown }>();
    for (const rule of activeObject?.policies?.propertyMasks ?? []) {
      map.set(rule.property, rule);
    }
    return map;
  }, [activeObject]);

  const isCellMasked = useCallback(
    (
      propKey: string,
      row: { properties: Record<string, unknown>; masked_properties?: string[] },
      explicitMaskedFields?: ReadonlyArray<string>,
    ): boolean => {
      if (row.masked_properties?.includes(propKey) || explicitMaskedFields?.includes(propKey)) {
        return true;
      }
      const rule = maskRuleByProp.get(propKey);
      if (!rule) return false;
      if (!(propKey in row.properties)) return true;
      return rule.maskValue !== undefined && row.properties[propKey] === rule.maskValue;
    },
    [maskRuleByProp],
  );

  const hasMaskedPreviewCells = useMemo(() => {
    if (!previewResult) return false;
    if ((previewResult.masked_fields?.length ?? 0) > 0) return true;
    return previewResult.items.some((row) =>
      previewColumns.some((col) => isCellMasked(col.key, row, previewResult.masked_fields)),
    );
  }, [isCellMasked, previewColumns, previewResult]);

  return (
    <div className="grid gap-5 lg:grid-cols-12">
      <aside className="space-y-3 lg:col-span-4">
        <div className="relative">
          <ToneInput
            clearable
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onClear={() => setSearch("")}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === "Escape" && search) {
                e.preventDefault();
                setSearch("");
              }
            }}
            placeholder={t("ontology.objects.searchPlaceholder")}
            aria-label={t("ontology.objects.searchPlaceholder")}
            leadingIcon={
              <Search
                className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            }
          />
        </div>

        <div className="divide-y divide-[var(--tone-border)] rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]">
          {filteredObjects.length === 0 ? (
            <div className="px-4 py-6 text-center text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
              {t("ontology.objects.emptyList")}
            </div>
          ) : (
            filteredObjects.map((obj) => {
              const isSelected = obj.id === activeObject?.id;
              const title = pickLocalizedName(obj.displayName, obj.id, locale);
              return (
                <button
                  key={obj.id}
                  type="button"
                  onClick={() => onSelectObjectId(obj.id)}
                  className={toneCn(
                    "tone-focus flex w-full items-center justify-between gap-3 px-3.5 py-3 text-left transition-colors",
                    isSelected
                      ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)]"
                      : "text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-subtle)] hover:text-[var(--tone-ink)]",
                  )}
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="truncate text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                      {title}
                    </div>
                    <div className="flex items-center gap-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      <BackingIcon kind={obj.backing.kind} />
                      <span className="truncate">{t(backingKindLabelKey(obj.backing.kind))}</span>
                    </div>
                  </div>
                  <ToneBadge tone="neutral" className="tone-tabular shrink-0">
                    {obj.properties.length}
                  </ToneBadge>
                </button>
              );
            })
          )}
        </div>
      </aside>

      <section className="min-w-0 space-y-5 lg:col-span-8">
        {!activeObject ? (
          <ToneEmptyState title={t("ontology.objects.selectHint")} />
        ) : (
          <>
            <div className="space-y-3 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 space-y-1">
                  <h2 className="text-[length:var(--tone-text-lg)] font-semibold text-[var(--tone-ink)]">
                    {pickLocalizedName(activeObject.displayName, activeObject.id, locale)}
                  </h2>
                  {activeObject.description && (
                    <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-secondary)]">
                      {activeObject.description}
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <ToneBadge tone="neutral" icon={<BackingIcon kind={activeObject.backing.kind} />}>
                    {t(backingKindLabelKey(activeObject.backing.kind))}
                  </ToneBadge>
                  {(activeObject.policies?.rowFilter ||
                    (activeObject.policies?.propertyMasks?.length ?? 0) > 0) && (
                    <ToneBadge
                      tone="info"
                      icon={
                        <Shield
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      }
                    >
                      {t("ontology.objects.policyProtected")}
                    </ToneBadge>
                  )}
                </div>
              </div>

              <ToneL2Disclosure
                label={t("ontology.objects.l2.sourceDetails")}
                locale={toneLocale}
                copyValue={JSON.stringify(
                  {
                    uri: `ontology://${namespace}/${activeObject.id}`,
                    backing: activeObject.backing,
                    policies: activeObject.policies ?? null,
                  },
                  null,
                  2,
                )}
              >
                <dl className="grid gap-2 font-mono text-[length:var(--tone-text-xs)] sm:grid-cols-2">
                  <div>
                    <dt className="text-[var(--tone-ink-muted)]">URI</dt>
                    <dd className="break-all text-[var(--tone-ink)]">
                      ontology://{namespace}/{activeObject.id}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[var(--tone-ink-muted)]">Backing</dt>
                    <dd className="break-all text-[var(--tone-ink)]">
                      {activeObject.backing.tableSlug ||
                        activeObject.backing.connector ||
                        activeObject.backing.pathGlob ||
                        activeObject.backing.kind}
                    </dd>
                  </div>
                  {activeObject.policies?.rowFilter && (
                    <div className="sm:col-span-2">
                      <dt className="text-[var(--tone-ink-muted)]">OSP RowFilter</dt>
                      <dd className="break-all text-[var(--tone-ink)]">
                        {activeObject.policies.rowFilter}
                      </dd>
                    </div>
                  )}
                </dl>
              </ToneL2Disclosure>
            </div>

            <div className="space-y-2.5">
              <h3 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                {t("ontology.objects.propertiesTitle")}
              </h3>
              <div className="overflow-x-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]">
                <table className="w-full border-collapse text-left text-[length:var(--tone-text-xs)]">
                  <thead>
                    <tr className="border-b border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-muted)]">
                      <th className="px-3.5 py-2 font-medium">
                        {t("ontology.objects.colProperty")}
                      </th>
                      <th className="px-3.5 py-2 font-medium">{t("ontology.objects.colType")}</th>
                      <th className="px-3.5 py-2 font-medium">
                        {t("ontology.objects.colSensitivity")}
                      </th>
                      <th className="px-3.5 py-2 font-medium">
                        {t("ontology.objects.colConstraint")}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--tone-border)]">
                    {activeObject.properties.map((prop) => {
                      const sens = sensitivityMeta(prop.sensitivity);
                      const maskRule = activeObject.policies?.propertyMasks?.find(
                        (m) => m.property === prop.key,
                      );
                      return (
                        <tr key={prop.key}>
                          <td className="px-3.5 py-2.5">
                            <div className="font-medium text-[var(--tone-ink)]">
                              {pickLocalizedName(prop.displayName, prop.key, locale)}
                            </div>
                            {prop.description && (
                              <div className="text-[var(--tone-ink-muted)]">{prop.description}</div>
                            )}
                          </td>
                          <td className="px-3.5 py-2.5 text-[var(--tone-ink-secondary)]">
                            {prop.type}
                          </td>
                          <td className="px-3.5 py-2.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <ToneBadge tone={sens.tone}>{t(sens.labelKey)}</ToneBadge>
                              {maskRule && (
                                <ToneBadge tone="warning" icon={null}>
                                  {t("ontology.objects.maskedRuleBadge")}
                                </ToneBadge>
                              )}
                            </div>
                          </td>
                          <td className="px-3.5 py-2.5 text-[var(--tone-ink-secondary)]">
                            <div className="flex flex-wrap gap-1.5">
                              {prop.required && (
                                <ToneBadge tone="neutral">
                                  {t("ontology.objects.required")}
                                </ToneBadge>
                              )}
                              {prop.unique && (
                                <ToneBadge tone="neutral">{t("ontology.objects.unique")}</ToneBadge>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="space-y-2.5">
              <div className="flex items-center gap-2">
                <GitBranch
                  className="h-4 w-4 text-[var(--tone-ink-muted)]"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                <h3 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                  {t("ontology.objects.linksTitle")}
                </h3>
              </div>
              {relatedLinks.length === 0 ? (
                <div className="rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-4 py-3 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                  {t("ontology.objects.noLinks")}
                </div>
              ) : (
                <div className="grid gap-2.5 sm:grid-cols-2">
                  {relatedLinks.map((lnk) => {
                    const isOutgoing = lnk.from === activeObject.id;
                    const peerId = isOutgoing ? lnk.to : lnk.from;
                    const peerName = objectNameById.get(peerId) ?? peerId;
                    const linkTitle = pickLocalizedName(lnk.displayName, lnk.id, locale);
                    return (
                      <button
                        key={lnk.id}
                        type="button"
                        onClick={() => onSelectObjectId(peerId)}
                        className="tone-focus flex items-center justify-between gap-3 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-3.5 py-2.5 text-left transition-colors hover:bg-[var(--tone-bg-subtle)]"
                      >
                        <div className="min-w-0 space-y-0.5">
                          <div className="truncate text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
                            {linkTitle}
                          </div>
                          <div className="flex items-center gap-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                            <span>
                              {isOutgoing
                                ? t("ontology.objects.linkOutgoing")
                                : t("ontology.objects.linkIncoming")}
                            </span>
                            <ArrowRight
                              className="h-3 w-3 shrink-0"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            <span className="truncate text-[var(--tone-ink-secondary)]">
                              {peerName}
                            </span>
                          </div>
                        </div>
                        <ToneBadge tone="neutral" className="tone-tabular shrink-0">
                          {t(cardinalityLabelKey(lnk.cardinality))}
                        </ToneBadge>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="space-y-3 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                  {t("ontology.objects.previewTitle")}
                </h3>
                <div className="flex flex-wrap items-center gap-2">
                  <ToneInput
                    size="sm"
                    clearable
                    value={previewSearch}
                    onChange={(e) => {
                      const nextSearch = e.target.value;
                      setPreviewState((prev) => ({
                        scopeKey,
                        search: nextSearch,
                        result: prev.scopeKey === scopeKey ? prev.result : null,
                        error: prev.scopeKey === scopeKey ? prev.error : null,
                      }));
                    }}
                    onClear={() => {
                      setPreviewState((prev) => ({
                        scopeKey,
                        search: "",
                        result: prev.scopeKey === scopeKey ? prev.result : null,
                        error: prev.scopeKey === scopeKey ? prev.error : null,
                      }));
                    }}
                    onKeyDown={(e) => {
                      if (isImeComposing(e)) return;
                      if (e.key === "Enter" && !querying) {
                        e.preventDefault();
                        void handleRunPreview();
                      } else if (e.key === "Escape" && previewSearch) {
                        e.preventDefault();
                        setPreviewState((prev) => ({
                          scopeKey,
                          search: "",
                          result: prev.scopeKey === scopeKey ? prev.result : null,
                          error: prev.scopeKey === scopeKey ? prev.error : null,
                        }));
                      }
                    }}
                    placeholder={t("ontology.objects.previewSearchPlaceholder")}
                    aria-label={t("ontology.objects.previewSearchPlaceholder")}
                    className="w-52"
                  />
                  <ToneButton
                    size="sm"
                    variant="secondary"
                    loading={querying}
                    onClick={() => void handleRunPreview()}
                  >
                    <Play
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {querying ? t("ontology.objects.querying") : t("ontology.objects.runQuery")}
                  </ToneButton>
                </div>
              </div>

              {previewError && (
                <ToneAlert tone="destructive" variant="outline" title={previewError.message}>
                  {previewError.diagnostic && (
                    <ToneL2Disclosure
                      locale={toneLocale}
                      copyValue={previewError.diagnostic}
                      className="mt-2"
                    >
                      <pre className="overflow-x-auto whitespace-pre-wrap font-mono text-[length:var(--tone-text-xs)]">
                        {previewError.diagnostic}
                      </pre>
                    </ToneL2Disclosure>
                  )}
                </ToneAlert>
              )}

              {!previewResult && !previewError && (
                <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                  {t("ontology.objects.previewEmpty")}
                </p>
              )}

              {previewResult && (
                <div className="space-y-2.5">
                  {hasMaskedPreviewCells && (
                    <ToneAlert
                      tone="info"
                      variant="outline"
                      title={t("ontology.objects.maskedNotice")}
                    />
                  )}
                  {previewResult.items.length === 0 ? (
                    <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                      {t("ontology.objects.previewNoRows")}
                    </p>
                  ) : (
                    <div className="overflow-x-auto rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)]">
                      <table className="w-full border-collapse text-left text-[length:var(--tone-text-xs)]">
                        <thead>
                          <tr className="border-b border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-muted)]">
                            {previewColumns.map((col) => (
                              <th key={col.key} className="px-3 py-2 font-medium">
                                {pickLocalizedName(col.displayName, col.key, locale)}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--tone-border)]">
                          {previewResult.items.map((row, idx) => (
                            <tr key={row.id ?? row.uri ?? idx}>
                              {previewColumns.map((col) => {
                                const rawVal = row.properties[col.key];
                                const isMasked = isCellMasked(
                                  col.key,
                                  row,
                                  previewResult.masked_fields,
                                );
                                return (
                                  <td
                                    key={col.key}
                                    className={toneCn(
                                      "px-3 py-2 text-[var(--tone-ink)]",
                                      (col.type === "number" ||
                                        col.type === "integer" ||
                                        col.type === "currency" ||
                                        col.type === "percent" ||
                                        col.type === "date" ||
                                        col.type === "datetime") &&
                                        "tone-tabular",
                                    )}
                                  >
                                    {isMasked
                                      ? "••••"
                                      : rawVal === null || rawVal === undefined
                                        ? "—"
                                        : typeof rawVal === "object"
                                          ? JSON.stringify(rawVal)
                                          : String(rawVal)}
                                  </td>
                                );
                              })}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}

                  <ToneL2Disclosure
                    label={t("ontology.objects.l2.rawPreview")}
                    locale={toneLocale}
                    copyValue={JSON.stringify(previewResult, null, 2)}
                  >
                    <pre className="max-h-56 overflow-auto whitespace-pre-wrap font-mono text-[length:var(--tone-text-xs)]">
                      {JSON.stringify(previewResult, null, 2)}
                    </pre>
                  </ToneL2Disclosure>
                </div>
              )}
            </div>
          </>
        )}
      </section>
    </div>
  );
}
