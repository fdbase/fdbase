/**
 * MemoryInlineDreamApprovalCard — M6 inline Dreaming batch HITL approval card in ChatStreamPane.
 * Supports select-all, per-item toggle, partial/full approval, and reject-all.
 */
import { computed, type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import type { DreamBatchApprovalPayload, MemoryDreamProposal } from "../../lib/types";
import { G2, MOTION, ToneBadge, ToneButton } from "../../ui";

export interface MemoryInlineDreamApprovalCardProps {
  batch: DreamBatchApprovalPayload;
  onDecide: (
    approvalId: string,
    decision: "approved" | "rejected",
    selectedProposalIds: string[],
    runId?: string,
    totalProposalCount?: number,
  ) => void | Promise<void>;
}

function actionBadgeLabel(action: MemoryDreamProposal["action"]): string {
  if (action === "update") return "更新";
  if (action === "move_cold") return "迁冷层";
  if (action === "retire") return "归档";
  return "新增";
}

export function MemoryInlineDreamApprovalCard(
  props: MemoryInlineDreamApprovalCardProps,
): JSX.Element {
  const selectedIds = signal<Set<string>>(
    new Set(props.batch.proposals.map((p) => p.id)),
  );
  const submitting = signal<boolean>(false);

  const isPending = () => props.batch.status === "pending";
  const allSelected = computed(
    () =>
      props.batch.proposals.length > 0 &&
      selectedIds().size === props.batch.proposals.length,
  );

  const toggleAll = () => {
    if (allSelected()) {
      selectedIds.set(new Set());
    } else {
      selectedIds.set(new Set(props.batch.proposals.map((p) => p.id)));
    }
  };

  const toggleOne = (id: string) => {
    selectedIds.update((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const submit = async (decision: "approved" | "rejected") => {
    submitting.set(true);
    try {
      const ids = decision === "approved" ? Array.from(selectedIds()) : [];
      await Promise.resolve(
        props.onDecide(
          props.batch.approval_id,
          decision,
          ids,
          props.batch.run_id,
          props.batch.proposals.length,
        ),
      );
    } finally {
      submitting.set(false);
    }
  };

  return (
    <View
      testID={`dream-batch-card-${props.batch.approval_id}`}
      style={G2}
      class="w-full rounded-[14px] bg-panel border border-outline px-3.5 py-2.5 gap-2"
    >
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <View
            class={`w-2 h-2 rounded-full shrink-0 ${
              props.batch.status === "pending"
                ? "bg-warning"
                : props.batch.status === "approved"
                  ? "bg-added"
                  : "bg-destructive"
            }`}
          />
          <Text class="text-base font-medium text-foreground truncate">
            {props.batch.title}
          </Text>
          <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
            {`${props.batch.proposals.length} 条提案`}
          </Text>
        </View>
        <ToneBadge
          label={
            props.batch.status === "pending"
              ? t("agent.approval.pending")
              : props.batch.status === "approved"
                ? t("agent.approval.approved")
                : t("agent.approval.rejected")
          }
          tone={props.batch.status === "pending" ? "warning" : "neutral"}
        />
      </View>

      <If when={isPending()}>
        <View class="flex-row items-center justify-between">
          <Button
            testID={`dream-batch-select-all-${props.batch.approval_id}`}
            style={MOTION.press}
            class="flex-row items-center gap-1.5 px-1 py-0.5 rounded-[6px] hover:bg-tint-field"
            onPress={toggleAll}
          >
            <View
              class={`w-3.5 h-3.5 rounded-[4px] border items-center justify-center ${
                allSelected() ? "border-primary bg-primary" : "border-outline bg-background"
              }`}
            >
              <If when={allSelected()}>
                <Text class="text-xs font-medium text-primary-foreground">✓</Text>
              </If>
            </View>
            <Text class="text-base text-ink-secondary">{t("memory.inline.dreamSelectAll")}</Text>
          </Button>
          <Text class="text-xs text-ink-tertiary tabular-nums">
            {`已选 ${selectedIds().size}/${props.batch.proposals.length}`}
          </Text>
        </View>
      </If>

      {/* Flattened horizontal-divider list (zero nested card borders) */}
      <View class="border-t border-border/70">
        <Each of={props.batch.proposals} key={(p) => p.id}>
          {(prop) => {
            const checked = () => selectedIds().has(prop().id);
            return (
              <View
                testID={`dream-proposal-${prop().id}`}
                class="border-b border-border/60 py-1.5 gap-0.5"
              >
                <View class="flex-row items-center gap-1.5">
                  <Button
                    testID={`dream-proposal-toggle-${prop().id}`}
                    disabled={!isPending()}
                    style={MOTION.press}
                    class="flex-row items-center gap-1.5 flex-1 min-w-0"
                    onPress={() => {
                      if (isPending()) toggleOne(prop().id);
                    }}
                  >
                    <If when={isPending()}>
                      <View
                        class={`w-3.5 h-3.5 rounded-[4px] border items-center justify-center shrink-0 ${
                          checked()
                            ? "border-primary bg-primary"
                            : "border-outline bg-background"
                        }`}
                      >
                        <If when={checked()}>
                          <Text class="text-xs font-medium text-primary-foreground">✓</Text>
                        </If>
                      </View>
                    </If>
                    <ToneBadge label={actionBadgeLabel(prop().action)} tone="neutral" />
                    <ToneBadge
                      label={
                        prop().tier === "hot_index"
                          ? t("memory.tier.hot_index")
                          : t("memory.tier.cold_note")
                      }
                      tone={prop().tier === "hot_index" ? "accent" : "neutral"}
                    />
                    <Text class="text-sm font-mono text-ink-tertiary truncate">
                      {prop().topic_path}
                    </Text>
                  </Button>
                </View>

                <Text class="text-base text-foreground leading-snug pl-5">{prop().content}</Text>

                <If when={Boolean(prop().verbatim_quote)}>
                  <Text class="text-sm text-ink-tertiary truncate pl-5">
                    {`${t("memory.inline.dreamQuoteLabel")}：「${prop().verbatim_quote}」`}
                  </Text>
                </If>
              </View>
            );
          }}
        </Each>
      </View>

      <If when={isPending()}>
        <View class="flex-row items-center justify-end gap-2 pt-0.5">
          <ToneButton
            label={t("memory.inline.dreamRejectAll")}
            variant="ghost"
            size="sm"
            disabled={submitting()}
            testID={`dream-batch-reject-${props.batch.approval_id}`}
            onPress={() => void submit("rejected")}
          />
          <ToneButton
            label={t("memory.inline.dreamApproveSelected", {
              count: String(selectedIds().size),
            })}
            variant="primary"
            size="sm"
            busy={submitting()}
            disabled={selectedIds().size === 0}
            testID={`dream-batch-approve-${props.batch.approval_id}`}
            onPress={() => void submit("approved")}
          />
        </View>
      </If>
    </View>
  );
}
