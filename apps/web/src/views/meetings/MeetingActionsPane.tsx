import { useState } from 'react';
import { Link2, Plus, Sparkles, Trash2, X } from 'lucide-react';
import type {
  CreateMeetingActionItemRequest,
  ExtractMeetingActionsResponse,
  MeetingActionItemId,
  MeetingActionItemSummary,
  MeetingActionPriority,
  MeetingActionStatus,
  UpdateMeetingActionItemRequest,
} from '../../api/types';
import { ActionTooltip, Select } from '../../primitives';
import {
  ACTION_PRIORITY_OPTIONS,
  ACTION_STATUS_OPTIONS,
  isImeComposing,
  PRIORITY_LABELS,
} from './formatters';

export interface MeetingActionsPaneProps {
  actionItems: MeetingActionItemSummary[];
  busy: boolean;
  extracting: boolean;
  lastExtractResult: ExtractMeetingActionsResponse | null;
  onDismissExtractResult: () => void;
  onExtractActions: () => Promise<void>;
  onCreateActionItem: (req: CreateMeetingActionItemRequest) => Promise<void>;
  onUpdateActionItem: (
    itemId: MeetingActionItemId,
    req: UpdateMeetingActionItemRequest,
  ) => Promise<void>;
  onDeleteActionItem: (itemId: MeetingActionItemId) => Promise<void>;
}

interface NewActionDraft {
  title: string;
  assigneeName: string;
  priority: MeetingActionPriority;
  linkedUri: string;
}

export function MeetingActionsPane({
  actionItems,
  busy,
  extracting,
  lastExtractResult,
  onDismissExtractResult,
  onExtractActions,
  onCreateActionItem,
  onUpdateActionItem,
  onDeleteActionItem,
}: MeetingActionsPaneProps) {
  const [newAction, setNewAction] = useState<NewActionDraft>({
    title: '',
    assigneeName: '',
    priority: 'medium',
    linkedUri: '',
  });

  const handleAddActionItem = async () => {
    const title = newAction.title.trim();
    if (!title) return;
    await onCreateActionItem({
      title,
      assignee_name: newAction.assigneeName.trim() || null,
      priority: newAction.priority,
      linked_uri: newAction.linkedUri.trim() || null,
    });
    setNewAction({
      title: '',
      assigneeName: '',
      priority: 'medium',
      linkedUri: '',
    });
  };

  return (
    <div className="meet-actions-section">
      <div className="meet-subtoolbar">
        <span className="meet-label tabular-nums">
          共 {actionItems.length} 项待办
        </span>
        <button
          type="button"
          className="meet-btn-secondary"
          disabled={busy || extracting}
          onClick={() => void onExtractActions()}
        >
          <Sparkles size={13} strokeWidth={1.75} />
          <span>{extracting ? '正在抽取…' : '从笔记自动抽取待办'}</span>
        </button>
      </div>

      {lastExtractResult ? (
        <div className="meet-ai-result-banner" role="status">
          <span className="meet-ai-result-stats tabular-nums">
            {lastExtractResult.created.length > 0
              ? `已自动抽取并创建 ${lastExtractResult.created.length} 条待办（共识别 ${lastExtractResult.candidates.length} 条候选）`
              : lastExtractResult.candidates.length > 0
                ? `识别到 ${lastExtractResult.candidates.length} 条候选，均已存在`
                : '未在笔记或转写中识别到新的待办事项'}
          </span>
          <button
            type="button"
            className="meet-icon-btn"
            aria-label="关闭抽取提示"
            onClick={onDismissExtractResult}
          >
            <X size={12} strokeWidth={2} />
          </button>
        </div>
      ) : null}

      <div className="meet-action-add">
        <label className="meet-field">
          <span className="meet-label">新增行动项</span>
          <input
            type="text"
            className="meet-input"
            placeholder="输入待办标题并按 Enter 添加…"
            value={newAction.title}
            onChange={(e) =>
              setNewAction({ ...newAction, title: e.target.value })
            }
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                void handleAddActionItem();
              }
            }}
          />
        </label>

        <div className="meet-form-row">
          <input
            type="text"
            className="meet-input"
            aria-label="负责人"
            placeholder="负责人（可选）"
            value={newAction.assigneeName}
            onChange={(e) =>
              setNewAction({ ...newAction, assigneeName: e.target.value })
            }
          />
          <Select
            ariaLabel="优先级"
            value={newAction.priority}
            onChange={(val) =>
              setNewAction({
                ...newAction,
                priority: val as MeetingActionPriority,
              })
            }
            options={ACTION_PRIORITY_OPTIONS}
          />
        </div>

        <div className="meet-form-row">
          <input
            type="text"
            className="meet-input"
            aria-label="关联 URI"
            placeholder="关联 fdb:// URI（可选）"
            value={newAction.linkedUri}
            onChange={(e) =>
              setNewAction({ ...newAction, linkedUri: e.target.value })
            }
          />
          <button
            type="button"
            className="meet-btn-primary"
            disabled={busy || !newAction.title.trim()}
            onClick={() => void handleAddActionItem()}
          >
            <Plus size={14} strokeWidth={2} />
            <span>添加行动项</span>
          </button>
        </div>
      </div>

      {actionItems.length === 0 ? (
        <div className="meet-empty">暂无行动项</div>
      ) : (
        <div className="meet-action-list">
          {actionItems.map((act) => (
            <div key={act.id} className="meet-action-row">
              <div className="meet-action-main">
                <span
                  className={`meet-action-title${act.status === 'done' ? ' is-done' : ''}`}
                >
                  {act.title}
                </span>
                <div className="meet-action-meta">
                  <span
                    className={`meet-priority-pill${act.priority === 'high' ? ' is-high' : act.priority === 'medium' ? ' is-medium' : ''}`}
                  >
                    {PRIORITY_LABELS[act.priority]}
                  </span>
                  {act.assignee_name ? (
                    <span>负责人：{act.assignee_name}</span>
                  ) : null}
                  {act.linked_uri ? (
                    <span className="meet-meta-item">
                      <Link2 size={11} strokeWidth={1.75} />
                      <span>{act.linked_uri}</span>
                    </span>
                  ) : null}
                </div>
              </div>

              <div className="meet-action-controls">
                <Select
                  ariaLabel={`流转 ${act.title} 状态`}
                  className="meet-action-status-select"
                  value={act.status}
                  onChange={(val) =>
                    void onUpdateActionItem(act.id, {
                      status: val as MeetingActionStatus,
                    })
                  }
                  options={ACTION_STATUS_OPTIONS}
                />
                <ActionTooltip label="删除行动项">
                  <button
                    type="button"
                    className="meet-icon-btn"
                    aria-label={`删除行动项 ${act.title}`}
                    onClick={() => void onDeleteActionItem(act.id)}
                  >
                    <Trash2 size={13} strokeWidth={1.75} />
                  </button>
                </ActionTooltip>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
