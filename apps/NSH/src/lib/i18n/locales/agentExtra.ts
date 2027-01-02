/**
 * Focused agent chat locale additions kept in a dedicated sub-module to honor
 * shrink-only baselines on `locales/zh-CN.ts` and `locales/en.ts`.
 */
import { commHubEn, commHubZhCN } from "./commHub";

export const agentExtraZhCN = {
  "agent.stream.continuePrompt": "请从上次中断的位置继续回答。",
  "agent.context.localSummaryNote": "压缩将在本地插入历史摘要分隔，Token 计数以服务端下次上报为准。",
  "agent.context.emptyToast": "当前对话暂无可压缩的历史消息",
  "agent.context.localSummaryToast": "已生成本地摘要分隔（{count} 条消息），Token 计数将在下轮回复同步",
  "agent.threads.clearFilter": "清除过滤",
  "agent.threads.filterActive": "当前仅显示运行中对话",
  "nav.resetOrder": "恢复默认顺序",
  ...commHubZhCN,
} as const;

export const agentExtraEn: Record<keyof typeof agentExtraZhCN, string> = {
  "agent.stream.continuePrompt": "Continue from where you stopped.",
  "agent.context.localSummaryNote": "Inserts a local summary divider; token usage updates on the next server turn.",
  "agent.context.emptyToast": "No conversation messages to compact yet",
  "agent.context.localSummaryToast": "Created local summary divider ({count} messages); token count syncs on next turn",
  "agent.threads.clearFilter": "Clear filter",
  "agent.threads.filterActive": "Showing running threads only",
  "nav.resetOrder": "Reset sidebar order",
  ...commHubEn,
};
