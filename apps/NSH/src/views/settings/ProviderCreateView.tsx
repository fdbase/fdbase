/**
 * ProviderCreateView — ZCode / `dsh-provider-studio` focused provider creation form.
 * Pre-populates from a selected `ProviderTemplate` (or blank custom provider), supports
 * smart Base URL paste normalization, local zero-egress API key sniffing, and live
 * upstream `/models` discovery right from the first-model row.
 */
import { effect, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, type SelectItem } from "nsh/base";
import { apiClient } from "../../lib/api";
import { type MessageKey, resolvedLocale, t } from "../../lib/i18n";
import { pushToast, triggerDataRefresh } from "../../lib/store";
import type { FetchedModelInfo, ProviderKind, ProviderSummary } from "../../lib/types";
import {
  animateLayout,
  G2,
  MOTION,
  ProviderBrandIcon,
  resolveMotionStyle,
  ToneButton,
  ToneIcon,
  ToneInput,
} from "../../ui";
import { StyledSelect } from "../workspace/StyledSelect";
import {
  analyzeApiKeyInput,
  type ApiKeySniffResult,
  cleanPastedBaseUrl,
  findProviderPreset,
  parseModelListInput,
  PROVIDER_PRESETS,
  resolveEndpointPreview,
  type SmartUrlPasteResult,
} from "./providerPresets";
import {
  type ProviderTemplate,
  studioText,
  templateDefaultName,
  templateNote,
} from "./providerTemplates";

const PROTOCOL_OPTIONS: readonly ProviderKind[] = [
  "openai_compatible",
  "openai_responses",
  "anthropic",
  "gemini",
  "ollama",
];

export interface ProviderCreateViewProps {
  template: ProviderTemplate | null;
  readOnly?: boolean;
  onBack: () => void;
  onCreated: (created: ProviderSummary) => Promise<void>;
}

