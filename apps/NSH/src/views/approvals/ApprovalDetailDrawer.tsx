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
  onDecide: (item: UnifiedApprovalRecord, decision: "approved" | "rejected", note: string) => void;
}

export function ApprovalDetailDrawer(props: ApprovalDetailDrawerProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";
  const noteDraft = signal("");

  const handleDecision = (decision: "approved" | "rejected") => {
    const target = props.item();
    if (!target) return;
    const note = noteDraft().trim();
    props.onDecide(target, decision, note);
    noteDraft.set("");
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
            description={
              isZh()
                ? "点击左侧审批列表条目，查看完整上下文、工具参数预览并执行批准或拒绝。"
                : "Choose an item on the left to review context, inspect parameters, and approve or reject."
            }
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
              <Text class="text-xs text-ink-tertiary">{isZh() ? "工具 / 动作" : "Tool / Action"}</Text>
              <Text testID="approvals-detail-tool" class="text-xs font-mono font-medium text-foreground">
                {props.item()!.toolName}
              </Text>
            </View>
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-xs text-ink-tertiary">{isZh() ? "来源通道" : "Source"}</Text>
              <Text class="text-xs font-mono text-ink-secondary">
                {props.item()!.source === "local_shim"
                  ? isZh()
                    ? "本机 Shim HITL"
                    : "Local Shim HITL"
                  : isZh()
                    ? "L1 服务端审批网关"
                    : "L1 Server Gateway"}
              </Text>
            </View>
            <If when={Boolean(props.item()!.conversationId)}>
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-xs text-ink-tertiary">{isZh() ? "关联会话" : "Conversation"}</Text>
                <Text class="text-xs font-mono text-ink-secondary truncate">
                  {props.item()!.conversationId}
                </Text>
              </View>
            </If>
            <If when={Boolean(props.item()!.runId)}>
              <View class="flex-row items-center justify-between gap-2">
                <Text class="text-xs text-ink-tertiary">{isZh() ? "执行 Run ID" : "Run ID"}</Text>
                <Text class="text-xs font-mono text-ink-secondary truncate">
                  {props.item()!.runId}
                </Text>
              </View>
            </If>
          </View>

          {/* Full Parameter Payload Preview */}
          <View class="gap-1.5">
            <Text class="text-xs font-semibold text-ink-secondary">
              {isZh() ? "完整上下文与参数预览" : "Context & Parameters Preview"}
            </Text>
            <View
              testID="approvals-detail-payload"
              class="rounded-[12px] bg-background border border-border p-3"
            >
              <Text class="text-xs font-mono text-foreground leading-relaxed">
                {props.item()!.formattedPayload}
              </Text>
            </View>
          </View>

          {/* Existing Decision Note if decided */}
          <If when={Boolean(props.item()!.decisionNote)}>
            <View class="rounded-[10px] bg-tint-field px-3 py-2 gap-0.5">
              <Text class="text-xs font-medium text-ink-secondary">
                {isZh() ? "审批批注" : "Decision Note"}
              </Text>
              <Text testID="approvals-detail-decided-note" class="text-xs text-foreground">
                {props.item()!.decisionNote}
              </Text>
            </View>
          </If>

          {/* Decision Controls for Pending Approvals */}
          <If when={props.item()!.status === "pending"}>
            <View class="gap-3 pt-1 border-t border-border">
              <View class="gap-1">
                <Text class="text-xs font-medium text-ink-secondary">
                  {isZh() ? "审批批注（可选）" : "Review Note (optional)"}
                </Text>
                <ToneInput
                  testID="approvals-note-input"
                  value={noteDraft()}
                  placeholder={
                    isZh()
                      ? "输入批准条件或拒绝原因，将记入不可篡改审计日志..."
                      : "Add approval note or rejection reason for audit log..."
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
                  onPress={() => handleDecision("rejected")}
                />
                <ToneButton
                  testID="approvals-approve-btn"
                  variant="primary"
                  size="sm"
                  disabled={props.submitting()}
                  label={isZh() ? "批准执行" : "Approve"}
                  onPress={() => handleDecision("approved")}
                />
              </View>
            </View>
          </If>

          {/* High-risk advisory */}
          <If when={props.item()!.riskLevel === "high" && props.item()!.status === "pending"}>
            <View class="flex-row items-start gap-2 rounded-[10px] bg-destructive/10 border border-destructive/25 px-3 py-2">
              <ToneIcon name="alert-circle" size={14} class="tint-destructive shrink-0 mt-0.5" />
              <Text class="flex-1 text-xs text-foreground">
                {isZh()
                  ? "高危操作提示：批准前请核对目标路径、写入范围及参数预览，审批记录将写入 L1 审计日志。"
                  : "High-risk operation: verify target scope and parameters before approving. Recorded to L1 audit log."}
              </Text>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}
