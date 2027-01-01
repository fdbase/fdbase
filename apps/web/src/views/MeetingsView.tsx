import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CheckSquare,
  Clock,
  FileAudio,
  ListTree,
  MapPin,
  Mic,
  Plus,
  Save,
  Search,
  Trash2,
  Users,
  X,
} from 'lucide-react';
import type { MeetingId, MeetingStatus } from '../api/types';
import { useMeetings } from '../hooks/useMeetings';
import {
  ActionTooltip,
  ModalDialog,
  PageFrame,
  Select,
  Sheet,
} from '../primitives';
import { useAppActions, useAppWorkspace } from '../state/app-store';
import { MeetingActionsPane } from './meetings/MeetingActionsPane';
import {
  MeetingAudioPlayer,
  type SeekRequest,
} from './meetings/MeetingAudioPlayer';
import {
  MeetingNotesPane,
  type MeetingNotesDraft,
} from './meetings/MeetingNotesPane';
import { MeetingTranscriptPane } from './meetings/MeetingTranscriptPane';
import { WebMeetingRecorder } from './meetings/WebMeetingRecorder';
import {
  formatClockSec,
  formatDateTime,
  isImeComposing,
  MEETING_STATUS_OPTIONS,
  splitCommaList,
  STATUS_FILTER_TABS,
  STATUS_LABELS,
  statusPillClass,
  toLocalDateTimeInput,
} from './meetings/formatters';
import './meetings.css';

export interface MeetingsViewProps {
  selectedMeetingId?: MeetingId | null;
  onSelectMeeting?: (id: MeetingId | null) => void;
  onNavigateFdbUri?: (uri: string) => void;
}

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

