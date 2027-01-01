import type {
  ChatAttachmentInput,
  ConversationSummary,
  DocumentCitation,
  DocumentSummary,
  MessageView,
  ProviderId,
  ReasoningEffort,
  SkillSummary,
} from '../../api/types';
import type { MentionResourceItem } from '../../views/chat/types';
import type { QuoteTarget, SendMessageExtras } from './chatCanvasTypes';

export interface BuildTurnPayloadParams {
  readonly conversation: ConversationSummary;
  readonly rawText: string;
  readonly clearComposer: boolean;
  readonly extra?: SendMessageExtras;
  readonly userId: string | null;
  readonly userDisplayName: string;
  readonly replyTo: QuoteTarget | null;
  readonly citedDocs: readonly DocumentSummary[];
  readonly citedResources: readonly MentionResourceItem[];
  readonly activeSkill: SkillSummary | null;
  readonly selectedProviderId: ProviderId;
  readonly selectedModel: string;
  readonly reasoningEffort?: ReasoningEffort;
}

export interface PreparedTurnPayload {
  readonly displayPrompt: string;
  readonly optimisticUserId: string;
  readonly optimisticAssistantId: string;
  readonly optimisticUser: MessageView;
  readonly optimisticAssistant: MessageView;
  readonly baseModelFields: {
    readonly provider_id: ProviderId | null;
    readonly model_override: string | null;
    readonly reasoning_effort?: ReasoningEffort;
  };
  readonly contentPayload: {
    readonly provider_id: ProviderId | null;
    readonly model_override: string | null;
    readonly reasoning_effort?: ReasoningEffort;
    readonly content: string;
    readonly referenced_doc_ids?: string[];
    readonly attachments?: ChatAttachmentInput[];
    readonly workspace_refs?: string[];
  };
  readonly replyToId: string | null;
}

export function buildOptimisticTurnPayload(p: BuildTurnPayloadParams): PreparedTurnPayload {
  const { conversation, rawText, clearComposer, extra } = p;
  const trimmed = rawText.trim();
  const extraContext = extra?.extraContext?.trim() ?? '';
  const displayPrompt = trimmed || '请分析已附加的文件内容。';
  const targetConvId = conversation.id;
  const nowIso = new Date().toISOString();
  const optimisticUserId = `local-user-${Date.now()}`;
  const optimisticAssistantId = `local-assistant-${Date.now()}`;

  const currentReply = extra?.replyTo !== undefined ? extra.replyTo : clearComposer ? p.replyTo : null;
  const currentCitedResources =
    extra?.citedResources !== undefined ? [...extra.citedResources] : clearComposer ? p.citedResources : [];
  const baseCitedDocs =
    extra?.citedDocs !== undefined ? [...extra.citedDocs] : clearComposer ? p.citedDocs : [];
  const uniqueCitedDocs = Array.from(
    new Map(
      [
        ...baseCitedDocs,
        ...currentCitedResources.map((r) => r.doc).filter((d): d is DocumentSummary => Boolean(d)),
      ].map((d) => [d.id, d]),
    ).values(),
  );
  const citedTables = currentCitedResources.filter((r) => r.kind === 'table');
  const tableContextBlock =
    citedTables.length > 0
      ? `[引用数据表]\n${citedTables.map((t) => `- ${t.title} (${t.uri})`).join('\n')}`
      : '';
  const currentSkill =
    extra?.activeSkill !== undefined ? extra.activeSkill : clearComposer ? p.activeSkill : null;
  const sentContent = [
    currentSkill ? `[Active Skill: /${currentSkill.slug} - ${currentSkill.name}]\n${currentSkill.content_md}` : '',
    tableContextBlock,
    extraContext,
    displayPrompt,
  ].filter(Boolean).join('\n\n');

  const referencedDocIds = Array.from(
    new Set([...uniqueCitedDocs.map((d) => d.id), ...(extra?.extraDocIds ?? [])]),
  );
  const workspaceRefs = Array.from(
    new Set([...currentCitedResources.map((r) => r.uri), ...(extra?.workspaceRefs ?? [])]),
  );
  const attachmentsPayload = extra?.attachments ? [...extra.attachments] : [];
  const optimisticCitations: DocumentCitation[] = uniqueCitedDocs.map((d) => ({
    document_id: d.id, title: d.title, space_id: d.space_id, excerpt: d.excerpt,
  }));

  const optimisticUser: MessageView = {
    id: optimisticUserId, conversation_id: targetConvId,
    org_id: conversation.org_id, space_id: conversation.space_id,
    role: 'user', author_user_id: p.userId, author_name: p.userDisplayName,
    content: displayPrompt, reply_to_id: currentReply?.messageId ?? null,
    approval_id: null, status: 'completed',
    metadata_json: optimisticCitations.length > 0 ? { citations: optimisticCitations } : null,
    created_at: nowIso,
  };
  const optimisticAssistant: MessageView = {
    id: optimisticAssistantId, conversation_id: targetConvId,
    org_id: conversation.org_id, space_id: conversation.space_id,
    role: 'assistant', author_user_id: null,
    author_name: conversation.agent_name || 'FDBase Agent',
    content: '', reply_to_id: null, approval_id: null,
    status: 'streaming', metadata_json: null, created_at: nowIso,
  };

  const baseModelFields = {
    provider_id: p.selectedProviderId || null,
    model_override: p.selectedModel || null,
    reasoning_effort: p.reasoningEffort,
  };
  return {
    displayPrompt,
    optimisticUserId,
    optimisticAssistantId,
    optimisticUser,
    optimisticAssistant,
    baseModelFields,
    contentPayload: {
      ...baseModelFields,
      content: sentContent,
      referenced_doc_ids: referencedDocIds.length > 0 ? referencedDocIds : undefined,
      attachments: attachmentsPayload.length > 0 ? attachmentsPayload : undefined,
      workspace_refs: workspaceRefs.length > 0 ? workspaceRefs : undefined,
    },
    replyToId: currentReply?.messageId ?? null,
  };
}
