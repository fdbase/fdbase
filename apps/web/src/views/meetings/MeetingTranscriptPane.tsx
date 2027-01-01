import { useMemo, useState } from 'react';
import { Check, FileText, ListTree, Pencil, Plus, X } from 'lucide-react';
import type {
  MeetingId,
  MeetingTranscriptSegment,
  UpsertMeetingSegmentsRequest,
} from '../../api/types';
import { AddSegmentCard, type AddSegmentDraft } from './AddSegmentCard';
import {
  computeNextSegmentSeq,
  findActiveSegmentId,
  formatSpeakerDisplayName,
  formatTimestampMs,
  getChannelLabel,
  isImeComposing,
  parseTimestampToMs,
} from './formatters';

export interface MeetingTranscriptPaneProps {
  meetingId: MeetingId;
  segments: MeetingTranscriptSegment[];
  transcriptMd: string;
  activeTimeSec: number;
  busy: boolean;
  onChangeTranscriptMd: (next: string) => void;
  onSeekToMs: (startMs: number) => void;
  onUpsertSegments: (req: UpsertMeetingSegmentsRequest) => Promise<void>;
  onRenameSpeaker: (fromLabel: string, toLabel: string) => Promise<void>;
}

type TranscriptViewMode = 'segments' | 'markdown';

type TranscriptInteraction =
  | { kind: 'none' }
  | { kind: 'rename_speaker'; fromLabel: string; draftLabel: string }
  | ({ kind: 'add_segment' } & AddSegmentDraft);

