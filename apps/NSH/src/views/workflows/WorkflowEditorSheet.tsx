/**
 * WorkflowEditorSheet — Create / Edit workflow drawer (`ToneSheet`) with trigger configuration
 * (manual / schedule cron / event type / webhook secret) and structured DAG step list editor.
 * Every controlled `<Input>` uses a standalone `signal("")` + CJK IME guard via `ToneInput`.
 */
import { type JSX, signal, Text, View } from "nsh";
import type {
  CreateWorkflowRequest,
  UpdateWorkflowRequest,
  WorkflowDefinitionSummary,
  WorkflowStepSpec,
  WorkflowTriggerKind,
} from "../../api/workflows";
import { t } from "../../lib/i18n";
import {
  ToneButton,
  ToneIcon,
  ToneInput,
  ToneSegmented,
  ToneSheet,
  ToneSwitch,
} from "../../ui";
import {
  ALL_TRIGGER_KINDS,
  parseJsonObjectSafe,
  parseOptionalJsonSafe,
  triggerKindLabel,
} from "./workflowsModel";
import {
  createBlankStepDraft,
  type EditableStepDraft,
  stepSpecToDraft,
  WorkflowStepEditorCard,
} from "./WorkflowStepEditorCard";

export interface WorkflowEditorSheetProps {
  open: () => boolean;
  spaceId: () => string;
  editingWorkflow: () => WorkflowDefinitionSummary | null;
  busy: () => boolean;
  onClose: () => void;
  onCreateSubmit: (req: CreateWorkflowRequest) => void;
  onUpdateSubmit: (workflowId: string, req: UpdateWorkflowRequest) => void;
}

export function WorkflowEditorSheet(props: WorkflowEditorSheetProps): JSX.Element {
  return (
    <If when={props.open()}>
      <WorkflowEditorSheetInner
        spaceId={props.spaceId}
        editingWorkflow={props.editingWorkflow}
        busy={props.busy}
        onClose={props.onClose}
        onCreateSubmit={props.onCreateSubmit}
        onUpdateSubmit={props.onUpdateSubmit}
      />
    </If>
  );
}

interface WorkflowEditorSheetInnerProps {
  spaceId: () => string;
  editingWorkflow: () => WorkflowDefinitionSummary | null;
  busy: () => boolean;
  onClose: () => void;
  onCreateSubmit: (req: CreateWorkflowRequest) => void;
  onUpdateSubmit: (workflowId: string, req: UpdateWorkflowRequest) => void;
}

