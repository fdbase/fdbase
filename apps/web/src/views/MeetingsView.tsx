import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
} from 'react';
import {
  CheckSquare,
  Clock,
  Download,
  FileAudio,
  Link2,
  MapPin,
  Mic,
  Plus,
  Save,
  Search,
  Trash2,
  Upload,
  Users,
  X,
} from 'lucide-react';
import type {
  MeetingActionPriority,
  MeetingActionStatus,
  MeetingStatus,
} from '../api/types';
import {
  useMeetings,
  type MeetingStatusFilter,
} from '../hooks/useMeetings';
import {
  ActionTooltip,
  ModalDialog,
  PageFrame,
  Select,
  Sheet,
} from '../primitives';
import { useAppActions, useAppWorkspace } from '../state/app-store';
import './meetings.css';

const STATUS_FILTER_TABS: Array<{
  value: MeetingStatusFilter;
  label: string;
}> = [
  { value: 'all', label: '全部' },
  { value: 'scheduled', label: '计划中' },
  { value: 'in_progress', label: '进行中' },
  { value: 'completed', label: '已完成' },
];

const MEETING_STATUS_OPTIONS = [
  { value: 'scheduled', label: '计划中' },
  { value: 'in_progress', label: '进行中' },
  { value: 'completed', label: '已完成' },
  { value: 'cancelled', label: '已取消' },
];

const ACTION_STATUS_OPTIONS = [
  { value: 'open', label: '待处理' },
  { value: 'in_progress', label: '进行中' },
  { value: 'done', label: '已完成' },
  { value: 'cancelled', label: '已取消' },
];

const ACTION_PRIORITY_OPTIONS = [
  { value: 'low', label: '低优先级' },
  { value: 'medium', label: '中优先级' },
  { value: 'high', label: '高优先级' },
];

const STATUS_LABELS: Record<MeetingStatus, string> = {
  scheduled: '计划中',
  in_progress: '进行中',
  completed: '已完成',
  cancelled: '已取消',
};

const PRIORITY_LABELS: Record<MeetingActionPriority, string> = {
  low: '低',
  medium: '中',
  high: '高',
};

type DetailTab = 'notes' | 'transcript' | 'actions';

type MeetingDialogState =
  | { kind: 'none' }
  | {
      kind: 'create';
      title: string;
      status: MeetingStatus;
      startedAtLocal: string;
      location: string;
      participantsRaw: string;
      summaryMd: string;
    }
  | {
      kind: 'confirm_delete';
      meetingId: string;
      meetingTitle: string;
    };

interface DetailDraft {
  title: string;
  status: MeetingStatus;
  location: string;
  participantsRaw: string;
  linkedUrisRaw: string;
  summaryMd: string;
  notesMd: string;
  transcriptMd: string;
}

