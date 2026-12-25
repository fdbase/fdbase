import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ViteDevServer } from "vite";

import { createTestViteServer } from "./helpers/vite-test-server.ts";

import type * as ApprovalDetailPaneMod from "../components/approvals/ApprovalDetailPane.tsx";
import type * as ApprovalDiffViewerMod from "../components/approvals/ApprovalDiffViewer.tsx";
import type * as AgentRoomWorkbenchMod from "../components/hub/AgentRoomWorkbench.tsx";
import type * as HubExportMod from "../components/hub/HubExport.tsx";
import type * as HubInspectorPaneMod from "../components/hub/HubInspectorPane.tsx";
import type * as ToolCallTimelineMod from "../components/hub/ToolCallTimeline.tsx";
import type * as I18nMod from "../lib/i18n.tsx";
import type { EnrichedApprovalItem } from "../lib/api-gov-ops.ts";
import type { AgentProfile, MessageView, ToolCallView } from "../types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");

describe("Hub, AgentRooms, Approvals & MobileCaptureSheet Tone AI adoption", () => {
  let server: ViteDevServer;
  let i18nMod: typeof I18nMod;
  let toolTimelineMod: typeof ToolCallTimelineMod;
  let inspectorMod: typeof HubInspectorPaneMod;
  let roomMod: typeof AgentRoomWorkbenchMod;
  let exportMod: typeof HubExportMod;
  let approvalDetailMod: typeof ApprovalDetailPaneMod;
  let approvalDiffMod: typeof ApprovalDiffViewerMod;

  before(async () => {
    server = await createTestViteServer(WEB_ROOT);
    [
      i18nMod,
      toolTimelineMod,
      inspectorMod,
      roomMod,
      exportMod,
      approvalDetailMod,
      approvalDiffMod,
    ] = (await Promise.all([
      server.ssrLoadModule("/src/lib/i18n.tsx"),
      server.ssrLoadModule("/src/components/hub/ToolCallTimeline.tsx"),
      server.ssrLoadModule("/src/components/hub/HubInspectorPane.tsx"),
      server.ssrLoadModule("/src/components/hub/AgentRoomWorkbench.tsx"),
      server.ssrLoadModule("/src/components/hub/HubExport.tsx"),
      server.ssrLoadModule("/src/components/approvals/ApprovalDetailPane.tsx"),
      server.ssrLoadModule("/src/components/approvals/ApprovalDiffViewer.tsx"),
    ])) as [
      typeof I18nMod,
      typeof ToolCallTimelineMod,
      typeof HubInspectorPaneMod,
      typeof AgentRoomWorkbenchMod,
      typeof HubExportMod,
      typeof ApprovalDetailPaneMod,
      typeof ApprovalDiffViewerMod,
    ];
    await Promise.all([i18nMod.loadLocaleDict("zh-CN"), i18nMod.loadLocaleDict("en")]);
  });

  after(async () => {
    await server?.close();
  });

  it("wires ToolCallTimeline multi-step executions to official ToneToolTrace and preserves single ToneToolCallCard", () => {
    const singleCall: ToolCallView[] = [
      {
        tool_call_id: "tc-1",
        tool_name: "kb_search",
        args: { query: "Q3 pricing" },
        result: [{ title: "Pricing Spec", snippet: "Base margin 28%" }],
        status: "done",
        duration_ms: 140,
      },
    ];
    const singleHtml = renderToStaticMarkup(
      React.createElement(
        i18nMod.I18nProvider,
        { initialLocale: "en" },
        React.createElement(toolTimelineMod.ToolCallTimeline, {
          toolCalls: singleCall,
          locale: "en",
        }),
      ),
    );
    assert.match(singleHtml, /data-slot="tone-tool-call-card"/);
    assert.match(singleHtml, /kb_search/);

    const multiCalls: ToolCallView[] = [
      ...singleCall,
      {
        tool_call_id: "tc-2",
        tool_name: "edit_file",
        args: { path: "pricing.md", old_text: "margin: 25%", new_text: "margin: 28%" },
        result: "ok",
        status: "done",
        duration_ms: 85,
      },
    ];
    const traceSteps = toolTimelineMod.mapToolCallsToTraceSteps(multiCalls);
    assert.equal(traceSteps.length, 2);
    assert.equal(traceSteps[1]?.diff?.length, 2);

    const multiHtml = renderToStaticMarkup(
      React.createElement(
        i18nMod.I18nProvider,
        { initialLocale: "zh-CN" },
        React.createElement(toolTimelineMod.ToolCallTimeline, {
          toolCalls: multiCalls,
          locale: "zh",
        }),
      ),
    );
    assert.match(multiHtml, /data-slot="tone-tool-trace"/);
    assert.match(multiHtml, /执行轨迹/);
  });

  it("renders HubInspectorPane artifacts, diffs, exports, and sources through ToneArtifactCanvas & ToneCitationChip", () => {
    const exportMd = exportMod.formatConversationToMarkdown(
      {
        id: "conv-1",
        title: "Pricing Strategy",
        spaceSlug: "sales",
        messages: [
          {
            id: "m-1",
            role: "assistant",
            content: "# Summary\n\nApproved margin floor is **28%**.",
            status: "done",
            created_at: "2026-12-23T00:00:00Z",
          },
        ],
      },
      "en",
    );
    const filename = exportMod.buildExportFilename({ id: "conv-1", title: "Pricing Strategy" });
    assert.equal(filename, "Pricing Strategy.md");

    const exportHtml = renderToStaticMarkup(
      React.createElement(inspectorMod.HubInspectorPane, {
        target: { kind: "export", title: "Pricing Strategy", filename, markdown: exportMd },
        locale: "en",
        onClose: () => {},
      }),
    );
    assert.match(exportHtml, /data-slot="tone-artifact-canvas"/);
    assert.match(exportHtml, /data-slot="tone-stream-markdown"/);
    assert.match(exportHtml, /Pricing Strategy/);

    const diffHtml = renderToStaticMarkup(
      React.createElement(inspectorMod.HubInspectorPane, {
        target: {
          kind: "diff",
          payload: {
            filename: "quote.json",
            oldCode: '{"margin": 0.22}\n',
            newCode: '{"margin": 0.28}\n',
          },
        },
        locale: "en",
        onClose: () => {},
      }),
    );
    assert.match(diffHtml, /data-slot="tone-artifact-canvas"/);
    assert.match(diffHtml, /data-slot="tone-diff-viewer"/);

    const sourceHtml = renderToStaticMarkup(
      React.createElement(inspectorMod.HubInspectorPane, {
        target: {
          kind: "source",
          spaceSlug: "sales",
          source: {
            id: "fdb://sales/file/handbook.md",
            index: 1,
            title: "Sales Handbook",
            domain: "sales/file",
            url: "fdb://sales/file/handbook.md",
            excerpt: "Minimum margin is 28%.",
            confidence: 0.94,
          },
        },
        locale: "zh",
        onClose: () => {},
      }),
    );
    assert.match(sourceHtml, /data-slot="tone-artifact-canvas"/);
    assert.match(sourceHtml, /data-slot="tone-citation-chip"/);
  });

  it("renders AgentRoomWorkbench with ToneAgentPlanCard, ToneChatMessage, and builds DAG/Tree topologies", () => {
    const profiles: AgentProfile[] = [
      {
        id: "p1",
        slug: "architect",
        name: "Architect",
        kind: "internal",
        model_alias: "default",
      },
      {
        id: "p2",
        slug: "reviewer",
        name: "Reviewer",
        kind: "internal",
        model_alias: "fast",
      },
      {
        id: "p3",
        slug: "judge",
        name: "Chief Judge",
        kind: "internal",
        model_alias: "reasoning",
      },
    ];
    const messages: MessageView[] = [
      {
        id: "u1",
        role: "user",
        content: "Evaluate edge deployment",
        status: "done",
        created_at: "2026-12-23T00:00:00Z",
      },
      {
        id: "a1",
        role: "assistant",
        sender_name: "Architect",
        content: "Recommend **Reverse WS** with SPKI pinning.",
        status: "done",
        created_at: "2026-12-23T00:00:05Z",
      },
    ];

    const topo = roomMod.buildAgentRoomTopology({
      roomMode: "debate",
      participants: [
        {
          slug: "architect",
          name: "Architect",
          role: "default",
          status: "done",
          durationMs: 420,
          tokens: 80,
        },
        {
          slug: "reviewer",
          name: "Reviewer",
          role: "fast",
          status: "running",
          durationMs: 220,
          tokens: 45,
        },
        { slug: "judge", name: "Chief Judge", role: "reasoning", status: "queued", durationMs: 0 },
      ],
      isRunning: true,
      hasUserPrompt: true,
      isZh: false,
    });
    assert.ok(topo.planSteps.length >= 4);
    assert.equal(topo.graphNodes.length, 4);
    assert.ok(topo.graphEdges.length >= 4);
    assert.equal(topo.treeNodes[0]?.children?.length, 3);

    const html = renderToStaticMarkup(
      React.createElement(roomMod.AgentRoomWorkbench, {
        roomMode: "parallel_synthesis",
        agentProfiles: profiles,
        selectedAgentSlugs: ["architect", "reviewer"],
        messages,
        isRunning: false,
        locale: "en",
      }),
    );
    assert.match(html, /data-slot="tone-agent-plan-card"/);
    assert.match(html, /data-slot="tone-chat-message"/);
    assert.match(html, /data-slot="tone-stream-markdown"/);
    assert.match(html, /@Architect/);
  });

  it("renders ApprovalDetailPane with ToneApprovalCard and ApprovalDiffViewer with ToneInlineReview", () => {
    const sampleApproval: EnrichedApprovalItem = {
      id: "apr-1",
      org_id: "org-1",
      space_id: "sp-1",
      space_slug: "sales",
      kind: "tool_l3",
      title: "Update Q4 floor price",
      risk_level: "high",
      status: "pending",
      requested_by_name: "Pricing Bot",
      created_at: "2026-12-23T00:00:00Z",
      updated_at: "2026-12-23T00:00:00Z",
      payload: {
        before: { floor_price: "$120", margin_pct: "24%" },
        after: { floor_price: "$135", margin_pct: "28%" },
      },
      context_summary: {
        customer: "Northwind",
        table_slug: "quotes",
      },
    };

    const diffHtml = renderToStaticMarkup(
      React.createElement(approvalDiffMod.ApprovalDiffViewer, {
        item: sampleApproval,
        isZh: false,
      }),
    );
    assert.match(diffHtml, /data-slot="tone-inline-review"/);
    assert.match(diffHtml, /<del[^>]*>120<\/del>/);
    assert.match(diffHtml, /<ins[^>]*>135<\/ins>/);

    const detailHtml = renderToStaticMarkup(
      React.createElement(
        i18nMod.I18nProvider,
        { initialLocale: "en" },
        React.createElement(approvalDetailMod.ApprovalDetailPane, {
          item: sampleApproval,
          spaces: [
            {
              id: "sp-1",
              slug: "sales",
              name: "Sales",
              kind: "department",
              description: "",
              mount_path: "",
            },
          ],
          locale: "en-US",
          isZh: false,
          canDecide: true,
          noteValue: "",
          onNoteChange: () => {},
          submitting: false,
          batchBusy: false,
          onDecide: () => {},
          onCancel: () => {},
        }),
      ),
    );
    assert.match(detailHtml, /data-slot="tone-approval-card"/);
    assert.match(detailHtml, /data-slot="tone-inline-review"/);
  });

  it("verifies HubView and MobileCaptureSheet source adoption of all core Tone AI primitives", () => {
    const hubDir = path.join(WEB_ROOT, "src/components/hub");
    const hubFiles = [
      path.join(WEB_ROOT, "src/components/HubView.tsx"),
      ...fs
        .readdirSync(hubDir, { withFileTypes: true })
        .filter((f) => f.isFile() && (f.name.endsWith(".ts") || f.name.endsWith(".tsx")))
        .map((f) => path.join(hubDir, f.name)),
    ];
    const hubSrc = hubFiles.map((f) => fs.readFileSync(f, "utf8")).join("\n");
    const captureSrc = fs.readFileSync(
      path.join(WEB_ROOT, "src/components/MobileCaptureSheet.tsx"),
      "utf8",
    );

    assert.match(hubSrc, /ToneChatThread/);
    assert.match(hubSrc, /TonePromptComposer/);
    assert.match(hubSrc, /ToneStreamMarkdown/);
    assert.match(hubSrc, /HubStreamingTail/);
    assert.match(hubSrc, /hubStreamingStore/);
    assert.match(hubSrc, /ToneReasoningPanel/);
    assert.match(hubSrc, /ToneSourcesBar/);
    assert.match(hubSrc, /ToneCitationChip/);
    assert.match(hubSrc, /HubTokenMeterWithStream/);
    assert.match(hubSrc, /ToneContextTray/);
    assert.match(hubSrc, /ToneApprovalCard/);
    assert.match(hubSrc, /ToneThinkingShimmer/);
    assert.match(hubSrc, /AgentRoomWorkbench/);
    assert.match(captureSrc, /ToneThinkingShimmer/);
  });
});
