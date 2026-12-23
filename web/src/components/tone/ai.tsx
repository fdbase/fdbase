"use client";

/* @tone-ui-primitive */

/**
 * Tone UI v1.3 — AI Workbench & Agent Streaming Barrel (`ai`)
 *
 * Re-exports all 22 official Tone UI AI workbench primitives, streaming hooks,
 * and composition helpers cleanly so Vite tree-shakes unused components out of
 * the main bundle.
 */

export {
  computeToneDagLayout,
  ToneAgentGraph,
  type ToneAgentGraphEdge,
  type ToneAgentGraphNode,
  type ToneAgentGraphProps,
  type ToneDagNodePosition,
} from "@/components/tone/agent-graph";

export {
  ToneAgentPlanCard,
  type ToneAgentPlanCardProps,
  type ToneAgentPlanStep,
  type TonePlanStepStatus,
} from "@/components/tone/agent-plan-card";

export {
  ToneAgentTree,
  type ToneAgentTreeNode,
  type ToneAgentTreeProps,
} from "@/components/tone/agent-tree";

export {
  extractAiSdkMessageText,
  fromAiSdkMessages,
  useAiStream,
  useToneAiChat,
  type ToneAiChatStatus,
  type ToneAiSdkMessagePart,
  type ToneAiSdkUIMessage,
  type ToneAiStreamState,
  type ToneAiStreamStatus,
  type ToneNormalizedAiFilePart,
  type ToneNormalizedAiMessage,
  type ToneNormalizedAiSourcePart,
  type ToneNormalizedAiToolPart,
  type UseAiStreamOptions,
  type UseAiStreamReturn,
  type UseToneAiChatOptions,
} from "@/components/tone/ai-stream";

export {
  ToneArtifactCanvas,
  type ToneArtifactCanvasProps,
  type ToneArtifactOutlineItem,
  type ToneArtifactVersion,
  type ToneArtifactViewMode,
  type ToneArtifactViewport,
} from "@/components/tone/artifact-canvas";

export {
  ToneChatThread,
  type ToneChatFeedback,
  type ToneChatThreadMessage,
  type ToneChatThreadProps,
  type ToneMessageBranch,
} from "@/components/tone/chat-thread";

export {
  ToneCitationChip,
  type ToneCitationChipProps,
  type ToneCitationSource,
} from "@/components/tone/citation-chip";

export {
  ToneContextTray,
  type ToneContextItem,
  type ToneContextItemCategory,
  type ToneContextTrayProps,
} from "@/components/tone/context-tray";

export {
  createToneDiffHunks,
  ToneDiffViewer,
  type ToneDiffFile,
  type ToneDiffHunk,
  type ToneDiffLine,
  type ToneDiffViewerProps,
} from "@/components/tone/diff-viewer";

export {
  ToneInlineReview,
  type ToneInlineReviewProps,
  type ToneInlineReviewSource,
  type ToneInlineReviewStatus,
} from "@/components/tone/inline-review";

export {
  ToneReasoningPanel,
  type ToneReasoningPanelProps,
} from "@/components/tone/reasoning-panel";

export { ToneSourcesBar, type ToneSourcesBarProps } from "@/components/tone/sources-bar";

export {
  healIncompleteStreamMarkdown,
  ToneStreamMarkdown,
  type ToneStreamCitation,
  type ToneStreamMarkdownArtifactPayload,
  type ToneStreamMarkdownProps,
} from "@/components/tone/stream-markdown";

export {
  ToneTokenMeter,
  type ToneTokenBreakdown,
  type ToneTokenMeterProps,
} from "@/components/tone/token-meter";

export {
  ToneToolCallCard,
  type ToneToolCallCardProps,
  type ToneToolCallKind,
  type ToneToolCallStatus,
  type ToneToolSearchResult,
  type ToneToolSqlResult,
} from "@/components/tone/tool-call-card";

export {
  ToneApprovalCard,
  type ToneApprovalParameter,
  type ToneApprovalRiskLevel,
} from "@/components/ui/approval-card";

export { ToneChatMessage } from "@/components/ui/chat-message";

export {
  ToneModelSwitcher,
  type ToneModelOption,
  type ToneModelParams,
  type ToneModelSwitcherProps,
} from "@/components/ui/model-switcher";

export {
  TonePromptComposer,
  type ToneMentionChip,
  type TonePromptAttachment,
  type ToneSlashCommand,
} from "@/components/ui/prompt-composer";

export { ToneThinkingShimmer } from "@/components/ui/thinking-shimmer";

export { ToneToolTrace, type ToneToolTraceStep } from "@/components/ui/tool-trace";

export const TONE_AI_OFFICIAL_SLUGS = [
  "ai",
  "ai-stream",
  "prompt-composer",
  "chat-message",
  "chat-thread",
  "stream-markdown",
  "thinking-shimmer",
  "reasoning-panel",
  "tool-call-card",
  "tool-trace",
  "sources-bar",
  "citation-chip",
  "context-tray",
  "token-meter",
  "model-switcher",
  "approval-card",
  "diff-viewer",
  "inline-review",
  "artifact-canvas",
  "agent-plan-card",
  "agent-tree",
  "agent-graph",
] as const;

export type ToneAiOfficialSlug = (typeof TONE_AI_OFFICIAL_SLUGS)[number];
