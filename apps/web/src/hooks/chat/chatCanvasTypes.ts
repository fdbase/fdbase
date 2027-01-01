import type {
  ChatAttachmentInput, CompactionRecord, DocumentSummary,
  MessageId, ProviderId, SkillSummary, ToolRiskLevel,
} from '../../api/types';
import type { ToolTraceStep } from '../../views/chat/ThinkingRow';
import type { ChatAttachment, MentionResourceItem } from '../../views/chat/types';
import type { MentionTrigger } from '../chatCanvasHelpers';

export interface QuoteTarget {
  messageId: MessageId;
  author: string;
  excerpt: string;
}

export interface LiveToolTraceStep extends ToolTraceStep {
  startedAt?: number;
}

export interface MessageThinkingState {
  readonly content: string;
  readonly isStreaming: boolean;
  readonly elapsedMs: number;
}

export type LocalSlashAction = 'new' | 'compact' | 'clear' | 'search';

export interface SendMessageExtras {
  readonly extraContext?: string;
  readonly extraDocIds?: readonly string[];
  readonly attachments?: readonly ChatAttachmentInput[];
  readonly workspaceRefs?: readonly string[];
  readonly citedDocs?: readonly DocumentSummary[];
  readonly citedResources?: readonly MentionResourceItem[];
  readonly activeSkill?: SkillSummary | null;
  readonly replyTo?: QuoteTarget | null;
}

export interface QueuedChatPayload {
  readonly rawText: string;
  readonly rawAttachments?: readonly ChatAttachment[];
  readonly citedDocs: readonly DocumentSummary[];
  readonly citedResources: readonly MentionResourceItem[];
  readonly activeSkill: SkillSummary | null;
  readonly replyTo: QuoteTarget | null;
}

export type OlderHistoryPhase =
  | { readonly kind: 'none' }
  | { readonly kind: 'available' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'error'; readonly message: string };

export interface UseChatCanvasOptions {
  readonly onLocalSlashCommand?: (action: LocalSlashAction) => void;
  readonly onMessageSent?: (text: string) => void;
  readonly onCompactionRecord?: (record: CompactionRecord) => void;
}

export interface SlashCommandOption {
  id: string;
  display: string;
  insertText: string;
  description: string;
  badge: string;
  riskLevel: ToolRiskLevel;
  isBuiltin?: boolean;
  localAction?: LocalSlashAction;
  skill?: SkillSummary;
}

export type ChatHistoryPhase =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'error'; message: string };

export type ChatStreamPhase =
  | { kind: 'idle' }
  | { kind: 'streaming' }
  | { kind: 'error'; message: string };

export type ComposerPopoverState =
  | { kind: 'none' }
  | { kind: 'slash'; activeIdx: number }
  | { kind: 'skills'; activeIdx: number }
  | { kind: 'kb_mentions'; query: string; trigger: MentionTrigger | null; activeIdx: number };

export interface ModelSelectOption {
  value: string;
  providerId: ProviderId;
  model: string;
  label: string;
}
