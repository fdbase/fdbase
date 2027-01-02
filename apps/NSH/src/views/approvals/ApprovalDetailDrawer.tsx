/**
 * ApprovalDetailDrawer — Context & parameter inspector with decision note input
 * and one-click Approve / Reject controls.
 */
import { type JSX, signal, Text, View } from "nsh";
import { resolvedLocale } from "../../lib/i18n";
import { G2, ToneBadge, ToneButton, ToneEmpty, ToneIcon, ToneInput } from "../../ui";
import {
  categoryLabel,
  riskLabel,
  statusLabel,
  type UnifiedApprovalRecord,
} from "./approvalsModel";

export interface ApprovalDetailDrawerProps {
  item: () => UnifiedApprovalRecord | null;
  submitting: () => boolean;
  onDecide: (
    item: UnifiedApprovalRecord,
    decision: "approved" | "rejected",
    note: string,
  ) => Promise<boolean> | boolean;
}

export function ApprovalDetailDrawer(props: ApprovalDetailDrawerProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  const noteDraft = signal("");

  const handleDecision = async (decision: "approved" | "rejected") => {
    const target = props.item();
    if (!target || props.submitting()) return;
    const note = noteDraft().trim();
    const ok = await props.onDecide(target, decision, note);
    if (ok) {
      noteDraft.set("");
    }
  };

  return (
    <View
      testID="approvals-detail-panel"
      style={G2}
      class="w-[420px] shrink-0 rounded-[16px] bg-surface border border-border p-4 gap-4"
    >
      <If
        when={props.item() !== null}
        else={
          <ToneEmpty
            title={isZh() ? "选择一条审批单查看详情" : "Select an approval to inspect"}
          />
        }
      >
        <View class="gap-4">
          {/* Header & Badges */}
          <View class="gap-2">
            <View class="flex-row items-center gap-1.5 flex-wrap">
              <ToneBadge
                label={categoryLabel(props.item()!.category, isZh())}
                tone="accent"
              />
              <ToneBadge
                label={riskLabel(props.item()!.riskLevel, isZh())}
                tone={
                  props.item()!.riskLevel === "high"
                    ? "danger"
                    : props.item()!.riskLevel === "medium"
                      ? "warning"
                      : "neutral"
                }
              />
              <ToneBadge
                label={statusLabel(props.item()!.status, isZh())}
                tone={
                  props.item()!.status === "approved"
                    ? "success"
                    : props.item()!.status === "rejected"
                      ? "danger"
                      : "warning"
                }
              />
            </View>
            <Text testID="approvals-detail-title" class="text-lg font-semibold text-foreground">
              {props.item()!.title}
            </Text>
          </View>

          {/* Context Metadata */}
          <View class="rounded-[12px] bg-background border border-border p-3 gap-2">
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-sm text-ink-tertiary">{isZh() ? "工具 / 动作" : "Tool / Action"}</Text>
              <Text testID="approvals-detail-tool" class="text-base font-mono font-medium text-foreground">
                {props.item()!.toolName}
              </Text>
            </View>
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-sm text-ink-tertiary">{isZh() ? "来源通道" : "Source"}</Text>
              <Text class="text-base font-mono text-ink-secondary">
                {props.item()!.source === "local_shim"
                  ? isZh()
                    ? "本机 Shim HITL"
                    : "Local Shim HITL"
                  : isZh()
                    ? "服务端审批"
                    : "Server"}
              </Text>
            </View>
            <If when={Boolean(props.item()!.conversationId)}>
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-sm text-ink-tertiary">{isZh() ? "关联会话" : "Conversation"}</Text>
                <Text class="text-xs font-mono text-ink-secondary truncate">
                  {props.item()!.conversationId}
                </Text>
              </View>
            </If>
            <If when={Boolean(props.item()!.runId)}>
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-sm text-ink-tertiary">{isZh() ? "执行 Run ID" : "Run ID"}</Text>
                <Text class="text-xs font-mono text-ink-secondary truncate">
                  {props.item()!.runId}
                </Text>
              </View>
            </If>
          </View>

          {/* Full Parameter Payload Preview */}
          <View class="gap-1.5">
            <Text class="text-base font-semibold text-foreground">
              {isZh() ? "参数预览" : "Parameters"}
            </Text>
            <View
              testID="approvals-detail-payload"
              class="rounded-[12px] bg-background border border-border p-3"
            >
              <Text class="text-sm font-mono text-foreground leading-relaxed">
                {props.item()!.formattedPayload}
              </Text>
            </View>
          </View>

          {/* Existing Decision Note if decided */}
          <If when={Boolean(props.item()!.decisionNote)}>
            <View class="rounded-[10px] bg-tint-field px-3 py-2 gap-0.5">
              <Text class="text-sm font-medium text-ink-secondary">
                {isZh() ? "审批批注" : "Decision Note"}
              </Text>
              <Text testID="approvals-detail-decided-note" class="text-base text-foreground">
                {props.item()!.decisionNote}
              </Text>
            </View>
          </If>

          {/* Decision Controls for Pending Approvals */}
          <If when={props.item()!.status === "pending"}>
            <View class="gap-3 pt-1 border-t border-border">
              <View class="gap-1">
                <Text class="text-base font-medium text-ink-secondary">
                  {isZh() ? "审批批注（可选）" : "Review Note (optional)"}
                </Text>
                <ToneInput
                  testID="approvals-note-input"
                  value={noteDraft()}
                  placeholder={
                    isZh()
                      ? "批准条件或拒绝原因..."
                      : "Approval note or rejection reason..."
                  }
                  onChange={(val) => noteDraft.set(val)}
                />
              </View>

              <View class="flex-row items-center justify-end gap-2">
                <ToneButton
                  testID="approvals-reject-btn"
                  variant="danger"
                  size="sm"
                  disabled={props.submitting()}
                  label={isZh() ? "拒绝" : "Reject"}
                  onPress={() => void handleDecision("rejected")}
                />
                <ToneButton
                  testID="approvals-approve-btn"
                  variant="primary"
                  size="sm"
                  disabled={props.submitting()}
                  label={isZh() ? "批准执行" : "Approve"}
                  onPress={() => void handleDecision("approved")}
                />
              </View>
            </View>
          </If>

          {/* High-risk advisory */}
          <If when={props.item()!.riskLevel === "high" && props.item()!.status === "pending"}>
            <View class="flex-row items-start gap-2 rounded-[10px] bg-destructive/10 border border-destructive/25 px-3 py-2">
              <ToneIcon name="alert-circle" size={14} class="tint-destructive shrink-0 mt-0.5" />
              <Text class="flex-1 text-sm text-foreground">
                {isZh()
                  ? "高危操作：批准前请核对目标路径、写入范围与参数。"
                  : "High-risk operation: verify target scope and parameters before approving."}
              </Text>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}
