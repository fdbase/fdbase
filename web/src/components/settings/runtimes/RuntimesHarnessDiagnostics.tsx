import { Cpu, Layers, ShieldCheck } from "lucide-react";

import { ToneBadge } from "@/components/ui/badge";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneListCell } from "@/components/ui/list-cell";
import { ToneSeparator } from "@/components/ui/separator";
import { useOpsT } from "@/lib/api-ops";
import { useI18n } from "@/lib/i18n";

export interface RuntimesHarnessDiagnosticsProps {
  readyCount: number;
}

export function RuntimesHarnessDiagnostics({ readyCount }: RuntimesHarnessDiagnosticsProps) {
  const { t } = useI18n();
  const tOps = useOpsT();

  return (
    <>
      <ToneSeparator />
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-muted)]">
            {tOps("ops.settings.runtimes.harnessTitle")}
          </span>
          <ToneBadge tone="neutral" className="tone-tabular">
            {tOps("ops.settings.runtimes.harnessReadyCount", { count: readyCount })}
          </ToneBadge>
        </div>
        <div className="divide-y divide-[var(--tone-border-subtle)]">
          <ToneListCell
            showChevron={false}
            wrap
            leadingIcon={
              <Cpu
                className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            }
            title={
              <span className="text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
                {tOps("ops.settings.runtimes.harnessGatewayLabel")}
              </span>
            }
            description={tOps("ops.settings.runtimes.harnessGatewayValue")}
            trailing={<ToneBadge tone="success">{t("fabric.engines.alwaysReady")}</ToneBadge>}
            className="min-h-[44px] px-0 py-1.5 first:pt-0"
          />
          <ToneListCell
            showChevron={false}
            wrap
            leadingIcon={
              <Layers
                className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            }
            title={
              <span className="text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
                {tOps("ops.settings.runtimes.harnessBudgetLabel")}
              </span>
            }
            description={tOps("ops.settings.runtimes.harnessBudgetValue")}
            className="min-h-[44px] px-0 py-1.5"
          />
          <ToneListCell
            showChevron={false}
            wrap
            leadingIcon={
              <ShieldCheck
                className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            }
            title={
              <span className="text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
                {tOps("ops.settings.runtimes.harnessSandboxLabel")}
              </span>
            }
            description={tOps("ops.settings.runtimes.harnessSandboxValue")}
            className="min-h-[44px] px-0 py-1.5 last:pb-0"
          />
        </div>
      </div>
    </>
  );
}
