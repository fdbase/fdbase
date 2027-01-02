/**
 * ProviderDetailView — ZCode / `dsh-provider-studio` single-provider editor studio.
 * Consolidates identity (brand logo + inline rename), Base URL with smart-paste preview,
 * protocol selector, Vault-safe API Key field with status dot, structured `ProviderModelsBox`,
 * and collapsible advanced request options.
 */
import { Clipboard, effect, type JSX, signal, Text, View } from "nsh";
import { Button, type SelectItem } from "nsh/base";
import { apiClient } from "../../lib/api";
import { type MessageKey, t } from "../../lib/i18n";
import { pushToast, triggerDataRefresh } from "../../lib/store";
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
  ToneIcon,
  ToneInput,
  ToneSwitch,
} from "../../ui";
import { StyledSelect } from "../workspace/StyledSelect";
import { ProviderModelsBox } from "./ProviderModelsBox";
import { ProviderAdvancedFields } from "./ProviderUsageSubpane";
import {
  analyzeApiKeyInput,
  type ApiKeySniffResult,
  cleanPastedBaseUrl,
  exportZeroSecretTemplate,
  findProviderPreset,
  PROVIDER_PRESETS,
  resolveEndpointPreview,
  type SmartUrlPasteResult,
  validateExtraBodyJson,
  validateExtraHeadersJson,
} from "./providerPresets";
import { studioText } from "./providerTemplates";

const PROTOCOL_OPTIONS: readonly ProviderKind[] = [
  "openai_compatible",
  "openai_responses",
  "anthropic",
  "gemini",
  "ollama",
];

export interface ProviderDetailViewProps {
  provider: ProviderSummary;
  readOnly?: boolean;
  onBack: () => void;
  onSaved: () => Promise<void>;
  onToggleEnabled: (provider: ProviderSummary, enabled: boolean) => Promise<void>;
  onRequestClone: (provider: ProviderSummary) => void;
  onRequestDelete: (provider: ProviderSummary) => void;
  onEditModelOverride: (
    modelId: string,
    current: ModelOverrideConfig | null,
    onApply: (next: ModelOverrideConfig | null) => void,
  ) => void;
}

