import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildExportMarkdown,
  buildExportSrt,
  buildExportVtt,
  computeSilenceRanges,
  computeSpeakerStats,
  extractAnchorsFromMarkdown,
  findActiveSegmentIndex,
  findClosestSegmentIndex,
  findSearchMatchIndices,
  formatDurationHuman,
  formatMsToTimecode,
  normalizeTranscriptSegments,
  parseTimestampToMs,
  resolveAsrUnconfiguredHint,
  splitHighlightParts,
  stripActionItemsMarkdownSection,
  stripAnchorComments,
} from "../components/meetings/meeting-utils.ts";

describe("meetings utilities (timecodes, segments, speakers, search, export)", () => {
  it("parses milliseconds, seconds, MM:SS, HH:MM:SS and deep-link anchors", () => {
    assert.equal(parseTimestampToMs(62000), 62000);
    assert.equal(parseTimestampToMs("62000"), 62000);
    assert.equal(parseTimestampToMs("t=5000"), 5000);
    assert.equal(parseTimestampToMs("#t=62000"), 62000);
    assert.equal(parseTimestampToMs("5000ms"), 5000);
    assert.equal(parseTimestampToMs("12.5s"), 12500);
    assert.equal(parseTimestampToMs("01:02"), 62000);
    assert.equal(parseTimestampToMs("00:01:02,350"), 62350);
    assert.equal(parseTimestampToMs("1:01:02.500"), 3662500);
    assert.equal(parseTimestampToMs(""), null);
    assert.equal(parseTimestampToMs("invalid"), null);
  });

  it("formats milliseconds to MM:SS, HH:MM:SS, SRT and VTT timecodes", () => {
    assert.equal(formatMsToTimecode(0), "00:00");
    assert.equal(formatMsToTimecode(62000), "01:02");
    assert.equal(formatMsToTimecode(3662000), "01:01:02");
    assert.equal(
      formatMsToTimecode(62350, { alwaysHours: true, msSeparator: "," }),
      "00:01:02,350",
    );
    assert.equal(
      formatMsToTimecode(62350, { alwaysHours: true, msSeparator: "." }),
      "00:01:02.350",
    );
    assert.equal(formatDurationHuman(135000, true), "2分15秒");
    assert.equal(formatDurationHuman(135000, false), "2m 15s");
  });

  it("strips leaked HTML anchor comments and parses legacy transcript lines cleanly", () => {
    const legacy = [
      "<!-- anchor: t=00:00:02 -->",
      "**[00:00:02] Speaker 1**: 我们今天同步 Q2 发布计划。",
      "<!-- anchor: t=00:00:08 -->",
      "**[00:00:08] Speaker 2**: 音字同步和附件解析已完成评审。",
    ].join("\n");

    assert.equal(stripAnchorComments("hello <!-- anchor: t=00:00:02 --> world"), "hello  world");

    const segments = normalizeTranscriptSegments(undefined, legacy);
    assert.equal(segments.length, 2);
    assert.equal(segments[0].speaker_name, "Speaker 1");
    assert.equal(segments[0].start_ms, 2000);
    assert.equal(segments[0].end_ms, 8000);
    assert.equal(segments[0].text, "我们今天同步 Q2 发布计划。");
    assert.ok(!segments[0].text.includes("<!--"));
    assert.equal(segments[1].speaker_name, "Speaker 2");
    assert.equal(segments[1].start_ms, 8000);
  });

  it("extracts markdown anchors and strips duplicate Action Items section", () => {
    const md = [
      "<!-- anchor: t=00:01:00 -->",
      "## 核心结论",
      "- 确认 [00:01:00] 推进上线",
      "",
      "## 行动项",
      "- 完成端到端测试",
      "- 同步文档",
      "",
      "## 风险提示",
      "- 注意大文件内存占用",
    ].join("\n");

    const { cleanMd, anchors } = extractAnchorsFromMarkdown(md);
    assert.deepEqual(anchors, ["00:01:00"]);
    assert.ok(!cleanMd.includes("<!--"));

    const deduped = stripActionItemsMarkdownSection(cleanMd);
    assert.ok(deduped.includes("核心结论"));
    assert.ok(deduped.includes("风险提示"));
    assert.ok(!deduped.includes("完成端到端测试"));
  });

  it("computes speaker stats, active segment sync, silence gaps and search highlights", () => {
    const segments = [
      { id: "s1", speaker_name: "Alice", start_ms: 0, end_ms: 4000, text: "Hello budget review" },
      { id: "s2", speaker_name: "Bob", start_ms: 6500, end_ms: 10500, text: "Confirmed Q2 target" },
      { id: "s3", speaker_name: "Alice", start_ms: 11000, end_ms: 13000, text: "Ship budget deck" },
    ];

    const stats = computeSpeakerStats(segments);
    assert.equal(stats.length, 2);
    assert.equal(stats[0].name, "Alice");
    assert.equal(stats[0].turns, 2);
    assert.equal(stats[0].duration_ms, 6000);
    assert.ok(Math.abs(stats[0].ratio - 0.6) < 0.001);

    assert.equal(findActiveSegmentIndex(segments, 2500), 0);
    assert.equal(findActiveSegmentIndex(segments, 7000), 1);
    assert.equal(findClosestSegmentIndex(segments, 5000), 0);

    const silences = computeSilenceRanges(segments, 1500);
    assert.deepEqual(silences, [{ startSec: 4, endSec: 6.5 }]);

    const hits = findSearchMatchIndices(segments, "budget");
    assert.deepEqual(hits, [0, 2]);

    const parts = splitHighlightParts("Hello budget review", "budget");
    assert.deepEqual(parts, [
      { text: "Hello ", hit: false },
      { text: "budget", hit: true },
      { text: " review", hit: false },
    ]);
  });

  it("generates valid SRT, VTT and structured Markdown exports", () => {
    const segments = [
      { id: "s1", speaker_name: "张三", start_ms: 1200, end_ms: 4500, text: "开始讨论需求。" },
      { id: "s2", speaker_name: "李四", start_ms: 5000, end_ms: 9250, text: "本周五前交付。" },
    ];

    const srt = buildExportSrt(segments);
    assert.match(srt, /^1\n00:00:01,200 --> 00:00:04,500\n张三: 开始讨论需求。/);
    assert.match(srt, /2\n00:00:05,000 --> 00:00:09,250\n李四: 本周五前交付。/);

    const vtt = buildExportVtt(segments);
    assert.ok(vtt.startsWith("WEBVTT\n\n"));
    assert.match(vtt, /00:00:01\.200 --> 00:00:04\.500\n<v 张三>开始讨论需求。/);

    const md = buildExportMarkdown({
      title: "产品周会",
      chapters: [{ id: "c1", title: "需求对齐", summary: "锁定范围", start_ms: 1200 }],
      enhancedMd: "核心结论已完成。",
      actionItems: [{ title: "输出原型", owner: "李四", due_date: "2026-05-01", status: "open" }],
      notesMd: "补充手记",
      segments,
    });
    assert.ok(md.includes("# 产品周会"));
    assert.ok(md.includes("[00:01] **需求对齐**"));
    assert.ok(md.includes("- [ ] 输出原型 @李四 (2026-05-01)"));
    assert.ok(md.includes("补充手记"));
    assert.ok(md.includes("[00:05] **李四**: 本周五前交付。"));
  });

  it("localizes unconfigured ASR hint cleanly without leaking CJK into English UI", () => {
    const zhHint = "未检测到语音转写服务（FDBASE_ASR_URL 或兼容模型网关）。";
    const enFallback = "ASR is not configured. Audio is saved safely for playback.";
    assert.equal(resolveAsrUnconfiguredHint(zhHint, true, enFallback), zhHint);
    assert.equal(resolveAsrUnconfiguredHint(zhHint, false, enFallback), enFallback);
    assert.equal(resolveAsrUnconfiguredHint("Custom EN hint", false, enFallback), "Custom EN hint");
    assert.equal(resolveAsrUnconfiguredHint(undefined, true, enFallback), enFallback);
  });
});
