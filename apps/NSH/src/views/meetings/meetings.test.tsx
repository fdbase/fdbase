/**
 * Unit & headless UI tests for redesigned 3-pane MeetingsView:
 * - Clean initial viewport (no permanent PIPL banner, no exposed dBFS/FLAC/spool clutter)
 * - Left recency-grouped roster sidebar + conditional offline / Local Spool footer tray
 * - Floating lifecycle dock bar + gear popover (device, consent mode, macOS Speech, PIPL lock, dBFS)
 * - Auto-opened collapsible right transcript drawer during recording + inline click-to-rename speaker
 * - Real-time `rmsDbfs` updates, elapsed timer, FLAC chunk telemetry, macOS Speech partial->final
 * - Non-intrusive Tencent Meeting detection & TCC / tap-fallback / quota banners
 * - Server `/api/v1/meetings` SSOT sync, LLM minutes generation, 3-way dispatch & offline fallback
 */
import { describe, expect, open, type StubResponse, test } from "nsh/test";
import {
  formatAudioDeviceName,
  resolveAudioDeviceIcon,
  resolveSelectedDeviceSummary,
} from "./audioPrefs";
import { formatGenerationModeLabel } from "./MeetingCanvasBody";
import { formatSpoolStatusLabel } from "./MeetingsSidebar";
import { formatTranscriptChannelLabel } from "./MeetingTranscriptDrawer";
import {
  buildMinutesFromServerResponse,
  buildStructuredMinutesLocal,
  formatDurationSec,
  formatTimestampMs,
  levelDbToPercent,
  mapConsentToServer,
  mapLocalSegmentsToUpsert,
  meetingsBridge,
} from "./meetingsBridge";

const SPACE_UUID = "11111111-1111-4111-8111-111111111111";

