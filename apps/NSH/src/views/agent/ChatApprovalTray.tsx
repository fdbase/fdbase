/**
 * ChatApprovalTray — Pending & settled inline HITL approvals, M6 dream batch approvals,
 * and AskUserQuestion cards extracted from `ChatStreamPane.tsx` (`<= 400L`).
 */
import { type JSX, Scroll, Text, View } from "nsh";
import { MemoryInlineDreamApprovalCard } from "../../components/chat/MemoryInlineDreamApprovalCard";
import { extractDreamBatchFromApproval } from "../../components/chat/memoryInlineHelpers";
import { resolvedLocale, t } from "../../lib/i18n";
import type { ApprovalItem } from "../../lib/types";
import { SettledApprovalGroupRow } from "../bots/MessageRichBlocks";
import type { PendingPermissionRequest, PermissionDecision } from "./agentTypes";
import { AskUserQuestionCard, type AskUserQuestionRequest } from "./AskUserQuestionCard";
import { HitlApprovalCard } from "./HitlApprovalCard";
import {
  type CollapsedSettledApprovalEntry,
  formatApprovalPayloadWithRedaction,
  formatApprovalPresentation,
} from "./zcodeChatModel";

export interface ChatApprovalTrayProps {
  pendingPermissions: readonly PendingPermissionRequest[];
  pendingServerApprovals: readonly ApprovalItem[];
  collapsedSettledApprovals: readonly CollapsedSettledApprovalEntry[];
  pendingQuestions: readonly AskUserQuestionRequest[];
  onRespondPermission: (requestId: string, decision: PermissionDecision, note?: string) => void;
  onDecideServerApproval: (approval: ApprovalItem, decision: "approved" | "rejected") => void;
  onDreamBatchDecide: (
    approvalId: string,
    decision: "approved" | "rejected",
    selectedProposalIds: string[],
    runId?: string,
    totalProposalCount?: number,
  ) => void | Promise<void>;
  onSubmitQuestionAnswer: (requestId: string, answers: Record<string, string[]>) => void;
}

export function ChatApprovalTray(props: ChatApprovalTrayProps): JSX.Element {
  const totalPendingApprovals = () =>
    props.pendingPermissions.length + props.pendingServerApprovals.length;

  return (
    <>
      <If
        when={
          totalPendingApprovals() > 0 ||
          props.collapsedSettledApprovals.length > 0
        }
      >
        <View class="items-center px-5 pb-2 shrink-0">
          <View class="w-full max-w-[780px] gap-1.5">
            <If when={totalPendingApprovals() > 1}>
              <View class="flex-row items-center justify-between px-1">
                <Text class="text-xs font-medium text-ink-secondary tabular-nums">
                  {resolvedLocale() === "en"
                    ? `${totalPendingApprovals()} pending approvals`
                    : `${totalPendingApprovals()} 项待审批操作`}
                </Text>
              </View>
            </If>
            <Scroll
              class={
                totalPendingApprovals() > 1 || props.pendingQuestions.length > 0
                  ? "max-h-[188px]"
                  : ""
              }
              contentClass="gap-2"
            >
              <Each
                of={[...props.collapsedSettledApprovals]}
                key={(e) => (e.kind === "group" ? e.id : e.item.id)}
              >
                {(entry) => <SettledApprovalGroupRow entry={entry()} />}
              </Each>

              <Each of={[...props.pendingPermissions]} key={(p) => p.requestId}>
                {(perm, idx) => {
                  const pres = () =>
                    formatApprovalPresentation({
                      title: perm().title,
                      toolName: perm().toolName,
                      payloadPreview: perm().payloadPreview,
                    });
                  const redactedDetail = () =>
                    formatApprovalPayloadWithRedaction(perm().payloadPreview)?.text ??
                    pres().payloadPreview;
                  const cardStatus = (): "pending" | "approved" | "rejected" => {
                    if (perm().status === "deny") return "rejected";
                    if (perm().status === "approve_once" || perm().status === "allow_workspace") {
                      return "approved";
                    }
                    return "pending";
                  };
                  const settledLabel = () => {
                    if (perm().status === "approve_once") return t("agent.perm.approvedOnce");
                    if (perm().status === "allow_workspace") return t("agent.perm.allowedWorkspace");
                    if (perm().status === "deny") return t("agent.perm.denied");
                    return undefined;
                  };
                  return (
                    <HitlApprovalCard
                      approvalId={perm().requestId}
                      title={pres().title}
                      detail={redactedDetail()}
                      toolCode={pres().toolCode}
                      riskLevel={perm().riskLevel}
                      status={cardStatus()}
                      submitting={perm().status === "submitting"}
                      error={perm().error}
                      settledLabel={settledLabel()}
                      enableShortcuts={idx() === 0}
                      isLive={perm().isLive}
                      onDecision={(decision, note) => {
                        const mapped: PermissionDecision =
                          decision === "approve"
                            ? "approve_once"
                            : decision === "allow_workspace"
                              ? "allow_workspace"
                              : "deny";
                        props.onRespondPermission(perm().requestId, mapped, note);
                      }}
                    />
                  );
                }}
              </Each>

              <Each of={[...props.pendingServerApprovals]} key={(a) => a.id}>
                {(approval, idx) => {
                  const dreamBatch = () => extractDreamBatchFromApproval(approval());
                  const pres = () =>
                    formatApprovalPresentation({
                      title: approval().title,
                      toolName: approval().tool_name,
                      payloadPreview: approval().payload_preview,
                    });
                  const redactedDetail = () =>
                    formatApprovalPayloadWithRedaction(pres().payloadPreview)?.text ??
                    pres().payloadPreview;
                  return (
                    <If
                      when={Boolean(dreamBatch())}
                      else={
                        <HitlApprovalCard
                          approvalId={approval().id}
                          testID={`server-approval-${approval().id}`}
                          title={pres().title}
                          detail={redactedDetail()}
                          toolCode={pres().toolCode}
                          riskLevel={approval().risk_level ?? "medium"}
                          status={approval().status}
                          showAllowWorkspace={false}
                          enableShortcuts={props.pendingPermissions.length === 0 && idx() === 0}
                          isLive={true}
                          onDecision={(decision) => {
                            props.onDecideServerApproval(
                              approval(),
                              decision === "reject" ? "rejected" : "approved",
                            );
                          }}
                        />
                      }
                    >
                      <MemoryInlineDreamApprovalCard
                        batch={dreamBatch()!}
                        onDecide={props.onDreamBatchDecide}
                      />
                    </If>
                  );
                }}
              </Each>
            </Scroll>
          </View>
        </View>
      </If>

      <If when={props.pendingQuestions.length > 0}>
        <View class="items-center px-5 pb-2 shrink-0">
          <View class="w-full max-w-[780px]">
            <Scroll class="max-h-[260px]" contentClass="gap-2">
              <Each of={[...props.pendingQuestions]} key={(q) => q.requestId}>
                {(req) => (
                  <AskUserQuestionCard
                    request={req()}
                    isLive={true}
                    onSubmit={(reqId, answers) => props.onSubmitQuestionAnswer(reqId, answers)}
                  />
                )}
              </Each>
            </Scroll>
          </View>
        </View>
      </If>
    </>
  );
}
