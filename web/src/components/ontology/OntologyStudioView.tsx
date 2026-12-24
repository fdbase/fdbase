import { Cable, Code2, Network, RefreshCw, Zap } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  ontologyApi,
  type ConnectorSourceItem,
  type ConnectorWritebackOutboxItem,
  type OntologySchemaSummary,
} from "@/api/ontology";
import { TonePageHeader } from "@/components/tone/page-header";
import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { type ToneTabItem, ToneTabs } from "@/components/ui/tabs";
import { ApiError, createAbortRegistry, isAbortError } from "@/lib/http";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { FdbNavigateHandler } from "@/lib/navigation";
import type { SpaceSummary } from "@/types";

import { OntologyActionsTab } from "./OntologyActionsTab";
import { OntologyConnectorsTab } from "./OntologyConnectorsTab";
import { OntologyObjectExplorerTab } from "./OntologyObjectExplorerTab";
import { OntologySdkMcpTab } from "./OntologySdkMcpTab";

export type OntologyStudioTab = "objects" | "actions" | "connectors" | "sdk";

export interface OntologyStudioViewProps {
  spaces: SpaceSummary[];
  selectedSpaceSlug: string;
  onSelectSpace?: (slug: string) => void;
  onNavigateUri?: FdbNavigateHandler;
  initialTab?: OntologyStudioTab;
  initialSchemas?: ReadonlyArray<OntologySchemaSummary>;
  initialConnectors?: ReadonlyArray<ConnectorSourceItem>;
  initialOutbox?: ReadonlyArray<ConnectorWritebackOutboxItem>;
}

