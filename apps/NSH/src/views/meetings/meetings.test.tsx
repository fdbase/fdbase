/**
 * Unit & headless UI tests for MeetingsView (ROADMAP §7 P1-2).
 */
import { describe, expect, open, type StubResponse, test } from "nsh/test";
import {
  buildStructuredMinutesLocal,
  formatDurationSec,
  formatTimestampMs,
  levelDbToPercent,
  meetingsBridge,
} from "./meetingsBridge";
import {
  formatSpoolStatusLabel,
  formatTranscriptChannelLabel,
} from "./TranscriptSegmentsPane";

function jsonResp(body: unknown, status = 200): StubResponse {
  return {
    status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

function buildMeetingsNetwork(): Record<string, StubResponse> {
  return {
    "POST */api/v1/kb/documents*": jsonResp({
      id: "page-minutes-001",
      title: "例会同步纪要 · 会议纪要",
      kind: "page",
    }),
    "GET */api/v1/tables*": jsonResp({
      tables: [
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
    "POST */api/v1/spaces/default/memory/ingest*": jsonResp({
      id: "mem-001",
      kind: "decision",
    }),
  };
}

describe("meetingsBridge PIPL compliance & local minutes builder", () => {
  test("hard-locks enableCrossMeetingVoiceprint to false and extracts decisions & action items", () => {
    expect(formatDurationSec(75)).toBe("01:15");
    expect(formatTimestampMs(65_000)).toBe("01:05");
    expect(levelDbToPercent(-60)).toBe(0);
    expect(levelDbToPercent(0)).toBe(100);
    expect(meetingsBridge.complianceNotice("zh-CN")).toContain("声纹");

    const payload = buildStructuredMinutesLocal({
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

    expect(payload.enableCrossMeetingVoiceprint).toBe(false);
    expect(payload.decisions.length).toBe(1);
    expect(payload.actionItems.length).toBe(1);
    expect(payload.tableRows.length).toBe(1);
    expect(payload.memoryProposals.length).toBe(1);
    expect(payload.pagePayload.markdown).toContain("Q1 架构评审");

    // Localized transcript channel & spool status labels (zero bare English enum leaks in zh-CN)
    expect(formatTranscriptChannelLabel("mic", true)).toBe("麦克风");
    expect(formatTranscriptChannelLabel("system", true)).toBe("系统音频");
    expect(formatTranscriptChannelLabel("dual_lr", true)).toBe("双轨采集");
    expect(formatTranscriptChannelLabel("dual_lr", false)).toBe("Dual Track");
    expect(formatSpoolStatusLabel("pending", true)).toBe("待上传");
    expect(formatSpoolStatusLabel("failed", true)).toBe("上传失败");
    expect(formatSpoolStatusLabel("uploaded", false)).toBe("Uploaded");
  });
});

describe("MeetingsView headless end-to-end flow", () => {
  test("records, pauses/resumes/stops, appends transcript, generates minutes, and dispatches to Page / Table / MemoryHub", async () => {
    const app = await open("./MeetingsTestHarness.tsx", {
      width: 1280,
      height: 920,
      locale: "zh-Hans-CN",
      network: buildMeetingsNetwork(),
    });

    await app.waitFor("id:meetings-view");
    await app.waitFor("id:meetings-pipl-banner");
    expect(app.texts()).toContain("离线会议录音与纪要");
    expect(app.texts()).toContain("PIPL: 跨会议声纹已锁闭");
    expect(app.texts()).toContain("上周复盘录音.wav");

    // Start -> Pause -> Resume -> Stop recording
    await app.press("id:meetings-start-btn");
    await app.waitFor("id:meetings-pause-btn");
    await app.press("id:meetings-pause-btn");
    await app.waitFor("id:meetings-resume-btn");
    await app.press("id:meetings-resume-btn");
    await app.waitFor("id:meetings-stop-btn");
    await app.press("id:meetings-stop-btn");
    await app.waitFor("id:meetings-start-btn");

    // Add two manual transcript segments (one decision, one action item)
    await app.type("id:meetings-manual-speaker-input", "产品经理");
    await app.type("id:meetings-manual-text-input", "最终决定：下周上线插件权限弹窗与热重载。");
    await app.press("id:meetings-add-segment-btn");
    await app.waitFor("text:最终决定：下周上线插件权限弹窗与热重载。");

    await app.type("id:meetings-manual-text-input", "待办：由前端团队跟进端到端测试覆盖。");
    await app.press("id:meetings-add-segment-btn");
    await app.waitFor("text:待办：由前端团队跟进端到端测试覆盖。");

    // Generate structured minutes
    await app.press("id:meetings-generate-minutes-btn");
    await app.waitFor("id:meetings-minutes-content");
    await app.waitFor("id:meetings-action-items-list");
    await app.waitFor("id:meetings-decisions-list");

    // Dispatch 1: Save as Space Page
    await app.press("id:meetings-save-page-btn");
    await app.waitFor("id:meetings-open-page-btn");

    // Dispatch 2: Write action items to Space Table
    await app.press("id:meetings-write-table-btn");
    await app.waitFor("id:meetings-open-tables-btn");

    // Dispatch 3: Distill key decisions to MemoryHub
    await app.press("id:meetings-distill-memory-btn");
    await app.waitFor("id:meetings-open-memory-btn");

    // Retry offline spool item
    await app.press("id:meetings-spool-retry-spool-1");
    await app.waitFor("text:离线音频已重试上传");
  });
});
