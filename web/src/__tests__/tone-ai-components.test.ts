import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";

import type * as AiBarrelModule from "../components/tone/ai.tsx";
import type * as UiAiStreamModule from "../components/ui/ai-stream.ts";
import type * as UiCitationChipModule from "../components/ui/citation-chip.tsx";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");

const AI_COMPONENT_FILES = [
  "src/components/ui/approval-card.tsx",
  "src/components/ui/chat-message.tsx",
  "src/components/ui/model-switcher.tsx",
  "src/components/ui/prompt-composer.tsx",
  "src/components/ui/thinking-shimmer.tsx",
  "src/components/ui/tool-trace.tsx",
  "src/components/ui/citation-chip.tsx",
  "src/components/ui/ai-stream.ts",
  "src/components/tone/chat-thread.tsx",
  "src/components/tone/diff-viewer.tsx",
  "src/components/tone/reasoning-panel.tsx",
  "src/components/tone/sources-bar.tsx",
  "src/components/tone/tool-call-card.tsx",
  "src/components/tone/citation-chip.tsx",
  "src/components/tone/stream-markdown.tsx",
  "src/components/tone/context-tray.tsx",
  "src/components/tone/token-meter.tsx",
  "src/components/tone/inline-review.tsx",
  "src/components/tone/artifact-canvas.tsx",
  "src/components/tone/agent-plan-card.tsx",
  "src/components/tone/agent-tree.tsx",
  "src/components/tone/agent-graph.tsx",
  "src/components/tone/ai-stream.tsx",
  "src/components/tone/ai.tsx",
] as const;

const SAMPLE_SOURCES = [
  {
    id: "src-1",
    index: 1,
    title: "Q4 Architecture Spec",
    domain: "docs.fdbase.local",
    url: "https://docs.fdbase.local/spec",
    excerpt: "All control-plane routes enforce strict workspace isolation.",
    confidence: 0.94,
    publishedAt: "2026-12-01",
  },
  {
    id: "src-2",
    index: 2,
    title: "Streaming Protocol Notes",
    domain: "kb.fdbase.local",
    excerpt: "SSE streams flush chunks on animation frames.",
    confidence: 82,
  },
] as const;

