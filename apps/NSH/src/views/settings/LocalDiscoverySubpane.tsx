/**
 * LocalDiscoverySubpane — Dedicated secondary page for local inference servers
 * (Ollama / LM Studio / vLLM) and local environment configuration import.
 */
import { type JSX, signal, Text, View } from "nsh";
import { bumpAiConfigRevision } from "../../lib/aiSettingsPrefs";
import { apiClient } from "../../lib/api";
import { t } from "../../lib/i18n";
import { pushToast } from "../../lib/store";
import type {
  DiscoveredLocalModelDetail,
  DiscoveredLocalModelServer,
  LocalIntelligenceDiscoveryResult,
  ProviderSummary,
} from "../../lib/types";
import { ProviderBrandIcon, ToneBadge, ToneButton } from "../../ui";
import {
  buildLocalEngineProviderPayload,
  formatByteSize,
  formatLatencyMs,
  isLocalServerConfigured,
} from "./ai/aiSettingsHelpers";
import { SettingsGroupCard, SettingsSubpageHeader } from "./SettingsPrimitives";
import { SettingsHiddenDetail } from "./SettingsVisualCards";
import { settingsHighlightAnchor } from "./settingsSearchIndex";

export interface LocalDiscoverySubpaneProps {
  providers: () => ProviderSummary[];
  discovery: () => LocalIntelligenceDiscoveryResult | null;
  scanning: () => boolean;
  scanningEnv?: () => boolean;
  readOnly?: boolean;
  onBack?: () => void;
  onRescan: () => void;
  onScanEnvImport?: () => void;
  onMutated: () => Promise<void>;
}

function isLocalServerOnline(status: string): boolean {
  const normalized = status.trim().toLowerCase();
  return normalized === "online" || normalized === "running" || normalized === "healthy";
}

function formatLocalModelDetailMeta(detail: DiscoveredLocalModelDetail): string {
  const parts: string[] = [];
  if (detail.parameter_size) parts.push(detail.parameter_size);
  if (detail.quantization) parts.push(detail.quantization);
  if (detail.size_bytes != null && Number.isFinite(detail.size_bytes) && detail.size_bytes > 0) {
    parts.push(formatByteSize(detail.size_bytes));
  }
  return parts.length > 0 ? `${detail.name} (${parts.join(" · ")})` : detail.name;
}

