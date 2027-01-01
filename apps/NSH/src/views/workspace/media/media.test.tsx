/**
 * Unit tests for W30 ADR-0005 full-media knowledge sub-plugins (`ext.photos`, `ext.videos`,
 * `ext.audio`, `ext.whiteboard`) and unified `core.workspace` graceful degradation.
 */
import { describe, expect, test } from "nsh/test";
import {
  AudioWaveformTranscriptView,
  distributeMasonryColumns,
  findActiveSubtitleIndex,
  formatMediaTimestamp,
  isMediaPluginId,
  MEDIA_SUB_PLUGIN_REGISTRY,
  MediaPluginFallbackCard,
  MediaSubPluginHost,
  mergeAudioTranscriptSegments,
  PhotosMasonryView,
  resolveMediaPluginForMime,
  shouldDegradeMediaPlugin,
  VideoSubtitlePlayerView,
  WhiteboardSpatialView,
} from "./MediaSubPlugins";

describe("W30 Media Sub-Plugin Registry & Graceful Degradation (ADR-0005)", () => {
  test("registers all 4 media sub-plugins with workspace_node + editor_embed slots and file fallback", () => {
    const ids = Object.keys(MEDIA_SUB_PLUGIN_REGISTRY);
    expect(ids).toEqual(["ext.photos", "ext.videos", "ext.audio", "ext.whiteboard"]);

    for (const id of ids) {
      expect(isMediaPluginId(id)).toBe(true);
      const spec = MEDIA_SUB_PLUGIN_REGISTRY[id as keyof typeof MEDIA_SUB_PLUGIN_REGISTRY];
      expect(spec.uiSlots).toEqual(["workspace_node", "editor_embed"]);
      expect(spec.fallbackKind).toBe("file");
      expect(spec.embedSlashCommand.startsWith("/")).toBe(true);
    }

    expect(isMediaPluginId("core.workspace")).toBe(false);
    expect(resolveMediaPluginForMime("image/webp")).toBe("ext.photos");
    expect(resolveMediaPluginForMime("video/mp4")).toBe("ext.videos");
    expect(resolveMediaPluginForMime("audio/wav")).toBe("ext.audio");
    expect(resolveMediaPluginForMime("application/vnd.fdbase.whiteboard+json")).toBe(
      "ext.whiteboard",
    );
    expect(resolveMediaPluginForMime("application/pdf")).toBeNull();
  });

  test("degrades automatically to core.workspace File card whenever a media sub-plugin is disabled", () => {
    const active = ["core.workspace", "ext.photos"];
    expect(shouldDegradeMediaPlugin("ext.photos", active)).toBe(false);
    expect(shouldDegradeMediaPlugin("ext.videos", active)).toBe(true);
    expect(shouldDegradeMediaPlugin("ext.audio", active)).toBe(true);
    expect(shouldDegradeMediaPlugin("ext.whiteboard", active)).toBe(true);

    // Exported component contracts are intact
    expect(typeof MediaSubPluginHost).toBe("function");
    expect(typeof MediaPluginFallbackCard).toBe("function");
    expect(typeof PhotosMasonryView).toBe("function");
    expect(typeof VideoSubtitlePlayerView).toBe("function");
    expect(typeof AudioWaveformTranscriptView).toBe("function");
    expect(typeof WhiteboardSpatialView).toBe("function");
  });

  test("packs photo masonry waterfall columns evenly by aspect ratio weight", () => {
    const items = [
      { id: "p1", aspectRatio: 0.5 }, // tall portrait (height weight 2.0)
      { id: "p2", aspectRatio: 2.0 }, // wide landscape (height weight 0.5)
      { id: "p3", aspectRatio: 2.0 }, // wide landscape (height weight 0.5)
      { id: "p4", aspectRatio: 1.0 }, // square (height weight 1.0)
    ];
    const cols = distributeMasonryColumns(items, 2);
    expect(cols.length).toBe(2);
    expect(cols[0].map((i) => i.id)).toEqual(["p1"]);
    expect(cols[1].map((i) => i.id)).toEqual(["p2", "p3", "p4"]);
  });

  test("matches video subtitle cues accurately and formats tabular media timestamps", () => {
    expect(formatMediaTimestamp(0)).toBe("00:00");
    expect(formatMediaTimestamp(84)).toBe("01:24");
    expect(formatMediaTimestamp(3665)).toBe("1:01:05");
    expect(formatMediaTimestamp(-5)).toBe("00:00");

    const cues = [
      { id: "c1", startSec: 0, endSec: 5, text: "开场白" },
      { id: "c2", startSec: 6, endSec: 14, text: "核心架构演进" },
      { id: "c3", startSec: 20, endSec: 28, text: "总结与排期" },
    ];
    expect(findActiveSubtitleIndex(cues, 3)).toBe(0);
    expect(findActiveSubtitleIndex(cues, 10)).toBe(1);
    expect(findActiveSubtitleIndex(cues, 16)).toBe(-1);
    expect(findActiveSubtitleIndex(cues, 28)).toBe(2);
  });

  test("merges adjacent same-speaker audio transcript segments within gap threshold", () => {
    const merged = mergeAudioTranscriptSegments(
      [
        { id: "s1", speaker: "林然", startSec: 0, endSec: 4, text: "今天对齐" },
        { id: "s2", speaker: "林然", startSec: 6, endSec: 11, text: "知识库多模态插件。" },
        { id: "s3", speaker: "陈晨", startSec: 12, endSec: 18, text: "收到，支持优雅降级。" },
        { id: "s4", speaker: "陈晨", startSec: 35, endSec: 40, text: "超过间隔单独成段。" },
      ],
      8,
    );
    expect(merged.length).toBe(3);
    expect(merged[0]).toEqual({
      id: "s1",
      speaker: "林然",
      startSec: 0,
      endSec: 11,
      text: "今天对齐 知识库多模态插件。",
      segmentCount: 2,
    });
    expect(merged[1].speaker).toBe("陈晨");
    expect(merged[1].segmentCount).toBe(1);
    expect(merged[2].startSec).toBe(35);
  });
});
