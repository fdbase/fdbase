/**
 * ModelOverrideDialog — ZC-20 per-model sparse capability override &
 * provider-level custom Headers / model `extra_body` safe Merge Patch editor.
 * Automatically expands the advanced section and surfaces inline errors on invalid JSON
 * or forbidden security headers / protected body keys.
 */
import { effect, type JSX, signal, Text, View } from "nsh";
import type { SelectItem } from "nsh/base";
import { bumpAiConfigRevision } from "../../../lib/aiSettingsPrefs";
import { t } from "../../../lib/i18n";
import { pushToast } from "../../../lib/store";
import type { ReasoningEffortLevel } from "../../../lib/types";
import {
  G2,
  ToneButton,
  ToneDialog,
  ToneInput,
  ToneSegmented,
  type ToneSegmentedItem,
  ToneSwitch,
} from "../../../ui";
import { StyledSelect } from "../../workspace/StyledSelect";
import {
  type ModelCapabilityOverride,
  type ProviderSummaryExtended,
  settingsApiCompat,
} from "../settingsApiCompat";
import { st } from "../settingsI18n";

export interface ModelOverrideDialogProps {
  open: boolean;
  provider: ProviderSummaryExtended | null;
  onClose: () => void;
  onSaved: () => void;
}

const FORBIDDEN_HEADERS = new Set([
  "host",
  "authorization",
  "x-api-key",
  "x-goog-api-key",
]);

const FORBIDDEN_EXTRA_BODY_KEYS = new Set(["stream", "model", "messages"]);

export interface OverrideValidationResult {
  valid: boolean;
  error?: string;
  expandAdvanced?: boolean;
  parsedHeaders?: Record<string, string> | null;
  parsedExtraBody?: Record<string, unknown> | undefined;
}

export function validateOverrideAdvancedJson(
  headersRaw: string,
  extraBodyRaw: string,
): OverrideValidationResult {
  let parsedHeaders: Record<string, string> | null = null;
  const trimmedHeaders = headersRaw.trim();
  if (trimmedHeaders) {
    try {
      const obj: unknown = JSON.parse(trimmedHeaders);
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
        return {
          valid: false,
          expandAdvanced: true,
          error: st("override.errInvalidJson", { field: "Headers" }),
        };
      }
      const clean: Record<string, string> = {};
      for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
        const lower = k.trim().toLowerCase();
        if (FORBIDDEN_HEADERS.has(lower)) {
          return {
            valid: false,
            expandAdvanced: true,
            error: st("override.errForbiddenHeader", { header: k }),
          };
        }
        clean[k] = String(v);
      }
      parsedHeaders = clean;
    } catch {
      return {
        valid: false,
        expandAdvanced: true,
        error: st("override.errInvalidJson", { field: "Headers" }),
      };
    }
  }

  let parsedExtraBody: Record<string, unknown> | undefined;
  const trimmedBody = extraBodyRaw.trim();
  if (trimmedBody) {
    try {
      const obj: unknown = JSON.parse(trimmedBody);
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
        return {
          valid: false,
          expandAdvanced: true,
          error: st("override.errInvalidJson", { field: "extra_body" }),
        };
      }
      for (const key of Object.keys(obj as Record<string, unknown>)) {
        if (FORBIDDEN_EXTRA_BODY_KEYS.has(key.trim().toLowerCase())) {
          return {
            valid: false,
            expandAdvanced: true,
            error: st("override.errForbiddenBodyKey", { key }),
          };
        }
      }
      parsedExtraBody = obj as Record<string, unknown>;
    } catch {
      return {
        valid: false,
        expandAdvanced: true,
        error: st("override.errInvalidJson", { field: "extra_body" }),
      };
    }
  }

  return { valid: true, parsedHeaders, parsedExtraBody };
}

