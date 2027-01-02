/**
 * WorkflowStepEditorCard — Individual DAG step editor card inside `WorkflowEditorSheet`.
 * Every controlled `<ToneInput>` owns a standalone `signal("")` with built-in CJK IME guard.
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type { WorkflowStepKind, WorkflowStepSpec } from "../../api/workflows";
import { t } from "../../lib/i18n";
import {
  G2,
  MOTION,
  resolveMotionStyle,
  ToneBadge,
  ToneIcon,
  ToneInput,
  ToneSwitch,
} from "../../ui";
import {
  ALL_STEP_KINDS,
  defaultConfigForStepKind,
  parseJsonObjectSafe,
  parseOptionalJsonSafe,
  stepKindLabel,
} from "./workflowsModel";

export interface EditableStepDraft {
  uid: string;
  step_key: string;
  name: string;
  kind: WorkflowStepKind;
  depends_on_csv: string;
  requires_approval: boolean;
  continue_on_error: boolean;
  when_text: string;
  config_text: string;
  timeout_secs_text: string;
  max_retries_text: string;
}

let stepUidCounter = 1;

function nextStepUid(): string {
  stepUidCounter += 1;
  return `wf-step-${stepUidCounter}`;
}

export function stepSpecToDraft(spec: WorkflowStepSpec): EditableStepDraft {
  return {
    uid: nextStepUid(),
    step_key: spec.step_key,
    name: spec.name,
    kind: spec.kind,
    depends_on_csv: (spec.depends_on ?? []).join(", "),
    requires_approval: Boolean(spec.requires_approval),
    continue_on_error: Boolean(spec.continue_on_error),
    when_text:
      spec.when !== undefined && spec.when !== null ? JSON.stringify(spec.when, null, 2) : "",
    config_text: JSON.stringify(spec.config_json ?? {}, null, 2),
    timeout_secs_text: typeof spec.timeout_secs === "number" ? String(spec.timeout_secs) : "",
    max_retries_text: typeof spec.max_retries === "number" ? String(spec.max_retries) : "",
  };
}

export function createBlankStepDraft(index: number, previousKey?: string): EditableStepDraft {
  const kind: WorkflowStepKind = index === 0 ? "compute" : "notify";
  return {
    uid: nextStepUid(),
    step_key: `step_${index + 1}`,
    name:
      index === 0
        ? t("workflows.defaultStepName1")
        : t("workflows.defaultStepNameN", { index: index + 1 }),
    kind,
    depends_on_csv: previousKey ?? "",
    requires_approval: false,
    continue_on_error: false,
    when_text: "",
    config_text: JSON.stringify(defaultConfigForStepKind(kind), null, 2),
    timeout_secs_text: "",
    max_retries_text: "",
  };
}

export interface WorkflowStepEditorCardProps {
  draft: () => EditableStepDraft;
  index: () => number;
  total: () => number;
  onPatch: (uid: string, patch: Partial<EditableStepDraft>) => void;
  onMove: (uid: string, delta: -1 | 1) => void;
  onRemove: (uid: string) => void;
}

export function WorkflowStepEditorCard(props: WorkflowStepEditorCardProps): JSX.Element {
  const initial = props.draft();
  const keyDraft = signal(initial.step_key);
  const nameDraft = signal(initial.name);
  const depsDraft = signal(initial.depends_on_csv);
  const whenDraft = signal(initial.when_text);
  const configDraft = signal(initial.config_text);
  const timeoutDraft = signal(initial.timeout_secs_text);
  const retriesDraft = signal(initial.max_retries_text);
  const configErr = signal<string | null>(null);
  const whenErr = signal<string | null>(null);

  const uid = () => props.draft().uid;
  const kind = () => props.draft().kind;

  return (
    <View
      testID={`workflow-editor-step-${props.index()}`}
      style={G2}
      class="rounded-[12px] bg-surface p-3 gap-2.5"
    >
      {/* Step Header Row: index + reorder + delete */}
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-2 min-w-0">
          <ToneBadge label={`#${props.index() + 1}`} tone="neutral" />
          <Text class="text-sm font-mono text-ink-secondary truncate">
            {keyDraft() || t("workflows.stepKeyPlaceholder")}
          </Text>
        </View>
        <View class="flex-row items-center gap-1 shrink-0">
          <Button
            testID={`workflow-editor-step-up-${props.index()}`}
            accessibilityLabel={t("workflows.moveStepUp")}
            disabled={props.index() === 0}
            style={resolveMotionStyle(MOTION.press)}
            onPress={() => props.onMove(uid(), -1)}
            class="h-7 w-7 rounded-[8px] items-center justify-center hover:bg-tint-field active:scale-[0.95]"
          >
            <ToneIcon
              name="arrow-up"
              size={13}
              class={props.index() === 0 ? "tint-ink-tertiary" : "tint-ink-secondary"}
            />
          </Button>
          <Button
            testID={`workflow-editor-step-down-${props.index()}`}
            accessibilityLabel={t("workflows.moveStepDown")}
            disabled={props.index() >= props.total() - 1}
            style={resolveMotionStyle(MOTION.press)}
            onPress={() => props.onMove(uid(), 1)}
            class="h-7 w-7 rounded-[8px] items-center justify-center hover:bg-tint-field active:scale-[0.95]"
          >
            <ToneIcon
              name="arrow-down"
              size={13}
              class={
                props.index() >= props.total() - 1
                  ? "tint-ink-tertiary"
                  : "tint-ink-secondary"
              }
            />
          </Button>
          <Button
            testID={`workflow-editor-step-remove-${props.index()}`}
            accessibilityLabel={t("workflows.removeStep")}
            disabled={props.total() <= 1}
            style={resolveMotionStyle(MOTION.press)}
            onPress={() => props.onRemove(uid())}
            class="h-7 w-7 rounded-[8px] items-center justify-center hover:bg-tint-field active:scale-[0.95]"
          >
            <ToneIcon
              name="trash-2"
              size={13}
              class={props.total() <= 1 ? "tint-ink-tertiary" : "tint-destructive"}
            />
          </Button>
        </View>
      </View>

      {/* Step Key + Step Name */}
      <View class="flex-row gap-2">
        <View class="flex-1">
          <ToneInput
            testID={`workflow-editor-step-key-${props.index()}`}
            label={t("workflows.stepKeyLabel")}
            value={keyDraft()}
            placeholder="step_1"
            inputClass="font-mono"
            onChange={(val) => {
              keyDraft.set(val);
              props.onPatch(uid(), { step_key: val });
            }}
          />
        </View>
        <View class="flex-1">
          <ToneInput
            testID={`workflow-editor-step-name-${props.index()}`}
            label={t("workflows.stepNameLabel")}
            value={nameDraft()}
            placeholder={t("workflows.stepNamePlaceholder")}
            onChange={(val) => {
              nameDraft.set(val);
              props.onPatch(uid(), { name: val });
            }}
          />
        </View>
      </View>

      {/* Step Kind Picker (8 kinds) */}
      <View class="gap-1">
        <Text class="text-base font-medium text-ink-secondary">{t("workflows.stepKindLabel")}</Text>
        <View class="flex-row flex-wrap gap-1">
          <Each of={ALL_STEP_KINDS} key={(k) => k}>
            {(k) => {
              const active = () => kind() === k();
              return (
                <Button
                  testID={`workflow-editor-step-kind-${props.index()}-${k()}`}
                  selected={active()}
                  style={resolveMotionStyle(MOTION.press)}
                  onPress={() => {
                    const nextKind = k();
                    const prevDefault = JSON.stringify(defaultConfigForStepKind(kind()), null, 2);
                    const shouldReplaceConfig =
                      configDraft().trim() === "" ||
                      configDraft().trim() === "{}" ||
                      configDraft().trim() === prevDefault;
                    if (shouldReplaceConfig) {
                      const nextCfg = JSON.stringify(defaultConfigForStepKind(nextKind), null, 2);
                      configDraft.set(nextCfg);
                      configErr.set(null);
                      props.onPatch(uid(), { kind: nextKind, config_text: nextCfg });
                    } else {
                      props.onPatch(uid(), { kind: nextKind });
                    }
                  }}
                  class={`min-h-7 py-1 px-2.5 rounded-[6px] items-center justify-center active:scale-[0.97] ${
                    active() ? "bg-tint-strong" : "bg-tint-field hover:bg-tint-strong"
                  }`}
                >
                  <Text
                    class={`text-sm ${
                      active() ? "font-medium text-foreground" : "text-ink-secondary"
                    }`}
                  >
                    {stepKindLabel(k())}
                  </Text>
                </Button>
              );
            }}
          </Each>
        </View>
      </View>

      {/* Depends On + Timeout / Retries */}
      <View class="flex-row gap-2">
        <View class="flex-1">
          <ToneInput
            testID={`workflow-editor-step-deps-${props.index()}`}
            label={t("workflows.dependsOnInputLabel")}
            value={depsDraft()}
            placeholder="step_1, step_2"
            inputClass="font-mono"
            onChange={(val) => {
              depsDraft.set(val);
              props.onPatch(uid(), { depends_on_csv: val });
            }}
          />
        </View>
        <View class="w-[84px]">
          <ToneInput
            testID={`workflow-editor-step-timeout-${props.index()}`}
            label={t("workflows.timeoutLabel")}
            value={timeoutDraft()}
            placeholder="30"
            inputClass="font-mono"
            onChange={(val) => {
              timeoutDraft.set(val);
              props.onPatch(uid(), { timeout_secs_text: val });
            }}
          />
        </View>
        <View class="w-[76px]">
          <ToneInput
            testID={`workflow-editor-step-retries-${props.index()}`}
            label={t("workflows.retriesLabel")}
            value={retriesDraft()}
            placeholder="0"
            inputClass="font-mono"
            onChange={(val) => {
              retriesDraft.set(val);
              props.onPatch(uid(), { max_retries_text: val });
            }}
          />
        </View>
      </View>

      {/* Approval & Continue-on-error Toggles */}
      <View class="flex-row items-center justify-between gap-4 pt-0.5">
        <View class="flex-row items-center gap-2">
          <ToneSwitch
            testID={`workflow-editor-step-approval-${props.index()}`}
            size="sm"
            checked={props.draft().requires_approval}
            accessibilityLabel={t("workflows.requiresApprovalLabel")}
            onChange={(checked) => props.onPatch(uid(), { requires_approval: checked })}
          />
          <Text class="text-base text-foreground">{t("workflows.requiresApprovalLabel")}</Text>
        </View>
        <View class="flex-row items-center gap-2">
          <ToneSwitch
            testID={`workflow-editor-step-continue-${props.index()}`}
            size="sm"
            checked={props.draft().continue_on_error}
            accessibilityLabel={t("workflows.continueOnErrorBadge")}
            onChange={(checked) => props.onPatch(uid(), { continue_on_error: checked })}
          />
          <Text class="text-base text-ink-secondary">{t("workflows.continueOnErrorBadge")}</Text>
        </View>
      </View>

      {/* Optional `when` Branch Guard JSON */}
      <ToneInput
        testID={`workflow-editor-step-when-${props.index()}`}
        label={t("workflows.whenConditionLabel")}
        value={whenDraft()}
        placeholder='{"step": "check", "branch": "true"}'
        inputClass="font-mono"
        error={whenErr()}
        onChange={(val) => {
          whenDraft.set(val);
          const check = parseOptionalJsonSafe(val);
          whenErr.set(check.ok ? null : check.error);
          props.onPatch(uid(), { when_text: val });
        }}
      />

      {/* Step Config JSON with Live Validation */}
      <ToneInput
        testID={`workflow-editor-step-config-${props.index()}`}
        label={t("workflows.stepConfigJsonLabel")}
        value={configDraft()}
        multiline={true}
        inputClass="font-mono min-h-[76px]"
        placeholder="{}"
        error={configErr()}
        onChange={(val) => {
          configDraft.set(val);
          const check = parseJsonObjectSafe(val);
          configErr.set(check.ok ? null : check.error);
          props.onPatch(uid(), { config_text: val });
        }}
      />
    </View>
  );
}
