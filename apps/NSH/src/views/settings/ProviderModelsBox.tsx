/**
 * ProviderModelsBox — Structured per-model management list & Discover Models modal
 * for `ProviderDetailView` (inspired by `dsh-provider-studio` detail + discover views).
 */
import { type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import { pushToast } from "../../lib/store";
import type {
  FetchedModelInfo,
  ModelOverrideConfig,
  ProviderKind,
  ProviderSummary,
  ProviderTestResponse,
} from "../../lib/types";
import {
  animateLayout,
  G2,
  MOTION,
  ProviderBrandIcon,
  resolveMotionStyle,
  ToneBadge,
  ToneButton,
  ToneCopyButton,
  ToneDialog,
  ToneIcon,
  ToneInput,
  ToneTooltip,
} from "../../ui";
import { formatCompactTokenCount } from "./ai/aiSettingsHelpers";
import { buildRedactedDiagnostics } from "./providerPresets";
import { studioText } from "./providerTemplates";

export interface ProviderModelsBoxProps {
  provider: ProviderSummary;
  providerName: string;
  baseUrl: string;
  kind: ProviderKind;
  models: string[];
  defaultModel: string;
  overrides: Record<string, ModelOverrideConfig>;
  readOnly?: boolean;
  fetchingModels: boolean;
  testingModelId: string | null;
  testResults: Record<string, ProviderTestResponse>;
  discoverOpen: boolean;
  fetchedModels: FetchedModelInfo[];
  discoverSelected: string[];
  onFetchModels: () => void;
  onAddModel: (modelId: string) => void;
  onRemoveModel: (modelId: string) => void;
  onSetDefaultModel: (modelId: string) => void;
  onTestModel: (modelId: string) => void;
  onEditModelOverride: (
    modelId: string,
    current: ModelOverrideConfig | null,
    onApply: (next: ModelOverrideConfig | null) => void,
  ) => void;
  onOverrideChange: (modelId: string, next: ModelOverrideConfig | null) => void;
  onDiscoverClose: () => void;
  onDiscoverToggle: (modelId: string) => void;
  onDiscoverSelectAll: (ids: string[]) => void;
  onDiscoverClearAll: () => void;
  onDiscoverApply: () => void;
}

export function ProviderModelsBox(props: ProviderModelsBoxProps): JSX.Element {
  const addingModel = signal(false);
  const newModelDraft = signal("");
  const discoverSearch = signal("");

  const isReadOnly = () => Boolean(props.readOnly);

  const commitAddModel = () => {
    const id = newModelDraft().trim();
    if (!id) return;
    if (props.models.includes(id)) {
      pushToast({ title: studioText("duplicateModel"), severity: "warning" });
      return;
    }
    animateLayout(140);
    props.onAddModel(id);
    newModelDraft.set("");
    addingModel.set(false);
  };

  const filteredDiscoverModels = () => {
    const q = discoverSearch().trim().toLowerCase();
    const list = props.fetchedModels;
    if (!q) return list;
    return list.filter(
      (m) =>
        m.id.toLowerCase().includes(q) ||
        (m.display_name ?? "").toLowerCase().includes(q) ||
        (m.owned_by ?? "").toLowerCase().includes(q),
    );
  };

  const lastFailedProbe = (): { modelId: string; probe: ProviderTestResponse } | null => {
    const entries = Object.entries(props.testResults);
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const [modelId, probe] = entries[i];
      if (!probe.ok) return { modelId, probe };
    }
    return null;
  };

  return (
    <View class="gap-2">
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-1.5">
          <Text class="text-sm font-medium text-ink-secondary">
            {t("settings.providers.modelsLabel")}
          </Text>
          <View style={G2} class="px-1.5 py-0.5 rounded-sm bg-tint-field">
            <Text class="text-xs text-ink-tertiary tabular-nums">
              {String(props.models.length)}
            </Text>
          </View>
        </View>
        <View class="flex-row items-center gap-1.5">
          <ToneButton
            variant="ghost"
            size="sm"
            label={
              props.fetchingModels
                ? t("settings.providers.fetchingModels")
                : t("settings.providers.fetchModels")
            }
            busy={props.fetchingModels}
            disabled={!props.baseUrl.trim()}
            testID="provider-fetch-models-btn"
            onPress={props.onFetchModels}
          />
          <If when={!isReadOnly()}>
            <ToneButton
              variant="secondary"
              size="sm"
              label={studioText("addModel")}
              testID="provider-add-model-btn"
              onPress={() => {
                animateLayout(140);
                addingModel.update((v) => !v);
              }}
            />
          </If>
        </View>
      </View>

      <If when={addingModel() && !isReadOnly()}>
        <View class="flex-row items-center gap-2">
          <ToneInput
            value={newModelDraft()}
            placeholder={studioText("addModelPlaceholder")}
            class="flex-1"
            testID="provider-add-model-input"
            onChange={(v) => newModelDraft.set(v)}
            onSubmit={commitAddModel}
          />
          <ToneButton
            variant="primary"
            size="sm"
            label={t("common.confirm")}
            disabled={!newModelDraft().trim()}
            testID="provider-add-model-confirm-btn"
            onPress={commitAddModel}
          />
        </View>
      </If>

      <If
        when={props.models.length > 0}
        else={
          <View style={G2} class="rounded-[12px] bg-background border border-border px-3.5 py-4 items-center">
            <Text class="text-sm text-ink-tertiary">
              {studioText("modelEmpty")}
            </Text>
          </View>
        }
      >
        <View
          style={G2}
          testID="provider-models-box"
          class="rounded-[12px] bg-background border border-border overflow-hidden"
        >
          <Each of={props.models} key={(m) => m}>
            {(modelId, idx) => {
              const isDef = () => props.defaultModel === modelId();
              const ov = () => props.overrides[modelId()] ?? null;
              const testRes = () => props.testResults[modelId()] ?? null;
              const isTesting = () => props.testingModelId === modelId();
              return (
                <View
                  testID={`provider-model-row-${modelId()}`}
                  class={`min-h-[44px] px-3 py-2 flex-row items-center justify-between gap-2 ${
                    idx() < props.models.length - 1 ? "border-b border-border" : ""
                  }`}
                >
                  <View class="flex-row items-center gap-2 flex-1 min-w-0">
                    <ProviderBrandIcon
                      modelId={modelId()}
                      preferModel={true}
                      name={props.providerName}
                      baseUrl={props.baseUrl}
                      kind={props.kind}
                      size={18}
                      framed={false}
                    />
                    <Text class="text-base font-mono text-foreground truncate">{modelId()}</Text>
                    <If when={isDef()}>
                      <ToneBadge label={t("settings.providers.defaultBadge")} tone="accent" />
                    </If>
                    <If when={Boolean(ov()?.context_window)}>
                      <ToneBadge
                        label={formatCompactTokenCount(ov()!.context_window!)}
                        tone="neutral"
                      />
                    </If>
                    <If when={Boolean(ov()?.vision)}>
                      <ToneBadge label={t("agent.model.capVision")} tone="neutral" />
                    </If>
                    <If when={Boolean(ov()?.thinking)}>
                      <ToneBadge label={t("agent.model.capThinking")} tone="neutral" />
                    </If>
                    <If when={Boolean(ov())}>
                      <ToneBadge label={t("settings.providers.overrideBadge")} tone="neutral" />
                    </If>
                    <If when={Boolean(testRes())}>
                      <ToneBadge
                        label={
                          testRes()!.ok
                            ? `${testRes()!.ttft_ms ?? testRes()!.latency_ms}ms`
                            : testRes()!.error_code || "ERR"
                        }
                        tone={testRes()!.ok ? "success" : "danger"}
                      />
                    </If>
                  </View>

                  <View class="flex-row items-center gap-0.5 shrink-0">
                    <ToneButton
                      variant="ghost"
                      size="icon"
                      busy={isTesting()}
                      accessibilityLabel={studioText("testModel")}
                      tooltip={studioText("testModel")}
                      testID={`provider-model-test-${modelId()}`}
                      onPress={() => props.onTestModel(modelId())}
                    >
                      <ToneIcon name="zap" size={13} class="tint-ink-secondary" />
                    </ToneButton>

                    <If when={!isReadOnly()}>
                      <Button
                        testID={`provider-model-default-${modelId()}`}
                        accessibilityLabel={studioText("setDefaultModel")}
                        tooltip={
                          <ToneTooltip
                            label={studioText("setDefaultModel")}
                            placement="top"
                          />
                        }
                        style={resolveMotionStyle(MOTION.press)}
                        onPress={() => props.onSetDefaultModel(modelId())}
                        class="w-7 h-7 rounded-sm items-center justify-center hover:bg-tint-field active:scale-[0.95]"
                      >
                        <ToneIcon
                          name={isDef() ? "star-filled" : "star"}
                          size={13}
                          class={isDef() ? "tint-attention" : "tint-ink-tertiary"}
                        />
                      </Button>

                      <ToneButton
                        variant="ghost"
                        size="icon"
                        accessibilityLabel={`${t("settings.providers.overrideEdit")} ${modelId()}`}
                        tooltip={t("settings.providers.overrideEdit")}
                        testID={`provider-model-chip-${modelId()}`}
                        onPress={() =>
                          props.onEditModelOverride(modelId(), ov(), (next) =>
                            props.onOverrideChange(modelId(), next),
                          )
                        }
                      >
                        <ToneIcon name="pencil" size={13} class="tint-ink-secondary" />
                      </ToneButton>

                      <ToneButton
                        variant="ghost"
                        size="icon"
                        disabled={props.models.length <= 1}
                        accessibilityLabel={studioText("removeModel")}
                        tooltip={studioText("removeModel")}
                        testID={`provider-model-remove-${modelId()}`}
                        onPress={() => props.onRemoveModel(modelId())}
                      >
                        <ToneIcon name="trash-2" size={13} class="tint-ink-tertiary" />
                      </ToneButton>
                    </If>
                  </View>
                </View>
              );
            }}
          </Each>
        </View>
      </If>

      <If when={Boolean(lastFailedProbe())}>
        <View class="rounded-[10px] bg-background px-3 py-2 flex-row items-center justify-between gap-2">
          <Text class="text-sm text-destructive truncate flex-1">
            {`${lastFailedProbe()!.modelId}: ${lastFailedProbe()!.probe.remediation || lastFailedProbe()!.probe.message}`}
          </Text>
          <ToneCopyButton
            text={() => buildRedactedDiagnostics(props.provider, lastFailedProbe()!.probe)}
            label={t("settings.providers.copyDiagnostics")}
            copiedLabel={t("settings.diag.copied")}
          />
        </View>
      </If>

      {/* Discover Upstream Models Dialog */}
      <ToneDialog
        open={props.discoverOpen}
        title={t("settings.providers.selectFetchedModels")}
        widthClass="w-[520px]"
        testID="provider-discover-dialog"
        onClose={props.onDiscoverClose}
        footer={
          <View class="w-full flex-row items-center justify-between gap-2">
            <View class="flex-row items-center gap-1.5">
              <ToneButton
                variant="ghost"
                size="sm"
                label={studioText("selectAll")}
                onPress={() =>
                  props.onDiscoverSelectAll(filteredDiscoverModels().map((m) => m.id))
                }
              />
              <ToneButton
                variant="ghost"
                size="sm"
                label={studioText("clearAll")}
                onPress={props.onDiscoverClearAll}
              />
            </View>
            <View class="flex-row items-center gap-2">
              <ToneButton
                variant="ghost"
                size="sm"
                label={t("common.cancel")}
                onPress={props.onDiscoverClose}
              />
              <ToneButton
                variant="primary"
                size="sm"
                label={t("settings.providers.applySelectedModels", {
                  count: String(props.discoverSelected.length),
                })}
                disabled={props.discoverSelected.length === 0}
                testID="provider-apply-fetched-btn"
                onPress={props.onDiscoverApply}
              />
            </View>
          </View>
        }
      >
        <View class="gap-2.5">
          <ToneInput
            value={discoverSearch()}
            prefix={<ToneIcon name="search" size={13} class="tint-ink-tertiary" />}
            placeholder={t("agent.model.searchPlaceholder")}
            testID="provider-fetched-search"
            onChange={(q) => discoverSearch.set(q)}
          />
          <Scroll class="max-h-[300px]" contentClass="gap-0.5">
            <Each of={filteredDiscoverModels().slice(0, 80)} key={(m) => m.id}>
              {(item) => {
                const checked = () => props.discoverSelected.includes(item().id);
                return (
                  <Button
                    testID={`fetched-model-row-${item().id}`}
                    onPress={() => props.onDiscoverToggle(item().id)}
                    class={`h-9 px-2.5 rounded-sm flex-row items-center gap-2 ${
                      checked() ? "bg-tint-strong" : "hover:bg-tint-field"
                    }`}
                  >
                    <View
                      style={G2}
                      class={`w-4 h-4 rounded-[4px] border items-center justify-center shrink-0 ${
                        checked()
                          ? "border-foreground bg-foreground"
                          : "border-outline bg-transparent"
                      }`}
                    >
                      <If when={checked()}>
                        <ToneIcon name="check" size={10} class="tint-background" />
                      </If>
                    </View>
                    <ProviderBrandIcon
                      modelId={item().id}
                      preferModel={true}
                      name={props.providerName}
                      baseUrl={props.baseUrl}
                      kind={props.kind}
                      size={16}
                      framed={false}
                    />
                    <Text class="text-base font-mono text-foreground truncate flex-1">
                      {item().id}
                    </Text>
                  </Button>
                );
              }}
            </Each>
          </Scroll>
        </View>
      </ToneDialog>
    </View>
  );
}
