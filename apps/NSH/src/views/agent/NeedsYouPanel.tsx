/**
 * NeedsYouPanel — Unified "需要我处理 (Needs You)" aggregator view inside AI Hub (ADR-0008 §5).
 *
 * Consolidates pending HITL approvals (chat/bots/workflows, honoring `allow_always_stripped`),
 * blocked worker sub-conversations, and waiting workflow runs into a single calm surface.
 */
import { type JSX, Scroll, Text, View } from "nsh";
import type { NeedsYouResponse, WorkerConversationSummary } from "../../lib/agentHubTypes";
import { resolvedLocale } from "../../lib/i18n";
import type { ApprovalItem } from "../../lib/types";
import { ToneButton, ToneEmpty, ToneIcon } from "../../ui";
import { HitlApprovalCard } from "./HitlApprovalCard";
import { G2 } from "./motionPresets";
import { formatApprovalPayloadWithRedaction, formatApprovalPresentation } from "./zcodeChatModel";

export interface NeedsYouPanelProps {
  data: NeedsYouResponse | null;
  fallbackApprovals: ApprovalItem[];
  fallbackBlockedWorkers: WorkerConversationSummary[];
  loading: boolean;
  onRefresh: () => void;
  onBackToChat: () => void;
  onDecideApproval: (approval: ApprovalItem, decision: "approved" | "rejected") => void;
  onOpenWorker: (convId: string) => void;
  onOpenWorkflowRun: (workflowId: string, runId: string) => void;
}

