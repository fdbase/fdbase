/**
 * ModelOverrideDialog — Sparse per-model capability overlay editor (ZC-20).
 * - Basic section: display name, context window, max output tokens, selector visibility.
 * - Collapsible advanced section: thinking/vision/tool_use capabilities, reasoning effort levels,
 *   thinking budget tokens, and JSON `extra_body` (auto-expands on JSON validation error).
 * - One-click reset restores inferred baseline values (`null` overlay).
 */
import { effect, type JSX, signal, Text, View } from "nsh";
import { Button, type SelectItem } from "nsh/base";
import { type MessageKey, t } from "../../lib/i18n";
import type {
  ImportMergeAction,
  LocalImportCandidate,
  LocalImportDryRunResult,
  ModelOverrideConfig,
  ProviderKind,
  ProviderSummary,
} from "../../lib/types";
import { apiClient } from "../../lib/api";
import { pushToast, triggerDataRefresh } from "../../lib/store";
import {
  G2,
  MOTION,
  resolveMotionStyle,
  ToneBadge,
  ToneButton,
  ToneDialog,
  ToneIcon,
  ToneInput,
  ToneSwitch,
} from "../../ui";
import { StyledSelect } from "../workspace/StyledSelect";
import {
  parseZeroSecretTemplate,
  type TemplateImportPreviewItem,
  validateExtraBodyJson,
} from "./providerPresets";

export interface ModelOverrideDialogProps {
  open: boolean;
  modelId: string;
  initialOverride?: ModelOverrideConfig | null;
  readOnly?: boolean;
  onClose: () => void;
  onSave: (modelId: string, override: ModelOverrideConfig | null) => void;
}

const EFFORT_LEVELS = ["off", "low", "medium", "high", "auto"] as const;

function parseOptionalPositiveInt(raw: string): number | null {
  const clean = raw.trim();
  if (!clean) return null;
  const num = Number(clean);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.round(num);
}

