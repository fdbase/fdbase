/**
 * ProviderListSection — Minimal Level-1 provider list card:
 * Brand icon + provider name (+ default/disabled badge) + concise model summary on the left;
 * enable switch + drill-down chevron on the right.
 * Endpoint details, per-model probes, cloning, and deletion all live in `ProviderDetailView`.
 */
import { type JSX, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import type { ProviderSummary, ProviderTestResponse } from "../../lib/types";
import {
  G2,
  MOTION,
  ProviderBrandIcon,
  resolveMotionStyle,
  ToneBadge,
  ToneButton,
  ToneCopyButton,
  ToneIcon,
  ToneSwitch,
} from "../../ui";
import { buildRedactedDiagnostics } from "./providerPresets";
import { studioText } from "./providerTemplates";
import { SettingsGroupCard, SettingsSectionHeading } from "./SettingsPrimitives";
import { settingsHighlightAnchor } from "./settingsSearchIndex";

export interface ProviderListSectionProps {
  providers: () => ProviderSummary[];
  loading: () => boolean;
  loadError: () => string | null;
  probeResults: () => Record<string, ProviderTestResponse>;
  readOnly?: boolean;
  onOpenDetail: (providerId: string) => void;
  onOpenAdd: () => void;
  onToggleEnabled: (prov: ProviderSummary, enabled: boolean) => void;
}

export function ProviderListSection(props: ProviderListSectionProps): JSX.Element {
  const isReadOnly = () => Boolean(props.readOnly);

  const countAccessory = () => (
    <If when={!props.loading() && props.providers().length > 0}>
      <View style={G2} class="px-1.5 py-0.5 rounded-sm bg-tint-field">
        <Text class="text-xs text-ink-tertiary tabular-nums">
          {String(props.providers().length)}
        </Text>
      </View>
    </If>
  );

  return (
    <View class="gap-2">
      <SettingsSectionHeading
        title={t("settings.models.section.providers")}
        accessory={countAccessory()}
      />

      <If when={Boolean(props.loadError())}>
        <SettingsGroupCard class="px-4 py-3">
          <Text class="text-sm text-destructive">{props.loadError() ?? ""}</Text>
        </SettingsGroupCard>
      </If>

      <If
        when={props.providers().length > 0}
        else={
          <If when={!props.loading()}>
            <SettingsGroupCard class="px-4 py-6 items-center gap-3">
              <Text class="text-sm text-ink-tertiary">
                {t("settings.models.providers.emptyShort")}
              </Text>
              <If when={!isReadOnly()}>
                <ToneButton
                  variant="secondary"
                  size="sm"
                  label={t("settings.providers.add")}
                  testID="providers-empty-add-btn"
                  onPress={props.onOpenAdd}
                />
              </If>
            </SettingsGroupCard>
          </If>
        }
      >
        <SettingsGroupCard
          testID="providers-list"
          highlighted={settingsHighlightAnchor() === "providers-list"}
        >
          <Each of={props.providers()} key={(p) => p.id}>
            {(prov, idx) => {
              const probe = () => props.probeResults()[prov().id] ?? null;
              const modelCount = () =>
                Array.from(
                  new Set(
                    [prov().default_model, ...(prov().models ?? [])]
                      .map((m) => m.trim())
                      .filter(Boolean),
                  ),
                ).length;

              const subtitle = () => {
                const count = modelCount();
                const def = prov().default_model?.trim();
                if (!def) return studioText("modelCount", { count });
                return count > 1 ? `${def} · ${studioText("modelCount", { count })}` : def;
              };

              return (
                <View
                  testID={`provider-row-${prov().id}`}
                  class={`px-4 py-3 gap-2 ${
                    idx() < props.providers().length - 1 ? "border-b border-border" : ""
                  }`}
                >
                  <View class="flex-row items-center justify-between gap-3">
                    <Button
                      testID={`provider-open-${prov().id}`}
                      accessibilityLabel={prov().name}
                      style={resolveMotionStyle(MOTION.hover)}
                      onPress={() => props.onOpenDetail(prov().id)}
                      class="flex-1 min-w-0 flex-row items-center gap-3 rounded-md py-0.5 -my-0.5 px-1 -mx-1 hover:bg-tint-field/60"
                    >
                      <ProviderBrandIcon
                        name={prov().name}
                        baseUrl={prov().base_url}
                        kind={prov().kind}
                        modelId={prov().default_model}
                        size={32}
                      />
                      <View class="flex-1 min-w-0 gap-0.5 items-start">
                        <View class="flex-row items-center gap-2 flex-wrap">
                          <Text class="text-base font-medium text-foreground truncate">
                            {prov().name}
                          </Text>
                          <If when={prov().is_default}>
                            <ToneBadge label={t("settings.providers.defaultBadge")} tone="accent" />
                          </If>
                          <If when={!prov().enabled}>
                            <ToneBadge
                              label={t("settings.providers.disabledBadge")}
                              tone="neutral"
                            />
                          </If>
                        </View>
                        <Text class="text-sm font-mono text-ink-tertiary truncate">
                          {subtitle()}
                        </Text>
                      </View>
                    </Button>

                    <View class="flex-row items-center gap-2 shrink-0">
                      <If when={!isReadOnly()}>
                        <ToneSwitch
                          size="sm"
                          checked={prov().enabled}
                          accessibilityLabel={prov().name}
                          testID={`provider-switch-${prov().id}`}
                          onChange={(checked) => props.onToggleEnabled(prov(), checked)}
                        />
                      </If>
                      <Button
                        accessibilityLabel={t("common.edit")}
                        onPress={() => props.onOpenDetail(prov().id)}
                        class="w-6 h-6 rounded-sm items-center justify-center hover:bg-tint-field"
                      >
                        <ToneIcon name="chevron-right" size={14} class="tint-ink-tertiary" />
                      </Button>
                    </View>
                  </View>

                  <If when={Boolean(probe())}>
                    <View class="rounded-[10px] bg-background px-3 py-2 flex-row items-center justify-between gap-2 flex-wrap">
                      <View class="flex-1 min-w-0 gap-0.5">
                        <View class="flex-row items-center gap-2 flex-wrap">
                          <ToneBadge
                            label={
                              probe()!.ok
                                ? `TTFT ${probe()!.ttft_ms ?? probe()!.latency_ms}ms · ${probe()!.latency_ms}ms`
                                : `${probe()!.error_code ?? "ERROR"}${probe()!.http_status ? ` (${probe()!.http_status})` : ""}`
                            }
                            tone={probe()!.ok ? "success" : "danger"}
                          />
                          <If when={Boolean(probe()!.upstream_request_id)}>
                            <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
                              {`req:${probe()!.upstream_request_id}`}
                            </Text>
                          </If>
                        </View>
                        <If when={!probe()!.ok}>
                          <Text class="text-sm text-destructive truncate">
                            {probe()!.remediation || probe()!.message}
                          </Text>
                        </If>
                      </View>
                      <If when={!probe()!.ok}>
                        <ToneCopyButton
                          text={() => buildRedactedDiagnostics(prov(), probe()!)}
                          label={t("settings.providers.copyDiagnostics")}
                          copiedLabel={t("settings.diag.copied")}
                          testID={`provider-copy-diag-${prov().id}`}
                        />
                      </If>
                    </View>
                  </If>
                </View>
              );
            }}
          </Each>
        </SettingsGroupCard>
      </If>
    </View>
  );
}
