/**
 * WorkflowTriggerDialog — Manual workflow trigger modal with custom JSON input validation
 * and optional idempotency key. Uses standalone signals per controlled `<Input>` + IME guard.
 */
import { type JSX, signal, Text, View } from "nsh";
import { t } from "../../lib/i18n";
import { ToneButton, ToneDialog, ToneInput } from "../../ui";
import { parseJsonObjectSafe } from "./workflowsModel";

export interface WorkflowTriggerDialogProps {
  open: () => boolean;
  workflowName: () => string;
  busy: () => boolean;
  onClose: () => void;
  onSubmit: (payload: {
    input_json: Record<string, unknown>;
    idempotency_key?: string;
  }) => void;
}

export function WorkflowTriggerDialog(props: WorkflowTriggerDialogProps): JSX.Element {
  return (
    <If when={props.open()}>
      <WorkflowTriggerDialogInner
        workflowName={props.workflowName}
        busy={props.busy}
        onClose={props.onClose}
        onSubmit={props.onSubmit}
      />
    </If>
  );
}

interface WorkflowTriggerDialogInnerProps {
  workflowName: () => string;
  busy: () => boolean;
  onClose: () => void;
  onSubmit: (payload: {
    input_json: Record<string, unknown>;
    idempotency_key?: string;
  }) => void;
}

function WorkflowTriggerDialogInner(props: WorkflowTriggerDialogInnerProps): JSX.Element {
  const inputJsonDraft = signal("{}");
  const idempotencyKeyDraft = signal("");
  const jsonError = signal<string | null>(null);

  const handleConfirm = () => {
    const parsed = parseJsonObjectSafe(inputJsonDraft());
    if (!parsed.ok) {
      jsonError.set(parsed.error);
      return;
    }
    jsonError.set(null);
    const key = idempotencyKeyDraft().trim();
    props.onSubmit({
      input_json: parsed.value,
      ...(key ? { idempotency_key: key } : {}),
    });
  };

  return (
    <ToneDialog
      open={true}
      testID="workflow-trigger-dialog"
      title={t("workflows.triggerDialogTitle")}
      description={t("workflows.triggerDialogDesc", { name: props.workflowName() })}
      widthClass="w-[500px]"
      showCloseButton={true}
      onClose={props.onClose}
      footer={
        <>
          <ToneButton
            testID="workflow-trigger-cancel-btn"
            variant="ghost"
            label={t("common.cancel")}
            disabled={props.busy()}
            onPress={props.onClose}
          />
          <ToneButton
            testID="workflow-trigger-submit-btn"
            variant="primary"
            label={t("workflows.runNow")}
            busy={props.busy()}
            onPress={handleConfirm}
          />
        </>
      }
    >
      <View class="gap-3">
        <ToneInput
          testID="workflow-trigger-json-input"
          label={t("workflows.triggerInputJsonLabel")}
          value={inputJsonDraft()}
          multiline={true}
          inputClass="font-mono min-h-[110px]"
          placeholder='{"amount": 500, "channel": "ops"}'
          error={jsonError()}
          onChange={(val) => {
            inputJsonDraft.set(val);
            if (jsonError()) {
              const check = parseJsonObjectSafe(val);
              jsonError.set(check.ok ? null : check.error);
            }
          }}
        />
        <ToneInput
          testID="workflow-trigger-idempotency-input"
          label={t("workflows.idempotencyKeyLabel")}
          value={idempotencyKeyDraft()}
          placeholder={t("workflows.idempotencyKeyPlaceholder")}
          onChange={(val) => idempotencyKeyDraft.set(val)}
        />
        <Text class="text-sm text-ink-tertiary">{t("workflows.triggerDialogHint")}</Text>
      </View>
    </ToneDialog>
  );
}