export function ModelOverrideDialog(props: ModelOverrideDialogProps): JSX.Element {
  const displayName = signal("");
  const enabled = signal(true);
  const contextWindow = signal("");
  const maxOutputTokens = signal("");
  const thinking = signal(false);
  const vision = signal(false);
  const toolUse = signal(true);
  const supportedEfforts = signal<string[]>([]);
  const defaultEffort = signal<string>("");
  const thinkingBudget = signal("");
  const extraBodyText = signal("");
  const extraBodyError = signal<string | null>(null);
  const advancedOpen = signal(false);

  effect(() => {
    if (!props.open) return;
    const ov = props.initialOverride ?? null;
    displayName.set(ov?.display_name ?? "");
    enabled.set(ov?.enabled !== false);
    contextWindow.set(ov?.context_window ? String(ov.context_window) : "");
    maxOutputTokens.set(ov?.max_output_tokens ? String(ov.max_output_tokens) : "");
    thinking.set(Boolean(ov?.thinking));
    vision.set(Boolean(ov?.vision));
    toolUse.set(ov?.tool_use !== false);
    supportedEfforts.set(Array.isArray(ov?.supported_effort_levels) ? [...ov.supported_effort_levels] : []);
    defaultEffort.set(ov?.default_effort ?? "");
    thinkingBudget.set(ov?.thinking_budget_tokens ? String(ov.thinking_budget_tokens) : "");
    extraBodyText.set(
      ov?.extra_body && Object.keys(ov.extra_body).length > 0
        ? JSON.stringify(ov.extra_body, null, 2)
        : "",
    );
    extraBodyError.set(null);
    advancedOpen.set(
      Boolean(
        ov?.thinking ||
          ov?.vision ||
          ov?.tool_use === false ||
          (ov?.supported_effort_levels && ov.supported_effort_levels.length > 0) ||
          ov?.default_effort ||
          ov?.thinking_budget_tokens ||
          (ov?.extra_body && Object.keys(ov.extra_body).length > 0),
      ),
    );
  });

  const effortLabel = (lvl: string): string => {
    const key = `agent.effort.${lvl}` as MessageKey;
    return t(key);
  };

  const defaultEffortItems = (): SelectItem[] => [
    { value: "", title: t("common.noneSelected") },
    ...EFFORT_LEVELS.map((lvl) => ({ value: lvl, title: effortLabel(lvl) })),
  ];

  const toggleEffort = (lvl: string) => {
    if (props.readOnly) return;
    supportedEfforts.update((list) =>
      list.includes(lvl) ? list.filter((item) => item !== lvl) : [...list, lvl],
    );
  };

  const handleSave = () => {
    if (props.readOnly) return;
    const bodyCheck = validateExtraBodyJson(extraBodyText());
    if (!bodyCheck.ok) {
      extraBodyError.set(t("settings.providers.invalidJson"));
      advancedOpen.set(true);
      return;
    }
    extraBodyError.set(null);

    const next: ModelOverrideConfig = {};
    const cleanName = displayName().trim();
    if (cleanName) next.display_name = cleanName;
    if (!enabled()) next.enabled = false;
    const ctx = parseOptionalPositiveInt(contextWindow());
    if (ctx !== null) next.context_window = ctx;
    const maxOut = parseOptionalPositiveInt(maxOutputTokens());
    if (maxOut !== null) next.max_output_tokens = maxOut;
    if (thinking()) next.thinking = true;
    if (vision()) next.vision = true;
    if (!toolUse()) next.tool_use = false;
    if (supportedEfforts().length > 0) next.supported_effort_levels = [...supportedEfforts()];
    if (defaultEffort().trim()) next.default_effort = defaultEffort().trim();
    const budget = parseOptionalPositiveInt(thinkingBudget());
    if (budget !== null) next.thinking_budget_tokens = budget;
    if (bodyCheck.value && Object.keys(bodyCheck.value).length > 0) {
      next.extra_body = bodyCheck.value;
    }

    const hasAnyField = Object.keys(next).length > 0;
    props.onSave(props.modelId, hasAnyField ? next : null);
    props.onClose();
  };

  return (
    <ToneDialog
      open={props.open}
      title={`${t("settings.providers.overridesTitle")} · ${props.modelId}`}
      widthClass="w-[520px]"
      testID="model-override-dialog"
      onClose={props.onClose}
      footer={
        <View class="w-full flex-row items-center justify-between gap-2">
          <If when={!props.readOnly && Boolean(props.initialOverride)}>
            <ToneButton
              variant="ghost"
              size="sm"
              label={t("settings.providers.overrideReset")}
              testID="model-override-reset-btn"
              onPress={() => {
                props.onSave(props.modelId, null);
                props.onClose();
              }}
            />
          </If>
          <View class="flex-1" />
          <ToneButton
            variant="ghost"
            size="sm"
            label={t("common.cancel")}
            testID="model-override-cancel-btn"
            onPress={props.onClose}
          />
          <If when={!props.readOnly}>
            <ToneButton
              variant="primary"
              size="sm"
              label={t("common.save")}
              testID="model-override-save-btn"
              onPress={handleSave}
            />
          </If>
        </View>
      }
    >
      <View class="gap-3">
        <ToneInput
          label={t("settings.providers.overrideDisplayName")}
          value={displayName()}
          placeholder={props.modelId}
          readonly={props.readOnly}
          testID="model-override-display-name"
          onChange={(v) => displayName.set(v)}
        />

        <View class="flex-row gap-2.5">
          <ToneInput
            label={t("settings.providers.overrideContextWindow")}
            value={contextWindow()}
            placeholder="128000"
            readonly={props.readOnly}
            class="flex-1"
            testID="model-override-context-window"
            onChange={(v) => contextWindow.set(v)}
          />
          <ToneInput
            label={t("settings.providers.overrideMaxOutput")}
            value={maxOutputTokens()}
            placeholder="16384"
            readonly={props.readOnly}
            class="flex-1"
            testID="model-override-max-output"
            onChange={(v) => maxOutputTokens.set(v)}
          />
        </View>

        <View class="flex-row items-center justify-between py-1">
          <Text class="text-base text-foreground">{t("settings.providers.overrideEnabled")}</Text>
          <ToneSwitch
            size="sm"
            checked={enabled()}
            disabled={props.readOnly}
            accessibilityLabel={t("settings.providers.overrideEnabled")}
            testID="model-override-enabled-switch"
            onChange={(checked) => enabled.set(checked)}
          />
        </View>

        {/* Collapsible Advanced Capabilities & Extra Body */}
        <View class="border-t border-border pt-2 gap-2.5">
          <Button
            testID="model-override-advanced-toggle"
            accessibilityLabel={t("settings.providers.advancedSection")}
            style={resolveMotionStyle(MOTION.press)}
            onPress={() => advancedOpen.update((v) => !v)}
            class="min-h-8 px-1.5 rounded-sm flex-row items-center justify-between hover:bg-tint-field"
          >
            <View class="flex-row items-center gap-1.5">
              <ToneIcon
                name={advancedOpen() ? "chevron-down" : "chevron-right"}
                size={13}
                class="tint-ink-tertiary"
              />
              <Text class="text-base font-medium text-ink-secondary">
                {t("settings.providers.advancedSection")}
              </Text>
            </View>
            <If when={Boolean(extraBodyError())}>
              <ToneBadge label={t("settings.providers.invalidJson")} tone="danger" />
            </If>
          </Button>

          <If when={advancedOpen()}>
            <View style={G2} class="rounded-[12px] bg-surface p-3 gap-3">
              <View class="flex-row items-center justify-between">
                <Text class="text-base text-foreground">
                  {t("settings.providers.overrideThinking")}
                </Text>
                <ToneSwitch
                  size="sm"
                  checked={thinking()}
                  disabled={props.readOnly}
                  accessibilityLabel={t("settings.providers.overrideThinking")}
                  testID="model-override-thinking-switch"
                  onChange={(checked) => thinking.set(checked)}
                />
              </View>

              <View class="flex-row items-center justify-between">
                <Text class="text-base text-foreground">
                  {t("settings.providers.overrideVision")}
                </Text>
                <ToneSwitch
                  size="sm"
                  checked={vision()}
                  disabled={props.readOnly}
                  accessibilityLabel={t("settings.providers.overrideVision")}
                  testID="model-override-vision-switch"
                  onChange={(checked) => vision.set(checked)}
                />
              </View>

              <View class="flex-row items-center justify-between">
                <Text class="text-base text-foreground">
                  {t("settings.providers.overrideToolUse")}
                </Text>
                <ToneSwitch
                  size="sm"
                  checked={toolUse()}
                  disabled={props.readOnly}
                  accessibilityLabel={t("settings.providers.overrideToolUse")}
                  testID="model-override-tooluse-switch"
                  onChange={(checked) => toolUse.set(checked)}
                />
              </View>

              <View class="gap-1.5">
                <Text class="text-sm font-medium text-ink-secondary">
                  {t("agent.effort.label")}
                </Text>
                <View class="flex-row flex-wrap gap-1.5">
                  <Each of={[...EFFORT_LEVELS]} key={(lvl) => lvl}>
                    {(lvl) => {
                      const active = () => supportedEfforts().includes(lvl());
                      return (
                        <ToneButton
                          size="sm"
                          variant={active() ? "primary" : "secondary"}
                          disabled={props.readOnly}
                          label={effortLabel(lvl())}
                          testID={`model-override-effort-${lvl()}`}
                          onPress={() => toggleEffort(lvl())}
                        />
                      );
                    }}
                  </Each>
                </View>
              </View>

              <View class="flex-row gap-2.5 items-end">
                <View class="flex-1 gap-1">
                  <Text class="text-sm font-medium text-ink-secondary">
                    {t("settings.providers.overrideDefaultEffort")}
                  </Text>
                  <StyledSelect
                    items={defaultEffortItems()}
                    value={defaultEffort()}
                    accessibilityLabel={t("settings.providers.overrideDefaultEffort")}
                    testID="model-override-default-effort"
                    onChange={(val) => {
                      if (!props.readOnly) defaultEffort.set(val ?? "");
                    }}
                  />
                </View>
                <ToneInput
                  label={t("settings.providers.overrideThinkingBudget")}
                  value={thinkingBudget()}
                  placeholder="8192"
                  readonly={props.readOnly}
                  class="flex-1"
                  testID="model-override-thinking-budget"
                  onChange={(v) => thinkingBudget.set(v)}
                />
              </View>

              <ToneInput
                label={t("settings.providers.overrideExtraBody")}
                value={extraBodyText()}
                placeholder={t("settings.providers.extraBodyPlaceholder")}
                multiline={true}
                readonly={props.readOnly}
                error={extraBodyError()}
                inputClass="min-h-[68px] font-mono text-sm"
                testID="model-override-extra-body"
                onChange={(v) => {
                  extraBodyText.set(v);
                  if (extraBodyError()) extraBodyError.set(null);
                }}
              />
            </View>
          </If>
        </View>
      </View>
    </ToneDialog>
  );
}