export function MeetingTranscriptPane({
  segments,
  transcriptMd,
  activeTimeSec,
  busy,
  onChangeTranscriptMd,
  onSeekToMs,
  onUpsertSegments,
  onRenameSpeaker,
}: MeetingTranscriptPaneProps) {
  const [mode, setMode] = useState<TranscriptViewMode>('segments');
  const [interaction, setInteraction] = useState<TranscriptInteraction>({
    kind: 'none',
  });

  const activeSegmentId = useMemo(
    () => findActiveSegmentId(segments, Math.round(activeTimeSec * 1000)),
    [activeTimeSec, segments],
  );

  const speakerCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const seg of segments) {
      const rawLabel = seg.speaker_label ?? '';
      counts.set(rawLabel, (counts.get(rawLabel) ?? 0) + 1);
    }
    return counts;
  }, [segments]);

  const openAddSegment = () => {
    const lastSeg = segments[segments.length - 1];
    const defaultStartMs =
      activeTimeSec > 0
        ? Math.round(activeTimeSec * 1000)
        : lastSeg
          ? lastSeg.end_ms
          : 0;
    const defaultEndMs = defaultStartMs + 5000;
    setInteraction({
      kind: 'add_segment',
      startText: formatTimestampMs(defaultStartMs),
      endText: formatTimestampMs(defaultEndMs),
      channel: 'mic',
      speakerLabel: lastSeg?.speaker_label || '发言人 1',
      text: '',
      validationError: null,
    });
  };

  const handleConfirmRename = async () => {
    if (interaction.kind !== 'rename_speaker') return;
    const toLabel = interaction.draftLabel.trim();
    if (!toLabel || toLabel === interaction.fromLabel) {
      setInteraction({ kind: 'none' });
      return;
    }
    await onRenameSpeaker(interaction.fromLabel, toLabel);
    setInteraction({ kind: 'none' });
  };

  const handleConfirmAddSegment = async () => {
    if (interaction.kind !== 'add_segment') return;
    const text = interaction.text.trim();
    if (!text) {
      setInteraction({
        ...interaction,
        validationError: '请输入转写内容',
      });
      return;
    }
    const startMs = parseTimestampToMs(interaction.startText);
    const endMs = parseTimestampToMs(interaction.endText);
    if (startMs === null || endMs === null) {
      setInteraction({
        ...interaction,
        validationError: '时间格式请使用 MM:SS（例如 01:25）',
      });
      return;
    }
    const finalEndMs = endMs > startMs ? endMs : startMs + 3000;
    await onUpsertSegments({
      segments: [
        {
          seq: computeNextSegmentSeq(segments),
          start_ms: startMs,
          end_ms: finalEndMs,
          channel: interaction.channel,
          speaker_label: interaction.speakerLabel.trim() || '发言人 1',
          text,
        },
      ],
      replace: false,
    });
    setInteraction({ kind: 'none' });
  };

  return (
    <div className="meet-transcript-pane">
      <div className="meet-subtoolbar">
        <div
          className="meet-mode-switch"
          role="tablist"
          aria-label="转写视图模式"
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'segments'}
            className={`meet-mode-btn${mode === 'segments' ? ' is-active' : ''}`}
            onClick={() => setMode('segments')}
          >
            <ListTree size={13} strokeWidth={1.75} />
            <span className="tabular-nums">分段 ({segments.length})</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'markdown'}
            className={`meet-mode-btn${mode === 'markdown' ? ' is-active' : ''}`}
            onClick={() => setMode('markdown')}
          >
            <FileText size={13} strokeWidth={1.75} />
            <span>原始 Markdown</span>
          </button>
        </div>

        {mode === 'segments' ? (
          <button
            type="button"
            className="meet-btn-secondary"
            disabled={busy}
            onClick={openAddSegment}
          >
            <Plus size={13} strokeWidth={2} />
            <span>添加分段</span>
          </button>
        ) : null}
      </div>

      {mode === 'markdown' ? (
        <div className="meet-form">
          <label className="meet-field">
            <span className="meet-label">转写原文（Markdown / 纯文本）</span>
            <textarea
              className="meet-textarea meet-textarea-lg"
              placeholder="粘贴或编辑逐字转写文本…"
              value={transcriptMd}
              onChange={(e) => onChangeTranscriptMd(e.target.value)}
            />
          </label>
        </div>
      ) : (
        <div className="meet-segments-container">
          <div className="meet-pipl-hint">
            发言人标签遵循 PIPL 单会隔离原则，点击任意发言人即可批量重命名本场会议中的所有该发言人分段。
          </div>

          {interaction.kind === 'rename_speaker' ? (
            <div className="meet-speaker-rename-bar" role="form">
              <div className="meet-speaker-rename-info">
                批量重命名「{formatSpeakerDisplayName(interaction.fromLabel)}」
                （共{' '}
                <span className="tabular-nums">
                  {speakerCounts.get(interaction.fromLabel) ?? 0}
                </span>{' '}
                条分段）
              </div>
              <div className="meet-speaker-rename-controls">
                <input
                  type="text"
                  className="meet-input"
                  aria-label="新发言人名称"
                  placeholder="输入新的发言人名称…"
                  value={interaction.draftLabel}
                  onChange={(e) =>
                    setInteraction({
                      ...interaction,
                      draftLabel: e.target.value,
                    })
                  }
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      void handleConfirmRename();
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      setInteraction({ kind: 'none' });
                    }
                  }}
                />
                <button
                  type="button"
                  className="meet-btn-primary"
                  disabled={busy || !interaction.draftLabel.trim()}
                  onClick={() => void handleConfirmRename()}
                >
                  <Check size={13} strokeWidth={2} />
                  <span>批量更新</span>
                </button>
                <button
                  type="button"
                  className="meet-icon-btn"
                  aria-label="取消重命名"
                  onClick={() => setInteraction({ kind: 'none' })}
                >
                  <X size={13} strokeWidth={2} />
                </button>
              </div>
            </div>
          ) : null}

          {interaction.kind === 'add_segment' ? (
            <AddSegmentCard
              draft={interaction}
              busy={busy}
              onChange={(next) =>
                setInteraction({ kind: 'add_segment', ...next })
              }
              onCancel={() => setInteraction({ kind: 'none' })}
              onConfirm={handleConfirmAddSegment}
            />
          ) : null}

          {segments.length === 0 ? (
            <div className="meet-empty">
              <div>暂无结构化转写分段</div>
              {transcriptMd.trim() ? (
                <button
                  type="button"
                  className="meet-btn-secondary"
                  onClick={() => setMode('markdown')}
                >
                  查看原始 Markdown 转写
                </button>
              ) : null}
            </div>
          ) : (
            <div className="meet-segment-list">
              {segments.map((seg) => {
                const isActive = seg.id === activeSegmentId;
                const rawSpeakerLabel = seg.speaker_label ?? '';
                const speakerDisplayName =
                  formatSpeakerDisplayName(rawSpeakerLabel);
                return (
                  <div
                    key={seg.id}
                    data-segment-id={seg.id}
                    className={`meet-segment-row${isActive ? ' is-playing' : ''}`}
                  >
                    <div className="meet-segment-header">
                      <button
                        type="button"
                        className="meet-segment-ts tabular-nums"
                        aria-label={`跳转到 ${formatTimestampMs(seg.start_ms)}`}
                        onClick={() => onSeekToMs(seg.start_ms)}
                      >
                        [{formatTimestampMs(seg.start_ms)}]
                      </button>

                      <span className="meet-channel-badge">
                        {getChannelLabel(seg.channel)}
                      </span>

                      <button
                        type="button"
                        className="meet-speaker-chip"
                        aria-label={`重命名发言人 ${speakerDisplayName}`}
                        onClick={() =>
                          setInteraction({
                            kind: 'rename_speaker',
                            fromLabel: rawSpeakerLabel,
                            draftLabel: rawSpeakerLabel,
                          })
                        }
                      >
                        <span>{speakerDisplayName}</span>
                        <Pencil size={10} strokeWidth={1.75} />
                      </button>
                    </div>

                    <div className="meet-segment-text selectable">
                      {seg.text}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
