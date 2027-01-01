/**
 * FallbackChainSubpane — Edge fallback chain priority ordering, enable toggle,
 * node add/remove, and one-click cooldown health reset (`fallbackClearHealth`) (ZC-22).
 */
import { effect, type JSX, signal, Text, View } from "nsh";
import { Button, type SelectItem } from "nsh/base";
import { apiClient } from "../../lib/api";
import { type MessageKey, t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { pushToast, triggerDataRefresh } from "../../lib/store";
import type {
  FallbackProfile,
  FetchedModelInfo,
  ModelOverrideConfig,
  ProviderKind,
  ProviderSummary,
} from "../../lib/types";
import {
  animateLayout,
  G2,
  MOTION,
  resolveMotionStyle,
  ToneBadge,
  ToneButton,
  ToneIcon,
  ToneInput,
  ToneSwitch,
} from "../../ui";
import { StyledSelect } from "../workspace/StyledSelect";
import { FetchedModelsPicker, ProviderAdvancedFields } from "./ProviderUsageSubpane";
import {
  analyzeApiKeyInput,
  type ApiKeySniffResult,
  cleanPastedBaseUrl,
  findProviderPreset,
  parseModelListInput,
  PROVIDER_PRESETS,
  type ProviderPreset,
  resolveEndpointPreview,
  type SmartUrlPasteResult,
  validateExtraBodyJson,
  validateExtraHeadersJson,
} from "./providerPresets";

export interface FallbackChainSubpaneProps {
  readOnly?: boolean;
}

function normalizePriorities(list: FallbackProfile[]): FallbackProfile[] {
  return list.map((item, idx) => ({ ...item, priority: idx + 1 }));
}

export function FallbackChainSubpane(props?: FallbackChainSubpaneProps): JSX.Element {
  const profiles = signal<FallbackProfile[]>([]);
  const loading = signal(false);
  const saving = signal(false);
  const clearingId = signal<string | null>(null);
  const addOpen = signal(false);

  // Per-field signals per NSH #7538
  const newName = signal("");
  const newProvider = signal("");
  const newModel = signal("");

  const isReadOnly = () => Boolean(props?.readOnly);

  const loadProfiles = async () => {
    loading.set(true);
    try {
      const list = await nativeBridge.fallbackStatus();
      profiles.set([...(Array.isArray(list) ? list : [])].sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999)));
    } catch {
      profiles.set([]);
    } finally {
      loading.set(false);
    }
  };
  void loadProfiles();

  const persistProfiles = async (next: FallbackProfile[]) => {
    const normalized = normalizePriorities(next);
    saving.set(true);
    try {
      const res = await nativeBridge.fallbackSetProfiles(normalized);
      profiles.set(
        Array.isArray(res?.profiles) ? [...res.profiles].sort((a, b) => a.priority - b.priority) : normalized,
      );
    } catch (err) {
      pushToast({ title: t("common.saveFailed"), description: err instanceof Error ? err.message : String(err), severity: "danger" });
    } finally {
      saving.set(false);
    }
  };

  const handleMove = async (index: number, delta: -1 | 1) => {
    if (isReadOnly()) return;
    const list = [...profiles()];
    const target = index + delta;
    if (target < 0 || target >= list.length) return;
    const [moved] = list.splice(index, 1);
    list.splice(target, 0, moved);
    animateLayout(160);
    await persistProfiles(list);
  };

  const handleToggleEnabled = async (id: string, enabled: boolean) => {
    if (!isReadOnly()) await persistProfiles(profiles().map((p) => (p.id === id ? { ...p, enabled } : p)));
  };

  const handleRemove = async (id: string) => {
    if (isReadOnly()) return;
    animateLayout(160);
    await persistProfiles(profiles().filter((p) => p.id !== id));
  };

  const handleClearHealth = async (profile: FallbackProfile) => {
    clearingId.set(profile.id);
    try {
      await nativeBridge.fallbackClearHealth(profile.id);
      pushToast({
        title: t("settings.fallback.healthCleared", { name: profile.name || profile.label || profile.provider || profile.id }),
        severity: "success",
      });
      await loadProfiles();
    } catch (err) {
      pushToast({ title: t("common.updateFailed"), description: err instanceof Error ? err.message : String(err), severity: "danger" });
    } finally {
      clearingId.set(null);
    }
  };

  const handleAddProfile = async () => {
    if (isReadOnly()) return;
    const provider = newProvider().trim();
    const name = newName().trim() || provider;
    const model = newModel().trim();
    if (!name && !provider) return;
    animateLayout(160);
    await persistProfiles([
      ...profiles(),
      {
        id: `fb-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        name,
        label: name,
        provider: provider || name,
        model: model || null,
        priority: profiles().length + 1,
        enabled: true,
        healthy: true,
        healthState: "healthy",
      },
    ]);
    newName.set("");
    newProvider.set("");
    newModel.set("");
    addOpen.set(false);
  };

  const healthBadge = (p: FallbackProfile) => {
    if (p.healthState === "auth_blocked") {
      return { label: t("settings.fallback.statusBlocked"), tone: "danger" as const };
    }
    if (p.healthState === "quota_cooldown" || p.healthy === false) {
      const rem = p.cooldownRemainingSecs;
      const suffix =
        typeof rem === "number" && rem > 0
          ? ` · ${t("settings.fallback.cooldownRemaining", { secs: String(rem) })}`
          : "";
      return {
        label: `${t("settings.fallback.statusCooldown")}${suffix}`,
        tone: "warning" as const,
      };
    }
    return { label: t("settings.fallback.statusHealthy"), tone: "success" as const };
  };

  return (
    <View testID="fallback-chain-subpane" class="gap-3">
      <View class="flex-row items-center justify-between gap-3">
        <Text class="text-lg font-semibold text-foreground">{t("settings.fallback.title")}</Text>
        <View class="flex-row items-center gap-1.5">
          <ToneButton
            variant="ghost"
            size="sm"
            label={t("common.refresh")}
            busy={loading()}
            testID="fallback-refresh-btn"
            onPress={() => void loadProfiles()}
          />
          <If when={!isReadOnly()}>
            <ToneButton
              variant="secondary"
              size="sm"
              label={t("settings.fallback.addProfile")}
              testID="fallback-add-toggle-btn"
              onPress={() => {
                animateLayout(160);
                addOpen.update((v) => !v);
              }}
            />
          </If>
        </View>
      </View>

      <If when={addOpen() && !isReadOnly()}>
        <View style={G2} class="rounded-[16px] bg-surface p-4 gap-3">
          <View class="flex-row gap-2.5">
            <ToneInput label={t("settings.providers.nameLabel")} value={newName()} placeholder="Primary Backup" class="flex-1" testID="fallback-new-name" onChange={(v) => newName.set(v)} />
            <ToneInput label={t("settings.providers.kindLabel")} value={newProvider()} placeholder="anthropic / openai / ollama" class="flex-1" testID="fallback-new-provider" onChange={(v) => newProvider.set(v)} />
            <ToneInput label={t("settings.providers.defaultModelLabel")} value={newModel()} placeholder="gpt-4.1-mini" class="flex-1" testID="fallback-new-model" onChange={(v) => newModel.set(v)} />
          </View>
          <View class="flex-row items-center justify-end gap-2">
            <ToneButton variant="ghost" size="sm" label={t("common.cancel")} onPress={() => addOpen.set(false)} />
            <ToneButton variant="primary" size="sm" label={t("common.save")} busy={saving()} testID="fallback-new-save-btn" onPress={() => void handleAddProfile()} />
          </View>
        </View>
      </If>

      <If
        when={profiles().length > 0}
        else={
          <View style={G2} class="rounded-[16px] bg-surface px-4 py-6 items-center">
            <Text class="text-sm text-ink-tertiary">{t("settings.fallback.empty")}</Text>
          </View>
        }
      >
        <View style={G2} class="rounded-[16px] bg-surface overflow-hidden">
          <Each of={profiles()} key={(p) => p.id}>
            {(prof, idx) => {
              const badge = () => healthBadge(prof());
              const displayTitle = () =>
                prof().name || prof().label || prof().provider || prof().engine || prof().id;
              const isDegraded = () =>
                prof().healthState === "quota_cooldown" ||
                prof().healthState === "auth_blocked" ||
                prof().healthy === false;
              return (
                <View
                  testID={`fallback-row-${prof().id}`}
                  class={`min-h-[54px] px-4 py-3 flex-row items-center justify-between gap-3 ${idx() < profiles().length - 1 ? "border-b border-border" : ""}`}
                >
                  <View class="flex-1 min-w-0 gap-0.5">
                    <View class="flex-row items-center gap-2 flex-wrap">
                      <ToneBadge
                        label={t("settings.fallback.priority", { n: String(idx() + 1) })}
                        tone="neutral"
                      />
                      <Text class="text-sm font-medium text-foreground truncate">
                        {displayTitle()}
                      </Text>
                      <ToneBadge label={badge().label} tone={badge().tone} />
                    </View>
                    <If when={Boolean(prof().model || prof().provider || prof().healthReason)}>
                      <Text class="text-xs font-mono text-ink-tertiary truncate">
                        {[prof().provider, prof().model, prof().healthReason]
                          .filter(Boolean)
                          .join(" · ")}
                      </Text>
                    </If>
                  </View>

                  <View class="flex-row items-center gap-1 shrink-0">
                    <If when={isDegraded()}>
                      <ToneButton
                        variant="secondary"
                        size="sm"
                        label={t("settings.fallback.clearHealth")}
                        busy={clearingId() === prof().id}
                        testID={`fallback-clear-${prof().id}`}
                        onPress={() => void handleClearHealth(prof())}
                      />
                    </If>
                    <If when={!isReadOnly()}>
                      <ToneButton
                        variant="ghost"
                        size="icon"
                        disabled={idx() === 0 || saving()}
                        accessibilityLabel={t("settings.fallback.moveUp")}
                        testID={`fallback-up-${prof().id}`}
                        onPress={() => void handleMove(idx(), -1)}
                      >
                        <ToneIcon name="arrow-up" size={14} class="tint-ink-secondary" />
                      </ToneButton>
                      <ToneButton
                        variant="ghost"
                        size="icon"
                        disabled={idx() >= profiles().length - 1 || saving()}
                        accessibilityLabel={t("settings.fallback.moveDown")}
                        testID={`fallback-down-${prof().id}`}
                        onPress={() => void handleMove(idx(), 1)}
                      >
                        <ToneIcon name="arrow-down" size={14} class="tint-ink-secondary" />
                      </ToneButton>
                      <ToneSwitch
                        size="sm"
                        checked={prof().enabled !== false}
                        disabled={saving()}
                        accessibilityLabel={displayTitle()}
                        testID={`fallback-switch-${prof().id}`}
                        onChange={(checked) => void handleToggleEnabled(prof().id, checked)}
                      />
                      <ToneButton
                        variant="ghost"
                        size="icon"
                        disabled={saving()}
                        accessibilityLabel={t("common.remove")}
                        testID={`fallback-remove-${prof().id}`}
                        onPress={() => void handleRemove(prof().id)}
                      >
                        <ToneIcon name="trash-2" size={14} class="tint-ink-tertiary" />
                      </ToneButton>
                    </If>
                  </View>
                </View>
              );
            }}
          </Each>
        </View>
      </If>
    </View>
  );
}

const EDITOR_KIND_OPTIONS: readonly ProviderKind[] = [
  "openai_compatible",
  "openai_responses",
  "anthropic",
  "gemini",
  "ollama",
];

export interface ProviderEditorFormProps {
  editingProvider: ProviderSummary | null;
  readOnly?: boolean;
  onClose: () => void;
  onSaved: () => Promise<void>;
  onEditModelOverride: (
    modelId: string,
    current: ModelOverrideConfig | null,
    onApply: (next: ModelOverrideConfig | null) => void,
  ) => void;
}

/** 3-Field Quick Provider Create/Edit Form with presets, smart URL paste, key sniff & `/models` fetch (ZC-10 / ZC-20). */
export function ProviderEditorForm(props: ProviderEditorFormProps): JSX.Element {
  const formName = signal("");
  const formKind = signal<ProviderKind>("openai_compatible");
  const formBaseUrl = signal("");
  const formApiKey = signal("");
  const formDefaultModel = signal("");
  const formModelsText = signal("");
  const formIsDefault = signal(false);
  const formSortOrder = signal("0");
  const formExtraHeaders = signal("");
  const formExtraBody = signal("");
  const formOverrides = signal<Record<string, ModelOverrideConfig>>({});
  const formAdvancedOpen = signal(false);
  const formHeadersError = signal<string | null>(null);
  const formBodyError = signal<string | null>(null);
  const saving = signal(false);

  const urlPasteInfo = signal<SmartUrlPasteResult | null>(null);
  const keySniffInfo = signal<ApiKeySniffResult | null>(null);

  const fetchingModels = signal(false);
  const fetchedModels = signal<FetchedModelInfo[]>([]);
  const fetchedPickerOpen = signal(false);
  const fetchedSearch = signal("");
  const fetchedSelected = signal<string[]>([]);

  const applyPreset = (preset: ProviderPreset, forceResetName = false) => {
    formKind.set(preset.kind);
    if (preset.baseUrl) formBaseUrl.set(preset.baseUrl);
    if (preset.defaultModel) formDefaultModel.set(preset.defaultModel);
    if (preset.models.length > 0) formModelsText.set(preset.models.join(", "));
    if (forceResetName || !formName().trim() || PROVIDER_PRESETS.some((p) => p.fallbackLabel === formName().trim())) {
      formName.set(preset.id === "custom" ? "" : preset.fallbackLabel);
    }
    urlPasteInfo.set(null);
  };

  effect(() => {
    const prov = props.editingProvider;
    urlPasteInfo.set(null);
    keySniffInfo.set(null);
    fetchedModels.set([]);
    fetchedPickerOpen.set(false);
    fetchedSearch.set("");
    fetchedSelected.set([]);
    formHeadersError.set(null);
    formBodyError.set(null);
    formAdvancedOpen.set(false);
    formApiKey.set("");

    if (prov) {
      formName.set(prov.name);
      formKind.set(prov.kind);
      formBaseUrl.set(prov.base_url);
      formDefaultModel.set(prov.default_model);
      formModelsText.set((prov.models ?? []).join(", "));
      formIsDefault.set(Boolean(prov.is_default));
      formSortOrder.set(String(prov.sort_order ?? 0));
      formExtraHeaders.set(
        prov.extra_headers && Object.keys(prov.extra_headers).length > 0
          ? JSON.stringify(prov.extra_headers, null, 2)
          : "",
      );
      formExtraBody.set(
        prov.extra_body && Object.keys(prov.extra_body).length > 0
          ? JSON.stringify(prov.extra_body, null, 2)
          : "",
      );
      formOverrides.set({ ...(prov.model_overrides ?? {}) });
    } else {
      formName.set("");
      formModelsText.set("");
      formIsDefault.set(false);
      formSortOrder.set("0");
      formExtraHeaders.set("");
      formExtraBody.set("");
      formOverrides.set({});
      applyPreset(PROVIDER_PRESETS[0], true);
    }
  });

  const isReadOnly = () => Boolean(props.readOnly);
  const editingId = () => props.editingProvider?.id ?? null;
  const editingHasKey = () => Boolean(props.editingProvider?.has_api_key);
  const kindLabel = (k: ProviderKind) => t(`settings.providers.kind.${k}` as MessageKey);
  const kindItems = (): SelectItem[] =>
    EDITOR_KIND_OPTIONS.map((k) => ({ value: k, title: kindLabel(k) }));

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
      const id = editingId();
      const res =
        id && !formApiKey().trim()
          ? await apiClient.fetchProviderModels(id)
          : await apiClient.fetchDraftProviderModels({
              kind: formKind(),
              base_url: baseUrl,
              ...(formApiKey().trim() ? { api_key: formApiKey().trim() } : {}),
              ...(headersCheck.value && Object.keys(headersCheck.value).length > 0
                ? { extra_headers: headersCheck.value }
                : {}),
            });
      if (!res.ok) {
        pushToast({
          title: t("settings.providers.fetchFailed", { msg: res.message ?? res.error_code ?? "Error" }),
          severity: "danger",
        });
        return;
      }
      if (!res.models?.length) {
        pushToast({ title: t("settings.providers.fetchEmpty"), severity: "warning" });
        return;
      }
      fetchedModels.set(res.models);
      const existing = new Set(parseModelListInput(formModelsText(), formDefaultModel()));
      fetchedSelected.set(res.models.filter((m) => existing.has(m.id)).map((m) => m.id));
      fetchedSearch.set("");
      animateLayout(160);
      fetchedPickerOpen.set(true);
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

  const applySelectedFetched = () => {
    const selected = fetchedSelected();
    if (!selected.length) return;
    const merged = parseModelListInput(`${formModelsText()},${selected.join(",")}`, formDefaultModel());
    formModelsText.set(merged.join(", "));
    if (!formDefaultModel().trim() && selected[0]) formDefaultModel.set(selected[0]);
    fetchedPickerOpen.set(false);
  };

  const handleSave = async () => {
    if (isReadOnly()) return;
    const name = formName().trim();
    const baseUrl = formBaseUrl().trim();
    const defaultModel = formDefaultModel().trim();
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

    const models = parseModelListInput(formModelsText(), defaultModel);
    const sortOrder = Number.isFinite(Number(formSortOrder())) ? Math.round(Number(formSortOrder())) : 0;
    const apiKeyClean = formApiKey().trim();

    saving.set(true);
    try {
      const id = editingId();
      const payload = {
        name,
        kind: formKind(),
        base_url: baseUrl,
        default_model: defaultModel,
        models,
        ...(apiKeyClean ? { api_key: apiKeyClean } : {}),
        is_default: formIsDefault(),
        extra_headers: headersCheck.value,
        extra_body: bodyCheck.value,
        model_overrides: formOverrides(),
        sort_order: sortOrder,
      };
      if (id) await apiClient.updateProvider(id, payload);
      else await apiClient.createProvider({ ...payload, enabled: true });

      pushToast({ title: t("settings.providers.savedToast", { name }), severity: "success" });
      props.onClose();
      await props.onSaved();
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

  const formModelList = () => parseModelListInput(formModelsText(), formDefaultModel());
  const endpointPreview = () => resolveEndpointPreview(formKind(), formBaseUrl(), formDefaultModel());

  return (
    <View style={G2} testID="provider-editor-form" class="rounded-[16px] bg-surface p-4 gap-3.5">
      <View class="flex-row items-center justify-between gap-2">
        <Text class="text-base font-semibold text-foreground">
          {editingId() ? t("settings.providers.edit") : t("settings.providers.add")}
        </Text>
        <ToneButton variant="ghost" size="icon" accessibilityLabel={t("common.close")} onPress={props.onClose}>
          <ToneIcon name="x" size={14} class="tint-ink-secondary" />
        </ToneButton>
      </View>

      <If when={!editingId() && !isReadOnly()}>
        <View class="gap-1.5">
          <Text class="text-xs text-ink-tertiary">{t("settings.providers.presetsTitle")}</Text>
          <View class="flex-row flex-wrap gap-1.5">
            <Each of={[...PROVIDER_PRESETS]} key={(p) => p.id}>
              {(preset) => (
                <ToneButton
                  variant="secondary"
                  size="sm"
                  label={preset().labelKey ? t(preset().labelKey!) : preset().fallbackLabel}
                  testID={`provider-preset-${preset().id}`}
                  onPress={() => applyPreset(preset())}
                />
              )}
            </Each>
          </View>
        </View>
      </If>

      <View class="flex-row gap-2.5 items-end">
        <ToneInput
          label={t("settings.providers.nameLabel")}
          value={formName()}
          placeholder={t("settings.providers.namePlaceholder")}
          readonly={isReadOnly()}
          class="flex-1"
          testID="provider-form-name"
          onChange={(v) => formName.set(v)}
        />
        <View class="w-[210px] gap-1">
          <Text class="text-xs font-medium text-ink-secondary">{t("settings.providers.kindLabel")}</Text>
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
        <If when={Boolean(endpointPreview())}>
          <Text testID="provider-form-url-preview" class="text-xs font-mono text-ink-tertiary truncate">
            {`${t("settings.providers.resolvedUrlLabel")}: ${endpointPreview()}`}
          </Text>
        </If>
        <If when={Boolean(urlPasteInfo()?.changed)}>
          <View class="flex-row items-center gap-2 flex-wrap pt-0.5">
            <Text class="text-xs text-ink-secondary">{urlPasteInfo()?.strippedSuffix ?? ""}</Text>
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
            <If when={Boolean(urlPasteInfo()?.suggestedKind && urlPasteInfo()!.suggestedKind !== formKind())}>
              <ToneButton
                variant="secondary"
                size="sm"
                label={kindLabel(urlPasteInfo()!.suggestedKind!)}
                testID="provider-url-switch-kind-btn"
                onPress={() => {
                  if (urlPasteInfo()?.suggestedKind) formKind.set(urlPasteInfo()!.suggestedKind!);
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
            editingHasKey() ? t("settings.providers.apiKeyUnchangedHint") : t("settings.providers.apiKeyPlaceholder")
          }
          readonly={isReadOnly()}
          testID="provider-form-apikey"
          onChange={handleApiKeyInput}
          onPaste={(ev) => {
            if (ev.text) handleApiKeyInput(ev.text);
          }}
        />
        <If when={editingHasKey() && !formApiKey().trim()}>
          <Text class="text-xs text-ink-tertiary">{t("settings.providers.apiKeySaved")}</Text>
        </If>
        <If when={Boolean(keySniffInfo()?.detectedPresetName && keySniffInfo()?.kindMismatch)}>
          <View class="flex-row items-center justify-between gap-2 rounded-sm bg-tint-field px-2.5 py-1.5">
            <Text class="text-xs text-foreground flex-1">
              {t("settings.providers.smartPasteDetected", { preset: keySniffInfo()?.detectedPresetName ?? "" })}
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
            label={t("settings.providers.defaultModelLabel")}
            value={formDefaultModel()}
            placeholder={t("settings.providers.defaultModelPlaceholder")}
            readonly={isReadOnly()}
            class="flex-1"
            testID="provider-form-default-model"
            onChange={(v) => formDefaultModel.set(v)}
          />
          <ToneButton
            variant="secondary"
            size="sm"
            label={fetchingModels() ? t("settings.providers.fetchingModels") : t("settings.providers.fetchModels")}
            busy={fetchingModels()}
            disabled={!formBaseUrl().trim()}
            testID="provider-fetch-models-btn"
            onPress={() => void handleFetchModels()}
          />
        </View>
        <ToneInput
          label={t("settings.providers.modelsLabel")}
          value={formModelsText()}
          placeholder={t("settings.providers.modelsPlaceholder")}
          readonly={isReadOnly()}
          testID="provider-form-models"
          onChange={(v) => formModelsText.set(v)}
        />
        <If when={formModelList().length > 0}>
          <View class="flex-row flex-wrap gap-1.5">
            <Each of={formModelList()} key={(m) => m}>
              {(modelId) => {
                const hasOv = () => Boolean(formOverrides()[modelId()]);
                return (
                  <Button
                    testID={`provider-model-chip-${modelId()}`}
                    accessibilityLabel={`${t("settings.providers.overrideEdit")} ${modelId()}`}
                    style={resolveMotionStyle(MOTION.press)}
                    onPress={() =>
                      props.onEditModelOverride(modelId(), formOverrides()[modelId()] ?? null, (next) =>
                        formOverrides.update((prev) => {
                          const copy = { ...prev };
                          if (next) copy[modelId()] = next;
                          else delete copy[modelId()];
                          return copy;
                        }),
                      )
                    }
                    class={`h-7 px-2.5 rounded-full flex-row items-center gap-1.5 ${hasOv() ? "bg-cobalt/12" : "bg-tint-field hover:bg-tint-strong"}`}
                  >
                    <Text class={`text-xs font-mono ${hasOv() ? "text-cobalt font-medium" : "text-foreground"}`}>
                      {modelId()}
                    </Text>
                    <If when={hasOv()}>
                      <Text class="text-xs text-cobalt">{t("settings.providers.overrideBadge")}</Text>
                    </If>
                  </Button>
                );
              }}
            </Each>
          </View>
        </If>

        <If when={fetchedPickerOpen()}>
          <FetchedModelsPicker
            models={fetchedModels()}
            selected={fetchedSelected()}
            search={fetchedSearch()}
            onSearchChange={(q) => fetchedSearch.set(q)}
            onToggle={(id) =>
              fetchedSelected.update((list) =>
                list.includes(id) ? list.filter((x) => x !== id) : [...list, id],
              )
            }
            onApply={applySelectedFetched}
            onClose={() => fetchedPickerOpen.set(false)}
          />
        </If>
      </View>

      <View class="border-t border-border pt-2 gap-2.5">
        <Button
          testID="provider-advanced-toggle"
          accessibilityLabel={t("settings.providers.advancedSection")}
          onPress={() => formAdvancedOpen.update((v) => !v)}
          class="h-7 px-1 rounded-sm flex-row items-center gap-1.5 hover:bg-tint-field"
        >
          <ToneIcon name={formAdvancedOpen() ? "chevron-down" : "chevron-right"} size={13} class="tint-ink-tertiary" />
          <Text class="text-xs font-medium text-ink-secondary">{t("settings.providers.advancedSection")}</Text>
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
            onExtraHeadersChange={(v) => {
              formExtraHeaders.set(v);
              if (formHeadersError()) formHeadersError.set(null);
            }}
            onExtraBodyChange={(v) => {
              formExtraBody.set(v);
              if (formBodyError()) formBodyError.set(null);
            }}
          />
        </If>
      </View>

      <View class="flex-row items-center justify-end gap-2 pt-1">
        <ToneButton variant="ghost" size="sm" label={t("common.cancel")} onPress={props.onClose} />
        <If when={!isReadOnly()}>
          <ToneButton
            variant="primary"
            size="sm"
            label={t("common.save")}
            busy={saving()}
            disabled={!formName().trim() || !formBaseUrl().trim() || !formDefaultModel().trim()}
            testID="provider-form-save-btn"
            onPress={() => void handleSave()}
          />
        </If>
      </View>
    </View>
  );
}