describe("Tone UI AI Workbench & Agent Streaming (22/22 Official Components)", () => {
  let server: ViteDevServer;
  let ai: typeof AiBarrelModule;
  let uiCitation: typeof UiCitationChipModule;
  let uiStream: typeof UiAiStreamModule;

  before(async () => {
    server = await createServer({
      root: WEB_ROOT,
      appType: "custom",
      logLevel: "silent",
      server: {
        middlewareMode: true,
        ws: false,
        watch: null,
      },
      optimizeDeps: {
        noDiscovery: true,
      },
    });
    const [aiMod, citationMod, streamMod] = await Promise.all([
      server.ssrLoadModule("/src/components/tone/ai.tsx"),
      server.ssrLoadModule("/src/components/ui/citation-chip.tsx"),
      server.ssrLoadModule("/src/components/ui/ai-stream.ts"),
    ]);
    ai = aiMod as typeof AiBarrelModule;
    uiCitation = citationMod as typeof UiCitationChipModule;
    uiStream = streamMod as typeof UiAiStreamModule;
  });

  after(async () => {
    await server?.close();
  });

  it("1. delivers all 22 official AI component files with zero forbidden dependencies", () => {
    const forbiddenTransition = new RegExp(`\\b${["transition", "all"].join("-")}\\b`);
    for (const rel of AI_COMPONENT_FILES) {
      const full = path.join(WEB_ROOT, rel);
      assert.ok(fs.existsSync(full), `Expected ${rel} to exist`);
      const src = fs.readFileSync(full, "utf8");
      assert.ok(!src.includes("@radix-ui/"), `${rel} must not import @radix-ui/*`);
      assert.ok(!src.includes('from "@xyflow/react"'), `${rel} must not bundle @xyflow/react`);
      assert.ok(!src.includes('from "streamdown"'), `${rel} must not bundle streamdown`);
      assert.ok(!src.includes('from "@ai-sdk/react"'), `${rel} must not bundle @ai-sdk/react`);
      assert.ok(!forbiddenTransition.test(src), `${rel} must not use catch-all transition utility`);
      assert.ok(!/\b(?:alert|confirm)\s*\(/.test(src), `${rel} must not call alert()/confirm()`);
    }

    assert.equal(ai.TONE_AI_OFFICIAL_SLUGS.length, 22);
    assert.equal(typeof ai.createToneDiffHunks, "function");
    assert.equal(typeof uiCitation.ToneCitationChip, "function");
    assert.equal(typeof uiStream.useAiStream, "function");
    assert.equal(typeof uiStream.useToneAiChat, "function");
  });

  it("2. enforces IME isComposing protection on all AI text input components", () => {
    for (const rel of [
      "src/components/ui/prompt-composer.tsx",
      "src/components/ui/approval-card.tsx",
      "src/components/ui/model-switcher.tsx",
      "src/components/tone/agent-plan-card.tsx",
    ]) {
      const src = fs.readFileSync(path.join(WEB_ROOT, rel), "utf8");
      assert.ok(
        src.includes("isImeComposing"),
        `${rel} must guard keyboard submit with isImeComposing`,
      );
    }
  });

  it("3. ai-stream extracts Vercel AI SDK-compatible message parts & normalizes messages", () => {
    const normalized = ai.fromAiSdkMessages([
      {
        id: "m-1",
        role: "user",
        parts: [{ type: "text", text: "Summarize Q4 plan" }],
      },
      {
        id: "m-2",
        role: "assistant",
        parts: [
          { type: "reasoning", text: "Checking Q4 spec" },
          { type: "text", text: "Ready to ship [1]." },
          {
            type: "tool-fdbase_search",
            toolCallId: "tc-1",
            state: "output-available",
            input: { q: "Q4" },
            output: { hits: 2 },
          },
          { type: "source-url", sourceId: "s-1", title: "Spec", url: "https://example.com/spec" },
          { type: "file", filename: "report.pdf", mediaType: "application/pdf" },
        ],
      },
    ]);

    assert.equal(normalized.length, 2);
    assert.equal(normalized[0]?.content, "Summarize Q4 plan");
    assert.equal(normalized[1]?.content, "Ready to ship [1].");
    assert.equal(normalized[1]?.reasoning, "Checking Q4 spec");
    assert.equal(normalized[1]?.toolParts?.[0]?.toolName, "fdbase_search");
    assert.equal(normalized[1]?.sources?.[0]?.kind, "url");
    assert.equal(normalized[1]?.files?.[0]?.filename, "report.pdf");
  });

  it("4. TonePromptComposer renders composer chrome, attachments, model switcher, and stop state", () => {
    const html = renderToStaticMarkup(
      React.createElement(ai.TonePromptComposer, {
        value: "Analyze quarterly metrics",
        onChange: () => {},
        onSubmit: () => {},
        streaming: true,
        onStop: () => {},
        attachments: [{ id: "att-1", name: "metrics.csv", kind: "file", size: "14 KB" }],
        models: [{ value: "claude-sonnet", label: "Claude Sonnet", group: "Anthropic" }],
        model: "claude-sonnet",
        onModelChange: () => {},
        contextPercent: 42,
        locale: "en",
      }),
    );

    assert.match(html, /data-slot="tone-prompt-composer"/);
    assert.match(html, /metrics\.csv/);
    assert.match(html, /Claude Sonnet/);
    assert.match(html, /42%/);
  });

  it("5. ToneChatMessage renders system, user, and assistant streaming/error states", () => {
    const userHtml = renderToStaticMarkup(
      React.createElement(ai.ToneChatMessage, {
        role: "user",
        author: "Alex",
        content: "Hello agent",
        timestamp: "14:20",
      }),
    );
    assert.match(userHtml, /data-slot="tone-chat-message"/);
    assert.match(userHtml, /data-role="user"/);
    assert.match(userHtml, /Hello agent/);

    const assistantHtml = renderToStaticMarkup(
      React.createElement(ai.ToneChatMessage, {
        role: "assistant",
        content: "Generating report",
        streaming: true,
        status: "normal",
      }),
    );
    assert.match(assistantHtml, /data-slot="tone-chat-message"/);
    assert.match(assistantHtml, /aria-busy="true"/);
    assert.match(assistantHtml, /tone-stream-caret/);

    const sysHtml = renderToStaticMarkup(
      React.createElement(ai.ToneChatMessage, {
        role: "system",
        content: "Context compacted",
      }),
    );
    assert.match(sysHtml, /data-role="system"/);
    assert.match(sysHtml, /role="note"/);
  });

  it("6. ToneChatThread renders message list, branch switcher, feedback actions, and streaming stop", () => {
    const streamingHtml = renderToStaticMarkup(
      React.createElement(ai.ToneChatThread, {
        streaming: true,
        onStop: () => {},
        locale: "zh",
        messages: [
          { id: "1", role: "user", content: "对比方案 A 与 B" },
          { id: "2", role: "assistant", content: "正在分析…" },
        ],
      }),
    );
    assert.match(streamingHtml, /data-slot="tone-chat-thread"/);
    assert.match(streamingHtml, /data-tone-chat-thread="true"/);
    assert.match(streamingHtml, /停止生成/);

    const settledHtml = renderToStaticMarkup(
      React.createElement(ai.ToneChatThread, {
        streaming: false,
        locale: "zh",
        messages: [
          { id: "1", role: "user", content: "对比方案 A 与 B" },
          {
            id: "2",
            role: "assistant",
            content: "方案 A 延迟更低。",
            branch: { current: 2, total: 2, onPrev: () => {}, onNext: () => {} },
            onRegenerate: () => {},
          },
        ],
      }),
    );
    assert.match(settledHtml, /2\s*\/\s*2/);
  });

  it("7. ToneStreamMarkdown heals incomplete tokens, renders tables/code/citations, and shows caret", () => {
    assert.equal(ai.healIncompleteStreamMarkdown("Hello **bold"), "Hello **bold**");
    assert.equal(ai.healIncompleteStreamMarkdown("Use `code"), "Use `code`");
    assert.equal(
      ai.healIncompleteStreamMarkdown("```ts\nconst x = 1;"),
      "```ts\nconst x = 1;\n```",
    );

    const md = [
      "## Summary",
      "Strict isolation verified [1] and frame-batched [^2].",
      "",
      "| Metric | Value |",
      "| --- | ---: |",
      "| Gzip | 94 KB |",
      "",
      "```ts",
      "export const ready = true;",
      "```",
    ].join("\n");

    const html = renderToStaticMarkup(
      React.createElement(ai.ToneStreamMarkdown, {
        content: md,
        citations: SAMPLE_SOURCES,
        isAnimating: true,
        caret: "block",
        lineNumbers: true,
        locale: "en",
      }),
    );

    assert.match(html, /data-slot="tone-stream-markdown"/);
    assert.match(html, /data-tone-stream-markdown="true"/);
    assert.match(html, /data-streaming="true"/);
    assert.match(html, /data-slot="tone-citation-chip"/);
    assert.match(html, /\[1\]/);
    assert.match(html, /\[2\]/);
    assert.match(html, /<table/);
    assert.match(html, /export const ready = true;/);
  });

  it("8. ToneThinkingShimmer & ToneReasoningPanel render thinking and done states with tabular timers", () => {
    const shimmerHtml = renderToStaticMarkup(
      React.createElement(ai.ToneThinkingShimmer, {
        text: "Analyzing workspace",
        elapsedSec: 2.4,
      }),
    );
    assert.match(shimmerHtml, /data-slot="tone-thinking-shimmer"/);
    assert.match(shimmerHtml, /role="status"/);
    assert.match(shimmerHtml, /2\.4s/);

    const reasoningHtml = renderToStaticMarkup(
      React.createElement(ai.ToneReasoningPanel, {
        status: "thinking",
        durationSec: 1.8,
        steps: ["Read schema", "Check diff"],
        defaultOpen: true,
        locale: "zh",
      }),
    );
    assert.match(reasoningHtml, /data-slot="tone-reasoning-panel"/);
    assert.match(reasoningHtml, /深度推理中/);
    assert.match(reasoningHtml, /01\./);
    assert.match(reasoningHtml, /Read schema/);
  });

  it("9. ToneToolCallCard & ToneToolTrace render specialized tool states and approval gates", () => {
    const toolHtml = renderToStaticMarkup(
      React.createElement(ai.ToneToolCallCard, {
        kind: "terminal",
        toolName: "run_migration",
        command: "psql -f 0001_init.sql",
        status: "awaiting_approval",
        approvalReason: "Modifies database schema",
        onApprove: () => {},
        onReject: () => {},
        defaultExpanded: true,
        locale: "en",
      }),
    );
    assert.match(toolHtml, /data-slot="tone-tool-call-card"/);
    assert.match(toolHtml, /data-slot="tone-approval-card"/);
    assert.match(toolHtml, /run_migration/);

    const traceHtml = renderToStaticMarkup(
      React.createElement(ai.ToneToolTrace, {
        steps: [
          { id: "s1", tool: "kb_search", label: "Search KB", status: "done", durationMs: 120 },
          {
            id: "s2",
            tool: "sql_query",
            label: "Run SQL",
            status: "running",
            input: { sql: "SELECT count(*)" },
          },
        ],
        defaultOpen: true,
        locale: "en",
      }),
    );
    assert.match(traceHtml, /data-slot="tone-tool-trace"/);
    assert.match(traceHtml, /kb_search/);
    assert.match(traceHtml, /sql_query/);
  });

  it("10. ToneSourcesBar & ToneCitationChip render source cards, confidence badges, and hover triggers", () => {
    const barHtml = renderToStaticMarkup(
      React.createElement(ai.ToneSourcesBar, {
        sources: SAMPLE_SOURCES,
        defaultExpanded: true,
        highlightedSourceId: "src-1",
        onSelectSource: () => {},
        locale: "zh",
      }),
    );
    assert.match(barHtml, /data-slot="tone-sources-bar"/);
    assert.match(barHtml, /来源 \(2\)/);
    assert.match(barHtml, /94%/);

    const chipHtml = renderToStaticMarkup(
      React.createElement(ai.ToneCitationChip, {
        source: SAMPLE_SOURCES[0],
        showDomain: true,
        locale: "en",
      }),
    );
    assert.match(chipHtml, /data-slot="tone-citation-chip"/);
    assert.match(chipHtml, /docs\.fdbase\.local/);
    assert.match(chipHtml, /aria-label="Source 1: Q4 Architecture Spec"/);
  });

  it("11. ToneContextTray & ToneTokenMeter render budget breakdown, thresholds, and progressbar a11y", () => {
    const trayHtml = renderToStaticMarkup(
      React.createElement(ai.ToneContextTray, {
        maxTokens: 128_000,
        items: [
          {
            id: "sys",
            category: "system",
            label: "System prompt",
            tokens: 4_000,
            pinned: true,
          },
          {
            id: "f1",
            category: "file",
            label: "schema.sql",
            detail: "server/migrations/0001_init.sql",
            tokens: 24_000,
            priority: "low",
          },
          {
            id: "h1",
            category: "history",
            label: "Old turns",
            tokens: 8_000,
            enabled: false,
          },
        ],
        onToggleItem: () => {},
        onRemoveItem: () => {},
        onPrune: () => {},
        onCompact: () => {},
        locale: "en",
      }),
    );
    assert.match(trayHtml, /data-slot="tone-context-tray"/);
    assert.match(trayHtml, /role="progressbar"/);
    assert.match(trayHtml, /Prune low-priority \(1\)/);
    assert.match(trayHtml, /Compact context/);

    const normalMeter = renderToStaticMarkup(
      React.createElement(ai.ToneTokenMeter, {
        usedTokens: 40_000,
        maxTokens: 128_000,
        estimatedCostUsd: 0.042,
        locale: "en",
      }),
    );
    assert.match(normalMeter, /data-slot="tone-token-meter"/);
    assert.match(normalMeter, /data-threshold="normal"/);
    assert.match(normalMeter, /31%/);

    const warnMeter = renderToStaticMarkup(
      React.createElement(ai.ToneTokenMeter, {
        usedTokens: 96_000,
        maxTokens: 128_000,
        locale: "en",
      }),
    );
    assert.match(warnMeter, /data-threshold="warning"/);

    const dangerMeter = renderToStaticMarkup(
      React.createElement(ai.ToneTokenMeter, {
        usedTokens: 118_000,
        maxTokens: 128_000,
        locale: "en",
      }),
    );
    assert.match(dangerMeter, /data-threshold="danger"/);
  });

  it("12. ToneModelSwitcher & ToneApprovalCard render model trigger and HITL risk gates", () => {
    const switcherHtml = renderToStaticMarkup(
      React.createElement(ai.ToneModelSwitcher, {
        value: "gpt-4.1",
        onValueChange: () => {},
        models: [
          { value: "gpt-4.1", label: "GPT-4.1", provider: "OpenAI" },
          { value: "claude-3.7", label: "Claude 3.7", provider: "Anthropic" },
        ],
        locale: "en",
      }),
    );
    assert.match(switcherHtml, /data-slot="tone-model-switcher"/);
    assert.match(switcherHtml, /aria-haspopup="listbox"/);
    assert.match(switcherHtml, /GPT-4\.1/);

    const approvalHtml = renderToStaticMarkup(
      React.createElement(ai.ToneApprovalCard, {
        title: "Drop staging table",
        riskLevel: "critical",
        scope: ["tables.write", "staging"],
        parameters: [{ key: "table", value: "tmp_imports", editable: true }],
        allowSessionToggle: true,
        noteValue: "Verified backup",
        onNoteChange: () => {},
        onApprove: () => {},
        onReject: () => {},
        locale: "en",
      }),
    );
    assert.match(approvalHtml, /data-slot="tone-approval-card"/);
    assert.match(approvalHtml, /Drop staging table/);
    assert.match(approvalHtml, /tmp_imports/);
  });

  it("13. ToneDiffViewer & ToneInlineReview render hunks, split view, and inline word-level diffs", () => {
    const hunks = ai.createToneDiffHunks(
      "const a = 1;\nconst b = 2;\n",
      "const a = 1;\nconst b = 3;\n",
      {
        filename: "config.ts",
      },
    );
    assert.ok(hunks.length >= 1);

    const diffHtml = renderToStaticMarkup(
      React.createElement(ai.ToneDiffViewer, {
        filename: "config.ts",
        hunks,
        defaultViewMode: "split",
        onDecision: () => {},
        onApplyAll: () => {},
        locale: "en",
      }),
    );
    assert.match(diffHtml, /data-slot="tone-diff-viewer"/);
    assert.match(diffHtml, /config\.ts/);

    const reviewPending = renderToStaticMarkup(
      React.createElement(ai.ToneInlineReview, {
        original: "Latency is 420ms on cold start.",
        proposed: "Latency is 95ms on warm start.",
        confidence: 0.92,
        source: { label: "Benchmarks", href: "https://docs.fdbase.local/bench" },
        rationale: "Updated after caching layer rollout.",
        locale: "en",
      }),
    );
    assert.match(reviewPending, /data-slot="tone-inline-review"/);
    assert.match(reviewPending, /data-tone-inline-review-status="pending"/);
    assert.match(reviewPending, /<del\b/);
    assert.match(reviewPending, /<ins\b/);
    assert.match(reviewPending, /92%/);

    const reviewAccepted = renderToStaticMarkup(
      React.createElement(ai.ToneInlineReview, {
        original: "old",
        proposed: "new",
        status: "accepted",
        locale: "zh",
      }),
    );
    assert.match(reviewAccepted, /data-tone-inline-review-status="accepted"/);
    assert.match(reviewAccepted, /已应用修改/);
  });

  it("14. ToneArtifactCanvas renders preview, code, diff, outline modes, versions, and streaming bar", () => {
    const hunks = ai.createToneDiffHunks("v1\n", "v2\n");
    const html = renderToStaticMarkup(
      React.createElement(ai.ToneArtifactCanvas, {
        title: "Revenue Dashboard",
        typeLabel: "TSX",
        streaming: true,
        versions: [
          {
            id: "v1",
            label: "v1",
            code: "export const A = 1;",
            language: "tsx",
            preview: React.createElement("div", null, "Preview V1"),
            hunks,
            outline: [{ id: "o1", label: "Header", level: 1, meta: "L1" }],
          },
        ],
        onDownload: () => {},
        onClose: () => {},
        locale: "en",
      }),
    );
    assert.match(html, /data-slot="tone-artifact-canvas"/);
    assert.match(html, /data-tone-artifact-canvas="true"/);
    assert.match(html, /data-streaming="true"/);
    assert.match(html, /Revenue Dashboard/);
    assert.match(html, /Preview V1/);
  });

  it("15. ToneAgentPlanCard, ToneAgentTree, and ToneAgentGraph render multi-agent orchestration UI", () => {
    const planHtml = renderToStaticMarkup(
      React.createElement(ai.ToneAgentPlanCard, {
        title: "Migration Plan",
        editable: true,
        onAddStep: () => {},
        onToggleStep: () => {},
        onRemoveStep: () => {},
        steps: [
          { id: "p1", title: "Audit schema", status: "done" },
          { id: "p2", title: "Run tests", status: "in_progress", detail: "Suite 1..19" },
          { id: "p3", title: "Verify bundle", status: "pending" },
        ],
        locale: "en",
      }),
    );
    assert.match(planHtml, /data-slot="tone-agent-plan-card"/);
    assert.match(planHtml, /role="progressbar"/);
    assert.match(planHtml, /1 \/ 3/);

    const treeHtml = renderToStaticMarkup(
      React.createElement(ai.ToneAgentTree, {
        selectedNodeId: "n1",
        nodes: [
          {
            id: "n1",
            name: "Orchestrator",
            role: "lead",
            status: "done",
            startMs: 0,
            durationMs: 1200,
            tokens: 1450,
            input: { goal: "Ship v0.3" },
            output: { ok: true },
            children: [
              {
                id: "n2",
                name: "Verifier",
                role: "critic",
                status: "running",
                startMs: 400,
                durationMs: 600,
              },
            ],
          },
        ],
        locale: "en",
      }),
    );
    assert.match(treeHtml, /data-slot="tone-agent-tree"/);
    assert.match(treeHtml, /role="tree"/);
    assert.match(treeHtml, /role="treeitem"/);
    assert.match(treeHtml, /Input \/ Output Inspector/);

    const graphNodes: AiBarrelModule.ToneAgentGraphNode[] = [
      { id: "plan", name: "Planner", role: "pro", status: "done", durationMs: 320, tokens: 640 },
      {
        id: "critique",
        name: "Reviewer",
        role: "con",
        status: "running",
        durationMs: 510,
        tokens: 890,
        input: { draft: 1 },
      },
      { id: "judge", name: "Synthesizer", role: "judge", status: "queued" },
    ];
    const graphEdges: AiBarrelModule.ToneAgentGraphEdge[] = [
      { from: "plan", to: "critique", critical: true, label: "draft" },
      { from: "critique", to: "judge" },
      { from: "critique", to: "plan", retry: true, label: "revise" },
    ];

    const layout = ai.computeToneDagLayout(graphNodes, graphEdges);
    assert.equal(layout.positions.get("plan")?.layer, 0);
    assert.equal(layout.positions.get("critique")?.layer, 1);
    assert.equal(layout.positions.get("judge")?.layer, 2);

    const graphHtml = renderToStaticMarkup(
      React.createElement(ai.ToneAgentGraph, {
        nodes: graphNodes,
        edges: graphEdges,
        selectedNodeId: "critique",
        showMiniMap: true,
        locale: "en",
      }),
    );
    assert.match(graphHtml, /data-slot="tone-agent-graph"/);
    assert.match(graphHtml, /data-tone-agent-graph="true"/);
    assert.match(graphHtml, /<svg\b/);
    assert.match(graphHtml, /data-node-id="critique"/);
    assert.match(graphHtml, /aria-pressed="true"/);
    assert.match(graphHtml, /3 nodes/);
  });
});