interface NewActionDraft {
  title: string;
  assigneeName: string;
  priority: MeetingActionPriority;
  linkedUri: string;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function toLocalDateTimeInput(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '未设定时间';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '未设定时间';
  return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function splitCommaList(raw: string): string[] {
  return raw
    .split(/[,，\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function isImeComposing(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

function statusPillClass(status: MeetingStatus): string {
  if (status === 'in_progress') return 'meet-status-pill is-in-progress';
  if (status === 'completed') return 'meet-status-pill is-completed';
  if (status === 'cancelled') return 'meet-status-pill is-cancelled';
  return 'meet-status-pill';
}

export function MeetingsView() {
  const { spaces, activeSpaceId } = useAppWorkspace();
  const { setActiveSpaceId } = useAppActions();
  const {
    statusFilter,
    setStatusFilter,
    searchQuery,
    setSearchQuery,
    submitSearch,
    clearSearch,
    meetings,
    selectedMeetingId,
    setSelectedMeetingId,
    detail,
    phase,
    error,
    clearError,
    createMeeting,
    updateMeeting,
    deleteMeeting,
    uploadAudio,
    downloadAudio,
    createActionItem,
    updateActionItem,
    deleteActionItem,
  } = useMeetings(activeSpaceId);

  const [dialog, setDialog] = useState<MeetingDialogState>({ kind: 'none' });
  const [detailTab, setDetailTab] = useState<DetailTab>('notes');
  const [draft, setDraft] = useState<DetailDraft | null>(null);
  const [newAction, setNewAction] = useState<NewActionDraft>({
    title: '',
    assigneeName: '',
    priority: 'medium',
    linkedUri: '',
  });
  const audioInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!detail) {
      setDraft(null);
      return;
    }
    setDraft({
      title: detail.meeting.title,
      status: detail.meeting.status,
      location: detail.meeting.location,
      participantsRaw: detail.meeting.participants.join(', '),
      linkedUrisRaw: detail.meeting.linked_uris.join(', '),
      summaryMd: detail.meeting.summary_md,
      notesMd: detail.notes_md,
      transcriptMd: detail.transcript_md,
    });
  }, [detail]);

  const spaceOptions = useMemo(
    () => spaces.map((s) => ({ value: s.id, label: s.name })),
    [spaces],
  );

  const openCreateDialog = () => {
    const now = new Date();
    now.setMinutes(0, 0, 0);
    setDialog({
      kind: 'create',
      title: '',
      status: 'scheduled',
      startedAtLocal: toLocalDateTimeInput(now),
      location: '',
      participantsRaw: '',
      summaryMd: '',
    });
  };

  const handleCreateSubmit = async () => {
    if (dialog.kind !== 'create' || !activeSpaceId) return;
    const title = dialog.title.trim();
    if (!title) return;
    await createMeeting({
      space_id: activeSpaceId,
      title,
      status: dialog.status,
      started_at: dialog.startedAtLocal
        ? new Date(dialog.startedAtLocal).toISOString()
        : null,
      location: dialog.location.trim() || null,
      participants: splitCommaList(dialog.participantsRaw),
      summary_md: dialog.summaryMd.trim() || null,
    });
    setDialog({ kind: 'none' });
  };

  const handleSaveDetail = async () => {
    if (!detail || !draft || !draft.title.trim()) return;
    await updateMeeting(detail.meeting.id, {
      title: draft.title.trim(),
      status: draft.status,
      location: draft.location.trim(),
      participants: splitCommaList(draft.participantsRaw),
      linked_uris: splitCommaList(draft.linkedUrisRaw),
      summary_md: draft.summaryMd,
      notes_md: draft.notesMd,
      transcript_md: draft.transcriptMd,
    });
  };

  const handleAudioPicked = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !detail) return;
    await uploadAudio(detail.meeting.id, file);
  };

  const handleAddActionItem = async () => {
    if (!detail) return;
    const title = newAction.title.trim();
    if (!title) return;
    await createActionItem(detail.meeting.id, {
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

  const handleConfirmDelete = async () => {
    if (dialog.kind !== 'confirm_delete') return;
    await deleteMeeting(dialog.meetingId);
    setDialog({ kind: 'none' });
  };

  const busy = phase !== 'idle';

  return (
    <PageFrame
      className="meet-page"
      title={
        <div className="meet-toolbar-left">
          {spaceOptions.length > 0 && activeSpaceId ? (
            <Select
              ariaLabel="选择空间"
              className="meet-space-select"
              value={activeSpaceId}
              onChange={(val) => setActiveSpaceId(val)}
              options={spaceOptions}
            />
          ) : null}

          <div
            className="meet-segmented"
            role="tablist"
            aria-label="会议状态筛选"
          >
            {STATUS_FILTER_TABS.map((tab) => (
              <button
                key={tab.value}
                type="button"
                role="tab"
                aria-selected={statusFilter === tab.value}
                className={`meet-segmented-btn${statusFilter === tab.value ? ' is-active' : ''}`}
                onClick={() => setStatusFilter(tab.value)}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>
      }
      actions={
        <div className="meet-toolbar-right">
          <div className="meet-search-box">
            <span className="meet-search-icon" aria-hidden="true">
              <Search size={14} strokeWidth={1.75} />
            </span>
            <input
              type="text"
              className="meet-search-input"
              aria-label="搜索会议纪要"
              placeholder="搜索标题或摘要…"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  submitSearch();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  clearSearch();
                }
              }}
            />
            {searchQuery ? (
              <ActionTooltip label="清空搜索">
                <button
                  type="button"
                  className="meet-search-clear"
                  aria-label="清空搜索"
                  onClick={clearSearch}
                >
                  <X size={12} strokeWidth={2} />
                </button>
              </ActionTooltip>
            ) : null}
          </div>

          <button
            type="button"
            className="meet-btn-primary"
            disabled={!activeSpaceId}
            onClick={openCreateDialog}
          >
            <Plus size={15} strokeWidth={2} />
            <span>新建会议</span>
          </button>
        </div>
      }
    >
      <div className="meet-content">
        {error ? (
          <div className="meet-banner-error" role="alert">
            <span>{error}</span>
            <button
              type="button"
              className="meet-btn-secondary"
              onClick={clearError}
            >
              关闭
            </button>
          </div>
        ) : null}

        {!activeSpaceId ? (
          <div className="meet-empty">请先选择工作空间</div>
        ) : meetings.length === 0 ? (
          <div className="meet-empty">
            <div className="meet-empty-icon">
              <Mic size={20} strokeWidth={1.75} />
            </div>
            <div>
              {phase === 'loading'
                ? '正在加载会议列表…'
                : '暂无会议记录'}
            </div>
          </div>
        ) : (
          <div className="meet-list">
            {meetings.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`meet-card${selectedMeetingId === item.id ? ' is-selected' : ''}`}
                onClick={() => {
                  setSelectedMeetingId(item.id);
                  setDetailTab('notes');
                }}
              >
                <div className="meet-card-top">
                  <span className="meet-card-title">{item.title}</span>
                  <span className={statusPillClass(item.status)}>
                    {STATUS_LABELS[item.status]}
                  </span>
                </div>

                {item.summary_md ? (
                  <div className="meet-card-summary">{item.summary_md}</div>
                ) : null}

                <div className="meet-card-meta tabular-nums">
                  <span className="meet-meta-item">
                    <Clock size={12} strokeWidth={1.75} />
                    <span>
                      {formatDateTime(item.started_at ?? item.created_at)}
                    </span>
                  </span>

                  <span className="meet-meta-item">
                    <Users size={12} strokeWidth={1.75} />
                    <span>{item.participants.length} 位参会人</span>
                  </span>

                  <span className="meet-meta-item">
                    <CheckSquare size={12} strokeWidth={1.75} />
                    <span>
                      {item.open_action_count} / {item.action_item_count} 待办
                    </span>
                  </span>

                  {item.location ? (
                    <span className="meet-meta-item">
                      <MapPin size={12} strokeWidth={1.75} />
                      <span>{item.location}</span>
                    </span>
                  ) : null}

                  {item.has_audio_blob ? (
                    <span className="meet-audio-badge">
                      <FileAudio size={12} strokeWidth={1.75} />
                      <span>已含录音</span>
                    </span>
                  ) : null}
                </div>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Meeting Detail Drawer */}
      <Sheet
        side="right"
        open={Boolean(selectedMeetingId)}
        onOpenChange={(open) => {
          if (!open) setSelectedMeetingId(null);
        }}
        title={detail?.meeting.title ?? '会议详情'}
        description={
          detail
            ? formatDateTime(detail.meeting.started_at ?? detail.meeting.created_at)
            : undefined
        }
        className="meet-sheet"
      >
        {!detail || !draft ? (
          <div className="meet-empty">正在加载会议详情…</div>
        ) : (
          <div className="meet-detail">
            <div className="meet-detail-header-bar">
              <div className="meet-detail-tabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={detailTab === 'notes'}
                  className={`meet-detail-tab${detailTab === 'notes' ? ' is-active' : ''}`}
                  onClick={() => setDetailTab('notes')}
                >
                  摘要与纪要
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={detailTab === 'transcript'}
                  className={`meet-detail-tab${detailTab === 'transcript' ? ' is-active' : ''}`}
                  onClick={() => setDetailTab('transcript')}
                >
                  转写原文
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={detailTab === 'actions'}
                  className={`meet-detail-tab tabular-nums${detailTab === 'actions' ? ' is-active' : ''}`}
                  onClick={() => setDetailTab('actions')}
                >
                  行动项 ({detail.action_items.length})
                </button>
              </div>

              <div className="meet-detail-actions">
                <ActionTooltip label="删除会议">
                  <button
                    type="button"
                    className="meet-icon-btn"
                    aria-label="删除会议"
                    onClick={() =>
                      setDialog({
                        kind: 'confirm_delete',
                        meetingId: detail.meeting.id,
                        meetingTitle: detail.meeting.title,
                      })
                    }
                  >
                    <Trash2 size={14} strokeWidth={1.75} />
                  </button>
                </ActionTooltip>

                <button
                  type="button"
                  className="meet-btn-primary"
                  disabled={busy || !draft.title.trim()}
                  onClick={() => void handleSaveDetail()}
                >
                  <Save size={14} strokeWidth={1.75} />
                  <span>{phase === 'saving' ? '保存中…' : '保存更改'}</span>
                </button>
              </div>
            </div>

            {/* Audio Attachment Panel */}
            <div className="meet-audio-panel">
              <div className="meet-audio-info">
                <FileAudio size={18} strokeWidth={1.75} />
                <div>
                  <div className="meet-audio-name">
                    {detail.meeting.has_audio_blob
                      ? (detail.meeting.audio_filename ?? '会议录音附件')
                      : '未上传录音'}
                  </div>
                  {detail.meeting.has_audio_blob ? (
                    <div className="meet-audio-size tabular-nums">
                      {formatBytes(detail.meeting.audio_size_bytes)}
                      {detail.meeting.audio_mime_type
                        ? ` · ${detail.meeting.audio_mime_type}`
                        : ''}
                    </div>
                  ) : null}
                </div>
              </div>

              <div className="meet-audio-actions">
                <input
                  ref={audioInputRef}
                  type="file"
                  accept="audio/*,.mp3,.wav,.m4a,.ogg,.webm,.flac"
                  className="meet-hidden-input"
                  onChange={(e) => void handleAudioPicked(e)}
                />
                <button
                  type="button"
                  className="meet-btn-secondary"
                  disabled={phase === 'uploading'}
                  onClick={() => audioInputRef.current?.click()}
                >
                  <Upload size={13} strokeWidth={1.75} />
                  <span>
                    {phase === 'uploading'
                      ? '上传中…'
                      : detail.meeting.has_audio_blob
                        ? '替换录音'
                        : '上传录音'}
                  </span>
                </button>

                {detail.meeting.has_audio_blob ? (
                  <button
                    type="button"
                    className="meet-btn-secondary"
                    onClick={() =>
                      void downloadAudio(
                        detail.meeting.id,
                        detail.meeting.audio_filename ?? 'meeting-audio',
                      )
                    }
                  >
                    <Download size={13} strokeWidth={1.75} />
                    <span>下载</span>
                  </button>
                ) : null}
              </div>
            </div>

            {detailTab === 'notes' ? (
              <div className="meet-form">
                <label className="meet-field">
                  <span className="meet-label">会议标题</span>
                  <input
                    type="text"
                    className="meet-input"
                    value={draft.title}
                    onChange={(e) =>
                      setDraft({ ...draft, title: e.target.value })
                    }
                  />
                </label>

                <div className="meet-form-row">
                  <label className="meet-field">
                    <span className="meet-label">会议状态</span>
                    <Select
                      ariaLabel="会议状态"
                      value={draft.status}
                      onChange={(val) =>
                        setDraft({ ...draft, status: val as MeetingStatus })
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
                        setDraft({ ...draft, location: e.target.value })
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
                      setDraft({ ...draft, participantsRaw: e.target.value })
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
                      setDraft({ ...draft, linkedUrisRaw: e.target.value })
                    }
                  />
                </label>

                <label className="meet-field">
                  <span className="meet-label">结构化摘要</span>
                  <textarea
                    className="meet-textarea"
                    placeholder="核心结论、决议与风险摘要…"
                    value={draft.summaryMd}
                    onChange={(e) =>
                      setDraft({ ...draft, summaryMd: e.target.value })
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
                      setDraft({ ...draft, notesMd: e.target.value })
                    }
                  />
                </label>
              </div>
            ) : detailTab === 'transcript' ? (
              <div className="meet-form">
                <label className="meet-field">
                  <span className="meet-label">转写原文（Markdown / 纯文本）</span>
                  <textarea
                    className="meet-textarea meet-textarea-lg"
                    placeholder="粘贴或编辑逐字转写文本…"
                    value={draft.transcriptMd}
                    onChange={(e) =>
                      setDraft({ ...draft, transcriptMd: e.target.value })
                    }
                  />
                </label>
              </div>
            ) : (
              <div className="meet-actions-section">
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
                        setNewAction({
                          ...newAction,
                          assigneeName: e.target.value,
                        })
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
                        setNewAction({
                          ...newAction,
                          linkedUri: e.target.value,
                        })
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

                {detail.action_items.length === 0 ? (
                  <div className="meet-empty">暂无行动项</div>
                ) : (
                  <div className="meet-action-list">
                    {detail.action_items.map((act) => (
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
                              void updateActionItem(detail.meeting.id, act.id, {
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
                              onClick={() =>
                                void deleteActionItem(detail.meeting.id, act.id)
                              }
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
            )}
          </div>
        )}
      </Sheet>

      {/* Create Meeting Dialog */}
      <ModalDialog
        open={dialog.kind === 'create'}
        onOpenChange={(open) => {
          if (!open) setDialog({ kind: 'none' });
        }}
        title="新建会议"
        footer={
          dialog.kind === 'create' ? (
            <div className="meet-dialog-footer-actions">
              <button
                type="button"
                className="meet-btn-secondary"
                onClick={() => setDialog({ kind: 'none' })}
              >
                取消
              </button>
              <button
                type="button"
                className="meet-btn-primary"
                disabled={busy || !dialog.title.trim()}
                onClick={() => void handleCreateSubmit()}
              >
                {phase === 'saving' ? '创建中…' : '创建会议'}
              </button>
            </div>
          ) : null
        }
      >
        {dialog.kind === 'create' ? (
          <div className="meet-form">
            <label className="meet-field">
              <span className="meet-label">会议标题</span>
              <input
                type="text"
                className="meet-input"
                placeholder="例如：Q4 架构评审会"
                value={dialog.title}
                onChange={(e) =>
                  setDialog({ ...dialog, title: e.target.value })
                }
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleCreateSubmit();
                  }
                }}
              />
            </label>

            <div className="meet-form-row">
              <label className="meet-field">
                <span className="meet-label">状态</span>
                <Select
                  ariaLabel="初始状态"
                  value={dialog.status}
                  onChange={(val) =>
                    setDialog({ ...dialog, status: val as MeetingStatus })
                  }
                  options={MEETING_STATUS_OPTIONS}
                />
              </label>

              <label className="meet-field">
                <span className="meet-label">开始时间</span>
                <input
                  type="datetime-local"
                  className="meet-input tabular-nums"
                  value={dialog.startedAtLocal}
                  onChange={(e) =>
                    setDialog({ ...dialog, startedAtLocal: e.target.value })
                  }
                />
              </label>
            </div>

            <label className="meet-field">
              <span className="meet-label">地点（可选）</span>
              <input
                type="text"
                className="meet-input"
                placeholder="会议室或线上链接"
                value={dialog.location}
                onChange={(e) =>
                  setDialog({ ...dialog, location: e.target.value })
                }
              />
            </label>

            <label className="meet-field">
              <span className="meet-label">参会人（逗号分隔）</span>
              <input
                type="text"
                className="meet-input"
                placeholder="张三, 李四"
                value={dialog.participantsRaw}
                onChange={(e) =>
                  setDialog({ ...dialog, participantsRaw: e.target.value })
                }
              />
            </label>

            <label className="meet-field">
              <span className="meet-label">议程或摘要（可选）</span>
              <textarea
                className="meet-textarea"
                placeholder="简要记录会议议题…"
                value={dialog.summaryMd}
                onChange={(e) =>
                  setDialog({ ...dialog, summaryMd: e.target.value })
                }
              />
            </label>
          </div>
        ) : null}
      </ModalDialog>

      {/* Confirm Delete Meeting Dialog */}
      <ModalDialog
        open={dialog.kind === 'confirm_delete'}
        onOpenChange={(open) => {
          if (!open) setDialog({ kind: 'none' });
        }}
        title="删除会议"
        description={
          dialog.kind === 'confirm_delete'
            ? `确定要删除「${dialog.meetingTitle}」及其关联录音与行动项吗？此操作不可撤销。`
            : undefined
        }
        footer={
          <div className="meet-dialog-footer-actions">
            <button
              type="button"
              className="meet-btn-secondary"
              onClick={() => setDialog({ kind: 'none' })}
            >
              取消
            </button>
            <button
              type="button"
              className="meet-btn-danger"
              disabled={busy}
              onClick={() => void handleConfirmDelete()}
            >
              确认删除
            </button>
          </div>
        }
      >
        <div />
      </ModalDialog>
    </PageFrame>
  );
}