const VALID_KINDS: readonly ProviderKind[] = [
  "openai_compatible",
  "openai_responses",
  "anthropic",
  "gemini",
  "ollama",
];

function importActionLabel(act: ImportMergeAction): string {
  if (act === "create") return t("settings.import.actionCreate");
  if (act === "merge") return t("settings.import.actionMerge");
  if (act === "overwrite") return t("settings.import.actionOverwrite");
  return t("settings.import.actionSkip");
}

export interface LocalImportDryRunDialogProps {
  open: boolean;
  result: LocalImportDryRunResult | null;
  existingProviders: ProviderSummary[];
  readOnly?: boolean;
  onClose: () => void;
  onImported: () => Promise<void>;
}

/** Dry-Run local Ollama/LM Studio/Env import dialog with 3-state merge (skip/merge/overwrite) (ZC-28). */
export function LocalImportDryRunDialog(props: LocalImportDryRunDialogProps): JSX.Element {
  const actions = signal<Record<string, ImportMergeAction>>({});
  const applying = signal(false);

  effect(() => {
    if (!props.open || !props.result) return;
    const init: Record<string, ImportMergeAction> = {};
    for (const c of props.result.candidates) {
      init[c.id] = c.conflictStatus === "conflict" ? "skip" : "create";
    }
    actions.set(init);
  });

  const selectedCount = () => {
    const res = props.result;
    if (!res) return 0;
    const map = actions();
    return res.candidates.filter((c) => (map[c.id] ?? "skip") !== "skip").length;
  };

  const handleApply = async () => {
    const res = props.result;
    if (!res || props.readOnly) return;
    applying.set(true);
    let count = 0;
    try {
      const map = actions();
      for (const cand of res.candidates) {
        const act = map[cand.id] ?? (cand.conflictStatus === "conflict" ? "skip" : "create");
        if (act === "skip") continue;
        const kind = VALID_KINDS.includes(cand.providerKind as ProviderKind)
          ? (cand.providerKind as ProviderKind)
          : "openai_compatible";
        const models = cand.detectedModels.length > 0 ? cand.detectedModels : ["default"];
        const matched = props.existingProviders.find(
          (p) =>
            p.name.toLowerCase() === cand.providerName.toLowerCase() ||
            (cand.baseUrl &&
              p.base_url.replace(/\/+$/, "").toLowerCase() ===
                cand.baseUrl.replace(/\/+$/, "").toLowerCase()),
        );
        if (act === "create" || !matched) {
          await apiClient.createProvider({
            name: cand.providerName,
            kind,
            base_url: cand.baseUrl || "http://127.0.0.1:11434",
            default_model: models[0],
            models,
            enabled: true,
          });
          count += 1;
        } else if (act === "merge") {
          const merged = Array.from(new Set([...(matched.models ?? []), ...models]));
          await apiClient.updateProvider(matched.id, { models: merged });
          count += 1;
        } else if (act === "overwrite") {
          await apiClient.updateProvider(matched.id, {
            kind,
            base_url: cand.baseUrl || matched.base_url,
            default_model: models[0],
            models,
          });
          count += 1;
        }
      }
      props.onClose();
      pushToast({
        title: t("settings.import.importDone", { count: String(count) }),
        severity: "success",
      });
      await props.onImported();
      triggerDataRefresh();
    } catch (err) {
      pushToast({
        title: t("common.saveFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      applying.set(false);
    }
  };

  return (
    <ToneDialog
      open={props.open}
      title={t("settings.import.title")}
      description={
        props.result
          ? t("settings.import.summary", {
              newCount: String(props.result.newCount),
              conflictCount: String(props.result.conflictCount),
            })
          : undefined
      }
      widthClass="w-[540px]"
      testID="local-import-dryrun-dialog"
      onClose={props.onClose}
      footer={
        <>
          <ToneButton variant="ghost" size="sm" label={t("common.cancel")} onPress={props.onClose} />
          <ToneButton
            variant="primary"
            size="sm"
            label={t("settings.import.applyImport", { count: String(selectedCount()) })}
            busy={applying()}
            disabled={selectedCount() === 0 || Boolean(props.readOnly)}
            testID="local-import-apply-btn"
            onPress={() => void handleApply()}
          />
        </>
      }
    >
      <If
        when={(props.result?.candidates.length ?? 0) > 0}
        else={<Text class="text-sm text-ink-tertiary">{t("settings.import.empty")}</Text>}
      >
        <View class="gap-2">
          <Each of={props.result?.candidates ?? []} key={(c) => c.id}>
            {(cand: () => LocalImportCandidate) => {
              const chosen = () => actions()[cand().id] ?? cand().recommendedAction;
              const options = (): ImportMergeAction[] =>
                cand().conflictStatus === "conflict"
                  ? ["skip", "merge", "overwrite"]
                  : ["create", "skip"];
              return (
                <View style={G2} class="rounded-[12px] bg-surface p-3 gap-2">
                  <View class="flex-row items-center justify-between gap-2">
                    <View class="flex-row items-center gap-2 min-w-0">
                      <Text class="text-base font-medium text-foreground truncate">
                        {cand().providerName}
                      </Text>
                      <ToneBadge
                        label={
                          cand().conflictStatus === "conflict"
                            ? t("settings.import.statusConflict")
                            : t("settings.import.statusNew")
                        }
                        tone={cand().conflictStatus === "conflict" ? "warning" : "success"}
                      />
                    </View>
                    <Text class="text-sm text-ink-tertiary tabular-nums">
                      {t("settings.import.detectedModelsCount", {
                        count: String(cand().detectedModels.length),
                      })}
                    </Text>
                  </View>
                  <If when={Boolean(cand().secretPreview)}>
                    <Text class="text-sm font-mono text-ink-tertiary">
                      {t("settings.import.secretPreviewLabel", {
                        preview: cand().secretPreview ?? "",
                      })}
                    </Text>
                  </If>
                  <View class="flex-row gap-1.5">
                    <Each of={options()} key={(a) => a}>
                      {(act) => (
                        <ToneButton
                          size="sm"
                          variant={chosen() === act() ? "primary" : "secondary"}
                          label={importActionLabel(act())}
                          onPress={() =>
                            actions.update((prev) => ({ ...prev, [cand().id]: act() }))
                          }
                        />
                      )}
                    </Each>
                  </View>
                </View>
              );
            }}
          </Each>
        </View>
      </If>
    </ToneDialog>
  );
}

export interface ZeroSecretTemplateDialogProps {
  open: boolean;
  existingProviders: ProviderSummary[];
  readOnly?: boolean;
  onClose: () => void;
  onImported: () => Promise<void>;
}

/** Zero-secret cross-instance config template Dry-Run import dialog (`fdbase-config-template.v1`) (ZC-28). */
export function ZeroSecretTemplateDialog(props: ZeroSecretTemplateDialogProps): JSX.Element {
  const jsonInput = signal("");
  const preview = signal<TemplateImportPreviewItem[]>([]);
  const parseError = signal<string | null>(null);
  const applying = signal(false);

  const handleInput = (raw: string) => {
    jsonInput.set(raw);
    if (!raw.trim()) {
      preview.set([]);
      parseError.set(null);
      return;
    }
    const parsed = parseZeroSecretTemplate(raw, props.existingProviders);
    if (!parsed.ok) {
      preview.set([]);
      parseError.set(t("settings.providers.invalidJson"));
    } else {
      preview.set(parsed.items);
      parseError.set(null);
    }
  };

  const selectedCount = () => preview().filter((it) => it.action !== "skip").length;

  const handleApply = async () => {
    if (props.readOnly) return;
    applying.set(true);
    let count = 0;
    try {
      for (const entry of preview()) {
        if (entry.action === "skip") continue;
        const it = entry.item;
        if (entry.action === "create" || !entry.existingProviderId) {
          await apiClient.createProvider({
            name: it.name,
            kind: it.kind,
            base_url: it.base_url,
            default_model: it.default_model || it.models[0] || "default",
            models: it.models,
            is_default: it.is_default,
            enabled: it.enabled,
            extra_headers: it.extra_headers,
            extra_body: it.extra_body,
            model_overrides: it.model_overrides,
            sort_order: it.sort_order,
          });
          count += 1;
        } else if (entry.action === "merge") {
          const ex = props.existingProviders.find((p) => p.id === entry.existingProviderId);
          const mergedModels = Array.from(new Set([...(ex?.models ?? []), ...it.models]));
          const mergedOverrides = { ...(it.model_overrides ?? {}), ...(ex?.model_overrides ?? {}) };
          await apiClient.updateProvider(entry.existingProviderId, {
            models: mergedModels,
            model_overrides: mergedOverrides,
          });
          count += 1;
        } else if (entry.action === "overwrite") {
          await apiClient.updateProvider(entry.existingProviderId, {
            kind: it.kind,
            base_url: it.base_url,
            default_model: it.default_model || it.models[0] || "default",
            models: it.models,
            extra_headers: it.extra_headers,
            extra_body: it.extra_body,
            model_overrides: it.model_overrides,
          });
          count += 1;
        }
      }
      jsonInput.set("");
      preview.set([]);
      props.onClose();
      pushToast({
        title: t("settings.import.importDone", { count: String(count) }),
        severity: "success",
      });
      await props.onImported();
      triggerDataRefresh();
    } catch (err) {
      pushToast({
        title: t("common.saveFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      applying.set(false);
    }
  };

  return (
    <ToneDialog
      open={props.open}
      title={t("settings.import.exportTemplate")}
      widthClass="w-[540px]"
      testID="template-import-dialog"
      onClose={props.onClose}
      footer={
        <>
          <ToneButton variant="ghost" size="sm" label={t("common.cancel")} onPress={props.onClose} />
          <ToneButton
            variant="primary"
            size="sm"
            label={t("settings.import.applyImport", { count: String(selectedCount()) })}
            busy={applying()}
            disabled={selectedCount() === 0 || Boolean(props.readOnly)}
            testID="template-import-apply-btn"
            onPress={() => void handleApply()}
          />
        </>
      }
    >
      <ToneInput
        value={jsonInput()}
        placeholder='{"schema":"fdbase-config-template.v1","providers":[...]}'
        multiline={true}
        error={parseError()}
        inputClass="min-h-[88px] font-mono text-sm"
        testID="template-import-json-input"
        onChange={handleInput}
      />
      <If when={preview().length > 0}>
        <View class="gap-1.5">
          <Each of={preview()} key={(it) => String(it.index)}>
            {(entry) => {
              const opts = (): ImportMergeAction[] =>
                entry().conflictStatus === "conflict"
                  ? ["skip", "merge", "overwrite"]
                  : ["create", "skip"];
              return (
                <View style={G2} class="rounded-[10px] bg-surface p-2.5 flex-row items-center justify-between gap-2">
                  <View class="flex-row items-center gap-2 min-w-0 flex-1">
                    <Text class="text-base font-medium text-foreground truncate">
                      {entry().item.name}
                    </Text>
                    <ToneBadge
                      label={
                        entry().conflictStatus === "conflict"
                          ? t("settings.import.statusConflict")
                          : t("settings.import.statusNew")
                      }
                      tone={entry().conflictStatus === "conflict" ? "warning" : "success"}
                    />
                  </View>
                  <View class="flex-row gap-1 shrink-0">
                    <Each of={opts()} key={(a) => a}>
                      {(act) => (
                        <ToneButton
                          size="sm"
                          variant={entry().action === act() ? "primary" : "secondary"}
                          label={importActionLabel(act())}
                          onPress={() =>
                            preview.update((list) =>
                              list.map((x) =>
                                x.index === entry().index ? { ...x, action: act() } : x,
                              ),
                            )
                          }
                        />
                      )}
                    </Each>
                  </View>
                </View>
              );
            }}
          </Each>
        </View>
      </If>
    </ToneDialog>
  );
}