function jsonResp(body: unknown, status = 200): StubResponse {
  return {
    status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

function buildMeetingsOnlineNetwork(): Record<string, StubResponse> {
  return {
    "GET */api/v1/meetings/mtg-hist-001*": jsonResp({
      meeting: {
        id: "mtg-hist-001",
        space_id: SPACE_UUID,
        title: "历史复盘会",
        status: "completed",
        audio_duration_ms: 185000,
        consent_mode: "announced_notice",
        summary_md: "历史会议已完成里程碑评审。",
        summary_status: "completed",
      },
      transcript_md: "[00:05] 主持人: 历史会议回顾完成。",
      notes_md: "# 历史复盘会\n\n历史会议已完成里程碑评审。",
      action_items: [
        {
          id: "ai-hist-1",
          meeting_id: "mtg-hist-001",
          title: "归档里程碑文档",
          assignee_name: "主持人",
          priority: "medium",
          status: "open",
        },
      ],
      segments: [
        {
          id: "seg-hist-1",
          meeting_id: "mtg-hist-001",
          seq: 0,
          start_ms: 5000,
          end_ms: 12000,
          channel: "dual_lr",
          speaker_label: "主持人",
          text: "历史会议回顾完成。",
        },
      ],
    }),
    "GET */api/v1/meetings?*": jsonResp([
      {
        id: "mtg-hist-001",
        space_id: SPACE_UUID,
        title: "历史复盘会",
        status: "completed",
        audio_duration_ms: 185000,
        consent_mode: "explicit_banner",
        segment_count: 1,
        updated_at: "2026-01-01T08:00:00Z",
      },
    ]),
    "POST */api/v1/meetings": jsonResp(
      {
        meeting: {
          id: "mtg-live-001",
          space_id: SPACE_UUID,
          title: "例会同步纪要",
          status: "in_progress",
          consent_mode: "explicit_banner",
          updated_at: "2026-01-01T10:00:00Z",
        },
        transcript_md: "",
        notes_md: "",
        action_items: [],
        segments: [],
      },
      201,
    ),
    "PATCH */api/v1/meetings/mtg-live-001": jsonResp({
      meeting: {
        id: "mtg-live-001",
        space_id: SPACE_UUID,
        title: "例会同步纪要",
        status: "completed",
        audio_duration_ms: 12000,
        consent_mode: "explicit_banner",
        updated_at: "2026-01-01T10:05:00Z",
      },
      transcript_md: "",
      notes_md: "",
      action_items: [],
      segments: [],
    }),
    "PUT */api/v1/meetings/mtg-live-001/segments*": jsonResp({
      segments: [
        {
          id: "srv-seg-1",
          meeting_id: "mtg-live-001",
          seq: 0,
          start_ms: 0,
          end_ms: 4000,
          channel: "mic",
          speaker_label: "架构师",
          text: "最终决定：下季度采用 FLAC 无损录音并接入 AI Gateway 纪要。",
        },
      ],
    }),
    "PATCH */api/v1/meetings/mtg-live-001/speakers*": jsonResp({
      updated_count: 1,
    }),
    "POST */api/v1/meetings/mtg-live-001/generate-minutes*": jsonResp({
      detail: {
        meeting: {
          id: "mtg-live-001",
          space_id: SPACE_UUID,
          title: "例会同步纪要",
          status: "completed",
          summary_md: "AI 提炼：决定全面启用 FLAC 压缩与服务端 LLM 纪要生成。",
          summary_status: "completed",
          updated_at: "2026-01-01T10:06:00Z",
        },
        transcript_md: "",
        notes_md: "# 例会同步纪要\n\n## 摘要\nAI 提炼：决定全面启用 FLAC 压缩与服务端 LLM 纪要生成。",
        action_items: [
          {
            id: "ai-llm-1",
            meeting_id: "mtg-live-001",
            title: "前端团队跟进端到端测试覆盖",
            assignee_name: "架构师",
            priority: "high",
            status: "open",
          },
        ],
        segments: [],
      },
      generation_mode: "llm",
      decisions: ["下季度采用 FLAC 无损录音并接入 AI Gateway 纪要。"],
      created_action_items: [
        {
          id: "ai-llm-1",
          meeting_id: "mtg-live-001",
          title: "前端团队跟进端到端测试覆盖",
          assignee_name: "架构师",
          priority: "high",
          status: "open",
        },
      ],
      synced_memory_count: 0,
    }),
    "POST */api/v1/kb/documents*": jsonResp({
      id: "page-minutes-001",
      title: "例会同步纪要 — 会议纪要",
      kind: "page",
    }),
    "GET */api/v1/tables*": jsonResp({
      tables: [
        {
          id: "tbl-unrelated-todo",
          slug: "personal_tasks",
          name: "个人待办清单",
        },
        {
          id: "tbl-actions-001",
          slug: "meeting_action_items",
          name: "会议待办清单",
        },
      ],
    }),
    "POST */api/v1/tables/tbl-actions-001/records*": jsonResp({
      id: "rec-001",
      data: {},
    }),
    [`POST */api/v1/spaces/${SPACE_UUID}/memory/ingest*`]: jsonResp({
      id: "mem-001",
      kind: "decision",
    }),
  };
}

function buildMeetingsOfflineNetwork(): Record<string, StubResponse> {
  return {
    "GET */api/v1/meetings*": jsonResp({ error: "offline" }, 503),
    "POST */api/v1/meetings": jsonResp({ error: "offline" }, 503),
    "POST */api/v1/kb/documents*": jsonResp({
      id: "page-offline-001",
      title: "例会同步纪要 — 会议纪要",
      kind: "page",
    }),
  };
}

describe("meetingsBridge V2 contracts, PIPL redline & formatters", () => {
  test("hard-locks enableCrossMeetingVoiceprint to false and maps server V2 contracts accurately", () => {
    expect(formatDurationSec(75)).toBe("01:15");
    expect(formatTimestampMs(65_000)).toBe("01:05");
    expect(levelDbToPercent(-60)).toBe(0);
    expect(levelDbToPercent(-12)).toBe(80);
    expect(levelDbToPercent(0)).toBe(100);
    expect(meetingsBridge.complianceNotice("zh-CN")).toContain("声纹");
    expect(mapConsentToServer("announced")).toBe("announced_notice");
    expect(mapConsentToServer("explicit_banner")).toBe("explicit_banner");
    expect(mapConsentToServer("local_private")).toBe("local_private");

    const upsertItems = mapLocalSegmentsToUpsert([
      {
        segmentId: "s1",
        index: 0,
        startMs: 1200,
        endMs: 5400,
        channel: "mic",
        speakerLabel: "架构师",
        text: "最终决定：会议录音严禁开启跨会议声纹追踪。",
        confidence: 0.99,
      },
    ]);
    expect(upsertItems.length).toBe(1);
    expect(upsertItems[0].seq).toBe(0);
    expect(upsertItems[0].start_ms).toBe(1200);
    expect(upsertItems[0].speaker_label).toBe("架构师");

    const localPayload = buildStructuredMinutesLocal({
      sessionId: "cap-100",
      title: "Q1 架构评审",
      spaceSlug: "default",
      consentMode: "explicit_banner",
      segments: [
        {
          segmentId: "s1",
          index: 0,
          startMs: 0,
          endMs: 8000,
          channel: "mic",
          speakerLabel: "架构师",
          text: "最终决定：会议录音严禁开启跨会议声纹追踪。",
          confidence: 0.99,
        },
        {
          segmentId: "s2",
          index: 1,
          startMs: 9000,
          endMs: 16000,
          channel: "system",
          speakerLabel: "研发负责人",
          text: "待办：本周五前完成 ApprovalsView 与 ExtensionSlotHost 集成测试。",
          confidence: 0.97,
        },
      ],
    });
    expect(localPayload.enableCrossMeetingVoiceprint).toBe(false);
    expect(localPayload.generationMode).toBe("local_offline");
    expect(localPayload.decisions.length).toBe(1);
    expect(localPayload.actionItems.length).toBe(1);

    const serverMinutes = buildMinutesFromServerResponse(
      {
        detail: {
          meeting: {
            id: "mtg-999",
            space_id: SPACE_UUID,
            title: "评审会",
            status: "completed",
            summary_md: "LLM 摘要",
          },
          transcript_md: "",
          notes_md: "# 评审会\n\nLLM 摘要",
          action_items: [
            {
              id: "ai-1",
              meeting_id: "mtg-999",
              title: "跟进压测",
              assignee_name: "Alice",
              priority: "high",
              status: "open",
            },
          ],
        },
        generation_mode: "llm",
        decisions: ["上线 V2 协议"],
        created_action_items: [],
        synced_memory_count: 1,
      },
      "default",
      "explicit_banner",
      "review",
    );
    expect(serverMinutes.enableCrossMeetingVoiceprint).toBe(false);
    expect(serverMinutes.generationMode).toBe("llm");
    expect(serverMinutes.meetingId).toBe("mtg-999");
    expect(serverMinutes.decisions).toEqual(["上线 V2 协议"]);
    expect(formatGenerationModeLabel("llm", true).label).toContain("LLM");
    expect(formatGenerationModeLabel("heuristic_fallback", true).label).toContain("降级");

    expect(formatTranscriptChannelLabel("mic", true)).toBe("麦克风");
    expect(formatTranscriptChannelLabel("system", true)).toBe("系统音频");
    expect(formatTranscriptChannelLabel("dual_lr", true)).toBe("双轨采集");
    expect(formatTranscriptChannelLabel("dual_lr", false)).toBe("Dual Track");
    expect(formatSpoolStatusLabel("pending", true)).toBe("待上传");
    expect(formatSpoolStatusLabel("failed", true)).toBe("上传失败");
    expect(formatSpoolStatusLabel("uploaded", false)).toBe("Uploaded");

    expect(resolveAudioDeviceIcon({ name: "AirPods Pro", kind: "mic" })).toBe("headphones");
    expect(resolveAudioDeviceIcon({ name: "MacBook Pro Microphone", kind: "mic" })).toBe("laptop");
    expect(resolveAudioDeviceIcon({ name: "Studio USB Mic", kind: "mic" })).toBe("mic");
    expect(resolveAudioDeviceIcon({ name: "System Loopback", kind: "system_loopback" })).toBe("volume-2");
    expect(formatAudioDeviceName("  MacBook Pro   Microphone ")).toBe("MacBook Pro Microphone");
    expect(
      resolveSelectedDeviceSummary(
        [{ id: "airpods", name: "AirPods Pro", kind: "mic", isDefault: true, channels: 1, sampleRate: 16000 }],
        "airpods",
        true,
      ),
    ).toEqual({ name: "AirPods Pro", icon: "headphones" });
  });
});

describe("MeetingsView layered 3-pane headless end-to-end flows", () => {
  test("hides engineering chrome at rest, opens live transcript & compliance banner while recording, supports inline speaker rename, server sync, and 3-way dispatch", async () => {
    const app = await open("./MeetingsTestHarness.tsx", {
      width: 1280,
      height: 920,
      locale: "zh-Hans-CN",
      network: buildMeetingsOnlineNetwork(),
    });

    await app.waitFor("id:meetings-view");
    await app.waitFor("id:meetings-sidebar");
    await app.waitFor("id:meetings-launcher-canvas");
    await app.waitFor("id:meetings-history-item-mtg-hist-001");
    expect(app.texts()).toContain("历史复盘会");
    expect(app.texts()).toContain("开一场会");
    expect(app.texts()).toContain("导入会议");

    // Idle launcher stays ultra-clean: no detail chrome, no permanent PIPL/SSOT clutter
    expect(app.texts()).not.toContain("服务端 SSOT 已连接");
    expect(app.texts()).not.toContain("PIPL: 跨会议声纹已锁闭");
    expect(app.texts()).not.toContain("生成纪要");

    // Opening the focused audio popover shows icon-led capture tiles, direct device list,
    // conditional dictation switch, and Settings -> Audio handoff — zero compliance/dB/FLAC clutter
    await app.press("id:meetings-settings-trigger");
    await app.waitFor("id:meetings-settings-popover");
    await app.waitFor("id:meetings-mode-dual");
    await app.waitFor("id:meetings-mode-mic");
    await app.waitFor("id:meetings-device-mic-1");
    await app.waitFor("id:meetings-device-mic-usb");
    await app.waitFor("id:meetings-speech-toggle");
    await app.waitFor("id:meetings-open-audio-settings");
    expect(app.texts()).not.toContain("录音与合规设置");
    expect(app.texts()).not.toContain("PIPL: 跨会议声纹已锁闭");
    expect(app.texts()).not.toContain("参会告知方式");
    expect(app.texts()).not.toContain("FLAC");
    expect(app.texts().some((line) => line.includes("-60 dB"))).toBe(false);
    // Direct-pick device selection updates live without nested select dropdowns
    await app.press("id:meetings-device-mic-usb");
    await app.waitFor("text:Studio USB Mic");
    await app.press("id:meetings-device-mic-1");
    await app.keyboard.press("Escape");

    // Non-intrusive Tencent Meeting detection prompt (MUST NOT auto-start recording)
    await app.press("id:harness-emit-meeting-detected");
    await app.waitFor("id:meetings-detected-banner");
    await app.waitFor("id:meetings-start-btn");
    await app.press("id:meetings-detected-dismiss-btn");

    // Start recording -> creates server meeting, shows PIPL recording banner & auto-opens transcript drawer
    await app.press("id:meetings-start-btn");
    await app.waitFor("id:meetings-pause-btn");
    await app.waitFor("id:meetings-pipl-banner");
    await app.waitFor("id:meetings-transcript-pane");
    expect(
      app.texts().some(
        (line) =>
          line.includes("start:flac=true") &&
          line.includes("dev=mic-1") &&
          line.includes("vp=false") &&
          line.includes("mid=mtg-live-001"),
      ),
    ).toBe(true);
    expect(app.texts().some((line) => line.includes("speech:1/0"))).toBe(true);

    // Real-time `rmsDbfs` update & FLAC chunk telemetry
    await app.press("id:harness-emit-rms-level");
    await app.press("id:harness-emit-flac-chunk");
    await app.waitFor("id:meetings-flac-chunks-readout");
    expect(app.texts().some((line) => line.includes("已落盘 1 分片"))).toBe(true);

    // Wait >1.1s for real 1s timer to advance from 00:00 using `startedAtMs`
    await new Promise((resolve) => setTimeout(resolve, 1150));
    expect(app.texts().some((line) => /^00:0[2-9]$/.test(line))).toBe(true);

    // Real-time macOS Speech partial draft -> final segment auto-append in right drawer
    await app.press("id:harness-emit-speech-partial");
    await app.waitFor("id:meetings-partial-transcript");
    await app.press("id:harness-emit-speech-final");
    await app.waitFor("text:最终决定：下季度采用 FLAC 无损录音并接入 AI Gateway 纪要。");

    // Compliance & runtime alerts: TCC permission, tap fallback, quota error
    await app.press("id:harness-emit-alerts");
    await app.waitFor("id:meetings-tcc-warning");
    await app.waitFor("id:meetings-tap-fallback-banner");
    await app.waitFor("id:meetings-error-banner");

    // Pause -> Resume -> Stop (verifies speech stop/restart & bound spool auto-upload)
    await app.press("id:meetings-pause-btn");
    await app.waitFor("id:meetings-resume-btn");
    await app.press("id:meetings-resume-btn");
    await app.waitFor("id:meetings-stop-btn");
    await app.press("id:meetings-stop-btn");
    await app.waitFor("id:meetings-start-btn");
    expect(app.texts().some((line) => line.includes("retry:spool-bound-1:mid=mtg-live-001"))).toBe(
      true,
    );

    // Inline click-to-rename speaker (`我 (本机听写)` -> `架构师`)
    await app.press("text:我 (本机听写)");
    await app.waitFor("id:meetings-speaker-rename-bar");
    await app.type("id:meetings-rename-to-input", "架构师");
    await app.press("id:meetings-rename-speaker-btn");
    await app.waitFor("text:已将本次会议发言人「我 (本机听写)」重命名为「架构师」");

    // Export transcript from drawer header -> shows real filePath in Toast
    await app.press("id:meetings-export-transcript-btn");
    await app.waitFor("text:已导出听写稿（1 段）");
    expect(
      app.texts().some((line) => line.includes("/tmp/fdbase/recordings/exports/mtg-live-001.md")),
    ).toBe(true);

    // Generate structured minutes via server AI Gateway LLM endpoint
    await app.press("id:meetings-generate-minutes-btn");
    await app.waitFor("id:meetings-minutes-content");
    await app.waitFor("text:AI Gateway LLM 生成");
    await app.waitFor("text:AI 提炼：决定全面启用 FLAC 压缩与服务端 LLM 纪要生成。");

    // 3-way dispatch: Space Page, exact `meeting_action_items` Table, canonical MemoryHub URI
    await app.press("id:meetings-save-page-btn");
    await app.waitFor("id:meetings-open-page-btn");

    await app.press("id:meetings-write-table-btn");
    await app.waitFor("id:meetings-open-tables-btn");

    await app.press("id:meetings-distill-memory-btn");
    await app.waitFor("id:meetings-open-memory-btn");

    // Switch to historical server meeting from left sidebar roster
    await app.press("id:meetings-history-item-mtg-hist-001");
    await app.waitFor("text:历史会议回顾完成。");
  });

  test("degrades cleanly to local offline mode when server is unreachable", async () => {
    const app = await open("./MeetingsTestHarness.tsx", {
      width: 1280,
      height: 920,
      locale: "zh-Hans-CN",
      network: buildMeetingsOfflineNetwork(),
    });

    await app.waitFor("id:meetings-view");
    await app.waitFor("id:meetings-empty-illustration");
    await app.waitFor("id:meetings-empty-label");
    await app.waitFor("id:meetings-launcher-canvas");
    await app.waitFor("id:meetings-offline-indicator");
    expect(app.texts()).toContain("还没有会议");
    expect(app.texts()).toContain("开一场会");

    // Recording still works seamlessly offline (and opens transcript drawer)
    await app.press("id:meetings-start-btn");
    await app.waitFor("id:meetings-stop-btn");
    await app.press("id:meetings-stop-btn");
    await app.waitFor("id:meetings-start-btn");

    // Manual note with speaker toggle + offline structured minutes fallback
    await app.press("id:meetings-manual-speaker-toggle");
    await app.type("id:meetings-manual-speaker-input", "产品经理");
    await app.type("id:meetings-manual-text-input", "最终决定：离线模式必须保持完整录音与纪要能力。");
    await app.press("id:meetings-add-segment-btn");
    await app.waitFor("text:最终决定：离线模式必须保持完整录音与纪要能力。");

    await app.press("id:meetings-generate-minutes-btn");
    await app.waitFor("id:meetings-minutes-content");
    await app.waitFor("text:本机离线抽取");
  });

  test("imports local audio file from empty launcher via Picker.pickFiles and transitions into meeting detail", async () => {
    const app = await open("./MeetingsTestHarness.tsx", {
      width: 1280,
      height: 920,
      locale: "zh-Hans-CN",
      network: {
        "GET */api/v1/meetings?*": jsonResp([]),
        "POST */api/v1/meetings": jsonResp(
          {
            meeting: {
              id: "mtg-import-001",
              space_id: SPACE_UUID,
              title: "产品周会录音",
              status: "completed",
              consent_mode: "explicit_banner",
              updated_at: "2026-01-02T03:00:00Z",
            },
            transcript_md: "",
            notes_md: "",
            action_items: [],
            segments: [],
          },
          201,
        ),
        "POST */api/v1/meetings/mtg-import-001/audio*": jsonResp({
          meeting: {
            id: "mtg-import-001",
            space_id: SPACE_UUID,
            title: "产品周会录音",
            status: "completed",
            has_audio_blob: true,
            audio_filename: "产品周会录音.m4a",
            audio_duration_ms: 95000,
            consent_mode: "explicit_banner",
            updated_at: "2026-01-02T03:01:00Z",
          },
          transcript_md: "",
          notes_md: "",
          action_items: [],
          segments: [],
        }),
      },
    });

    await app.waitFor("id:meetings-empty-illustration");
    await app.waitFor("id:meetings-launcher-canvas");
    expect(app.texts()).toContain("还没有会议");

    app.onPick(() => [
      {
        name: "产品周会录音.m4a",
        type: "audio/mp4",
        data: new Uint8Array([0x00, 0x01, 0x02, 0x03]),
      },
    ]);

    await app.press("id:meetings-import-btn");
    await app.waitFor("id:meetings-header-bar");
    await app.waitFor("id:meetings-history-item-mtg-import-001");
    await app.waitFor("text:已导入会议「产品周会录音」");
  });
});
