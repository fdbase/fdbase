import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ExtractMeetingActionsResponse,
  GenerateMeetingMinutesResponse,
  MeetingDetail,
  MeetingSummary,
  MeetingTranscriptSegment,
} from '../../api/types';
import { installMiniDom } from '../../test/miniDom';
import {
  computeNextSegmentSeq,
  findActiveSegmentId,
  formatSpeakerDisplayName,
  formatTimestampMs,
  matchRouteMeetingLink,
} from './formatters';
import { MeetingNotesPane } from './MeetingNotesPane';
import { MeetingTranscriptPane } from './MeetingTranscriptPane';

const mockApi = vi.hoisted(() => ({
  listMeetings: vi.fn<() => Promise<MeetingSummary[]>>(),
  getMeeting: vi.fn<(id: string) => Promise<MeetingDetail>>(),
  createMeeting: vi.fn(),
  updateMeeting: vi.fn(),
  deleteMeeting: vi.fn(),
  uploadMeetingAudio: vi.fn<(id: string, file: File) => Promise<MeetingDetail>>(),
  downloadMeetingAudio: vi.fn(),
  upsertMeetingSegments: vi.fn(),
  renameMeetingSpeaker: vi.fn(),
  generateMeetingMinutes: vi.fn(),
  extractMeetingActions: vi.fn(),
  createMeetingActionItem: vi.fn(),
  updateMeetingActionItem: vi.fn(),
  deleteMeetingActionItem: vi.fn(),
}));

vi.mock('../../state/app-store', () => ({
  useAppRealtime: () => ({ resyncEpoch: 0 }),
}));

vi.mock('../../api/meetings', () => ({
  listMeetings: mockApi.listMeetings,
  getMeeting: mockApi.getMeeting,
  createMeeting: mockApi.createMeeting,
  updateMeeting: mockApi.updateMeeting,
  deleteMeeting: mockApi.deleteMeeting,
  uploadMeetingAudio: mockApi.uploadMeetingAudio,
  downloadMeetingAudio: mockApi.downloadMeetingAudio,
  upsertMeetingSegments: mockApi.upsertMeetingSegments,
  renameMeetingSpeaker: mockApi.renameMeetingSpeaker,
  generateMeetingMinutes: mockApi.generateMeetingMinutes,
  extractMeetingActions: mockApi.extractMeetingActions,
  createMeetingActionItem: mockApi.createMeetingActionItem,
  updateMeetingActionItem: mockApi.updateMeetingActionItem,
  deleteMeetingActionItem: mockApi.deleteMeetingActionItem,
}));

import { useMeetings } from '../../hooks/useMeetings';

function makeSummary(overrides: Partial<MeetingSummary> = {}): MeetingSummary {
  return {
    id: 'meet-1',
    org_id: 'org-1',
    space_id: 'space-1',
    title: 'Q3 产品评审会',
    status: 'in_progress',
    started_at: '2026-08-01T10:00:00Z',
    ended_at: null,
    location: '3F 会议室',
    participants: ['Alice', 'Bob'],
    summary_md: '初步讨论目标',
    has_audio_blob: false,
    audio_filename: null,
    audio_mime_type: null,
    audio_size_bytes: 0,
    audio_duration_ms: 0,
    consent_mode: 'explicit_banner',
    transcription_status: 'idle',
    summary_status: 'idle',
    calendar_event_id: null,
    segment_count: 0,
    linked_uris: [],
    action_item_count: 0,
    open_action_count: 0,
    created_by: 'user-1',
    created_at: '2026-08-01T09:50:00Z',
    updated_at: '2026-08-01T10:00:00Z',
    ...overrides,
  };
}

function makeSegment(
  overrides: Partial<MeetingTranscriptSegment> = {},
): MeetingTranscriptSegment {
  return {
    id: 'seg-1',
    meeting_id: 'meet-1',
    seq: 1,
    start_ms: 5000,
    end_ms: 15000,
    channel: 'mic',
    speaker_label: 'Speaker 1',
    text: '我们需要在本周五前完成 Web 音频播放器升级。',
    confidence: 0.96,
    ...overrides,
  };
}

