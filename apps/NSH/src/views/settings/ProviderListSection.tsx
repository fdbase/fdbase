/**
 * ProviderListSection — ZCode / `dsh-provider-studio` Level-1 clean provider list card.
 * Displays each configured provider with its official brand SVG logo, concise metadata,
 * progressive-disclosure endpoint pill, quick inference probe icon, enable switch, and
 * drill-down chevron, plus a quiet "+ Add Provider" bottom row and `⋯` tools menu.
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { type MessageKey, t } from "../../lib/i18n";
import type { ProviderKind, ProviderSummary, ProviderTestResponse } from "../../lib/types";
import {
  G2,
  MOTION,
  ProviderBrandIcon,
  resolveMotionStyle,
  ToneBadge,
  ToneButton,
  ToneCopyButton,
  ToneEmpty,
  ToneIcon,
  TonePopover,
  TonePopoverContent,
  ToneSwitch,
} from "../../ui";
import { buildRedactedDiagnostics } from "./providerPresets";
import { studioText } from "./providerTemplates";
import { SettingsHiddenDetail } from "./SettingsVisualCards";
import { settingsHighlightAnchor } from "./settingsSearchIndex";

export interface ProviderListSectionProps {
  providers: ProviderSummary[];
  loading: boolean;
  loadError: string | null;
  probeResults: Record<string, ProviderTestResponse>;
  probingIds: string[];
  batchTesting: boolean;
  scanningLocal: boolean;
  readOnly?: boolean;
  embedded?: boolean;
  onOpenDetail: (providerId: string) => void;
  onOpenAdd: () => void;
  onToggleEnabled: (prov: ProviderSummary, enabled: boolean) => void;
  onProbe: (prov: ProviderSummary) => void;
  onBatchTest: () => void;
  onScanLocal: () => void;
  onExportTemplate: () => void;
  onOpenImportTemplate: () => void;
}

export function ProviderListSection(props: ProviderListSectionProps): JSX.Element {
  const toolsOpen = signal(false);
  const isReadOnly = () => Boolean(props.readOnly);
  const kindLabel = (kind: ProviderKind) => t(`settings.providers.kind.${kind}` as MessageKey);

  return (
    <View class="gap-3">
      <View class="flex-row items-center justify-between gap-3">
        <View class="flex-row items-center gap-2">
          <Text
            class={
              props.embedded
                ? "text-sm font-medium text-ink-tertiary px-0.5"
                : "text-2xl font-semibold text-foreground"
            }
          >
            {t("settings.providers.title")}
          </Text>
          <If when={!props.loading}>
            <View style={G2} class="px-1.5 py-0.5 rounded-sm bg-tint-field">
              <Text class="text-xs text-ink-tertiary tabular-nums">
                {String(props.providers.length)}
              </Text>
            </View>
          </If>
        </View>

        <View class="flex-row items-center gap-1.5">
          <TonePopover
            open={toolsOpen()}
            onOpenChange={({ open }) => toolsOpen.set(open)}
            placement="bottom"
            align="end"
            accessibilityLabel={studioText("moreTools")}
            trigger={
              <Button
                testID="providers-more-tools-btn"
                accessibilityLabel={studioText("moreTools")}
                style={resolveMotionStyle(MOTION.press)}
                class="min-h-8 px-2.5 rounded-sm flex-row items-center gap-1.5 bg-transparent hover:bg-tint-field active:scale-[0.97]"
              >
                <ToneIcon name="more-horizontal" size={14} class="tint-ink-secondary" />
                <Text class="text-base text-ink-secondary">{studioText("moreTools")}</Text>
              </Button>
            }
          >
            <TonePopoverContent class="w-[188px]">
              <Button
                testID="providers-batch-test-btn"
                disabled={props.providers.filter((p) => p.enabled).length === 0 || props.batchTesting}
                onPress={() => {
                  toolsOpen.set(false);
                  props.onBatchTest();
                }}
                class="min-h-8 px-2.5 py-1 rounded-sm flex-row items-center gap-2 hover:bg-tint-field"
              >
                <ToneIcon name="zap" size={13} class="tint-ink-secondary" />
                <Text class="text-base text-foreground">{t("settings.providers.test")}</Text>
              </Button>
              <If when={!isReadOnly()}>
                <Button
                  testID="providers-scan-local-btn"
                  disabled={props.scanningLocal}
                  onPress={() => {
                    toolsOpen.set(false);
                    props.onScanLocal();
                  }}
                  class="min-h-8 px-2.5 py-1 rounded-sm flex-row items-center gap-2 hover:bg-tint-field"
                >
                  <ToneIcon name="search" size={13} class="tint-ink-secondary" />
                  <Text class="text-base text-foreground">{t("settings.import.scanLocal")}</Text>
                </Button>
                <Button
                  testID="providers-export-template-btn"
                  onPress={() => {
                    toolsOpen.set(false);
                    props.onExportTemplate();
                  }}
                  class="min-h-8 px-2.5 py-1 rounded-sm flex-row items-center gap-2 hover:bg-tint-field"
                >
                  <ToneIcon name="copy" size={13} class="tint-ink-secondary" />
                  <Text class="text-base text-foreground">
                    {t("settings.import.exportTemplate")}
                  </Text>
                </Button>
                <Button
                  testID="providers-import-template-btn"
                  onPress={() => {
                    toolsOpen.set(false);
                    props.onOpenImportTemplate();
                  }}
                  class="min-h-8 px-2.5 py-1 rounded-sm flex-row items-center gap-2 hover:bg-tint-field"
                >
                  <ToneIcon name="upload" size={13} class="tint-ink-secondary" />
                  <Text class="text-base text-foreground">{t("settings.mcp.importJson")}</Text>
                </Button>
              </If>
            </TonePopoverContent>
          </TonePopover>

          <If when={!props.embedded && !isReadOnly()}>
            <ToneButton
              variant="primary"
              size="sm"
              label={t("settings.providers.add")}
              testID="providers-add-btn"
              onPress={props.onOpenAdd}
            />
          </If>
        </View>
      </View>

      <If when={Boolean(props.loadError)}>
        <View style={G2} class="rounded-[12px] bg-surface px-4 py-3">
          <Text class="text-sm text-destructive">{props.loadError ?? ""}</Text>
        </View>
      </If>

      <If
        when={props.providers.length > 0}
        else={
          <If when={!props.loading}>
            <ToneEmpty
              title={t("settings.providers.empty")}
              description={t("settings.providers.emptyDesc")}
              actionLabel={!isReadOnly() ? t("settings.providers.add") : undefined}
              onAction={!isReadOnly() ? props.onOpenAdd : undefined}
            />
          </If>
        }
      >
        <View
          style={G2}
          testID="providers-list"
          class={`rounded-[16px] bg-surface overflow-hidden ${
            settingsHighlightAnchor() === "providers-list" ? "outline-2 outline-ring" : ""
          }`}
        >
          <Each of={props.providers} key={(p) => p.id}>
            {(prov, idx) => {
              const probe = () => props.probeResults[prov().id] ?? null;
              const isProbing = () => props.probingIds.includes(prov().id);
              const modelCount = () =>
                Array.from(
                  new Set(
                    [prov().default_model, ...(prov().models ?? [])]
                      .map((m) => m.trim())
                      .filter(Boolean),
                  ),
                ).length;

              return (
                <View
                  testID={`provider-row-${prov().id}`}
                  class={`px-4 py-3 gap-2 ${
                    idx() < props.providers.length - 1 || !isReadOnly()
                      ? "border-b border-border"
                      : ""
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
                            <ToneBadge label={t("settings.providers.disabledBadge")} tone="neutral" />
                          </If>
                        </View>
                        <View class="flex-row items-center gap-1.5 flex-wrap">
                          <Text class="text-sm text-ink-tertiary truncate">
                            {`${kindLabel(prov().kind)} · ${studioText("modelCount", { count: modelCount() })}`}
                          </Text>
                          <Text class="text-sm font-mono text-ink-secondary truncate">
                            {prov().default_model}
                          </Text>
                        </View>
                      </View>
                    </Button>

                    <View class="flex-row items-center gap-1.5 shrink-0">
                      <SettingsHiddenDetail
                        label={t("settings.detail.endpoint")}
                        value={prov().base_url}
                        icon="link"
                        testID={`provider-endpoint-detail-${prov().id}`}
                      />
                      <ToneButton
                        variant="ghost"
                        size="icon"
                        busy={isProbing()}
                        accessibilityLabel={t("settings.providers.testInference")}
                        tooltip={t("settings.providers.testInference")}
                        testID={`provider-test-inf-${prov().id}`}
                        onPress={() => props.onProbe(prov())}
                      >
                        <ToneIcon name="zap" size={14} class="tint-ink-secondary" />
                      </ToneButton>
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

          <If when={!isReadOnly()}>
            <Button
              testID="provider-list-add-row"
              accessibilityLabel={t("settings.providers.add")}
              style={resolveMotionStyle(MOTION.hover)}
              onPress={props.onOpenAdd}
              class="px-4 py-3 flex-row items-center gap-3 hover:bg-tint-field"
            >
              <View
                style={G2}
                class="w-8 h-8 rounded-[8px] bg-tint-field items-center justify-center shrink-0"
              >
                <ToneIcon name="plus" size={15} class="tint-ink-secondary" />
              </View>
              <Text class="text-base font-medium text-ink-secondary">
                {t("settings.providers.add")}
              </Text>
            </Button>
          </If>
        </View>
      </If>
    </View>
  );
}