export function MeetingsView({
  selectedMeetingId: controlledMeetingId = null,
  onSelectMeeting,
  onNavigateFdbUri,
}: MeetingsViewProps) {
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
    lastMinutesResult,
    clearLastMinutesResult,
    lastExtractResult,
    clearLastExtractResult,
    phase,
    error,
    clearError,
    createMeeting,
    updateMeeting,
    deleteMeeting,
    uploadAudio,
    downloadAudio,
    upsertSegments,
    renameSpeaker,
    generateMinutes,
    extractActions,
    createActionItem,
    updateActionItem,
    deleteActionItem,
  } = useMeetings(activeSpaceId, {
    initialMeetingId: controlledMeetingId,
    onSelectedMeetingChange: onSelectMeeting,
  });

  const [dialog, setDialog] = useState<MeetingDialogState>({ kind: 'none' });
  const [detailTab, setDetailTab] = useState<DetailTab>('notes');
  const [draft, setDraft] = useState<MeetingNotesDraft | null>(null);
  const [audioTimeSec, setAudioTimeSec] = useState(0);
  const [seekRequest, setSeekRequest] = useState<SeekRequest | null>(null);

  useEffect(() => {
    setAudioTimeSec(0);
    setSeekRequest(null);
  }, [selectedMeetingId]);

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

  const handleConfirmDelete = async () => {
    if (dialog.kind !== 'confirm_delete') return;
    await deleteMeeting(dialog.meetingId);
    setDialog({ kind: 'none' });
  };

  const handleRecordingComplete = useCallback(
    async (file: File) => {
      if (!activeSpaceId) return;
      if (selectedMeetingId) {
        await uploadAudio(selectedMeetingId, file);
        return;
      }
      const now = new Date();
      const created = await createMeeting({
        space_id: activeSpaceId,
        title: `会议录音 ${formatDateTime(now.toISOString())}`,
        status: 'in_progress',
        started_at: now.toISOString(),
        consent_mode: 'explicit_banner',
      });
      await uploadAudio(created.meeting.id, file);
    },
    [activeSpaceId, createMeeting, selectedMeetingId, uploadAudio],
  );

  const handleSeekToMs = useCallback((startMs: number) => {
    setSeekRequest((prev) => ({
      timeSec: Math.max(0, startMs / 1000),
      seq: (prev?.seq ?? 0) + 1,
    }));
  }, []);

  const busy = phase !== 'idle';
  const segments = detail?.segments ?? [];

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

          <WebMeetingRecorder
            disabled={!activeSpaceId || phase === 'uploading'}
            targetMeetingTitle={detail?.meeting.title ?? null}
            onRecordingComplete={handleRecordingComplete}
          />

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
              {phase === 'loading' ? '正在加载会议列表…' : '暂无会议记录'}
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
                      <span>
                        {item.audio_duration_ms && item.audio_duration_ms > 0
                          ? formatClockSec(item.audio_duration_ms / 1000)
                          : '已含录音'}
                      </span>
                    </span>
                  ) : null}

                  {item.segment_count && item.segment_count > 0 ? (
                    <span className="meet-meta-item">
                      <ListTree size={12} strokeWidth={1.75} />
                      <span>{item.segment_count} 段转写</span>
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
            ? formatDateTime(
                detail.meeting.started_at ?? detail.meeting.created_at,
              )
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
                  className={`meet-detail-tab tabular-nums${detailTab === 'transcript' ? ' is-active' : ''}`}
                  onClick={() => setDetailTab('transcript')}
                >
                  转写{segments.length > 0 ? ` (${segments.length})` : ''}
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

            <MeetingAudioPlayer
              meetingId={detail.meeting.id}
              hasAudio={detail.meeting.has_audio_blob}
              audioFilename={detail.meeting.audio_filename}
              audioMimeType={detail.meeting.audio_mime_type}
              audioSizeBytes={detail.meeting.audio_size_bytes}
              audioDurationMs={detail.meeting.audio_duration_ms}
              audioRevision={`${detail.meeting.updated_at}:${detail.meeting.audio_size_bytes}:${detail.meeting.audio_filename ?? ''}`}
              uploading={phase === 'uploading'}
              currentTimeSec={audioTimeSec}
              seekRequest={seekRequest}
              onTimeUpdate={setAudioTimeSec}
              onUploadFile={async (file) => {
                await uploadAudio(detail.meeting.id, file);
              }}
              onDownload={() =>
                downloadAudio(
                  detail.meeting.id,
                  detail.meeting.audio_filename ?? 'meeting-audio',
                )
              }
            />

            {detailTab === 'notes' ? (
              <MeetingNotesPane
                meetingId={detail.meeting.id} spaceId={detail.meeting.space_id} draft={draft}
                generatingMinutes={phase === 'generating_minutes'}
                busy={busy}
                lastMinutesResult={lastMinutesResult}
                onChangeDraft={setDraft}
                onGenerateMinutes={async (req) => {
                  await generateMinutes(detail.meeting.id, req);
                }}
                onDismissMinutesResult={clearLastMinutesResult}
                onNavigateFdbUri={onNavigateFdbUri}
              />
            ) : detailTab === 'transcript' ? (
              <MeetingTranscriptPane
                meetingId={detail.meeting.id}
                segments={segments}
                transcriptMd={draft.transcriptMd}
                activeTimeSec={audioTimeSec}
                busy={busy}
                onChangeTranscriptMd={(next) =>
                  setDraft({ ...draft, transcriptMd: next })
                }
                onSeekToMs={handleSeekToMs}
                onUpsertSegments={async (req) => {
                  await upsertSegments(detail.meeting.id, req);
                }}
                onRenameSpeaker={async (fromLabel, toLabel) => {
                  await renameSpeaker(detail.meeting.id, fromLabel, toLabel);
                }}
              />
            ) : (
              <MeetingActionsPane
                actionItems={detail.action_items}
                busy={busy}
                extracting={phase === 'extracting_actions'}
                lastExtractResult={lastExtractResult}
                onDismissExtractResult={clearLastExtractResult}
                onExtractActions={async () => {
                  await extractActions(detail.meeting.id, { create: true });
                }}
                onCreateActionItem={async (req) => {
                  await createActionItem(detail.meeting.id, req);
                }}
                onUpdateActionItem={async (itemId, req) => {
                  await updateActionItem(detail.meeting.id, itemId, req);
                }}
                onDeleteActionItem={async (itemId) => {
                  await deleteActionItem(detail.meeting.id, itemId);
                }}
              />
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
