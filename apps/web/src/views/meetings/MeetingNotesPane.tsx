import { useState } from 'react';
import { Eye, PanelRight, Pencil, Sparkles, X } from 'lucide-react';
import type {
  GenerateMeetingMinutesRequest,
  GenerateMeetingMinutesResponse,
  MeetingMinutesTemplate,
  MeetingStatus,
} from '../../api/types';
import { Select } from '../../primitives';
import { useSidePaneOptional } from '../../shell/sidepane';
import { MarkdownText } from '../chat/MarkdownText';
import {
  MEETING_STATUS_OPTIONS,
  MINUTES_TEMPLATE_OPTIONS,
} from './formatters';

export interface MeetingNotesDraft {
  title: string;
  status: MeetingStatus;
  location: string;
  participantsRaw: string;
  linkedUrisRaw: string;
  summaryMd: string;
  notesMd: string;
  transcriptMd: string;
}

export interface MeetingNotesPaneProps {
  meetingId?: string;
  spaceId?: string;
  draft: MeetingNotesDraft;
  generatingMinutes: boolean;
  busy: boolean;
  lastMinutesResult: GenerateMeetingMinutesResponse | null;
  onChangeDraft: (next: MeetingNotesDraft) => void;
  onGenerateMinutes: (req: GenerateMeetingMinutesRequest) => Promise<void>;
  onDismissMinutesResult: () => void;
  onNavigateFdbUri?: (uri: string) => void;
}

type NotesRenderMode = 'edit' | 'preview';