function makeDetail(overrides: Partial<MeetingDetail> = {}): MeetingDetail {
  return {
    meeting: makeSummary(),
    transcript_md: '原始转写内容',
    notes_md: '## 议题\n- 播放器体验升级',
    action_items: [],
    segments: [
      makeSegment({
        id: 'seg-1',
        seq: 1,
        start_ms: 0,
        end_ms: 12000,
        channel: 'mic',
        speaker_label: 'Speaker 1',
        text: '开场同步：回顾 P0 上传问题。',
      }),
      makeSegment({
        id: 'seg-2',
        seq: 2,
        start_ms: 12000,
        end_ms: 28000,
        channel: 'system',
        speaker_label: 'Speaker 2',
        text: '确认音频接口返回 MeetingDetail 并支持 Range 请求。',
      }),
    ],
    ...overrides,
  };
}

describe('useMeetings V2 contract & P0 upload regression', () => {
  let root: Root | null = null;
  let teardownDom: (() => void) | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    const dom = installMiniDom();
    teardownDom = dom.teardown;
    root = createRoot(dom.container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
      root = null;
    }
    teardownDom?.();
    teardownDom = null;
  });

  it('handles MeetingDetail returned by uploadMeetingAudio without crashing or corrupting list state', async () => {
    const initialSummary = makeSummary();
    const initialDetail = makeDetail({ meeting: initialSummary });
    const uploadedDetail = makeDetail({
      meeting: makeSummary({
        has_audio_blob: true,
        audio_filename: 'standup.webm',
        audio_mime_type: 'audio/webm',
        audio_size_bytes: 128_000,
        audio_duration_ms: 62_000,
        transcription_status: 'completed',
        segment_count: 2,
      }),
    });

    mockApi.listMeetings.mockResolvedValue([initialSummary]);
    mockApi.getMeeting.mockResolvedValue(initialDetail);
    mockApi.uploadMeetingAudio.mockResolvedValue(uploadedDetail);

    let hookRef: ReturnType<typeof useMeetings> | null = null;
    function Harness() {
      const state = useMeetings('space-1', { initialMeetingId: 'meet-1' });
      useEffect(() => {
        hookRef = state;
      });
      hookRef = state;
      return null;
    }

    await act(async () => {
      root!.render(<Harness />);
    });

    expect(hookRef!.selectedMeetingId).toBe('meet-1');
    expect(hookRef!.detail?.meeting.has_audio_blob).toBe(false);

    const audioFile = new File([new Uint8Array([1, 2, 3])], 'standup.webm', {
      type: 'audio/webm',
    });

    await act(async () => {
      const returned = await hookRef!.uploadAudio('meet-1', audioFile);
      expect(returned.meeting.has_audio_blob).toBe(true);
    });

    expect(hookRef!.phase).toBe('idle');
    expect(hookRef!.error).toBeNull();
    expect(hookRef!.detail?.meeting.audio_filename).toBe('standup.webm');
    expect(hookRef!.detail?.meeting.audio_duration_ms).toBe(62_000);
    // List entry MUST be a flat MeetingSummary (updated.meeting), never nested MeetingDetail
    expect(hookRef!.meetings).toHaveLength(1);
    expect(hookRef!.meetings[0].id).toBe('meet-1');
    expect(hookRef!.meetings[0].has_audio_blob).toBe(true);
    expect(hookRef!.meetings[0].audio_size_bytes).toBe(128_000);
  });

  it('batch-renames speaker across segments via PATCH /speakers and updates detail', async () => {
    const initialDetail = makeDetail();
    const renamedDetail = makeDetail({
      segments: initialDetail.segments?.map((seg) =>
        seg.speaker_label === 'Speaker 1'
          ? { ...seg, speaker_label: '张总' }
          : seg,
      ),
    });

    mockApi.listMeetings.mockResolvedValue([initialDetail.meeting]);
    mockApi.getMeeting.mockResolvedValue(initialDetail);
    mockApi.renameMeetingSpeaker.mockResolvedValue(renamedDetail);

    let hookRef: ReturnType<typeof useMeetings> | null = null;
    function Harness() {
      const state = useMeetings('space-1', { initialMeetingId: 'meet-1' });
      hookRef = state;
      return null;
    }

    await act(async () => {
      root!.render(<Harness />);
    });

    await act(async () => {
      await hookRef!.renameSpeaker('meet-1', 'Speaker 1', '张总');
    });

    expect(mockApi.renameMeetingSpeaker).toHaveBeenCalledWith('meet-1', {
      from_label: 'Speaker 1',
      to_label: '张总',
    });
    expect(hookRef!.detail?.segments?.[0].speaker_label).toBe('张总');
    expect(hookRef!.detail?.segments?.[1].speaker_label).toBe('Speaker 2');
    expect(hookRef!.phase).toBe('idle');
  });

  it('tracks AI minutes generation phase transitions and stores generation metadata', async () => {
    const initialDetail = makeDetail();
    const generatedDetail = makeDetail({
      meeting: makeSummary({
        summary_md: '**核心决议**：本周上线 V2 会议模块。',
        summary_status: 'completed',
      }),
      notes_md: '### 会议决议\n- 上线 V2 会议播放器',
    });

    let resolveGen: ((val: GenerateMeetingMinutesResponse) => void) | null =
      null;
    const genPromise = new Promise<GenerateMeetingMinutesResponse>((resolve) => {
      resolveGen = resolve;
    });

    mockApi.listMeetings.mockResolvedValue([initialDetail.meeting]);
    mockApi.getMeeting.mockResolvedValue(initialDetail);
    mockApi.generateMeetingMinutes.mockReturnValue(genPromise);

    let hookRef: ReturnType<typeof useMeetings> | null = null;
    function Harness() {
      const state = useMeetings('space-1', { initialMeetingId: 'meet-1' });
      hookRef = state;
      return null;
    }

    await act(async () => {
      root!.render(<Harness />);
    });

    let callPromise: Promise<GenerateMeetingMinutesResponse> | null = null;
    await act(async () => {
      callPromise = hookRef!.generateMinutes('meet-1', {
        template: 'review',
        create_action_items: true,
        sync_memory: true,
      });
    });

    expect(hookRef!.phase).toBe('generating_minutes');

    await act(async () => {
      resolveGen!({
        detail: generatedDetail,
        generation_mode: 'llm',
        decisions: ['上线 V2 会议播放器'],
        created_action_items: [],
        synced_memory_count: 2,
      });
      await callPromise;
    });

    expect(hookRef!.phase).toBe('idle');
    expect(hookRef!.detail?.meeting.summary_md).toContain('核心决议');
    expect(hookRef!.lastMinutesResult?.generation_mode).toBe('llm');
    expect(hookRef!.lastMinutesResult?.synced_memory_count).toBe(2);
  });

  it('extracts actions from notes and reloads detail when actions are created', async () => {
    const initialDetail = makeDetail();
    const extractRes: ExtractMeetingActionsResponse = {
      candidates: ['补全前端单元测试'],
      created: [
        {
          id: 'act-1',
          meeting_id: 'meet-1',
          org_id: 'org-1',
          space_id: 'space-1',
          title: '补全前端单元测试',
          priority: 'high',
          status: 'open',
          created_at: '2026-08-01T10:10:00Z',
          updated_at: '2026-08-01T10:10:00Z',
        },
      ],
    };

    mockApi.listMeetings.mockResolvedValue([initialDetail.meeting]);
    mockApi.getMeeting.mockResolvedValue(initialDetail);
    mockApi.extractMeetingActions.mockResolvedValue(extractRes);

    let hookRef: ReturnType<typeof useMeetings> | null = null;
    function Harness() {
      const state = useMeetings('space-1', { initialMeetingId: 'meet-1' });
      hookRef = state;
      return null;
    }

    await act(async () => {
      root!.render(<Harness />);
    });

    await act(async () => {
      const res = await hookRef!.extractActions('meet-1', { create: true });
      expect(res.created).toHaveLength(1);
    });

    expect(mockApi.extractMeetingActions).toHaveBeenCalledWith('meet-1', {
      create: true,
    });
    expect(hookRef!.lastExtractResult?.created).toHaveLength(1);
    expect(mockApi.getMeeting).toHaveBeenCalledTimes(2);
  });
});