export function ModelOverrideDialog(props: ModelOverrideDialogProps): JSX.Element {
  const selectedModel = signal("");
  const displayName = signal("");
  const contextWindow = signal("");
  const capThinking = signal(false);
  const capVision = signal(false);
  const capTools = signal(true);
  const capDisabled = signal(false);
  const defaultEffort = signal<ReasoningEffortLevel>("auto");
  const extraHeadersRaw = signal("");
  const extraBodyRaw = signal("");
  const advancedOpen = signal(false);
  const validationError = signal<string | null>(null);
  const saving = signal(false);

  const hydrateModelFields = (
    provider: ProviderSummaryExtended,
    modelId: string,
  ) => {
    const existing = provider.model_configs_json?.[modelId];
    displayName.set(existing?.display_name ?? "");
    contextWindow.set(
      existing?.context_window != null ? String(existing.context_window) : "",
    );
    capThinking.set(Boolean(existing?.thinking));
    capVision.set(Boolean(existing?.vision));
    capTools.set(existing?.tool_use !== false);
    capDisabled.set(Boolean(existing?.disabled));
    const eff = existing?.default_effort as ReasoningEffortLevel | undefined;
    defaultEffort.set(
      eff === "off" || eff === "low" || eff === "medium" || eff === "high" || eff === "auto"
        ? eff
        : "auto",
    );
    extraBodyRaw.set(
      existing?.extra_body ? JSON.stringify(existing.extra_body, null, 2) : "",
    );
  };

  effect(() => {
    if (!props.open || !props.provider) return;
    const provider = props.provider;
    const initialModel = provider.default_model || provider.models?.[0] || "";
    selectedModel.set(initialModel);
    extraHeadersRaw.set(
      provider.extra_headers_json && Object.keys(provider.extra_headers_json).length > 0
        ? JSON.stringify(provider.extra_headers_json, null, 2)
        : "",
    );
    advancedOpen.set(false);
    validationError.set(null);
    saving.set(false);
    if (initialModel) {
      hydrateModelFields(provider, initialModel);
    }
  });

  const modelItems = (): SelectItem[] => {
    const p = props.provider;
    if (!p) return [];
    const list = Array.from(new Set([p.default_model, ...(p.models ?? [])].filter(Boolean)));
    return list.map((m) => ({ value: m, title: m }));
  };

  const effortItems = (): ToneSegmentedItem<ReasoningEffortLevel>[] => [
    { value: "off", label: t("settings.ai.defaults.effort.off") },
    { value: "low", label: t("settings.ai.defaults.effort.low") },
    { value: "medium", label: t("settings.ai.defaults.effort.medium") },
    { value: "high", label: t("settings.ai.defaults.effort.high") },
    { value: "auto", label: t("settings.ai.defaults.effort.auto") },
  ];

  const handleResetDefaults = async () => {
    const p = props.provider;
    const modelId = selectedModel();
    if (!p || !modelId || saving()) return;
    saving.set(true);
    try {
      const nextConfigs = { ...(p.model_configs_json ?? {}) };
      delete nextConfigs[modelId];
      await settingsApiCompat.updateProviderExtended(p.id, {
        model_configs_json: nextConfigs,
      });
      bumpAiConfigRevision();
      displayName.set("");
      contextWindow.set("");
      capThinking.set(false);
      capVision.set(false);
      capTools.set(true);
      capDisabled.set(false);
      defaultEffort.set("auto");
      extraBodyRaw.set("");
      validationError.set(null);
      pushToast({ title: st("override.savedToast"), severity: "success" });
      props.onSaved();
    } catch (err) {
      validationError.set(err instanceof Error ? err.message : String(err));
    } finally {
      saving.set(false);
    }
  };

  const handleSave = async () => {
    const p = props.provider;
    const modelId = selectedModel();
    if (!p || !modelId || saving()) return;

    const jsonCheck = validateOverrideAdvancedJson(
      extraHeadersRaw(),
      extraBodyRaw(),
    );
    if (!jsonCheck.valid) {
      if (jsonCheck.expandAdvanced) {
        advancedOpen.set(true);
      }
      validationError.set(jsonCheck.error ?? "Invalid JSON");
      return;
    }

    const parsedCtx = Number(contextWindow().trim());
    const override: ModelCapabilityOverride = {
      ...(displayName().trim() ? { display_name: displayName().trim() } : {}),
      ...(Number.isFinite(parsedCtx) && parsedCtx > 0
        ? { context_window: Math.round(parsedCtx) }
        : {}),
      thinking: capThinking(),
      vision: capVision(),
      tool_use: capTools(),
      disabled: capDisabled(),
      default_effort: defaultEffort(),
      ...(jsonCheck.parsedExtraBody ? { extra_body: jsonCheck.parsedExtraBody } : {}),
    };

    const nextConfigs: Record<string, ModelCapabilityOverride> = {
      ...(p.model_configs_json ?? {}),
      [modelId]: override,
    };

    validationError.set(null);
    saving.set(true);
    try {
      await settingsApiCompat.updateProviderExtended(p.id, {
        extra_headers_json: jsonCheck.parsedHeaders ?? null,
        model_configs_json: nextConfigs,
      });
      bumpAiConfigRevision();
      pushToast({ title: st("override.savedToast"), severity: "success" });
      props.onSaved();
      props.onClose();
    } catch (err) {
      validationError.set(err instanceof Error ? err.message : String(err));
    } finally {
      saving.set(false);
    }
  };

  return (
    <If when={props.open && Boolean(props.provider)}>
      <ToneDialog
        open={props.open && Boolean(props.provider)}
        title={st("override.title")}
        widthClass="w-[540px]"
        testID="model-override-dialog"
        onClose={() => {
          if (!saving()) props.onClose();
        }}
        footer={
          <>
            <ToneButton
              variant="ghost"
              label={st("override.resetDefaults")}
              disabled={saving()}
              testID="model-override-reset-btn"
              onPress={() => void handleResetDefaults()}
            />
            <ToneButton
              variant="ghost"
              label={t("common.cancel")}
              disabled={saving()}
              onPress={() => props.onClose()}
            />
            <ToneButton
              variant="primary"
              label={st("override.save")}
              busy={saving()}
              testID="model-override-save-btn"
              onPress={() => void handleSave()}
            />
          </>
        }
      >
        <View class="gap-3">
          {/* Model Selector */}
          <View class="gap-1">
            <Text class="text-xs font-medium text-ink-secondary">
              {st("override.selectModel")}
            </Text>
            <StyledSelect
              items={modelItems()}
              value={selectedModel()}
              accessibilityLabel={st("override.selectModel")}
              testID="model-override-select"
              onChange={(val) => {
                if (!val) return;
                selectedModel.set(val);
                if (props.provider) {
                  hydrateModelFields(props.provider, val);
                }
              }}
            />
          </View>

          {/* Basic 3 items: Display Name, Context Window, Core Capability Toggles */}
          <View class="flex-row gap-2">
            <ToneInput
              label={st("override.displayName")}
              placeholder={selectedModel() || "Model Name"}
              value={displayName()}
              testID="model-override-display-name"
              class="flex-1"
              onChange={(v) => displayName.set(v)}
            />
            <ToneInput
              label={st("override.contextWindow")}
              placeholder="128000"
              value={contextWindow()}
              testID="model-override-context-window"
              class="w-[160px]"
              onChange={(v) => contextWindow.set(v)}
            />
          </View>

          <View
            style={G2}
            class="rounded-[12px] bg-tint-group border border-border overflow-hidden"
          >
            <View class="min-h-[42px] px-3.5 py-2 flex-row items-center justify-between gap-3">
              <Text class="text-xs text-foreground">{st("override.capThinking")}</Text>
              <ToneSwitch
                size="sm"
                checked={capThinking()}
                accessibilityLabel={st("override.capThinking")}
                testID="model-override-cap-thinking"
                onChange={(v) => capThinking.set(v)}
              />
            </View>
            <View class="min-h-[42px] px-3.5 py-2 border-t border-border flex-row items-center justify-between gap-3">
              <Text class="text-xs text-foreground">{st("override.capVision")}</Text>
              <ToneSwitch
                size="sm"
                checked={capVision()}
                accessibilityLabel={st("override.capVision")}
                testID="model-override-cap-vision"
                onChange={(v) => capVision.set(v)}
              />
            </View>
            <View class="min-h-[42px] px-3.5 py-2 border-t border-border flex-row items-center justify-between gap-3">
              <Text class="text-xs text-foreground">{st("override.capTools")}</Text>
              <ToneSwitch
                size="sm"
                checked={capTools()}
                accessibilityLabel={st("override.capTools")}
                testID="model-override-cap-tools"
                onChange={(v) => capTools.set(v)}
              />
            </View>
            <View class="min-h-[42px] px-3.5 py-2 border-t border-border flex-row items-center justify-between gap-3">
              <Text class="text-xs text-foreground">{st("override.capDisabled")}</Text>
              <ToneSwitch
                size="sm"
                checked={capDisabled()}
                accessibilityLabel={st("override.capDisabled")}
                testID="model-override-cap-disabled"
                onChange={(v) => capDisabled.set(v)}
              />
            </View>
          </View>

          {/* Collapsible Advanced Section */}
          <View class="gap-2">
            <ToneButton
              variant="ghost"
              size="sm"
              label={
                advancedOpen()
                  ? st("providers.advancedToggleHide")
                  : st("override.advancedSection")
              }
              testID="model-override-advanced-toggle"
              onPress={() => advancedOpen.update((v) => !v)}
            />

            <If when={advancedOpen()}>
              <View class="gap-2.5" testID="model-override-advanced-panel">
                <View class="gap-1">
                  <Text class="text-xs font-medium text-ink-secondary">
                    {st("override.defaultEffort")}
                  </Text>
                  <ToneSegmented
                    size="sm"
                    items={effortItems()}
                    value={() => defaultEffort()}
                    accessibilityLabel={st("override.defaultEffort")}
                    onChange={(next) => defaultEffort.set(next)}
                  />
                </View>

                <ToneInput
                  label={st("override.extraHeaders")}
                  placeholder='{"X-Custom-Tenant": "acme"}'
                  value={extraHeadersRaw()}
                  multiline={true}
                  inputClass="font-mono text-xs min-h-[64px]"
                  testID="model-override-extra-headers"
                  onChange={(v) => {
                    extraHeadersRaw.set(v);
                    if (validationError()) validationError.set(null);
                  }}
                />

                <ToneInput
                  label={st("override.extraBody")}
                  placeholder='{"temperature": 0.2}'
                  value={extraBodyRaw()}
                  multiline={true}
                  inputClass="font-mono text-xs min-h-[64px]"
                  testID="model-override-extra-body"
                  onChange={(v) => {
                    extraBodyRaw.set(v);
                    if (validationError()) validationError.set(null);
                  }}
                />
              </View>
            </If>
          </View>

          <If when={Boolean(validationError())}>
            <Text class="text-xs text-destructive" testID="model-override-error">
              {validationError()}
            </Text>
          </If>
        </View>
      </ToneDialog>
    </If>
  );
}