export function MeetingNotesPane({
  meetingId,
  spaceId,
  draft,
  generatingMinutes,
  busy,
  lastMinutesResult,
  onChangeDraft,
  onGenerateMinutes,
  onDismissMinutesResult,
  onNavigateFdbUri,
}: MeetingNotesPaneProps) {
  const sidePane = useSidePaneOptional();
  const [template, setTemplate] = useState<MeetingMinutesTemplate>('general');
  const [renderMode, setRenderMode] = useState<NotesRenderMode>('edit');

  const handleGenerate = async () => {
    await onGenerateMinutes({
      template,
      create_action_items: true,
      sync_memory: true,
    });
    setRenderMode('preview');
  };

  return (
    <div className="meet-form">
      {/* AI Minutes Generation Bar */}
      <div className="meet-ai-bar">
        <div className="meet-ai-bar-left">
          <Select
            ariaLabel="纪要模板"
            className="meet-template-select"
            value={template}
            onChange={(val) => setTemplate(val as MeetingMinutesTemplate)}
            options={MINUTES_TEMPLATE_OPTIONS}
          />
          <button
            type="button"
            className="meet-btn-primary"
            disabled={busy || generatingMinutes}
            onClick={() => void handleGenerate()}
          >
            <Sparkles size={13} strokeWidth={1.75} />
            <span>{generatingMinutes ? '正在生成纪要…' : 'AI 生成纪要'}</span>
          </button>
          {meetingId && sidePane ? (
            <button
              type="button"
              className="meet-btn-secondary"
              onClick={() =>
                sidePane.openSidePaneTab({
                  kind: 'meeting',
                  title: draft.title || '会议纪要',
                  uri: `fdb://${spaceId ?? 'space'}/meetings/${meetingId}`,
                  payload: { meetingId },
                })
              }
            >
              <PanelRight size={13} strokeWidth={1.75} />
              <span>在副屏打开</span>
            </button>
          ) : null}
        </div>

        <div
          className="meet-mode-switch"
          role="tablist"
          aria-label="纪要展示模式"
        >
          <button
            type="button"
            role="tab"
            aria-selected={renderMode === 'edit'}
            className={`meet-mode-btn${renderMode === 'edit' ? ' is-active' : ''}`}
            onClick={() => setRenderMode('edit')}
          >
            <Pencil size={12} strokeWidth={1.75} />
            <span>编辑</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={renderMode === 'preview'}
            className={`meet-mode-btn${renderMode === 'preview' ? ' is-active' : ''}`}
            onClick={() => setRenderMode('preview')}
          >
            <Eye size={12} strokeWidth={1.75} />
            <span>预览</span>
          </button>
        </div>
      </div>

      {lastMinutesResult ? (
        <div className="meet-ai-result-banner" role="status">
          <div className="meet-ai-result-main">
            <span
              className={`meet-gen-badge${lastMinutesResult.generation_mode === 'llm' ? ' is-llm' : ' is-fallback'}`}
            >
              {lastMinutesResult.generation_mode === 'llm'
                ? 'LLM 智能生成'
                : '规则抽取降级'}
            </span>
            <span className="meet-ai-result-stats tabular-nums">
              已抽取决议 {lastMinutesResult.decisions.length} 条 · 新增待办{' '}
              {lastMinutesResult.created_action_items.length} 条 · 沉淀记忆{' '}
              {lastMinutesResult.synced_memory_count} 条
            </span>
          </div>
          <button
            type="button"
            className="meet-icon-btn"
            aria-label="关闭生成提示"
            onClick={onDismissMinutesResult}
          >
            <X size={12} strokeWidth={2} />
          </button>
        </div>
      ) : null}

      <label className="meet-field">
        <span className="meet-label">会议标题</span>
        <input
          type="text"
          className="meet-input"
          value={draft.title}
          onChange={(e) => onChangeDraft({ ...draft, title: e.target.value })}
        />
      </label>

      <div className="meet-form-row">
        <label className="meet-field">
          <span className="meet-label">会议状态</span>
          <Select
            ariaLabel="会议状态"
            value={draft.status}
            onChange={(val) =>
              onChangeDraft({ ...draft, status: val as MeetingStatus })
            }
            options={MEETING_STATUS_OPTIONS}
          />
        </label>

        <label className="meet-field">
          <span className="meet-label">地点 / 会议室</span>
          <input
            type="text"
            className="meet-input"
            placeholder="例如：3F 会议室 / 线上"
            value={draft.location}
            onChange={(e) =>
              onChangeDraft({ ...draft, location: e.target.value })
            }
          />
        </label>
      </div>

      <label className="meet-field">
        <span className="meet-label">参会人（逗号分隔）</span>
        <input
          type="text"
          className="meet-input"
          placeholder="张三, 李四"
          value={draft.participantsRaw}
          onChange={(e) =>
            onChangeDraft({ ...draft, participantsRaw: e.target.value })
          }
        />
      </label>

      <label className="meet-field">
        <span className="meet-label">关联资源（fdb:// URI，逗号分隔）</span>
        <input
          type="text"
          className="meet-input"
          placeholder="fdb://kb/doc_123, fdb://tables/tbl_456"
          value={draft.linkedUrisRaw}
          onChange={(e) =>
            onChangeDraft({ ...draft, linkedUrisRaw: e.target.value })
          }
        />
      </label>

      {renderMode === 'preview' ? (
        <>
          <div className="meet-field">
            <span className="meet-label">结构化摘要（预览）</span>
            <div className="meet-md-preview selectable">
              {draft.summaryMd.trim() ? (
                <MarkdownText
                  content={draft.summaryMd}
                  allowArtifacts={false}
                  onOpenFdbUri={onNavigateFdbUri}
                />
              ) : (
                <span className="meet-md-empty">暂无摘要内容</span>
              )}
            </div>
          </div>

          <div className="meet-field">
            <span className="meet-label">会议笔记 / 纪要（预览）</span>
            <div className="meet-md-preview meet-md-preview-lg selectable">
              {draft.notesMd.trim() ? (
                <MarkdownText
                  content={draft.notesMd}
                  allowArtifacts={false}
                  onOpenFdbUri={onNavigateFdbUri}
                />
              ) : (
                <span className="meet-md-empty">暂无会议纪要内容</span>
              )}
            </div>
          </div>
        </>
      ) : (
        <>
          <label className="meet-field">
            <span className="meet-label">结构化摘要</span>
            <textarea
              className="meet-textarea"
              placeholder="核心结论、决议与风险摘要…"
              value={draft.summaryMd}
              onChange={(e) =>
                onChangeDraft({ ...draft, summaryMd: e.target.value })
              }
            />
          </label>

          <label className="meet-field">
            <span className="meet-label">会议笔记 / 纪要</span>
            <textarea
              className="meet-textarea meet-textarea-lg"
              placeholder="Markdown 会议记录…"
              value={draft.notesMd}
              onChange={(e) =>
                onChangeDraft({ ...draft, notesMd: e.target.value })
              }
            />
          </label>
        </>
      )}
    </div>
  );
}
