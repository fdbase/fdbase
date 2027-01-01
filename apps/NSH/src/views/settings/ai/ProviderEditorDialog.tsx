/**
 * ProviderEditorDialog — Create or edit an LLM gateway provider with quick presets,
 * per-field reactive signals (NSH #7538), and Tone UI restraint.
 */
import { effect, type JSX, signal, Text, View } from "nsh";
import { bumpAiConfigRevision } from "../../../lib/aiSettingsPrefs";
import { apiClient } from "../../../lib/api";
import { t } from "../../../lib/i18n";
import { pushToast } from "../../../lib/store";
import type { ProviderKind, ProviderSummary } from "../../../lib/types";
import {
  G2,
  ToneButton,
  ToneDialog,
  ToneInput,
  ToneSegmented,
  type ToneSegmentedItem,
  ToneSwitch,
} from "../../../ui";
import {
  AI_PROVIDER_PRESETS,
  type AiProviderPreset,
  defaultBaseUrlForKind,
  defaultModelPlaceholderForKind,
  parseModelListInput,
  type PresetRegion,
} from "./aiPresets";
import { type ProviderFormValidationError, validateProviderForm } from "./aiSettingsHelpers";

export interface ProviderEditorDialogProps {
  open: boolean;
  editingProvider: ProviderSummary | null;
  onClose: () => void;
  onSaved: (provider: ProviderSummary) => void;
}

function mapValidationMessage(error: ProviderFormValidationError): string {
  switch (error) {
    case "nameRequired":
      return t("settings.ai.editor.validation.nameRequired");
    case "urlInvalid":
      return t("settings.ai.editor.validation.urlInvalid");
    case "modelRequired":
      return t("settings.ai.editor.validation.modelRequired");
  }
}