describe('Meetings V2 rendering, bidirectional sync helpers & deep links', () => {
  it('parses /spaces/{space_id}/meetings/{meeting_id} deep link routes accurately', () => {
    expect(matchRouteMeetingLink('/spaces/space-alpha/meetings/meet-99')).toEqual(
      {
        spaceSegment: 'space-alpha',
        meetingId: 'meet-99',
      },
    );
    expect(matchRouteMeetingLink('/spaces/space-alpha/meetings')).toEqual({
      spaceSegment: 'space-alpha',
      meetingId: null,
    });
    expect(matchRouteMeetingLink('/spaces/space-alpha/tables/t-1')).toBeNull();
  });

  it('computes next segment seq without colliding on gapped sequences', () => {
    expect(computeNextSegmentSeq([])).toBe(1);
    expect(computeNextSegmentSeq([{ seq: 1 }, { seq: 3 }])).toBe(4);
    expect(computeNextSegmentSeq([{ seq: 5 }, { seq: 2 }])).toBe(6);
  });

  it('displays fallback label for empty speaker_label while preserving empty raw value for rename', () => {
    expect(formatSpeakerDisplayName('')).toBe('未命名发言人');
    expect(formatSpeakerDisplayName('张总')).toBe('张总');

    const unnamedSegments = [
      makeSegment({ id: 'seg-empty', seq: 1, speaker_label: '' }),
    ];
    const html = renderToStaticMarkup(
      <MeetingTranscriptPane
        meetingId="meet-1"
        segments={unnamedSegments}
        transcriptMd=""
        activeTimeSec={0}
        busy={false}
        onChangeTranscriptMd={() => {}}
        onSeekToMs={() => {}}
        onUpsertSegments={async () => {}}
        onRenameSpeaker={async () => {}}
      />,
    );
    expect(html).toContain('未命名发言人');
    expect(html).toContain('重命名发言人 未命名发言人');
  });

  it('finds active transcript segment by playback timestamp and formats MM:SS', () => {
    const segments = makeDetail().segments!;
    expect(formatTimestampMs(12_000)).toBe('00:12');
    expect(findActiveSegmentId(segments, 4_000)).toBe('seg-1');
    expect(findActiveSegmentId(segments, 15_000)).toBe('seg-2');
    expect(findActiveSegmentId(segments, 99_000)).toBeNull();
  });

  it('renders structured transcript segments with active playback highlight, channel badge, and speaker chips', () => {
    const segments = makeDetail().segments!;
    const html = renderToStaticMarkup(
      <MeetingTranscriptPane
        meetingId="meet-1"
        segments={segments}
        transcriptMd="raw"
        activeTimeSec={15}
        busy={false}
        onChangeTranscriptMd={() => {}}
        onSeekToMs={() => {}}
        onUpsertSegments={async () => {}}
        onRenameSpeaker={async () => {}}
      />,
    );

    expect(html).toContain('[00:00]');
    expect(html).toContain('[00:12]');
    expect(html).toContain('麦克风');
    expect(html).toContain('系统声');
    expect(html).toContain('Speaker 1');
    expect(html).toContain('Speaker 2');
    expect(html).toContain('meet-segment-row is-playing');
    expect(html).toContain('PIPL');
  });

  it('renders AI minutes generation result badges (LLM and heuristic fallback)', () => {
    const draft = {
      title: '评审会',
      status: 'completed' as const,
      location: '线上',
      participantsRaw: 'Alice, Bob',
      linkedUrisRaw: '',
      summaryMd: '**摘要**：达成共识',
      notesMd: '- 行动 1',
      transcriptMd: '',
    };

    const htmlLlm = renderToStaticMarkup(
      <MeetingNotesPane
        draft={draft}
        generatingMinutes={false}
        busy={false}
        lastMinutesResult={{
          detail: makeDetail(),
          generation_mode: 'llm',
          decisions: ['决议 A'],
          created_action_items: [],
          synced_memory_count: 3,
        }}
        onChangeDraft={() => {}}
        onGenerateMinutes={async () => {}}
        onDismissMinutesResult={() => {}}
      />,
    );
    expect(htmlLlm).toContain('LLM 智能生成');
    expect(htmlLlm).toContain('沉淀记忆 3 条');

    const htmlFallback = renderToStaticMarkup(
      <MeetingNotesPane
        draft={draft}
        generatingMinutes={false}
        busy={false}
        lastMinutesResult={{
          detail: makeDetail(),
          generation_mode: 'heuristic_fallback',
          decisions: [],
          created_action_items: [],
          synced_memory_count: 0,
        }}
        onChangeDraft={() => {}}
        onGenerateMinutes={async () => {}}
        onDismissMinutesResult={() => {}}
      />,
    );
    expect(htmlFallback).toContain('规则抽取降级');
  });
});