function WorkflowEditorSheetInner(props: WorkflowEditorSheetInnerProps): JSX.Element {
  const editing = props.editingWorkflow();
  const initialTriggerCfg = editing?.trigger_config_json ?? {};
  const initialCron =
    typeof initialTriggerCfg.cron === "string"
      ? initialTriggerCfg.cron
      : typeof initialTriggerCfg.cron_expr === "string"
        ? initialTriggerCfg.cron_expr
        : "";
  const initialEvent =
    typeof initialTriggerCfg.event_type === "string"
      ? initialTriggerCfg.event_type
      : typeof initialTriggerCfg.event === "string"
        ? initialTriggerCfg.event
        : "";

  const nameDraft = signal(editing?.name ?? "");
  const descDraft = signal(editing?.description ?? "");
  const triggerKind = signal<WorkflowTriggerKind>(editing?.trigger_kind ?? "manual");
  const cronDraft = signal(initialCron);
  const eventTypeDraft = signal(initialEvent);
  const webhookSecretDraft = signal("");
  const enabledDraft = signal(editing ? editing.enabled : true);
  const stepsDraft = signal<EditableStepDraft[]>(
    editing && editing.steps.length > 0
      ? editing.steps.map(stepSpecToDraft)
      : [createBlankStepDraft(0)],
  );
  const formError = signal<string | null>(null);

  const triggerOptions = () =>
    ALL_TRIGGER_KINDS.map((kind) => ({
      value: kind,
      label: triggerKindLabel(kind),
      testID: `workflow-editor-trigger-${kind}`,
    }));

  const handlePatchStep = (uid: string, patch: Partial<EditableStepDraft>) => {
    stepsDraft.update((list) =>
      list.map((item) => (item.uid === uid ? { ...item, ...patch } : item)),
    );
  };

  const handleMoveStep = (uid: string, delta: -1 | 1) => {
    stepsDraft.update((list) => {
      const idx = list.findIndex((s) => s.uid === uid);
      if (idx < 0) return list;
      const target = idx + delta;
      if (target < 0 || target >= list.length) return list;
      const next = [...list];
      const [moved] = next.splice(idx, 1);
      next.splice(target, 0, moved);
      return next;
    });
  };

  const handleRemoveStep = (uid: string) => {
    stepsDraft.update((list) => (list.length <= 1 ? list : list.filter((s) => s.uid !== uid)));
  };

  const handleAddStep = () => {
    const current = stepsDraft();
    const prevKey = current.length > 0 ? current[current.length - 1].step_key.trim() : undefined;
    stepsDraft.set([...current, createBlankStepDraft(current.length, prevKey || undefined)]);
  };

  const handleSave = () => {
    const name = nameDraft().trim();
    if (!name) {
      formError.set(t("workflows.errorNameRequired"));
      return;
    }

    const rawSteps = stepsDraft();
    if (rawSteps.length === 0) {
      formError.set(t("workflows.errorStepsRequired"));
      return;
    }

    const seenKeys = new Set<string>();
    const parsedSteps: WorkflowStepSpec[] = [];

    for (let i = 0; i < rawSteps.length; i += 1) {
      const item = rawSteps[i];
      const stepKey = item.step_key.trim();
      const stepName = item.name.trim() || stepKey;
      if (!stepKey) {
        formError.set(t("workflows.errorStepKeyRequired", { index: i + 1 }));
        return;
      }
      if (seenKeys.has(stepKey)) {
        formError.set(t("workflows.errorDuplicateStepKey", { key: stepKey }));
        return;
      }
      seenKeys.add(stepKey);

      const cfgRes = parseJsonObjectSafe(item.config_text);
      if (!cfgRes.ok) {
        formError.set(t("workflows.errorStepConfigJson", { key: stepKey, error: cfgRes.error }));
        return;
      }
      const whenRes = parseOptionalJsonSafe(item.when_text);
      if (!whenRes.ok) {
        formError.set(t("workflows.errorStepWhenJson", { key: stepKey, error: whenRes.error }));
        return;
      }

      const dependsOn = item.depends_on_csv
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);

      const timeoutNum = item.timeout_secs_text.trim()
        ? Number(item.timeout_secs_text.trim())
        : null;
      const retriesNum = item.max_retries_text.trim()
        ? Number(item.max_retries_text.trim())
        : null;

      parsedSteps.push({
        step_key: stepKey,
        name: stepName,
        kind: item.kind,
        depends_on: dependsOn,
        requires_approval: item.requires_approval,
        config_json: cfgRes.value,
        ...(whenRes.value !== undefined ? { when: whenRes.value } : {}),
        ...(timeoutNum !== null && Number.isFinite(timeoutNum) && timeoutNum > 0
          ? { timeout_secs: Math.round(timeoutNum) }
          : {}),
        ...(retriesNum !== null && Number.isFinite(retriesNum) && retriesNum >= 0
          ? { max_retries: Math.round(retriesNum) }
          : {}),
        continue_on_error: item.continue_on_error,
      });
    }

    const kind = triggerKind();
    const triggerConfig: Record<string, unknown> = {};
    if (kind === "schedule") {
      const cron = cronDraft().trim();
      if (!cron) {
        formError.set(t("workflows.errorCronRequired"));
        return;
      }
      triggerConfig.cron = cron;
    } else if (kind === "event") {
      const evt = eventTypeDraft().trim();
      if (!evt) {
        formError.set(t("workflows.errorEventRequired"));
        return;
      }
      triggerConfig.event_type = evt;
    }

    const secret = webhookSecretDraft().trim();
    formError.set(null);

    if (editing) {
      props.onUpdateSubmit(editing.id, {
        name,
        description: descDraft().trim(),
        trigger_kind: kind,
        trigger_config_json: triggerConfig,
        steps: parsedSteps,
        enabled: enabledDraft(),
        ...(kind === "webhook" && secret ? { webhook_secret: secret } : {}),
      });
    } else {
      props.onCreateSubmit({
        space_id: props.spaceId(),
        name,
        description: descDraft().trim(),
        trigger_kind: kind,
        trigger_config_json: triggerConfig,
        steps: parsedSteps,
        enabled: enabledDraft(),
        ...(kind === "webhook" && secret ? { webhook_secret: secret } : {}),
      });
    }
  };

  return (
    <ToneSheet
      open={true}
      side="right"
      widthClass="w-[560px]"
      title={editing ? t("workflows.editTitle") : t("workflows.createTitle")}
      subtitle={
        editing
          ? t("workflows.editSubtitle", { version: editing.version })
          : t("workflows.createSubtitle")
      }
      onClose={props.onClose}
      footer={
        <>
          <ToneButton
            testID="workflow-editor-cancel-btn"
            variant="ghost"
            label={t("common.cancel")}
            disabled={props.busy()}
            onPress={props.onClose}
          />
          <ToneButton
            testID="workflow-editor-save-btn"
            variant="primary"
            label={editing ? t("common.save") : t("common.create")}
            busy={props.busy()}
            onPress={handleSave}
          />
        </>
      }
    >
      <View testID="workflow-editor-sheet" class="gap-4">
        <If when={Boolean(formError())}>
          <View
            testID="workflow-editor-error"
            class="rounded-[10px] bg-destructive/10 px-3 py-2 flex-row items-center gap-2"
          >
            <ToneIcon name="alert-circle" size={14} class="tint-destructive shrink-0" />
            <Text class="text-sm text-destructive flex-1">{formError() ?? ""}</Text>
          </View>
        </If>

        {/* Basic Info */}
        <View class="gap-3">
          <ToneInput
            testID="workflow-editor-name-input"
            label={t("workflows.nameLabel")}
            value={nameDraft()}
            placeholder={t("workflows.namePlaceholder")}
            onChange={(val) => nameDraft.set(val)}
          />
          <ToneInput
            testID="workflow-editor-desc-input"
            label={t("workflows.descriptionLabel")}
            value={descDraft()}
            placeholder={t("workflows.descriptionPlaceholder")}
            onChange={(val) => descDraft.set(val)}
          />
          <View class="flex-row items-center justify-between pt-0.5">
            <Text class="text-base font-medium text-ink-secondary">
              {t("workflows.enabledLabel")}
            </Text>
            <ToneSwitch
              testID="workflow-editor-enabled-switch"
              size="sm"
              checked={enabledDraft()}
              accessibilityLabel={t("workflows.enabledLabel")}
              onChange={(checked) => enabledDraft.set(checked)}
            />
          </View>
        </View>

        {/* Trigger Configuration */}
        <View class="gap-2.5 pt-2 border-t border-border">
          <Text class="text-base font-semibold text-foreground">
            {t("workflows.triggerSectionTitle")}
          </Text>
          <ToneSegmented
            testID="workflow-editor-trigger-segmented"
            items={triggerOptions()}
            value={triggerKind}
            onChange={(val) => triggerKind.set(val)}
          />
          <If when={triggerKind() === "schedule"}>
            <ToneInput
              testID="workflow-editor-cron-input"
              label={t("workflows.cronLabel")}
              value={cronDraft()}
              placeholder="0 9 * * 1-5"
              inputClass="font-mono"
              onChange={(val) => cronDraft.set(val)}
            />
          </If>
          <If when={triggerKind() === "event"}>
            <ToneInput
              testID="workflow-editor-event-input"
              label={t("workflows.eventTypeLabel")}
              value={eventTypeDraft()}
              placeholder="tables.row.created"
              inputClass="font-mono"
              onChange={(val) => eventTypeDraft.set(val)}
            />
          </If>
          <If when={triggerKind() === "webhook"}>
            <ToneInput
              testID="workflow-editor-webhook-secret-input"
              label={t("workflows.webhookSecretLabel")}
              value={webhookSecretDraft()}
              masked={true}
              revealToggle={true}
              placeholder={
                editing?.has_webhook_secret
                  ? t("workflows.webhookSecretKeepPlaceholder")
                  : t("workflows.webhookSecretPlaceholder")
              }
              onChange={(val) => webhookSecretDraft.set(val)}
            />
          </If>
        </View>

        {/* DAG Steps Editor */}
        <View class="gap-2.5 pt-2 border-t border-border">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-base font-semibold text-foreground">
              {t("workflows.stepsSectionTitle", { count: stepsDraft().length })}
            </Text>
            <ToneButton
              testID="workflow-editor-add-step-btn"
              variant="secondary"
              size="sm"
              label={t("workflows.addStep")}
              onPress={handleAddStep}
            >
              <ToneIcon name="plus" size={13} class="tint-foreground" />
            </ToneButton>
          </View>

          <View class="gap-2.5">
            <Each of={stepsDraft()} key={(s) => s.uid}>
              {(step, idx) => (
                <WorkflowStepEditorCard
                  draft={step}
                  index={idx}
                  total={() => stepsDraft().length}
                  onPatch={handlePatchStep}
                  onMove={handleMoveStep}
                  onRemove={handleRemoveStep}
                />
              )}
            </Each>
          </View>
        </View>
      </View>
    </ToneSheet>
  );
}