export function OntologyStudioView({
  spaces,
  selectedSpaceSlug,
  onSelectSpace,
  onNavigateUri,
  initialTab = "objects",
  initialSchemas,
  initialConnectors,
  initialOutbox,
}: OntologyStudioViewProps) {
  const { toneLocale, t } = useI18n();
  const [activeTab, setActiveTab] = useState<OntologyStudioTab>(initialTab);
  const [schemas, setSchemas] = useState<OntologySchemaSummary[]>(() =>
    initialSchemas ? [...initialSchemas] : [],
  );
  const [connectors, setConnectors] = useState<ConnectorSourceItem[]>(() =>
    initialConnectors ? [...initialConnectors] : [],
  );
  const [outbox, setOutbox] = useState<ConnectorWritebackOutboxItem[]>(() =>
    initialOutbox ? [...initialOutbox] : [],
  );
  const [selectedNamespace, setSelectedNamespace] = useState<string>(
    () => initialSchemas?.[0]?.namespace ?? "",
  );
  const [selectedObjectId, setSelectedObjectId] = useState<string>(
    () => initialSchemas?.[0]?.objectTypes?.[0]?.id ?? "",
  );
  const [selectedActionId, setSelectedActionId] = useState<string>(
    () => initialSchemas?.[0]?.actionTypes?.[0]?.id ?? "",
  );
  const [loading, setLoading] = useState<boolean>(
    !initialSchemas && Boolean(selectedSpaceSlug.trim()),
  );
  const [loadError, setLoadError] = useState<{ message: string; diagnostic?: string } | null>(null);
  const abortRef = useRef(createAbortRegistry());

  const fetchStudioData = useCallback(
    async (signal: AbortSignal) => {
      if (!selectedSpaceSlug.trim()) return;
      try {
        const [schemaRes, connRes, outboxRes] = await Promise.allSettled([
          ontologyApi.listSchemas(selectedSpaceSlug, { signal }),
          ontologyApi.listConnectors(selectedSpaceSlug, { signal }),
          ontologyApi.listWritebackOutbox(selectedSpaceSlug, { signal }),
        ]);
        if (signal.aborted) return;

        if (schemaRes.status === "fulfilled") {
          setSchemas(schemaRes.value);
          setSelectedNamespace((prev) =>
            schemaRes.value.some((s) => s.namespace === prev)
              ? prev
              : (schemaRes.value[0]?.namespace ?? ""),
          );
          setLoadError(null);
        } else if (
          !isAbortError(schemaRes.reason) &&
          !(schemaRes.reason instanceof ApiError && schemaRes.reason.status === 404)
        ) {
          const presented = formatHumanError(schemaRes.reason, t);
          setLoadError({
            message: presented.message,
            diagnostic: presented.technicalDetail,
          });
        }

        if (connRes.status === "fulfilled") {
          setConnectors(connRes.value);
        }
        if (outboxRes.status === "fulfilled") {
          setOutbox(outboxRes.value);
        }
      } finally {
        if (!signal.aborted) {
          setLoading(false);
        }
      }
    },
    [selectedSpaceSlug, t],
  );

  const loadData = useCallback(() => {
    const signal = abortRef.current.next("studio-load");
    setLoading(true);
    setLoadError(null);
    return fetchStudioData(signal);
  }, [fetchStudioData]);

  useEffect(() => {
    if (initialSchemas || !selectedSpaceSlug.trim()) return;
    const reg = abortRef.current;
    const signal = reg.next("studio-load");
    void fetchStudioData(signal);
    return () => {
      reg.abortAll();
    };
  }, [fetchStudioData, initialSchemas, selectedSpaceSlug]);

  const activeSchema = useMemo(
    () => schemas.find((s) => s.namespace === selectedNamespace) ?? schemas[0],
    [schemas, selectedNamespace],
  );

  const selectedObject = useMemo(
    () =>
      activeSchema?.objectTypes.find((o) => o.id === selectedObjectId) ??
      activeSchema?.objectTypes[0],
    [activeSchema, selectedObjectId],
  );

  const selectedAction = useMemo(
    () =>
      activeSchema?.actionTypes?.find((a) => a.id === selectedActionId) ??
      activeSchema?.actionTypes?.[0],
    [activeSchema, selectedActionId],
  );

  const spaceOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => spaces.map((sp) => ({ value: sp.slug, label: sp.name || sp.slug })),
    [spaces],
  );

  const namespaceOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => schemas.map((s) => ({ value: s.namespace, label: s.namespace })),
    [schemas],
  );

  const tabs = useMemo<ReadonlyArray<ToneTabItem<OntologyStudioTab>>>(
    () => [
      {
        value: "objects",
        label: t("ontology.tab.objects"),
        icon: (
          <Network className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
        badge: activeSchema?.objectTypes.length || undefined,
      },
      {
        value: "actions",
        label: t("ontology.tab.actions"),
        icon: <Zap className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
        badge: activeSchema?.actionTypes?.length || undefined,
      },
      {
        value: "connectors",
        label: t("ontology.tab.connectors"),
        icon: <Cable className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
        badge: connectors.length || undefined,
      },
      {
        value: "sdk",
        label: t("ontology.tab.sdk"),
        icon: <Code2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
      },
    ],
    [activeSchema?.actionTypes?.length, activeSchema?.objectTypes.length, connectors.length, t],
  );

  return (
    <div
      data-testid="ontology-studio-view"
      className="mx-auto flex w-full max-w-6xl flex-col gap-5 py-2"
    >
      <TonePageHeader
        title={t("ontology.title")}
        meta={t("ontology.subtitle")}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {spaces.length > 1 && onSelectSpace && (
              <ToneSelect
                size="sm"
                value={selectedSpaceSlug}
                onValueChange={onSelectSpace}
                options={spaceOptions}
                locale={toneLocale}
                className="w-40"
              />
            )}
            {schemas.length > 1 && (
              <ToneSelect
                size="sm"
                value={activeSchema?.namespace ?? ""}
                onValueChange={setSelectedNamespace}
                options={namespaceOptions}
                ariaLabel={t("ontology.namespaceLabel")}
                locale={toneLocale}
                className="w-40"
              />
            )}
            <ToneButton
              size="sm"
              variant="secondary"
              loading={loading}
              onClick={() => void loadData()}
            >
              <RefreshCw
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {t("ontology.refresh")}
            </ToneButton>
          </div>
        }
      />

      <ToneTabs items={tabs} value={activeTab} onChange={setActiveTab} locale={toneLocale} />

      {loadError && (
        <ToneAlert tone="destructive" variant="outline" title={loadError.message}>
          {loadError.diagnostic && (
            <ToneL2Disclosure locale={toneLocale} copyValue={loadError.diagnostic} className="mt-2">
              <pre className="overflow-x-auto whitespace-pre-wrap font-mono text-[length:var(--tone-text-xs)]">
                {loadError.diagnostic}
              </pre>
            </ToneL2Disclosure>
          )}
        </ToneAlert>
      )}

      {loading ? (
        <div role="status" aria-busy="true" className="space-y-3">
          <ToneSkeleton className="h-12 w-full" rounded="md" />
          <ToneSkeleton className="h-64 w-full" rounded="lg" />
        </div>
      ) : activeTab === "sdk" ? (
        <OntologySdkMcpTab
          spaceSlug={selectedSpaceSlug}
          namespace={activeSchema?.namespace || "trade"}
          selectedObject={selectedObject}
          selectedAction={selectedAction}
        />
      ) : activeTab === "connectors" ? (
        <OntologyConnectorsTab
          spaceSlug={selectedSpaceSlug}
          connectors={connectors}
          outbox={outbox}
          onRefresh={() => void loadData()}
        />
      ) : !activeSchema ? (
        <ToneEmptyState
          title={t("ontology.empty.title")}
          description={t("ontology.empty.desc")}
          action={
            <ToneButton variant="secondary" size="sm" onClick={() => setActiveTab("sdk")}>
              {t("ontology.empty.openSdk")}
            </ToneButton>
          }
        />
      ) : activeTab === "actions" ? (
        <OntologyActionsTab
          spaceSlug={selectedSpaceSlug}
          namespace={activeSchema.namespace}
          actionTypes={activeSchema.actionTypes ?? []}
          selectedActionId={selectedAction?.id ?? ""}
          onSelectActionId={setSelectedActionId}
          onNavigateUri={onNavigateUri}
        />
      ) : (
        <OntologyObjectExplorerTab
          spaceSlug={selectedSpaceSlug}
          namespace={activeSchema.namespace}
          objectTypes={activeSchema.objectTypes}
          linkTypes={activeSchema.linkTypes ?? []}
          selectedObjectId={selectedObject?.id ?? ""}
          onSelectObjectId={setSelectedObjectId}
        />
      )}
    </div>
  );
}
