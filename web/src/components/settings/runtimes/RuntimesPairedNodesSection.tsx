import { Trash2 } from "lucide-react";

import { EcosystemLogo, ProviderLogo } from "@/components/ProviderLogo";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneListCell } from "@/components/ui/list-cell";
import { ToneSeparator } from "@/components/ui/separator";
import { useOpsT } from "@/lib/api-ops";
import { useI18n } from "@/lib/i18n";
import type { ComputeNodeItem, LocalModelServer } from "@/types";

export interface RuntimesPairedNodesSectionProps {
  pairedNodes: ReadonlyArray<ComputeNodeItem>;
  onlineLocalServers: ReadonlyArray<LocalModelServer>;
  onRequestRevokeNode: (node: ComputeNodeItem) => void;
}

export function RuntimesPairedNodesSection({
  pairedNodes,
  onlineLocalServers,
  onRequestRevokeNode,
}: RuntimesPairedNodesSectionProps) {
  const { locale, t } = useI18n();
  const isZh = locale === "zh-CN";
  const tOps = useOpsT();

  return (
    <>
      {pairedNodes.length > 0 && (
        <>
          <ToneSeparator />
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                {tOps("ops.settings.runtimes.pairedNodesTitle")}
              </span>
              <span className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                {pairedNodes.length}
              </span>
            </div>
            <div className="divide-y divide-[var(--tone-border-subtle)]">
              {pairedNodes.map((node) => {
                const online = node.status === "online";
                return (
                  <div
                    key={node.id || node.slug}
                    className="flex flex-col gap-2 py-2.5 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between sm:gap-3"
                  >
                    <div className="flex min-w-0 items-center gap-3">
                      <span
                        aria-hidden="true"
                        className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-secondary)]"
                      >
                        <EcosystemLogo
                          tool="rust"
                          name={node.name || node.slug}
                          size={18}
                          variant="duotone"
                        />
                      </span>
                      <div className="flex min-w-0 flex-wrap items-center gap-2 text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
                        <span className="break-words">{node.name || node.slug}</span>
                        <span className="font-mono text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)]">
                          @{node.slug}
                        </span>
                        {node.scope && (
                          <ToneBadge tone="neutral">
                            {node.scope === "org"
                              ? isZh
                                ? "组织共享"
                                : "Org"
                              : isZh
                                ? "个人节点"
                                : "Personal"}
                          </ToneBadge>
                        )}
                        {typeof node.max_slots === "number" && node.max_slots > 0 && (
                          <span className="tone-tabular font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                            {node.max_slots} {isZh ? "并发槽" : "slots"}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center justify-end gap-2">
                      <ToneBadge tone={online ? "success" : "neutral"}>
                        {online
                          ? tOps("ops.settings.runtimes.nodeOnline")
                          : tOps("ops.settings.runtimes.nodeOffline")}
                      </ToneBadge>
                      <ToneButton
                        variant="ghost"
                        size="icon-sm"
                        aria-label={`${tOps("ops.settings.runtimes.revokeNodeBtn")} ${node.name || node.slug}`}
                        className="tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger-ink)]"
                        onClick={() => onRequestRevokeNode(node)}
                      >
                        <Trash2
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      </ToneButton>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </>
      )}

      {onlineLocalServers.length > 0 && (
        <>
          <ToneSeparator />
          <div className="space-y-2">
            <div className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
              {t("fabric.engines.localModelsTitle")}
            </div>
            <div className="divide-y divide-[var(--tone-border-subtle)]">
              {onlineLocalServers.map((srv) => (
                <ToneListCell
                  key={`${srv.engine}-${srv.base_url}`}
                  showChevron={false}
                  leadingIcon={
                    <ProviderLogo
                      providerKey={srv.engine}
                      name={srv.engine}
                      size={18}
                      variant="duotone"
                    />
                  }
                  title={
                    <span
                      title={srv.base_url}
                      className="inline-flex items-center gap-2 text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]"
                    >
                      <span>{srv.engine}</span>
                      <span className="font-sans tone-tabular text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)]">
                        {t("common.itemsCount", { count: srv.models.length })}
                      </span>
                    </span>
                  }
                  trailing={
                    <ToneBadge tone="neutral" className="font-sans tone-tabular">
                      {srv.latency_ms ? `${srv.latency_ms}ms` : t("fabric.engines.status.ready")}
                    </ToneBadge>
                  }
                  className="min-h-[46px] px-0 py-2 first:pt-0 last:pb-0"
                />
              ))}
            </div>
          </div>
        </>
      )}
    </>
  );
}
