import { ToneBadge } from "@/components/ui/badge";
import { ToneCallout } from "@/components/ui/callout";
import type { ProbeAliasResult } from "@/lib/api-settings-ops";
import { useI18n } from "@/lib/i18n";

export interface RoutingProbeResultCalloutProps {
  routeProbeResult: ProbeAliasResult;
}

export function RoutingProbeResultCallout({ routeProbeResult }: RoutingProbeResultCalloutProps) {
  const { locale, toneLocale } = useI18n();
  const isZh = locale === "zh-CN";

  return (
    <ToneCallout
      tone={routeProbeResult.ok ? "success" : "warning"}
      title={
        isZh
          ? `路由实测：${routeProbeResult.reachable_count}/${routeProbeResult.total_hops} 跳可达 (${routeProbeResult.total_latency_ms}ms)`
          : `Route Probe: ${routeProbeResult.reachable_count}/${routeProbeResult.total_hops} hops reachable (${routeProbeResult.total_latency_ms}ms)`
      }
      locale={toneLocale}
    >
      <div className="mt-1 flex flex-wrap gap-2">
        {routeProbeResult.hops.map((hop) => (
          <ToneBadge
            key={`${hop.hop_index}-${hop.model}`}
            tone={hop.ok ? "success" : "destructive"}
            className="tone-tabular font-mono"
          >
            {hop.role === "primary" ? (isZh ? "主" : "Primary") : `FB#${hop.hop_index}`} ·{" "}
            {hop.model} · {hop.ok ? `${hop.latency_ms}ms` : hop.error_code || "ERR"}
          </ToneBadge>
        ))}
      </div>
    </ToneCallout>
  );
}
