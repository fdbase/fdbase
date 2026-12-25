import { Cpu } from "lucide-react";

import { EcosystemLogo, hasBuiltinLogo, ProviderLogo } from "@/components/ProviderLogo";
import { ToneAnimatedItem, ToneAnimatedList } from "@/components/ui/animated-list";
import { ToneBadge, type ToneBadgeTone } from "@/components/ui/badge";
import { ToneCard, ToneCardContent, ToneCardHeader, ToneCardTitle } from "@/components/ui/card";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneMeter } from "@/components/ui/meter";
import { DevstudioBlocksIllustration } from "@/components/visuals/WorkspaceIllustrations";
import { useI18n } from "@/lib/i18n";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import type { ComputeNodeItem } from "@/types";

function computeStatusTone(status?: string): ToneBadgeTone {
  if (status === "online") return "neutral";
  if (status === "draining") return "warning";
  return "destructive";
}

function computeStatusLabelKey(status?: string): TranslationKey {
  if (status === "online") return "devStudio.compute.status.online";
  if (status === "draining") return "devStudio.compute.status.draining";
  return "devStudio.compute.status.offline";
}

export interface ErpComputeTabProps {
  computeNodes: ComputeNodeItem[];
}

export function ErpComputeTab({ computeNodes }: ErpComputeTabProps) {
  const { toneLocale, t } = useI18n();

  return (
    <div className="min-w-0 max-w-full space-y-5">
      {/* Compute Nodes */}
      <ToneCard className="min-w-0">
        <ToneCardHeader className="flex-wrap items-center gap-2">
          <ToneCardTitle className="flex min-w-0 items-center gap-2">
            <Cpu
              className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            <span className="truncate">{t("devStudio.compute.title")}</span>
          </ToneCardTitle>
          <span className="tone-tabular shrink-0 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
            {computeNodes.length}
          </span>
        </ToneCardHeader>
        <ToneCardContent className="min-w-0">
          {computeNodes.length === 0 ? (
            <div className="min-w-0 space-y-3">
              <ToneEmptyState
                compact
                illustration={<DevstudioBlocksIllustration size="sm" animated />}
                title={t("devStudio.compute.empty")}
              />
              <div className="min-w-0 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-[var(--tone-ink)]">
                    {toneLocale === "zh"
                      ? "接入外部异构算力节点心跳示例"
                      : "Compute Node Heartbeat Pairing Example"}
                  </span>
                  <ToneCopyButton
                    value={`curl -X POST "${typeof window !== "undefined" ? window.location.origin : "https://fdbase.example.com"}/api/v1/compute-nodes/heartbeat" -H "Authorization: Bearer <PAT>" -H "Content-Type: application/json" -d '{"slug":"gpu-worker-1","kind":"gpu","runtime_driver":"docker","max_slots":4,"active_slots":0}'`}
                    locale={toneLocale}
                  />
                </div>
                <p className="mt-1 text-sm text-[var(--tone-ink-muted)]">
                  {toneLocale === "zh"
                    ? "在算力节点侧使用带 write 权限的 API Key 定期上报心跳，即可自动注册并参与调度。"
                    : "Post periodic heartbeats with a write-scoped API Key to register remote compute nodes."}
                </p>
              </div>
            </div>
          ) : (
            <ToneAnimatedList
              animateOnMount
              disableLayout
              className="grid min-w-0 gap-3 sm:grid-cols-2 lg:grid-cols-3"
            >
              {computeNodes.map((node, idx) => {
                const max = Math.max(1, node.max_slots || 1);
                const activeSlots = Math.max(0, node.active_slots || 0);
                const richNode = node as ComputeNodeItem & {
                  transport?: string;
                  lease_expires_at?: string;
                  installed_agents?: string[];
                  local_models?: string[];
                };
                const driverHint =
                  `${node.runtime_driver || ""} ${node.kind || ""} ${node.name || ""}`.toLowerCase();
                const nodeLogoKey = driverHint.includes("ollama")
                  ? "ollama"
                  : driverHint.includes("edge") ||
                      driverHint.includes("rust") ||
                      driverHint.includes("desktop") ||
                      driverHint.includes("local")
                    ? "rust"
                    : driverHint.includes("pi")
                      ? "pi"
                      : driverHint.includes("codex")
                        ? "codex"
                        : driverHint.includes("claude")
                          ? "claude-code"
                          : "rust";
                return (
                  <ToneAnimatedItem
                    key={node.id || node.slug}
                    staggerIndex={idx}
                    className="min-w-0"
                  >
                    <div className="tone-card-interactive h-full min-w-0 space-y-2.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3.5">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <EcosystemLogo
                            tool={nodeLogoKey}
                            name={node.name || node.slug}
                            size={18}
                            variant="duotone"
                          />
                          <span className="truncate text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                            {node.name || node.slug}
                          </span>
                        </div>
                        <ToneBadge tone={computeStatusTone(node.status)} className="shrink-0">
                          {t(computeStatusLabelKey(node.status))}
                        </ToneBadge>
                      </div>

                      <div className="break-words font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        {node.kind} · {node.runtime_driver}
                        {richNode.transport ? ` · ${richNode.transport}` : ""}
                      </div>

                      <ToneMeter
                        value={activeSlots}
                        min={0}
                        max={max}
                        size="sm"
                        tone={node.status === "offline" ? "destructive" : "usage"}
                        label={t("devStudio.compute.slots", {
                          active: activeSlots,
                          max: node.max_slots || 0,
                        })}
                        showValue
                        locale={toneLocale}
                      />

                      {richNode.local_models?.length || richNode.installed_agents?.length ? (
                        <div className="flex flex-wrap gap-1">
                          {(richNode.local_models || []).slice(0, 3).map((m) => (
                            <ToneBadge
                              key={m}
                              tone="info"
                              className="inline-flex items-center gap-1 font-mono text-xs"
                            >
                              <ProviderLogo
                                providerKey={hasBuiltinLogo(m) ? m : "ollama"}
                                name={m}
                                size={12}
                              />
                              model:{m}
                            </ToneBadge>
                          ))}
                          {(richNode.installed_agents || []).slice(0, 3).map((a) => (
                            <ToneBadge
                              key={a}
                              tone="neutral"
                              className="inline-flex items-center gap-1 font-mono text-xs"
                            >
                              {hasBuiltinLogo(a) && <EcosystemLogo tool={a} name={a} size={12} />}
                              agent:{a}
                            </ToneBadge>
                          ))}
                        </div>
                      ) : null}

                      {node.last_heartbeat_at && (
                        <div className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                          {t("devStudio.compute.heartbeat")}:{" "}
                          {new Date(node.last_heartbeat_at).toLocaleString(
                            toneLocale === "zh" ? "zh-CN" : "en-US",
                          )}
                        </div>
                      )}
                    </div>
                  </ToneAnimatedItem>
                );
              })}
            </ToneAnimatedList>
          )}
        </ToneCardContent>
      </ToneCard>
    </div>
  );
}