export function ProviderCreateView(props: ProviderCreateViewProps): JSX.Element {
  const formName = signal("");
  const formKind = signal<ProviderKind>("openai_compatible");
  const formBaseUrl = signal("");
  const formApiKey = signal("");
  const formDefaultModel = signal("");
  const extraModels = signal<string[]>([]);
  const saving = signal(false);

  const urlPasteInfo = signal<SmartUrlPasteResult | null>(null);
  const keySniffInfo = signal<ApiKeySniffResult | null>(null);

  const fetchingModels = signal(false);
  const fetchedModels = signal<FetchedModelInfo[]>([]);
  const fetchedSearch = signal("");

  const isZh = () => resolvedLocale().startsWith("zh");
  const isReadOnly = () => Boolean(props.readOnly);

  effect(() => {
    const tpl = props.template;
    urlPasteInfo.set(null);
    keySniffInfo.set(null);
    fetchedModels.set([]);
    fetchedSearch.set("");
    formApiKey.set("");

    if (tpl) {
      formName.set(templateDefaultName(tpl, isZh()));
      formKind.set(tpl.kind);
      formBaseUrl.set(tpl.baseUrl);
      formDefaultModel.set(tpl.defaultModel);
      extraModels.set([...tpl.suggestedModels]);
    } else {
      formName.set("");
      formKind.set("openai_compatible");
      formBaseUrl.set("");
      formDefaultModel.set("");
      extraModels.set([]);
    }
  });

  const kindLabel = (k: ProviderKind) => t(`settings.providers.kind.${k}` as MessageKey);
  const kindItems = (): SelectItem[] =>
    PROTOCOL_OPTIONS.map((k) => ({ value: k, title: kindLabel(k) }));

  const heading = () => {
    if (formName().trim()) return formName().trim();
    if (props.template) return templateDefaultName(props.template, isZh());
    return studioText("customProvider");
  };

  const note = () => (props.template ? templateNote(props.template, isZh()) : undefined);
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
      if (!formDefaultModel().trim()) formDefaultModel.set(preset.defaultModel);
      pushToast({
        title: t("settings.providers.smartPasteApplied", {
          preset: info?.detectedPresetName ?? preset.fallbackLabel,
        }),
        severity: "success",
      });
    }
    keySniffInfo.set(null);
  };

  const handleReadEndpointModels = async () => {
    const baseUrl = formBaseUrl().trim();
    if (!baseUrl) return;
    fetchingModels.set(true);
    try {
      const res = await apiClient.fetchDraftProviderModels({
        kind: formKind(),
        base_url: baseUrl,
        ...(formApiKey().trim() ? { api_key: formApiKey().trim() } : {}),
      });
      if (!res.ok) {
        pushToast({
          title: t("settings.providers.fetchFailed", {
            msg: res.message ?? res.error_code ?? "Error",
          }),
          severity: "danger",
        });
        return;
      }
      if (!res.models?.length) {
        pushToast({ title: t("settings.providers.fetchEmpty"), severity: "warning" });
        return;
      }
      animateLayout(160);
      fetchedModels.set(res.models);
      fetchedSearch.set("");
      if (!formDefaultModel().trim() && res.models[0]) {
        formDefaultModel.set(res.models[0].id);
      }
      pushToast({
        title: t("settings.providers.fetchSuccess", {
          count: String(res.models.length),
          ms: String(res.latency_ms),
        }),
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: t("settings.providers.fetchFailed", {
          msg: err instanceof Error ? err.message : String(err),
        }),
        severity: "danger",
      });
    } finally {
      fetchingModels.set(false);
    }
  };

  const filteredFetched = () => {
    const q = fetchedSearch().trim().toLowerCase();
    const list = fetchedModels();
    if (!q) return list;
    return list.filter(
      (m) =>
        m.id.toLowerCase().includes(q) ||
        (m.display_name ?? "").toLowerCase().includes(q),
    );
  };

  const handleCreate = async () => {
    if (isReadOnly() || saving()) return;
    const name = formName().trim();
    const baseUrl = formBaseUrl().trim();
    const defaultModel = formDefaultModel().trim();
    if (!name || !baseUrl || !defaultModel) return;

    const models = parseModelListInput(extraModels().join(","), defaultModel);
    const apiKeyClean = formApiKey().trim();

    saving.set(true);
    try {
      const created = await apiClient.createProvider({
        name,
        kind: formKind(),
        base_url: baseUrl,
        default_model: defaultModel,
        models,
        ...(apiKeyClean ? { api_key: apiKeyClean } : {}),
        enabled: true,
      });
      pushToast({ title: t("settings.providers.savedToast", { name }), severity: "success" });
      await props.onCreated(created);
      triggerDataRefresh();
    } catch (err) {
      pushToast({
        title: t("common.saveFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      saving.set(false);
    }
  };

  return (
    <View testID="provider-create-view" class="gap-4">
      <View class="gap-2">
        <Button
          testID="provider-create-back-btn"
          accessibilityLabel={studioText("backToTemplates")}
          style={resolveMotionStyle(MOTION.hover)}
          onPress={props.onBack}
          class="self-start min-h-8 px-2 -ml-2 rounded-sm flex-row items-center gap-1.5 hover:bg-tint-field"
        >
          <ToneIcon name="arrow-left" size={14} class="tint-ink-secondary" />
          <Text class="text-base font-medium text-ink-secondary">
            {studioText("backToTemplates")}
          </Text>
        </Button>

        <View class="flex-row items-center gap-2.5">
          <ProviderBrandIcon
            iconKey={props.template?.icon}
            name={heading()}
            baseUrl={formBaseUrl()}
            kind={formKind()}
            modelId={formDefaultModel()}
            size={30}
          />
          <Text class="text-xl font-semibold text-foreground truncate">{heading()}</Text>
        </View>
      </View>

      <View style={G2} class="rounded-[16px] bg-surface overflow-hidden">
        <View class="p-4 gap-4">
          <View class="flex-row gap-3 items-end">
            <ToneInput
              label={t("settings.providers.nameLabel")}
              value={formName()}
              placeholder={t("settings.providers.namePlaceholder")}
              readonly={isReadOnly()}
              class="flex-1"
              testID="provider-form-name"
              onChange={(v) => formName.set(v)}
            />
            <View class="w-[220px] gap-1">
              <Text class="text-sm font-medium text-ink-secondary">
                {t("settings.providers.kindLabel")}
              </Text>
              <StyledSelect
                items={kindItems()}
                value={formKind()}
                accessibilityLabel={t("settings.providers.kindLabel")}
                testID="provider-form-kind"
                onChange={(val) => {
                  if (!isReadOnly() && val) formKind.set(val as ProviderKind);
                }}
              />
            </View>
          </View>

          <View class="gap-1">
            <ToneInput
              label={t("settings.providers.baseUrlLabel")}
              value={formBaseUrl()}
              placeholder={t("settings.providers.baseUrlPlaceholder")}
              readonly={isReadOnly()}
              testID="provider-form-baseurl"
              onChange={(v) => {
                formBaseUrl.set(v);
                if (urlPasteInfo()) urlPasteInfo.set(null);
              }}
              onPaste={(ev) => {
                if (ev.text) handleBaseUrlPaste(ev.text);
              }}
            />
            <If when={Boolean(note())}>
              <Text class="text-sm text-ink-tertiary">{note() ?? ""}</Text>
            </If>
            <If when={Boolean(endpointPreview())}>
              <Text
                testID="provider-form-url-preview"
                class="text-sm font-mono text-ink-tertiary truncate"
              >
                {`${t("settings.providers.resolvedUrlLabel")}: ${endpointPreview()}`}
              </Text>
            </If>
            <If when={Boolean(urlPasteInfo()?.changed)}>
              <View class="flex-row items-center gap-2 flex-wrap pt-0.5">
                <Text class="text-sm text-ink-secondary">
                  {urlPasteInfo()?.strippedSuffix ?? ""}
                </Text>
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
                <If
                  when={Boolean(
                    urlPasteInfo()?.suggestedKind && urlPasteInfo()!.suggestedKind !== formKind(),
                  )}
                >
                  <ToneButton
                    variant="secondary"
                    size="sm"
                    label={kindLabel(urlPasteInfo()!.suggestedKind!)}
                    testID="provider-url-switch-kind-btn"
                    onPress={() => {
                      if (urlPasteInfo()?.suggestedKind) {
                        formKind.set(urlPasteInfo()!.suggestedKind!);
                      }
                    }}
                  />
                </If>
              </View>
            </If>
          </View>

          <View class="gap-1">
            <ToneInput
              label={t("settings.providers.apiKeyLabel")}
              value={formApiKey()}
              masked={true}
              revealToggle={true}
              placeholder={
                props.template?.apiKeyOptional
                  ? t("settings.providers.apiKeyUnchangedHint")
                  : t("settings.providers.apiKeyPlaceholder")
              }
              readonly={isReadOnly()}
              testID="provider-form-apikey"
              onChange={handleApiKeyInput}
              onPaste={(ev) => {
                if (ev.text) handleApiKeyInput(ev.text);
              }}
            />
            <If when={Boolean(keySniffInfo()?.detectedPresetName && keySniffInfo()?.kindMismatch)}>
              <View class="flex-row items-center justify-between gap-2 rounded-sm bg-tint-field px-2.5 py-1.5">
                <Text class="text-sm text-foreground flex-1">
                  {t("settings.providers.smartPasteDetected", {
                    preset: keySniffInfo()?.detectedPresetName ?? "",
                  })}
                </Text>
                <ToneButton
                  variant="secondary"
                  size="sm"
                  label={t("common.confirm")}
                  testID="provider-key-sniff-apply-btn"
                  onPress={applySniffedPreset}
                />
              </View>
            </If>
          </View>

          <View class="gap-2">
            <View class="flex-row gap-2 items-end">
              <ToneInput
                label={studioText("firstModel")}
                value={formDefaultModel()}
                placeholder={t("settings.providers.defaultModelPlaceholder")}
                readonly={isReadOnly()}
                class="flex-1"
                testID="provider-form-default-model"
                onChange={(v) => formDefaultModel.set(v)}
              />
              <ToneButton
                variant="ghost"
                size="sm"
                label={
                  fetchingModels()
                    ? t("settings.providers.fetchingModels")
                    : studioText("readModels")
                }
                busy={fetchingModels()}
                disabled={!formBaseUrl().trim()}
                testID="provider-fetch-models-btn"
                onPress={() => void handleReadEndpointModels()}
              />
            </View>

            <If when={fetchedModels().length > 0}>
              <View
                style={G2}
                class="rounded-[12px] bg-background border border-border p-3 gap-2"
              >
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-base font-medium text-foreground tabular-nums">
                    {t("settings.providers.selectFetchedModels")}
                  </Text>
                  <ToneButton
                    variant="ghost"
                    size="sm"
                    label={t("common.close")}
                    onPress={() => fetchedModels.set([])}
                  />
                </View>
                <ToneInput
                  value={fetchedSearch()}
                  prefix={<ToneIcon name="search" size={13} class="tint-ink-tertiary" />}
                  placeholder={t("agent.model.searchPlaceholder")}
                  testID="provider-create-fetched-search"
                  onChange={(q) => fetchedSearch.set(q)}
                />
                <Scroll class="max-h-[168px]" contentClass="gap-1">
                  <Each of={filteredFetched().slice(0, 40)} key={(m) => m.id}>
                    {(item) => {
                      const active = () => formDefaultModel().trim() === item().id;
                      return (
                        <Button
                          testID={`create-fetched-model-${item().id}`}
                          onPress={() => {
                            formDefaultModel.set(item().id);
                            extraModels.update((prev) =>
                              prev.includes(item().id) ? prev : [...prev, item().id],
                            );
                          }}
                          class={`h-8 px-2.5 rounded-sm flex-row items-center justify-between gap-2 ${
                            active() ? "bg-tint-strong" : "hover:bg-tint-field"
                          }`}
                        >
                          <View class="flex-row items-center gap-2 flex-1 min-w-0">
                            <ProviderBrandIcon
                              modelId={item().id}
                              preferModel={true}
                              iconKey={props.template?.icon}
                              size={16}
                              framed={false}
                            />
                            <Text class="text-base font-mono text-foreground truncate">
                              {item().id}
                            </Text>
                          </View>
                          <If when={active()}>
                            <ToneIcon name="check" size={13} class="tint-foreground shrink-0" />
                          </If>
                        </Button>
                      );
                    }}
                  </Each>
                </Scroll>
              </View>
            </If>
          </View>
        </View>

        <View class="px-4 py-3 border-t border-border flex-row items-center justify-end gap-2">
          <ToneButton
            variant="ghost"
            size="sm"
            label={t("common.cancel")}
            onPress={props.onBack}
          />
          <If when={!isReadOnly()}>
            <ToneButton
              variant="primary"
              size="sm"
              label={studioText("createSubmit")}
              busy={saving()}
              disabled={
                !formName().trim() || !formBaseUrl().trim() || !formDefaultModel().trim()
              }
              testID="provider-form-save-btn"
              onPress={() => void handleCreate()}
            />
          </If>
        </View>
      </View>
    </View>
  );
}