export function LocalDiscoverySubpane(props: LocalDiscoverySubpaneProps): JSX.Element {
  const importingEngine = signal<string | null>(null);

  const localServers = (): DiscoveredLocalModelServer[] => props.discovery()?.local_models ?? [];

  const handleImportLocalServer = async (server: DiscoveredLocalModelServer) => {
    if (props.readOnly) return;
    importingEngine.set(server.engine);
    try {
      const payload = buildLocalEngineProviderPayload(server);
      await apiClient.createProvider(payload);
      bumpAiConfigRevision();
      pushToast({
        title: t("settings.ai.discovery.importedToast", { engine: payload.name }),
        severity: "success",
      });
      await props.onMutated();
    } catch (err) {
      pushToast({
        title: t("settings.ai.providers.saveFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      importingEngine.set(null);
    }
  };

  const headerActions = (
    <>
      <If when={!props.readOnly && Boolean(props.onScanEnvImport)}>
        <ToneButton
          variant="ghost"
          size="sm"
          label={t("settings.import.scanLocal")}
          busy={props.scanningEnv?.() ?? false}
          testID="providers-scan-local-btn"
          onPress={() => props.onScanEnvImport?.()}
        />
      </If>
      <ToneButton
        variant="secondary"
        size="sm"
        label={
          props.scanning()
            ? t("settings.ai.discovery.scanning")
            : t("settings.ai.discovery.scan")
        }
        busy={props.scanning()}
        testID="ai-discovery-rescan"
        onPress={props.onRescan}
      />
    </>
  );

  return (
    <View testID="local-discovery-subpane" class="gap-4">
      <If
        when={Boolean(props.onBack)}
        else={
          <View class="flex-row items-center justify-between gap-3">
            <Text class="text-xl font-semibold text-foreground">
              {t("settings.models.entry.discovery")}
            </Text>
            <View class="flex-row items-center gap-1.5">{headerActions}</View>
          </View>
        }
      >
        <SettingsSubpageHeader
          backLabel={t("settings.models.backToModels")}
          title={t("settings.models.entry.discovery")}
          backTestID="local-discovery-back-btn"
          onBack={() => props.onBack?.()}
          actions={headerActions}
        />
      </If>

      <SettingsGroupCard highlighted={settingsHighlightAnchor() === "local-discovery"}>
        <If when={localServers().length === 0}>
          <View class="px-4 py-8 items-center">
            <Text class="text-sm text-ink-tertiary">{t("settings.ai.discovery.empty")}</Text>
          </View>
        </If>

        <If when={localServers().length > 0}>
          <Each of={localServers()} key={(srv) => `${srv.engine}:${srv.base_url}`}>
            {(srv, idx) => {
              const online = () => isLocalServerOnline(srv().status);
              const configured = () =>
                isLocalServerConfigured(
                  srv().base_url,
                  props.providers().map((p) => p.base_url),
                );
              const previewModels = (): string[] => {
                const details = srv().model_details;
                if (Array.isArray(details) && details.length > 0) {
                  return details.slice(0, 4).map(formatLocalModelDetailMeta);
                }
                return (srv().models ?? []).slice(0, 4);
              };

              return (
                <View
                  testID={`ai-local-server-${srv().engine}`}
                  class={`min-h-[54px] px-4 py-3 flex-row items-center justify-between gap-3 ${
                    idx() > 0 ? "border-t border-border" : ""
                  }`}
                >
                  <View class="flex-1 min-w-0 gap-1">
                    <View class="flex-row items-center flex-wrap gap-2">
                      <ProviderBrandIcon
                        name={srv().engine}
                        baseUrl={srv().base_url}
                        kind={srv().protocol}
                        size={28}
                      />
                      <Text class="text-base font-medium text-foreground">{srv().engine}</Text>
                      <ToneBadge
                        label={
                          online()
                            ? t("settings.ai.discovery.online")
                            : t("settings.ai.discovery.offline")
                        }
                        tone={online() ? "success" : "neutral"}
                      />
                      <If when={srv().latency_ms != null}>
                        <Text class="text-xs text-ink-tertiary tabular-nums">
                          {formatLatencyMs(srv().latency_ms)}
                        </Text>
                      </If>
                      <SettingsHiddenDetail
                        label={t("settings.detail.localService")}
                        value={srv().base_url}
                        icon="server"
                        testID={`ai-local-url-detail-${srv().engine}`}
                      />
                    </View>

                    <If
                      when={previewModels().length > 0}
                      else={
                        <If when={online()}>
                          <Text class="text-sm text-ink-tertiary">
                            {t("settings.ai.discovery.noModels")}
                          </Text>
                        </If>
                      }
                    >
                      <View class="flex-row items-center flex-wrap gap-1.5">
                        <Each of={previewModels()} key={(m) => m}>
                          {(label) => (
                            <Text class="text-sm font-mono text-ink-secondary tabular-nums">
                              {label()}
                            </Text>
                          )}
                        </Each>
                      </View>
                    </If>
                  </View>

                  <View class="shrink-0">
                    <If
                      when={configured()}
                      else={
                        <If when={online() && !props.readOnly}>
                          <ToneButton
                            variant="secondary"
                            size="sm"
                            label={
                              importingEngine() === srv().engine
                                ? t("settings.ai.discovery.importing")
                                : t("settings.ai.discovery.importAction")
                            }
                            busy={importingEngine() === srv().engine}
                            testID={`ai-local-import-${srv().engine}`}
                            onPress={() => void handleImportLocalServer(srv())}
                          />
                        </If>
                      }
                    >
                      <ToneBadge label={t("settings.ai.discovery.imported")} tone="success" />
                    </If>
                  </View>
                </View>
              );
            }}
          </Each>
        </If>
      </SettingsGroupCard>
    </View>
  );
}