export function ProviderDetailView(props: ProviderDetailViewProps): JSX.Element {
  const formName = signal("");
  const formKind = signal<ProviderKind>("openai_compatible");
  const formBaseUrl = signal("");
  const formApiKey = signal("");
  const formDefaultModel = signal("");
  const formModels = signal<string[]>([]);
  const formIsDefault = signal(false);
  const formSortOrder = signal("0");
  const formExtraHeaders = signal("");
  const formExtraBody = signal("");
  const formOverrides = signal<Record<string, ModelOverrideConfig>>({});
  const formAdvancedOpen = signal(false);
  const formHeadersError = signal<string | null>(null);
  const formBodyError = signal<string | null>(null);
  const renaming = signal(false);
  const saving = signal(false);
  const testingModelId = signal<string | null>(null);
  const modelTestResults = signal<Record<string, ProviderTestResponse>>({});
  const urlPasteInfo = signal<SmartUrlPasteResult | null>(null);
  const keySniffInfo = signal<ApiKeySniffResult | null>(null);
  const fetchingModels = signal(false);
  const discoverOpen = signal(false);
  const fetchedModels = signal<FetchedModelInfo[]>([]);
  const discoverSelected = signal<string[]>([]);
  const baselineJson = signal("");

  const snapshot = (
    name: string,
    kind: ProviderKind,
    baseUrl: string,
    defaultModel: string,
    models: string[],
    isDefault: boolean,
    sortOrder: string,
    extraHeaders: string,
    extraBody: string,
    overrides: Record<string, ModelOverrideConfig>,
  ) =>
    JSON.stringify({
      name: name.trim(),
      kind,
      baseUrl: baseUrl.trim(),
      defaultModel: defaultModel.trim(),
      models,
      isDefault,
      sortOrder: sortOrder.trim(),
      extraHeaders: extraHeaders.trim(),
      extraBody: extraBody.trim(),
      overrides,
    });

  const hydrateFromProvider = (prov: ProviderSummary) => {
    const deduped = Array.from(
      new Set([prov.default_model, ...(prov.models ?? [])].map((m) => m.trim()).filter(Boolean)),
    );
    const headersText =
      prov.extra_headers && Object.keys(prov.extra_headers).length > 0
        ? JSON.stringify(prov.extra_headers, null, 2)
        : "";
    const bodyText =
      prov.extra_body && Object.keys(prov.extra_body).length > 0
        ? JSON.stringify(prov.extra_body, null, 2)
        : "";
    const overridesCopy = { ...(prov.model_overrides ?? {}) };
    formName.set(prov.name);
    formKind.set(prov.kind);
    formBaseUrl.set(prov.base_url);
    formApiKey.set("");
    formDefaultModel.set(prov.default_model);
    formModels.set(deduped);
    formIsDefault.set(Boolean(prov.is_default));
    formSortOrder.set(String(prov.sort_order ?? 0));
    formExtraHeaders.set(headersText);
    formExtraBody.set(bodyText);
    formOverrides.set(overridesCopy);
    formHeadersError.set(null);
    formBodyError.set(null);
    urlPasteInfo.set(null);
    keySniffInfo.set(null);
    renaming.set(false);
    baselineJson.set(
      snapshot(
        prov.name,
        prov.kind,
        prov.base_url,
        prov.default_model,
        deduped,
        Boolean(prov.is_default),
        String(prov.sort_order ?? 0),
        headersText,
        bodyText,
        overridesCopy,
      ),
    );
  };

  effect(() => {
    hydrateFromProvider(props.provider);
  });

  const isReadOnly = () => Boolean(props.readOnly);
  const isDirty = () =>
    Boolean(formApiKey().trim()) ||
    snapshot(
      formName(),
      formKind(),
      formBaseUrl(),
      formDefaultModel(),
      formModels(),
      formIsDefault(),
      formSortOrder(),
      formExtraHeaders(),
      formExtraBody(),
      formOverrides(),
    ) !== baselineJson();

  const kindLabel = (k: ProviderKind) => t(`settings.providers.kind.${k}` as MessageKey);
  const kindItems = (): SelectItem[] =>
    PROTOCOL_OPTIONS.map((k) => ({ value: k, title: kindLabel(k) }));
  const endpointPreview = () =>
    resolveEndpointPreview(formKind(), formBaseUrl(), formDefaultModel());

  const handleBaseUrlPaste = (pastedText: string) => {
    const res = cleanPastedBaseUrl(pastedText);
    if (res.changed) {
      formBaseUrl.set(res.cleaned);
      urlPasteInfo.set(res);
    } else {
      urlPasteInfo.set(null);
    }
  };

  const handleApiKeyInput = (raw: string) => {
    const analysis = analyzeApiKeyInput(raw, formKind());
    formApiKey.set(analysis.sanitized);
    keySniffInfo.set(analysis.detectedPresetId ? analysis : null);
  };

  const applySniffedPreset = () => {
    const info = keySniffInfo();
    const preset = info?.detectedPresetId ? findProviderPreset(info.detectedPresetId) : undefined;
    if (preset) {
      formKind.set(preset.kind);
      if (!formBaseUrl().trim() || PROVIDER_PRESETS.some((p) => p.baseUrl === formBaseUrl().trim())) {
        formBaseUrl.set(preset.baseUrl);
      }
      pushToast({
        title: t("settings.providers.smartPasteApplied", {
          preset: info?.detectedPresetName ?? preset.fallbackLabel,
        }),
        severity: "success",
      });
    }
    keySniffInfo.set(null);
  };

  const handleTestModel = async (modelId: string) => {
    if (testingModelId()) return;
    testingModelId.set(modelId);
    try {
      const res = await apiClient.testProvider(props.provider.id, { mode: "inference", model: modelId });
      modelTestResults.update((prev) => ({ ...prev, [modelId]: res }));
      pushToast(
        res.ok
          ? { title: t("settings.providers.testPassed", { ttft: String(res.ttft_ms ?? res.latency_ms), latency: String(res.latency_ms) }), severity: "success" }
          : { title: t("settings.providers.testFailed", { msg: res.message || res.error_code || "Error" }), severity: "warning" },
      );
    } catch (err) {
      modelTestResults.update((prev) => ({
        ...prev,
        [modelId]: { ok: false, latency_ms: 0, message: err instanceof Error ? err.message : String(err), probe_mode: "inference", tested_model: modelId },
      }));
    } finally {
      testingModelId.set(null);
    }
  };

  const handleFetchModels = async () => {
    const baseUrl = formBaseUrl().trim();
    if (!baseUrl) return;
    const headersCheck = validateExtraHeadersJson(formExtraHeaders());
    if (!headersCheck.ok) {
      formHeadersError.set(
        headersCheck.errorCode === "sensitive_header"
          ? t("settings.providers.sensitiveHeaderBlocked")
          : t("settings.providers.invalidJson"),
      );
      formAdvancedOpen.set(true);
      return;
    }
    fetchingModels.set(true);
    try {
      const res = !formApiKey().trim()
        ? await apiClient.fetchProviderModels(props.provider.id)
        : await apiClient.fetchDraftProviderModels({
            kind: formKind(),
            base_url: baseUrl,
            api_key: formApiKey().trim(),
            ...(headersCheck.value && Object.keys(headersCheck.value).length > 0 ? { extra_headers: headersCheck.value } : {}),
          });
      if (!res.ok) {
        pushToast({ title: t("settings.providers.fetchFailed", { msg: res.message ?? res.error_code ?? "Error" }), severity: "danger" });
        return;
      }
      if (!res.models?.length) {
        pushToast({ title: t("settings.providers.fetchEmpty"), severity: "warning" });
        return;
      }
      fetchedModels.set(res.models);
      const existing = new Set(formModels());
      discoverSelected.set(res.models.filter((m) => existing.has(m.id)).map((m) => m.id));
      discoverOpen.set(true);
    } catch (err) {
      pushToast({ title: t("settings.providers.fetchFailed", { msg: err instanceof Error ? err.message : String(err) }), severity: "danger" });
    } finally {
      fetchingModels.set(false);
    }
  };

  const handleCopyConfig = async () => {
    try {
      await Clipboard.writeText(exportZeroSecretTemplate([props.provider]));
    } catch {
      // headless fallback
    }
    pushToast({ title: t("settings.import.templateExported"), severity: "success" });
  };

  const handleSave = async () => {
    if (isReadOnly() || saving()) return;
    const name = formName().trim();
    const baseUrl = formBaseUrl().trim();
    const models = formModels().map((m) => m.trim()).filter(Boolean);
    const defaultModel = formDefaultModel().trim() || models[0] || "";
    if (!name || !baseUrl || !defaultModel) return;

    const headersCheck = validateExtraHeadersJson(formExtraHeaders());
    if (!headersCheck.ok) {
      formHeadersError.set(
        headersCheck.errorCode === "sensitive_header"
          ? t("settings.providers.sensitiveHeaderBlocked")
          : t("settings.providers.invalidJson"),
      );
      formAdvancedOpen.set(true);
      return;
    }
    const bodyCheck = validateExtraBodyJson(formExtraBody());
    if (!bodyCheck.ok) {
      formBodyError.set(t("settings.providers.invalidJson"));
      formAdvancedOpen.set(true);
      return;
    }
    formHeadersError.set(null);
    formBodyError.set(null);

    const sortOrder = Number.isFinite(Number(formSortOrder())) ? Math.round(Number(formSortOrder())) : 0;
    const apiKeyClean = formApiKey().trim();

    saving.set(true);
    try {
      await apiClient.updateProvider(props.provider.id, {
        name,
        kind: formKind(),
        base_url: baseUrl,
        default_model: defaultModel,
        models: Array.from(new Set([defaultModel, ...models])),
        ...(apiKeyClean ? { api_key: apiKeyClean } : {}),
        is_default: formIsDefault(),
        extra_headers: headersCheck.value,
        extra_body: bodyCheck.value,
        model_overrides: formOverrides(),
        sort_order: sortOrder,
      });
      pushToast({ title: t("settings.providers.savedToast", { name }), severity: "success" });
      await props.onSaved();
      triggerDataRefresh();
    } catch (err) {
      pushToast({ title: t("common.saveFailed"), description: err instanceof Error ? err.message : String(err), severity: "danger" });
    } finally {
      saving.set(false);
    }
  };

  return (
    <View testID="provider-detail-view" class="gap-4">
      <Button
        testID="provider-detail-back-btn"
        accessibilityLabel={studioText("backToList")}
        style={resolveMotionStyle(MOTION.hover)}
        onPress={props.onBack}
        class="self-start min-h-8 px-2 -ml-2 rounded-sm flex-row items-center gap-1.5 hover:bg-tint-field"
      >
        <ToneIcon name="arrow-left" size={14} class="tint-ink-secondary" />
        <Text class="text-base font-medium text-ink-secondary">{studioText("backToList")}</Text>
      </Button>

      <View style={G2} class="rounded-[16px] bg-surface overflow-hidden">
        {/* Header */}
        <View class="px-4 py-3.5 border-b border-border flex-row items-center justify-between gap-3">
          <View class="flex-row items-center gap-3 flex-1 min-w-0">
            <ProviderBrandIcon name={formName()} baseUrl={formBaseUrl()} kind={formKind()} modelId={formDefaultModel()} size={36} />
            <View class="flex-1 min-w-0 gap-0.5">
              <If
                when={renaming() && !isReadOnly()}
                else={
                  <View class="flex-row items-center gap-1.5 min-w-0">
                    <Button
                      testID="provider-detail-rename-btn"
                      accessibilityLabel={t("settings.providers.nameLabel")}
                      onPress={() => { if (!isReadOnly()) renaming.set(true); }}
                      class="flex-row items-center gap-1.5 rounded-sm px-1 -ml-1 py-0.5 hover:bg-tint-field max-w-full"
                    >
                      <Text class="text-base font-semibold text-foreground truncate">{formName() || props.provider.name}</Text>
                      <If when={!isReadOnly()}>
                        <ToneIcon name="pencil" size={12} class="tint-ink-tertiary shrink-0" />
                      </If>
                    </Button>
                    <If when={formIsDefault()}>
                      <ToneBadge label={t("settings.providers.defaultBadge")} tone="accent" />
                    </If>
                  </View>
                }
              >
                <ToneInput value={formName()} testID="provider-form-name" onChange={(v) => formName.set(v)} onSubmit={() => renaming.set(false)} />
              </If>
              <Text class="text-sm text-ink-tertiary truncate tabular-nums">
                {`${kindLabel(formKind())} · ${studioText("modelCount", { count: formModels().length })}`}
              </Text>
            </View>
          </View>

          <View class="flex-row items-center gap-1 shrink-0">
            <ToneButton variant="ghost" size="icon" accessibilityLabel={t("settings.import.exportTemplate")} tooltip={t("settings.import.exportTemplate")} testID="provider-detail-export-btn" onPress={() => void handleCopyConfig()}>
              <ToneIcon name="copy" size={14} class="tint-ink-secondary" />
            </ToneButton>
            <If when={!isReadOnly()}>
              <ToneButton variant="ghost" size="sm" label={t("settings.providers.clone")} testID={`provider-clone-${props.provider.id}`} onPress={() => props.onRequestClone(props.provider)} />
              <ToneSwitch size="sm" checked={props.provider.enabled} accessibilityLabel={props.provider.name} testID={`provider-detail-switch-${props.provider.id}`} onChange={(checked) => void props.onToggleEnabled(props.provider, checked)} />
              <ToneButton variant="ghost" size="icon" accessibilityLabel={t("settings.providers.delete")} tooltip={t("settings.providers.delete")} testID={`provider-detail-delete-${props.provider.id}`} onPress={() => props.onRequestDelete(props.provider)}>
                <ToneIcon name="trash-2" size={14} class="tint-ink-tertiary" />
              </ToneButton>
            </If>
          </View>
        </View>

        {/* Body */}
        <View class="p-4 gap-4">
          <View class="gap-1">
            <ToneInput
              label={t("settings.providers.baseUrlLabel")}
              value={formBaseUrl()}
              placeholder={t("settings.providers.baseUrlPlaceholder")}
              readonly={isReadOnly()}
              testID="provider-form-baseurl"
              onChange={(v) => { formBaseUrl.set(v); if (urlPasteInfo()) urlPasteInfo.set(null); }}
              onPaste={(ev) => { if (ev.text) handleBaseUrlPaste(ev.text); }}
            />
            <If when={Boolean(endpointPreview())}>
              <Text testID="provider-form-url-preview" class="text-sm font-mono text-ink-tertiary truncate">
                {`${t("settings.providers.resolvedUrlLabel")}: ${endpointPreview()}`}
              </Text>
            </If>
            <If when={Boolean(urlPasteInfo()?.changed)}>
              <View class="flex-row items-center gap-2 flex-wrap pt-0.5">
                <Text class="text-sm text-ink-secondary">{urlPasteInfo()?.strippedSuffix ?? ""}</Text>
                <ToneButton
                  variant="ghost"
                  size="sm"
                  label={t("common.undo")}
                  testID="provider-url-restore-btn"
                  onPress={() => {
                    const orig = urlPasteInfo()?.original;
                    if (orig) formBaseUrl.set(`${orig.split("?")[0]}#`);
                    urlPasteInfo.set(null);
                  }}
                />
              </View>
            </If>
          </View>

          <View class="gap-1">
            <Text class="text-sm font-medium text-ink-secondary">{t("settings.providers.kindLabel")}</Text>
            <StyledSelect
              items={kindItems()}
              value={formKind()}
              accessibilityLabel={t("settings.providers.kindLabel")}
              testID="provider-form-kind"
              onChange={(val) => { if (!isReadOnly() && val) formKind.set(val as ProviderKind); }}
            />
          </View>

          <View class="gap-1">
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-sm font-medium text-ink-secondary">{t("settings.providers.apiKeyLabel")}</Text>
              <View class="flex-row items-center gap-1.5">
                <View class={`w-1.5 h-1.5 rounded-full ${props.provider.has_api_key ? "bg-added" : "bg-ink-tertiary"}`} />
                <Text class={`text-sm ${props.provider.has_api_key ? "text-added" : "text-ink-tertiary"}`}>
                  {props.provider.has_api_key ? studioText("keyConfigured") : studioText("keyMissing")}
                </Text>
              </View>
            </View>
            <ToneInput
              value={formApiKey()}
              masked={true}
              revealToggle={true}
              placeholder={props.provider.has_api_key ? t("settings.providers.apiKeyUnchangedHint") : t("settings.providers.apiKeyPlaceholder")}
              readonly={isReadOnly()}
              testID="provider-form-apikey"
              onChange={handleApiKeyInput}
              onPaste={(ev) => { if (ev.text) handleApiKeyInput(ev.text); }}
            />
            <If when={Boolean(keySniffInfo()?.detectedPresetName && keySniffInfo()?.kindMismatch)}>
              <View class="flex-row items-center justify-between gap-2 rounded-sm bg-tint-field px-2.5 py-1.5">
                <Text class="text-sm text-foreground flex-1">
                  {t("settings.providers.smartPasteDetected", { preset: keySniffInfo()?.detectedPresetName ?? "" })}
                </Text>
                <ToneButton variant="secondary" size="sm" label={t("common.confirm")} testID="provider-key-sniff-apply-btn" onPress={applySniffedPreset} />
              </View>
            </If>
          </View>

          <ProviderModelsBox
            provider={props.provider}
            providerName={formName()}
            baseUrl={formBaseUrl()}
            kind={formKind()}
            models={formModels()}
            defaultModel={formDefaultModel()}
            overrides={formOverrides()}
            readOnly={isReadOnly()}
            fetchingModels={fetchingModels()}
            testingModelId={testingModelId()}
            testResults={modelTestResults()}
            discoverOpen={discoverOpen()}
            fetchedModels={fetchedModels()}
            discoverSelected={discoverSelected()}
            onFetchModels={() => void handleFetchModels()}
            onAddModel={(id) => {
              formModels.update((list) => [...list, id]);
              if (!formDefaultModel().trim()) formDefaultModel.set(id);
            }}
            onRemoveModel={(id) => {
              const next = formModels().filter((m) => m !== id);
              formModels.set(next);
              if (formDefaultModel() === id) formDefaultModel.set(next[0] ?? "");
              formOverrides.update((prev) => {
                if (!prev[id]) return prev;
                const copy = { ...prev };
                delete copy[id];
                return copy;
              });
            }}
            onSetDefaultModel={(id) => formDefaultModel.set(id)}
            onTestModel={(id) => void handleTestModel(id)}
            onEditModelOverride={props.onEditModelOverride}
            onOverrideChange={(modelId, next) =>
              formOverrides.update((prev) => {
                const copy = { ...prev };
                if (next) copy[modelId] = next;
                else delete copy[modelId];
                return copy;
              })
            }
            onDiscoverClose={() => discoverOpen.set(false)}
            onDiscoverToggle={(id) => discoverSelected.update((list) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]))}
            onDiscoverSelectAll={(ids) => discoverSelected.set(ids)}
            onDiscoverClearAll={() => discoverSelected.set([])}
            onDiscoverApply={() => {
              const picked = discoverSelected();
              if (picked.length === 0) return;
              formModels.set(Array.from(new Set([...formModels(), ...picked])));
              if (!formDefaultModel().trim() && picked[0]) formDefaultModel.set(picked[0]);
              discoverOpen.set(false);
              pushToast({ title: t("settings.providers.applySelectedModels", { count: String(picked.length) }), severity: "success" });
            }}
          />

          <View class="border-t border-border pt-2 gap-2.5">
            <Button
              testID="provider-advanced-toggle"
              accessibilityLabel={t("settings.providers.advancedSection")}
              onPress={() => { animateLayout(160); formAdvancedOpen.update((v) => !v); }}
              class="min-h-8 px-1.5 rounded-sm flex-row items-center gap-1.5 hover:bg-tint-field"
            >
              <ToneIcon name={formAdvancedOpen() ? "chevron-down" : "chevron-right"} size={13} class="tint-ink-tertiary" />
              <Text class="text-base font-medium text-ink-secondary">{t("settings.providers.advancedSection")}</Text>
            </Button>
            <If when={formAdvancedOpen()}>
              <ProviderAdvancedFields
                isDefault={formIsDefault()}
                sortOrder={formSortOrder()}
                extraHeaders={formExtraHeaders()}
                extraBody={formExtraBody()}
                headersError={formHeadersError()}
                bodyError={formBodyError()}
                readOnly={isReadOnly()}
                onIsDefaultChange={(c) => formIsDefault.set(c)}
                onSortOrderChange={(v) => formSortOrder.set(v)}
                onExtraHeadersChange={(v) => { formExtraHeaders.set(v); if (formHeadersError()) formHeadersError.set(null); }}
                onExtraBodyChange={(v) => { formExtraBody.set(v); if (formBodyError()) formBodyError.set(null); }}
              />
            </If>
          </View>
        </View>

        {/* Footer */}
        <View class="px-4 py-3 border-t border-border flex-row items-center justify-between gap-2">
          <Text class="text-sm text-attention">{isDirty() ? studioText("unsaved") : ""}</Text>
          <View class="flex-row items-center gap-2">
            <ToneButton variant="ghost" size="sm" label={t("common.refresh")} disabled={saving()} onPress={() => hydrateFromProvider(props.provider)} />
            <If when={!isReadOnly()}>
              <ToneButton
                variant="primary"
                size="sm"
                label={t("common.save")}
                busy={saving()}
                disabled={!isDirty() || !formName().trim() || !formBaseUrl().trim() || formModels().length === 0}
                testID="provider-form-save-btn"
                onPress={() => void handleSave()}
              />
            </If>
          </View>
        </View>
      </View>
    </View>
  );
}
