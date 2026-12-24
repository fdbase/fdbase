import { ArrowUpRight, Laptop, Link2, RefreshCw } from "lucide-react";

import {
  type EngineSignalState,
  SignalBarsIcon,
} from "@/components/fabric-visuals/RuntimeEngineVisuals";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneListCell } from "@/components/ui/list-cell";
import { ToneSeparator } from "@/components/ui/separator";
import type {
  DesktopAllowedRootsSnapshot,
  DesktopCompanionStatus,
  DesktopCompanionTargetStatus,
  DesktopDiscoveredCliAgent,
  DesktopLocalCapabilities,
} from "@/lib/desktop-bridge";
import { useI18n } from "@/lib/i18n";

import { countEnabledToolGroups } from "./runtimes-utils";

export interface RuntimesDesktopCockpitSectionProps {
  desktopInstalledHarnesses: ReadonlyArray<DesktopDiscoveredCliAgent>;
  toolGroups: DesktopLocalCapabilities | null;
  allowedRoots: DesktopAllowedRootsSnapshot | null;
  companionStatus: DesktopCompanionStatus | null;
  detectedCompanionTargets: ReadonlyArray<DesktopCompanionTargetStatus>;
  companionHasSynced: boolean;
  syncingCompanion: boolean;
  onOpenDesktopPreferences: () => void;
  onSyncCompanion: () => void;
  onUnsyncCompanion: () => void;
}

export function RuntimesDesktopCockpitSection({
  desktopInstalledHarnesses,
  toolGroups,
  allowedRoots,
  companionStatus,
  detectedCompanionTargets,
  companionHasSynced,
  syncingCompanion,
  onOpenDesktopPreferences,
  onSyncCompanion,
  onUnsyncCompanion,
}: RuntimesDesktopCockpitSectionProps) {
  const { t } = useI18n();

  return (
    <>
      <ToneSeparator />
      <div className="space-y-2">
        <div className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
          {t("desktop.harness.title")}
        </div>
        {desktopInstalledHarnesses.length === 0 ? (
          <div className="py-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
            {t("desktop.harness.empty")}
          </div>
        ) : (
          <div className="divide-y divide-[var(--tone-border-subtle)]">
            {desktopInstalledHarnesses.map((agent) => {
              const signalState: EngineSignalState = agent.auth_ready ? "ready" : "auth_required";
              return (
                <ToneListCell
                  key={agent.id}
                  showChevron={false}
                  leadingIcon={
                    <Laptop
                      className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  }
                  title={
                    <span className="inline-flex flex-wrap items-center gap-2 text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
                      <span>{agent.display_name || agent.id}</span>
                      {agent.version && (
                        <span className="tone-tabular font-mono text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)]">
                          {agent.version}
                        </span>
                      )}
                    </span>
                  }
                  trailing={
                    <span className="inline-flex items-center gap-2">
                      <SignalBarsIcon state={signalState} />
                      <ToneBadge tone={agent.auth_ready ? "success" : "warning"}>
                        {agent.auth_ready
                          ? t("fabric.engines.status.ready")
                          : t("fabric.engines.status.authRequired")}
                      </ToneBadge>
                    </span>
                  }
                  className="min-h-[44px] px-0 py-1.5 first:pt-0 last:pb-0"
                />
              );
            })}
          </div>
        )}
      </div>

      {/* Domain A Summary Link: Desktop Local Capabilities & Authorized Folders live in Native Preferences */}
      <ToneSeparator />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
          {t("desktop.preferencesSummary", {
            tools: countEnabledToolGroups(toolGroups),
            folders: allowedRoots?.allowedRoots.length ?? 0,
          })}
        </span>
        <ToneButton variant="secondary" size="xs" onClick={onOpenDesktopPreferences}>
          {t("desktop.openPreferences")}
          <ArrowUpRight
            className="h-3.5 w-3.5"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
        </ToneButton>
      </div>

      {companionStatus && (
        <>
          <ToneSeparator />
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
                {t("desktop.companion.title")}
              </span>
              <div className="flex items-center gap-1.5">
                {companionHasSynced && (
                  <ToneButton
                    variant="ghost"
                    size="xs"
                    disabled={syncingCompanion}
                    onClick={onUnsyncCompanion}
                  >
                    {t("desktop.companion.unsync")}
                  </ToneButton>
                )}
                <ToneButton
                  variant="secondary"
                  size="xs"
                  loading={syncingCompanion}
                  onClick={onSyncCompanion}
                >
                  <RefreshCw
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("desktop.companion.sync")}
                </ToneButton>
              </div>
            </div>
            {detectedCompanionTargets.length === 0 ? (
              <div className="py-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                {t("desktop.companion.empty")}
              </div>
            ) : (
              <div className="divide-y divide-[var(--tone-border-subtle)]">
                {detectedCompanionTargets.map((target) => (
                  <ToneListCell
                    key={target.id}
                    showChevron={false}
                    leadingIcon={
                      <Link2
                        className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    }
                    title={
                      <span className="inline-flex items-center gap-2 text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
                        <span>{target.displayName || target.name || target.id}</span>
                      </span>
                    }
                    trailing={
                      <ToneBadge tone={target.synced ? "success" : "neutral"}>
                        {target.synced
                          ? t("desktop.companion.synced")
                          : t("desktop.companion.notSynced")}
                      </ToneBadge>
                    }
                    className="min-h-[40px] px-0 py-1 first:pt-0 last:pb-0"
                  />
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </>
  );
}