export function NeedsYouPanel(props: NeedsYouPanelProps): JSX.Element {
  const isZh = () => resolvedLocale() === "zh-CN";

  const approvals = () =>
    props.data
      ? props.data.pending_approvals
      : props.fallbackApprovals
          .filter((a) => a.status === "pending")
          .map((approval) => ({
            approval,
            source: "chat",
            allow_always_stripped: Boolean(approval.allow_always_stripped),
            held_ceiling: null,
          }));

  const blockedWorkers = () =>
    props.data ? props.data.blocked_workers : props.fallbackBlockedWorkers;

  const waitingWorkflows = () => props.data?.waiting_workflows ?? [];

  const isEmpty = () =>
    approvals().length === 0 && blockedWorkers().length === 0 && waitingWorkflows().length === 0;

  return (
    <View testID="agent-needs-you-panel" class="flex-1 bg-background flex-col min-w-[360px]">
      <View class="h-[52px] px-5 border-b border-border flex-row items-center justify-between gap-3 shrink-0">
        <View class="flex-row items-center gap-2 min-w-0">
          <View class="w-2 h-2 rounded-full bg-warning shrink-0" />
          <Text class="text-lg font-semibold text-foreground truncate">
            {isZh() ? "需要我处理" : "Needs You"}
          </Text>
        </View>
        <View class="flex-row items-center gap-2 shrink-0">
          <ToneButton
            variant="ghost"
            size="sm"
            testID="needs-you-refresh-btn"
            disabled={props.loading}
            label={isZh() ? "刷新" : "Refresh"}
            onPress={props.onRefresh}
          />
          <ToneButton
            variant="secondary"
            size="sm"
            testID="needs-you-back-chat-btn"
            label={isZh() ? "返回对话" : "Back to Chat"}
            onPress={props.onBackToChat}
          />
        </View>
      </View>

      <Scroll class="flex-1" contentClass="px-6 py-5 items-center">
        <View class="w-full max-w-[780px] gap-5">
          <If
            when={!isEmpty()}
            else={
              <ToneEmpty
                title={isZh() ? "当前没有待处理事项" : "Nothing needs your attention"}
                description={
                  isZh()
                    ? "所有后台任务都在静默执行中，有需要拍板的审批或阻塞会自动冒泡到这里。"
                    : "All background tasks are running quietly. Approvals or blocked workers will appear here."
                }
                actionLabel={isZh() ? "返回对话" : "Back to Chat"}
                onAction={props.onBackToChat}
              />
            }
          >
            {/* Pending Approvals */}
            <If when={approvals().length > 0}>
              <View testID="needs-you-approvals-section" class="gap-2.5">
                <Text class="text-sm font-medium text-ink-tertiary">
                  {isZh() ? "待拍板审批" : "Pending Approvals"}
                </Text>
                <Each of={approvals()} key={(item) => item.approval.id}>
                  {(entry) => {
                    const apr = () => entry().approval;
                    const pres = () =>
                      formatApprovalPresentation({
                        title: apr().title,
                        toolName: apr().tool_name,
                        payloadPreview: apr().payload_preview,
                      });
                    const detail = () =>
                      formatApprovalPayloadWithRedaction(pres().payloadPreview)?.text ??
                      pres().payloadPreview;
                    return (
                      <HitlApprovalCard
                        approvalId={apr().id}
                        testID={`needs-you-approval-${apr().id}`}
                        title={pres().title}
                        detail={detail()}
                        toolCode={pres().toolCode}
                        riskLevel={apr().risk_level ?? "medium"}
                        status={apr().status}
                        showAllowWorkspace={!entry().allow_always_stripped}
                        allowAlwaysStripped={entry().allow_always_stripped}
                        enableShortcuts={false}
                        onDecision={(decision) =>
                          props.onDecideApproval(
                            apr(),
                            decision === "reject" ? "rejected" : "approved",
                          )
                        }
                      />
                    );
                  }}
                </Each>
              </View>
            </If>

            {/* Blocked Worker Conversations */}
            <If when={blockedWorkers().length > 0}>
              <View testID="needs-you-workers-section" class="gap-2.5">
                <Text class="text-sm font-medium text-ink-tertiary">
                  {isZh() ? "已阻塞的后台子对话" : "Blocked Background Workers"}
                </Text>
                <Each of={blockedWorkers()} key={(w) => w.conversation.id}>
                  {(worker) => (
                    <View
                      testID={`needs-you-worker-${worker().conversation.id}`}
                      style={G2}
                      class="w-full rounded-lg bg-panel border border-outline px-3.5 py-3 flex-row items-center justify-between gap-3"
                    >
                      <View class="flex-1 min-w-0 gap-1">
                        <View class="flex-row items-center gap-2">
                          <View class="w-2 h-2 rounded-full bg-warning shrink-0" />
                          <Text class="text-base font-medium text-foreground truncate">
                            {worker().conversation.title}
                          </Text>
                        </View>
                        <Text class="text-sm text-ink-secondary">
                          {worker().blocked_reason ||
                            (isZh() ? "需要你的指示才能继续执行" : "Waiting for your input to continue")}
                        </Text>
                      </View>
                      <ToneButton
                        variant="primary"
                        size="sm"
                        testID={`needs-you-open-worker-${worker().conversation.id}`}
                        label={isZh() ? "直接插话处理" : "Open & Reply"}
                        onPress={() => props.onOpenWorker(worker().conversation.id)}
                      />
                    </View>
                  )}
                </Each>
              </View>
            </If>

            {/* Waiting Workflow Runs */}
            <If when={waitingWorkflows().length > 0}>
              <View testID="needs-you-workflows-section" class="gap-2.5">
                <Text class="text-sm font-medium text-ink-tertiary">
                  {isZh() ? "等待审批的工作流" : "Waiting Workflow Runs"}
                </Text>
                <Each of={waitingWorkflows()} key={(wf) => wf.run_id}>
                  {(wf) => (
                    <View
                      testID={`needs-you-workflow-${wf().run_id}`}
                      style={G2}
                      class="w-full rounded-lg bg-panel border border-outline px-3.5 py-3 flex-row items-center justify-between gap-3"
                    >
                      <View class="flex-row items-center gap-2 flex-1 min-w-0">
                        <ToneIcon name="workflow" size={14} class="tint-ink-secondary shrink-0" />
                        <View class="flex-1 min-w-0 gap-0.5">
                          <Text class="text-base font-medium text-foreground truncate">
                            {wf().trigger_source || wf().workflow_id}
                          </Text>
                          <Text class="text-xs text-ink-tertiary tabular-nums">
                            {wf().started_at}
                          </Text>
                        </View>
                      </View>
                      <ToneButton
                        variant="secondary"
                        size="sm"
                        testID={`needs-you-open-wf-${wf().run_id}`}
                        label={isZh() ? "前往审批" : "Review"}
                        onPress={() => props.onOpenWorkflowRun(wf().workflow_id, wf().run_id)}
                      />
                    </View>
                  )}
                </Each>
              </View>
            </If>
          </If>
        </View>
      </Scroll>
    </View>
  );
}