export function ProviderEditorDialog(props: ProviderEditorDialogProps): JSX.Element {
  const presetRegion = signal<PresetRegion>("cn");
  const activePresetId = signal<string | null>(null);
  const name = signal("");
  const kind = signal<ProviderKind>("openai_compatible");
  const baseUrl = signal("");
  const defaultModel = signal("");
  const modelsRaw = signal("");
  const apiKey = signal("");
  const isDefault = signal(false);
  const enabled = signal(true);
  const saving = signal(false);
  const validationError = signal<string | null>(null);

  effect(() => {
    if (!props.open) return;
    const editing = props.editingProvider;
    validationError.set(null);
    saving.set(false);
    if (editing) {
      activePresetId.set(null);
      name.set(editing.name);
      kind.set(editing.kind);
      baseUrl.set(editing.base_url);
      defaultModel.set(editing.default_model);
      modelsRaw.set((editing.models ?? []).join(", "));
      apiKey.set("");
      isDefault.set(editing.is_default);
      enabled.set(editing.enabled);
    } else {
      presetRegion.set("cn");
      activePresetId.set(null);
      name.set("");
      kind.set("openai_compatible");
      baseUrl.set("");
      defaultModel.set("");
      modelsRaw.set("");
      apiKey.set("");
      isDefault.set(false);
      enabled.set(true);
    }
  });

  const isEditing = () => Boolean(props.editingProvider);

  const presetRegionItems = (): ToneSegmentedItem<PresetRegion>[] => [
    { value: "cn", label: t("settings.ai.editor.presetGroupCn") },
    { value: "global", label: t("settings.ai.editor.presetGroupGlobal") },
    { value: "local", label: t("settings.ai.editor.presetGroupLocal") },
  ];

  const visiblePresets = () =>
    AI_PROVIDER_PRESETS.filter((preset) => preset.region === presetRegion());

  const kindItems = (): ToneSegmentedItem<ProviderKind>[] => {
    const locked = isEditing();
    return [
      {
        value: "openai_compatible",
        label: t("settings.ai.providers.kind.openai_compatible"),
        disabled: locked,
      },
      {
        value: "anthropic",
        label: t("settings.ai.providers.kind.anthropic"),
        disabled: locked,
      },
      {
        value: "gemini",
        label: t("settings.ai.providers.kind.gemini"),
        disabled: locked,
      },
      {
        value: "ollama",
        label: t("settings.ai.providers.kind.ollama"),
        disabled: locked,
      },
    ];
  };

  const apiKeyPlaceholder = () => {
    if (kind() === "ollama") return t("settings.ai.editor.apiKeyOptional");
    if (isEditing()) return t("settings.ai.editor.apiKeyPlaceholderEdit");
    return t("settings.ai.editor.apiKeyPlaceholderCreate");
  };

  const applyPreset = (preset: AiProviderPreset) => {
    activePresetId.set(preset.id);
    name.set(preset.name);
    kind.set(preset.kind);
    baseUrl.set(preset.baseUrl);
    defaultModel.set(preset.defaultModel);
    modelsRaw.set(preset.suggestedModels.join(", "));
    validationError.set(null);
  };

  const handleClose = () => {
    if (saving()) return;
    props.onClose();
  };

  const handleSubmit = async () => {
    if (saving()) return;

    const check = validateProviderForm({
      name: name(),
      baseUrl: baseUrl(),
      defaultModel: defaultModel(),
    });
    if (!check.valid) {
      validationError.set(mapValidationMessage(check.error));
      return;
    }

    const cleanName = name().trim();
    const cleanBaseUrl = baseUrl().trim();
    const cleanDefaultModel = defaultModel().trim();
    const models = parseModelListInput(modelsRaw(), cleanDefaultModel);
    const cleanApiKey = apiKey().trim();

    validationError.set(null);
    saving.set(true);
    try {
      const editing = props.editingProvider;
      const saved = editing
        ? await apiClient.updateProvider(editing.id, {
            name: cleanName,
            base_url: cleanBaseUrl,
            default_model: cleanDefaultModel,
            models,
            ...(cleanApiKey ? { api_key: cleanApiKey } : {}),
            is_default: isDefault(),
            enabled: enabled(),
          })
        : await apiClient.createProvider({
            name: cleanName,
            kind: kind(),
            base_url: cleanBaseUrl,
            default_model: cleanDefaultModel,
            models,
            ...(cleanApiKey ? { api_key: cleanApiKey } : {}),
            is_default: isDefault(),
            enabled: enabled(),
          });

      bumpAiConfigRevision();
      pushToast({
        title: t("settings.ai.providers.savedToast", { name: saved.name }),
        severity: "success",
      });
      props.onSaved(saved);
      props.onClose();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      validationError.set(message);
      pushToast({
        title: t("settings.ai.providers.saveFailed"),
        description: message,
        severity: "danger",
      });
    } finally {
      saving.set(false);
    }
  };

  return (
    <If when={props.open}>
      <ToneDialog
        open={props.open}
        title={
          isEditing()
            ? t("settings.ai.editor.editTitle")
            : t("settings.ai.editor.createTitle")
        }
        widthClass="w-[520px]"
        testID="ai-provider-editor-dialog"
        onClose={handleClose}
        footer={
          <>
            <ToneButton
              variant="ghost"
              label={t("common.cancel")}
              disabled={saving()}
              onPress={handleClose}
            />
            <ToneButton
              variant="primary"
              label={
                isEditing()
                  ? t("settings.ai.editor.saveUpdate")
                  : t("settings.ai.editor.saveCreate")
              }
              busy={saving()}
              testID="ai-editor-save"
              onPress={() => void handleSubmit()}
            />
          </>
        }
      >
        <View class="gap-3">
          {/* Quick Presets (Create Mode Only) */}
          <If when={!isEditing()}>
            <View class="gap-2">
              <Text class="text-xs font-medium text-ink-secondary">
                {t("settings.ai.editor.presetsLabel")}
              </Text>
              <ToneSegmented
                size="sm"
                items={presetRegionItems()}
                value={() => presetRegion()}
                accessibilityLabel={t("settings.ai.editor.presetsLabel")}
                onChange={(next) => presetRegion.set(next)}
              />
              <View class="flex-row flex-wrap gap-1.5">
                <Each of={visiblePresets()} key={(preset) => preset.id}>
                  {(preset) => (
                    <ToneButton
                      variant="secondary"
                      size="sm"
                      label={preset().name}
                      selected={activePresetId() === preset().id}
                      testID={`ai-preset-${preset().id}`}
                      onPress={() => applyPreset(preset())}
                    />
                  )}
                </Each>
              </View>
            </View>
          </If>

          {/* Protocol Kind */}
          <View class="gap-1">
            <Text class="text-xs font-medium text-ink-secondary">
              {t("settings.ai.editor.kindLabel")}
            </Text>
            <ToneSegmented
              size="sm"
              items={kindItems()}
              value={() => kind()}
              accessibilityLabel={t("settings.ai.editor.kindLabel")}
              onChange={(next) => {
                if (isEditing()) return;
                kind.set(next);
                activePresetId.set(null);
              }}
            />
          </View>

          {/* Core Provider Fields */}
          <ToneInput
            label={t("settings.ai.editor.nameLabel")}
            placeholder={t("settings.ai.editor.namePlaceholder")}
            value={name()}
            testID="ai-editor-name"
            onChange={(value) => {
              name.set(value);
              if (validationError()) validationError.set(null);
            }}
          />

          <ToneInput
            label={t("settings.ai.editor.baseUrlLabel")}
            placeholder={defaultBaseUrlForKind(kind())}
            value={baseUrl()}
            testID="ai-editor-base-url"
            onChange={(value) => {
              baseUrl.set(value);
              if (validationError()) validationError.set(null);
            }}
          />

          <ToneInput
            label={t("settings.ai.editor.defaultModelLabel")}
            placeholder={defaultModelPlaceholderForKind(kind())}
            value={defaultModel()}
            testID="ai-editor-default-model"
            onChange={(value) => {
              defaultModel.set(value);
              if (validationError()) validationError.set(null);
            }}
          />

          <ToneInput
            label={t("settings.ai.editor.modelsLabel")}
            placeholder={t("settings.ai.editor.modelsPlaceholder")}
            value={modelsRaw()}
            testID="ai-editor-models"
            onChange={(value) => modelsRaw.set(value)}
          />

          <ToneInput
            label={t("settings.ai.editor.apiKeyLabel")}
            placeholder={apiKeyPlaceholder()}
            value={apiKey()}
            masked={true}
            testID="ai-editor-api-key"
            onChange={(value) => apiKey.set(value)}
            onSubmit={() => void handleSubmit()}
          />

          {/* Default & Enabled Toggles */}
          <View
            style={G2}
            class="rounded-[12px] bg-tint-group border border-border overflow-hidden"
          >
            <View class="min-h-[44px] px-3.5 py-2.5 flex-row items-center justify-between gap-3">
              <Text class="text-sm text-foreground">
                {t("settings.ai.editor.setDefaultLabel")}
              </Text>
              <ToneSwitch
                size="sm"
                checked={isDefault()}
                accessibilityLabel={t("settings.ai.editor.setDefaultLabel")}
                testID="ai-editor-default-switch"
                onChange={(checked) => isDefault.set(checked)}
              />
            </View>
            <View class="min-h-[44px] px-3.5 py-2.5 border-t border-border flex-row items-center justify-between gap-3">
              <Text class="text-sm text-foreground">
                {t("settings.ai.editor.enabledLabel")}
              </Text>
              <ToneSwitch
                size="sm"
                checked={enabled()}
                accessibilityLabel={t("settings.ai.editor.enabledLabel")}
                testID="ai-editor-enabled-switch"
                onChange={(checked) => enabled.set(checked)}
              />
            </View>
          </View>

          {/* Inline Validation Error */}
          <If when={Boolean(validationError())}>
            <Text class="text-xs text-destructive" testID="ai-editor-error">
              {validationError()}
            </Text>
          </If>
        </View>
      </ToneDialog>
    </If>
  );
}
