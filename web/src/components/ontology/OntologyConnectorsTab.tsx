import { RefreshCw, RotateCcw } from "lucide-react";
import { useCallback, useState } from "react";

import {
  ontologyApi,
  type ConnectorSourceItem,
  type ConnectorWritebackOutboxItem,
} from "@/api/ontology";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { toneToast } from "@/components/ui/toaster";
import { formatHumanError } from "@/lib/human-error";
import { formatRunStatus } from "@/lib/human-format";
import { useI18n } from "@/lib/i18n";

import {
  connectorDriverLabelKey,
  connectorSyncModeLabelKey,
  writebackStatusMeta,
} from "./ontology-helpers";

export interface OntologyConnectorsTabProps {
  spaceSlug: string;
  connectors: ReadonlyArray<ConnectorSourceItem>;
  outbox: ReadonlyArray<ConnectorWritebackOutboxItem>;
  onRefresh: () => void;
}

export function OntologyConnectorsTab({
  spaceSlug,
  connectors,
  outbox,
  onRefresh,
}: OntologyConnectorsTabProps) {
  const { toneLocale, t } = useI18n();
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [retryingId, setRetryingId] = useState<string | null>(null);

  const handleSync = useCallback(
    async (connectorId: string) => {
      setSyncingId(connectorId);
      try {
        await ontologyApi.triggerConnectorSync(connectorId, spaceSlug);
        toneToast.success(t("ontology.connectors.syncSuccess"));
        onRefresh();
      } catch (err) {
        toneToast.error(formatHumanError(err, t).message);
      } finally {
        setSyncingId(null);
      }
    },
    [onRefresh, spaceSlug, t],
  );

  const handleRetryOutbox = useCallback(
    async (itemId: string) => {
      setRetryingId(itemId);
      try {
        await ontologyApi.retryWritebackItem(itemId, spaceSlug);
        toneToast.success(t("ontology.connectors.retrySuccess"));
        onRefresh();
      } catch (err) {
        toneToast.error(formatHumanError(err, t).message);
      } finally {
        setRetryingId(null);
      }
    },
    [onRefresh, spaceSlug, t],
  );

  return (
    <div className="space-y-6">
      <section className="space-y-3">
        <h2 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
          {t("ontology.connectors.sourcesTitle")}
        </h2>

        {connectors.length === 0 ? (
          <ToneEmptyState title={t("ontology.connectors.emptySources")} />
        ) : (
          <div className="divide-y divide-[var(--tone-border)] rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]">
            {connectors.map((conn) => {
              const isSyncing = syncingId === conn.id;
              const statusTone =
                conn.status === "failed" || conn.status === "error"
                  ? "destructive"
                  : conn.status === "syncing" || conn.status === "running"
                    ? "info"
                    : "success";
              return (
                <div key={conn.id} className="space-y-2.5 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                          {conn.name || conn.slug}
                        </span>
                        <ToneBadge tone={statusTone}>{formatRunStatus(conn.status, t)}</ToneBadge>
                        <ToneBadge tone="neutral">
                          {t(connectorDriverLabelKey(conn.driver))}
                        </ToneBadge>
                        <ToneBadge tone="neutral">
                          {t(connectorSyncModeLabelKey(conn.sync_mode))}
                        </ToneBadge>
                      </div>
                      {typeof conn.rows_projected === "number" && (
                        <div className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                          {t("ontology.connectors.rowsCount", { count: conn.rows_projected })}
                        </div>
                      )}
                    </div>

                    <ToneButton
                      size="sm"
                      variant="secondary"
                      loading={isSyncing}
                      disabled={syncingId !== null}
                      onClick={() => void handleSync(conn.id)}
                    >
                      <RefreshCw
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {isSyncing
                        ? t("ontology.connectors.syncing")
                        : t("ontology.connectors.syncNow")}
                    </ToneButton>
                  </div>

                  <ToneL2Disclosure
                    label={t("ontology.connectors.l2.lineageDetails")}
                    locale={toneLocale}
                    copyValue={JSON.stringify(
                      {
                        id: conn.id,
                        slug: conn.slug,
                        driver: conn.driver,
                        source_table: conn.source_table,
                        cursor_column: conn.cursor_column,
                        cursor_value: conn.cursor_value,
                        last_synced_at: conn.last_synced_at,
                        last_error: conn.last_error,
                      },
                      null,
                      2,
                    )}
                  >
                    <dl className="grid gap-2 font-mono text-[length:var(--tone-text-xs)] sm:grid-cols-2">
                      <div>
                        <dt className="text-[var(--tone-ink-muted)]">Source</dt>
                        <dd className="text-[var(--tone-ink)]">{conn.source_table || conn.slug}</dd>
                      </div>
                      <div>
                        <dt className="text-[var(--tone-ink-muted)]">Cursor</dt>
                        <dd className="text-[var(--tone-ink)]">{conn.cursor_value || "—"}</dd>
                      </div>
                      {conn.last_synced_at && (
                        <div>
                          <dt className="text-[var(--tone-ink-muted)]">Synced At</dt>
                          <dd className="tone-tabular text-[var(--tone-ink)]">
                            {conn.last_synced_at}
                          </dd>
                        </div>
                      )}
                      {conn.last_error && (
                        <div className="sm:col-span-2">
                          <dt className="text-[var(--tone-danger-ink)]">Last Error</dt>
                          <dd className="break-all text-[var(--tone-danger-ink)]">
                            {conn.last_error}
                          </dd>
                        </div>
                      )}
                    </dl>
                  </ToneL2Disclosure>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className="space-y-3">
        <h2 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
          {t("ontology.connectors.outboxTitle")}
        </h2>

        {outbox.length === 0 ? (
          <div className="rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-4 py-4 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
            {t("ontology.connectors.emptyOutbox")}
          </div>
        ) : (
          <div className="divide-y divide-[var(--tone-border)] rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]">
            {outbox.map((item) => {
              const statusMeta = writebackStatusMeta(item.status);
              const isRetrying = retryingId === item.id;
              return (
                <div
                  key={item.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                        {item.operation}
                      </span>
                      <ToneBadge tone={statusMeta.tone}>{t(statusMeta.labelKey)}</ToneBadge>
                    </div>
                    <ToneL2Disclosure locale={toneLocale} copyValue={JSON.stringify(item, null, 2)}>
                      <div className="space-y-1 font-mono text-[length:var(--tone-text-xs)]">
                        <div>id: {item.id}</div>
                        {item.approval_id && <div>approval_id: {item.approval_id}</div>}
                        <div className="tone-tabular">attempts: {item.attempt_count}</div>
                        {item.last_error && <div>last_error: {item.last_error}</div>}
                      </div>
                    </ToneL2Disclosure>
                  </div>

                  {statusMeta.canRetry && (
                    <ToneButton
                      size="sm"
                      variant="secondary"
                      loading={isRetrying}
                      disabled={retryingId !== null}
                      onClick={() => void handleRetryOutbox(item.id)}
                    >
                      <RotateCcw
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {isRetrying
                        ? t("ontology.connectors.retrying")
                        : t("ontology.connectors.retry")}
                    </ToneButton>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
