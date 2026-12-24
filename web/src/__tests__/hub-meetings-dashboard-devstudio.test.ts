import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  adaptLegacyDualLedgerToOverview,
  buildDashboardWidgetUpsertPayload,
  buildExecutiveMarkdownReport,
  buildModelBarRows,
  buildSpaceBarRows,
  convertCentsForDisplay,
  type DashboardCostLedger,
  type DashboardImpactLedger,
  formatCurrencyFromCents,
  formatDashboardNumber,
  formatDeltaBadge,
  FX_PER_USD,
  normalizePercent,
  reorderWidgetsList,
  resolvePinnedMetricSpec,
} from "../components/dashboard/dashboard-utils.ts";
import {
  buildL2StarterSource,
  buildSandboxPreviewUrl,
  defaultL2Source,
  detectBuiltL2Release,
  extractSourceObject,
  formatArtifactBytes,
  L2_FILE_TAB_OPTIONS,
  l2DraftStorageKey,
  logLevelTone,
  mergeDeployLogs,
  nextPatchSemver,
  parseDeployLogEventPayload,
  resolveInitialAppVersion,
  resolveInitialL2SourceFromData,
  sanitizeStarterTitle,
} from "../components/dev-studio/devstudio-l2l3-helpers.ts";
import {
  BUILTIN_SKILL_TEMPLATES,
  buildSkillFilterScopeOptions,
  extractLocalFrontmatterPreview,
  filterSkillsByScope,
  MALICIOUS_SKILL_SAMPLE,
  ORG_SCOPE_VALUE,
  resolveMcpRuntimeHintKind,
  slugifySkillFilename,
  validateMcpDraft,
  validateSkillDraft,
} from "../components/dev-studio/skills-mcp-helpers.ts";
import type { ChatListItem, HubMessageView } from "../components/hub/hub-types.ts";
import {
  buildHubModelOptions,
  buildProfileModelAliasOptions,
  classifyHubSlashCommand,
  filterAndSortHubChatList,
  filterHubThreadMessages,
  findLastEditableUserMessage,
  resolveActiveModelValue,
  resolveHubEmployeeProfileSelection,
  resolveHubInspectorTargetKey,
  resolveProviderBrandKey,
} from "../components/hub/hub-view-helpers.ts";
import {
  buildMeetingChapterMarkers,
  buildMeetingEnhanceOptions,
  buildMeetingResourceUri,
  extractMeetingAudioPath,
  extractRelPathFromRouteHint,
  filterMeetingsByQuery,
  getMeetingExportMime,
  getMeetingSourceTranslationKey,
  getMeetingStatusBadgeTone,
  isMeetingProcessing,
  MEETING_UUID_PATTERN,
  mergeMeetingListsPreservingDetail,
  resolveMeetingAudioUrl,
  resolveMeetingEnhanceTemplateValue,
  resolveNextSelectedMeeting,
  safeMeetingFileSlug,
  stripFileExtension,
  toggleRecipeMeetingId,
} from "../components/meetings/meeting-view-helpers.ts";
import type { DashboardWidgetItem } from "../lib/api-ops.ts";
import type {
  AgentProfile,
  DeployLogEntry,
  DevAppItem,
  DualLedgerResponse,
  MeetingItem,
  ModelAlias,
  ModelProvider,
  SkillItem,
} from "../types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, "..");

const HUB_MODEL_LABELS = {
  defaultRoute: "Default Route",
  routeSlots: "Route Slots",
  defaultBadge: "Default",
  localBadge: "Local",
  smartRouting: "Smart Routing",
  demoMode: "Demo",
};

function makeChatItem(overrides: Partial<ChatListItem>): ChatListItem {
  return {
    id: "chat-1",
    backend: "conversations",
    spaceSlug: "sales",
    title: "Q3 Pricing Review",
    mode: "execute",
    status: "idle",
    lastSeq: 1,
    sourceKind: "internal",
    isRoom: false,
    ...overrides,
  };
}

function makeHubMessage(overrides: Partial<HubMessageView>): HubMessageView {
  return {
    id: "msg-1",
    role: "user",
    content: "Hello",
    status: "done",
    created_at: "2026-12-24T00:00:00Z",
    ...overrides,
  };
}

function makeMeeting(overrides: Partial<MeetingItem>): MeetingItem {
  return {
    id: "mtg-1",
    space_slug: "sales",
    title: "Weekly Sync",
    source: "upload",
    user_notes_md: "",
    enhanced_md: "",
    retention_policy: "keep",
    status: "ready",
    created_at: "2026-12-24T00:00:00Z",
    ...overrides,
  };
}

function makeImpactLedger(overrides: Partial<DashboardImpactLedger> = {}): DashboardImpactLedger {
  return {
    documents_processed: 42,
    risks_blocked: 3,
    approvals_created: 10,
    approvals_decided: 8,
    approvals_approved: 7,
    approvals_rejected: 1,
    pending_approvals: 2,
    expiring_soon_approvals: 1,
    overdue_approvals: 0,
    avg_approval_latency_min: 14,
    ai_drafts_accepted: 9,
    ai_drafts_edited: 2,
    estimated_hours_saved: 18.5,
    total_audit_events: 120,
    ...overrides,
  };
}

function makeCostLedger(overrides: Partial<DashboardCostLedger> = {}): DashboardCostLedger {
  return {
    total_cost_cents: 12500,
    total_tokens: 450000,
    prompt_tokens: 300000,
    completion_tokens: 150000,
    cached_tokens: 90000,
    cache_hit_ratio: 0.3,
    total_requests: 85,
    cache_saved_cents: 2500,
    local_requests: 51,
    local_ratio: 0.6,
    has_usage: true,
    by_space: [],
    by_model: [],
    security_events: 4,
    ...overrides,
  };
}

function makeSkill(overrides: Partial<SkillItem>): SkillItem {
  return {
    id: "sk-1",
    slug: "invoice-checker",
    name: "Invoice Checker",
    version: "1.0.0",
    enabled: true,
    content_md: "# Invoice Checker",
    ...overrides,
  };
}

function makeDevApp(overrides: Partial<DevAppItem>): DevAppItem {
  return {
    id: "app-1",
    slug: "crm-mini",
    name: "CRM Mini",
    kind: "static_microapp",
    enabled: true,
    status: "active",
    version: "v1.0.0",
    ...overrides,
  };
}

describe("HubView pure helpers (hub-view-helpers.ts)", () => {
  it("builds deduplicated model options from aliases and enabled providers, with demo fallback", () => {
    const aliases: ModelAlias[] = [
      {
        alias: "default",
        provider_id: "prov-anthropic",
        upstream_model: "claude-sonnet-4",
        provider_name: "Anthropic",
        provider_slug: "anthropic",
      },
      {
        alias: "fast",
        provider_id: "prov-google",
        upstream_model: "gemini-2.5-flash",
        provider_name: "Google",
        provider_slug: "google",
      },
      {
        alias: " default ",
        provider_id: "prov-dup",
        upstream_model: "duplicate-should-skip",
        provider_name: "Dup",
      },
      {
        alias: "   ",
        provider_id: "prov-empty",
        upstream_model: "empty-should-skip",
      },
    ];
    const providers: ModelProvider[] = [
      {
        id: "p1",
        slug: "ollama",
        name: "Ollama Local",
        protocol: "openai",
        base_url: "http://127.0.0.1:11434/v1",
        pricing_currency: "USD",
        enabled: true,
        is_local: true,
        discovered_models: [
          { id: "qwen3-32b", name: "Qwen3 32B", context_window: 131072 },
          { id: "qwen3-32b", name: "Duplicate Local", context_window: 32768 },
          { id: "  ", name: "Blank ID" },
        ],
      },
      {
        id: "p2",
        slug: "disabled-vendor",
        name: "Disabled Vendor",
        protocol: "openai",
        base_url: "https://disabled.example/v1",
        pricing_currency: "USD",
        enabled: false,
        is_local: false,
        discovered_models: [{ id: "hidden-model", name: "Hidden" }],
      },
    ];

    const opts = buildHubModelOptions({
      gatewayAliases: aliases,
      gatewayProviders: providers,
      engine: "gateway",
      demoMode: false,
      labels: HUB_MODEL_LABELS,
    });

    assert.equal(opts.length, 3);
    assert.deepEqual(
      opts.map((o) => o.value),
      ["default", "fast", "ollama/qwen3-32b"],
    );
    assert.equal(opts[0]?.label, "claude-sonnet-4");
    assert.equal(opts[0]?.badge, "Default");
    assert.equal(opts[0]?.description, "Anthropic");
    assert.equal(opts[1]?.label, "fast");
    assert.equal(opts[1]?.description, "gemini-2.5-flash");
    assert.equal(opts[2]?.contextWindow, "131K");
    assert.equal(opts[2]?.badge, "Local");

    const fallbackOpts = buildHubModelOptions({
      gatewayAliases: [],
      gatewayProviders: [],
      engine: "pi_rpc",
      demoMode: true,
      labels: HUB_MODEL_LABELS,
    });
    assert.equal(fallbackOpts.length, 1);
    assert.equal(fallbackOpts[0]?.value, "default");
    assert.equal(fallbackOpts[0]?.provider, "pi_rpc");
    assert.equal(fallbackOpts[0]?.badge, "Demo");

    assert.equal(resolveActiveModelValue(opts, "fast"), "fast");
    assert.equal(resolveActiveModelValue(opts, "nonexistent"), "default");
    assert.equal(resolveActiveModelValue([], "anything"), "default");
  });

  it("resolves provider brand keys and merges custom profile model alias cleanly", () => {
    const knownLogos = new Set(["anthropic", "ollama", "openai"]);
    const hasLogo = (c: string) => knownLogos.has(c.toLowerCase());

    assert.equal(
      resolveProviderBrandKey({
        activeModelValue: "ollama/qwen3-32b",
        activeModelOption: { value: "ollama/qwen3-32b", label: "Qwen3", provider: "Local" },
        engine: "gateway",
        hasLogo,
      }),
      "ollama",
    );
    assert.equal(
      resolveProviderBrandKey({
        activeModelValue: "default",
        activeModelOption: { value: "default", label: "Sonnet", provider: "Anthropic" },
        engine: "gateway",
        hasLogo,
      }),
      "Anthropic",
    );
    assert.equal(
      resolveProviderBrandKey({
        activeModelValue: "custom/model",
        activeModelOption: { value: "custom/model", label: "Custom" },
        engine: "gateway",
        hasLogo,
      }),
      "custom",
    );

    const aliasOpts = buildProfileModelAliasOptions(
      [{ value: "default", label: "Default", provider: "Anthropic" }],
      "reasoning-pro",
    );
    assert.deepEqual(
      aliasOpts.map((o) => o.value),
      ["reasoning-pro", "default"],
    );

    const noDupOpts = buildProfileModelAliasOptions(
      [{ value: "default", label: "Default", provider: "Anthropic" }],
      "default",
    );
    assert.equal(noDupOpts.length, 1);
  });

  it("filters, sorts pinned-first chat lists and searches thread messages preserving original indices", () => {
    const list: ChatListItem[] = [
      makeChatItem({ id: "c1", title: "Alpha Sales", sourceKind: "internal", pinned: false }),
      makeChatItem({ id: "c2", title: "WeChat Import", sourceKind: "import", pinned: true }),
      makeChatItem({ id: "c3", title: "Slack Channel", sourceKind: "channel", pinned: true }),
      makeChatItem({ id: "c4", title: "Alpha Support", sourceKind: "channel", pinned: false }),
    ];

    const allRes = filterAndSortHubChatList(list, "all", "");
    assert.deepEqual(
      allRes.pinned.map((c) => c.id),
      ["c2", "c3"],
    );
    assert.deepEqual(
      allRes.recent.map((c) => c.id),
      ["c1", "c4"],
    );
    assert.deepEqual(
      allRes.all.map((c) => c.id),
      ["c2", "c3", "c1", "c4"],
    );

    const channelAlpha = filterAndSortHubChatList(list, "channel", " alpha ");
    assert.deepEqual(
      channelAlpha.all.map((c) => c.id),
      ["c4"],
    );
    assert.equal(channelAlpha.pinned.length, 0);

    const msgs: HubMessageView[] = [
      makeHubMessage({ id: "m0", role: "user", content: "Check margin floor" }),
      makeHubMessage({
        id: "m1",
        role: "assistant",
        content: "Approved.",
        thinking: "Checking Q3 pricing sheet",
        sender_name: "Finance Bot",
      }),
      makeHubMessage({ id: "m2", role: "user", content: "Thanks!" }),
    ];

    assert.equal(filterHubThreadMessages(msgs, "").length, 3);
    const thinkingHits = filterHubThreadMessages(msgs, "PRICING");
    assert.equal(thinkingHits.length, 1);
    assert.equal(thinkingHits[0]?.idx, 1);
    assert.equal(filterHubThreadMessages(msgs, "finance bot")[0]?.msg.id, "m1");
    assert.equal(findLastEditableUserMessage(msgs), "Thanks!");
    assert.equal(
      findLastEditableUserMessage([
        makeHubMessage({ id: "u1", role: "user", content: "First" }),
        makeHubMessage({ id: "u2", role: "user", content: "   " }),
      ]),
      "First",
    );
    assert.equal(
      findLastEditableUserMessage([makeHubMessage({ id: "a1", role: "assistant", content: "Hi" })]),
      null,
    );
  });

  it("classifies slash commands, inspector keys, and employee profile selection accurately", () => {
    assert.deepEqual(classifyHubSlashCommand({ id: "deep_plan", command: "deep_plan" }), {
      kind: "mode",
      mode: "deep_plan",
    });
    assert.deepEqual(classifyHubSlashCommand({ id: "action:new", command: "new" }), {
      kind: "new",
    });
    assert.deepEqual(classifyHubSlashCommand({ id: "action:compact", command: "compact" }), {
      kind: "compact",
    });
    assert.deepEqual(classifyHubSlashCommand({ id: "action:export", command: "export" }), {
      kind: "export",
    });
    assert.deepEqual(classifyHubSlashCommand({ id: "action:room", command: "room" }), {
      kind: "room",
    });
    assert.deepEqual(
      classifyHubSlashCommand({ id: "skill:invoice-check", command: "invoice-check" }),
      { kind: "skill", slug: "invoice-check" },
    );
    assert.deepEqual(classifyHubSlashCommand({ id: "unknown", command: "foo" }), { kind: "noop" });

    assert.equal(
      resolveHubInspectorTargetKey({
        kind: "artifact",
        payload: { kind: "svg", title: "Chart.svg", lang: "svg", code: "<svg/>" },
      }),
      "art:Chart.svg",
    );
    assert.equal(
      resolveHubInspectorTargetKey({
        kind: "diff",
        payload: { filename: "quote.json", oldCode: "a", newCode: "b" },
      }),
      "diff:quote.json",
    );
    assert.equal(
      resolveHubInspectorTargetKey({
        kind: "export",
        title: "Export",
        filename: "chat.md",
        markdown: "# hi",
      }),
      "exp:chat.md",
    );
    assert.equal(
      resolveHubInspectorTargetKey({
        kind: "source",
        spaceSlug: "sales",
        source: {
          id: "fdb://sales/file/a.md",
          index: 1,
          title: "a.md",
          domain: "sales/file",
          url: "fdb://sales/file/a.md",
          excerpt: "",
        },
      }),
      "src:fdb://sales/file/a.md",
    );

    const profiles: AgentProfile[] = [
      {
        id: "prof-1",
        slug: "cfo",
        name: "CFO",
        kind: "internal",
        model_alias: "reasoning",
        default_policy: { approval_mode: "confirm_all" },
      },
      {
        id: "prof-2",
        slug: "ops",
        name: "Ops",
        kind: "internal",
        model_alias: "fast",
        default_policy: { approval_mode: "invalid_mode" as unknown as "auto" },
      },
    ];

    assert.deepEqual(
      resolveHubEmployeeProfileSelection({
        nextId: "__default__",
        agentProfiles: profiles,
        modelExplicitlySelected: false,
      }),
      { resolvedProfileId: "" },
    );
    assert.deepEqual(
      resolveHubEmployeeProfileSelection({
        nextId: "prof-1",
        agentProfiles: profiles,
        modelExplicitlySelected: false,
      }),
      {
        resolvedProfileId: "prof-1",
        nextModelAlias: "reasoning",
        nextApprovalMode: "confirm_all",
      },
    );
    // Respects explicit user model choice
    assert.deepEqual(
      resolveHubEmployeeProfileSelection({
        nextId: "prof-1",
        agentProfiles: profiles,
        modelExplicitlySelected: true,
      }),
      {
        resolvedProfileId: "prof-1",
        nextApprovalMode: "confirm_all",
      },
    );
    // Ignores unknown approval policy values
    assert.deepEqual(
      resolveHubEmployeeProfileSelection({
        nextId: "prof-2",
        agentProfiles: profiles,
        modelExplicitlySelected: false,
      }),
      {
        resolvedProfileId: "prof-2",
        nextModelAlias: "fast",
      },
    );
  });
});

describe("MeetingsView & MeetingModals pure helpers (meeting-view-helpers.ts)", () => {
  it("classifies processing states, source keys, status tones, and parses audio/route hints", () => {
    assert.equal(isMeetingProcessing("uploaded"), true);
    assert.equal(isMeetingProcessing("transcribing"), true);
    assert.equal(isMeetingProcessing("analyzing"), true);
    assert.equal(isMeetingProcessing("ready"), false);
    assert.equal(isMeetingProcessing("failed"), false);
    assert.equal(isMeetingProcessing(undefined), false);

    assert.equal(getMeetingSourceTranslationKey("upload"), "meetings.source.upload");
    assert.equal(
      getMeetingSourceTranslationKey("desktop_dual_track"),
      "meetings.source.desktop_dual_track",
    );
    assert.equal(getMeetingSourceTranslationKey("custom"), null);

    assert.equal(getMeetingStatusBadgeTone("failed"), "destructive");
    assert.equal(getMeetingStatusBadgeTone("audio_only"), "warning");
    assert.equal(getMeetingStatusBadgeTone("ready"), "neutral");
    assert.equal(getMeetingStatusBadgeTone("transcribing"), "info");

    assert.equal(MEETING_UUID_PATTERN.test("123e4567-e89b-12d3-a456-426614174000"), true);
    assert.equal(MEETING_UUID_PATTERN.test("not-a-uuid"), false);

    assert.equal(
      extractMeetingAudioPath(makeMeeting({ summary_json: { audio_rel_path: " rec/a.m4a " } })),
      "rec/a.m4a",
    );
    assert.equal(
      extractMeetingAudioPath(makeMeeting({ summary_json: { media_path: "rec/b.mp4" } })),
      "rec/b.mp4",
    );
    assert.equal(
      extractMeetingAudioPath(makeMeeting({ summary_json: { audio_path: "rec/c.wav" } })),
      "rec/c.wav",
    );
    assert.equal(extractMeetingAudioPath(makeMeeting({ summary_json: {} })), null);

    assert.equal(
      extractRelPathFromRouteHint("#/spaces/sales?file=audio%2Fcall.mp3#t=10"),
      "audio/call.mp3",
    );
    assert.equal(extractRelPathFromRouteHint("#/spaces/sales"), null);
    assert.equal(safeMeetingFileSlug("Q4 复盘 / Review!"), "Q4-复盘-Review-");
    assert.equal(safeMeetingFileSlug("!!!"), "-");
    assert.equal(stripFileExtension("quarterly.review.srt"), "quarterly.review");
    assert.equal(stripFileExtension("noext"), "noext");
  });

  it("merges meeting lists preserving hydrated detail fields and resolves selection priority", () => {
    const prev: MeetingItem[] = [
      makeMeeting({
        id: "m1",
        title: "Old Title",
        transcript_md: "Hydrated transcript",
        segments: [{ id: "s1", start_ms: 0, end_ms: 1000, text: "Hello" }],
        attachments: [
          {
            id: "a1",
            filename: "deck.pdf",
            mime_type: "application/pdf",
            kind: "document",
            size_bytes: 100,
            parse_status: "parsed",
            char_count: 250,
          },
        ],
        chapters: [{ id: "c1", title: "Intro", summary: "Kickoff", start_ms: 0, end_ms: 5000 }],
        keywords: [{ term: "budget", count: 3, segment_ids: ["s1"] }],
      }),
    ];
    const incoming: MeetingItem[] = [
      makeMeeting({
        id: "m1",
        title: "New Title",
        transcript_md: "",
        segments: [],
        attachments: [],
        chapters: [],
        keywords: [],
      }),
      makeMeeting({ id: "m2", title: "Fresh Meeting" }),
    ];

    const merged = mergeMeetingListsPreservingDetail(prev, incoming);
    assert.equal(merged.length, 2);
    assert.equal(merged[0]?.title, "New Title");
    assert.equal(merged[0]?.transcript_md, "Hydrated transcript");
    assert.equal(merged[0]?.segments?.length, 1);
    assert.equal(merged[0]?.attachments?.length, 1);
    assert.equal(merged[0]?.chapters?.length, 1);
    assert.equal(merged[0]?.keywords?.length, 1);
    assert.equal(merged[1]?.id, "m2");

    // Selection priority: initialTargetId (unapplied) > prevSelectedId > first item
    const selInitial = resolveNextSelectedMeeting({
      meetingList: merged,
      prevSelectedId: "m1",
      initialTargetId: "m2",
      appliedInitialTarget: undefined,
    });
    assert.equal(selInitial.selected?.id, "m2");
    assert.equal(selInitial.matchedInitialTarget, true);

    const selAlreadyApplied = resolveNextSelectedMeeting({
      meetingList: merged,
      prevSelectedId: "m1",
      initialTargetId: "m2",
      appliedInitialTarget: "m2",
    });
    assert.equal(selAlreadyApplied.selected?.id, "m1");
    assert.equal(selAlreadyApplied.matchedInitialTarget, false);

    const selFallback = resolveNextSelectedMeeting({
      meetingList: merged,
      prevSelectedId: "deleted-id",
    });
    assert.equal(selFallback.selected?.id, "m1");
  });

  it("filters meetings, resolves audio URL precedence, enhance options, markers, and recipe toggles", () => {
    const list = [
      makeMeeting({ id: "m1", title: "Roadmap", user_notes_md: "Launch Q3" }),
      makeMeeting({ id: "m2", title: "Standup", enhanced_md: "Fixed auth latency" }),
      makeMeeting({ id: "m3", title: "Design", transcript_md: "Discuss typography" }),
    ];
    assert.equal(filterMeetingsByQuery(list, "").length, 3);
    assert.deepEqual(
      filterMeetingsByQuery(list, "latency").map((m) => m.id),
      ["m2"],
    );
    assert.deepEqual(
      filterMeetingsByQuery(list, "TYPOGRAPHY").map((m) => m.id),
      ["m3"],
    );

    const urlBuilders = {
      getMeetingAudioUrl: (id: string) => `/api/meetings/${id}/audio`,
      getDownloadUrl: (slug: string, rel: string) => `/api/spaces/${slug}/dl/${rel}`,
    };
    assert.equal(
      resolveMeetingAudioUrl({
        meeting: makeMeeting({ raw_purged_at: "2026-12-20T00:00:00Z", audio_url: "/x.mp3" }),
        spaceSlug: "sales",
        resolvedAudioPaths: {},
        ...urlBuilders,
      }),
      null,
    );
    assert.equal(
      resolveMeetingAudioUrl({
        meeting: makeMeeting({ audio_url: "/direct/audio.mp3", audio_file_id: "f1" }),
        spaceSlug: "sales",
        resolvedAudioPaths: {},
        ...urlBuilders,
      }),
      "/direct/audio.mp3",
    );
    assert.equal(
      resolveMeetingAudioUrl({
        meeting: makeMeeting({ id: "m9", audio_file_id: "f9" }),
        spaceSlug: "sales",
        resolvedAudioPaths: {},
        ...urlBuilders,
      }),
      "/api/meetings/m9/audio",
    );
    assert.equal(
      resolveMeetingAudioUrl({
        meeting: makeMeeting({ summary_json: { audio_rel_path: "calls/c1.m4a" } }),
        spaceSlug: "sales",
        resolvedAudioPaths: {},
        ...urlBuilders,
      }),
      "/api/spaces/sales/dl/calls/c1.m4a",
    );

    assert.deepEqual(buildMeetingEnhanceOptions("rule:r-42", true), {
      rule_id: "r-42",
      template_id: "r-42",
      include_attachments: true,
    });
    assert.deepEqual(buildMeetingEnhanceOptions("preset:sales", false), {
      template_key: "sales",
      include_attachments: false,
    });
    assert.equal(resolveMeetingEnhanceTemplateValue("weekly"), "preset:weekly");
    assert.equal(resolveMeetingEnhanceTemplateValue(""), "preset:general");

    assert.deepEqual(
      buildMeetingChapterMarkers([
        { id: "c1", title: "Opening", summary: "", start_ms: -500, end_ms: 1000 },
        { id: "c2", title: "Pricing", summary: "", start_ms: 12500, end_ms: 20000 },
      ]),
      [
        { id: "c1", title: "Opening", seconds: 0 },
        { id: "c2", title: "Pricing", seconds: 12.5 },
      ],
    );

    assert.deepEqual(toggleRecipeMeetingId(["m1"], "m2", true), ["m1", "m2"]);
    assert.deepEqual(toggleRecipeMeetingId(["m1", "m2"], "m2", true), ["m1", "m2"]);
    assert.deepEqual(toggleRecipeMeetingId(["m1", "m2"], "m1", false), ["m2"]);

    assert.equal(getMeetingExportMime("md"), "text/markdown;charset=utf-8");
    assert.equal(getMeetingExportMime("vtt"), "text/vtt;charset=utf-8");
    assert.equal(getMeetingExportMime("srt"), "application/x-subrip;charset=utf-8");
    assert.equal(
      buildMeetingResourceUri("org-all", "mtg/1"),
      "fdb://org-all/meetings/meeting/mtg%2F1",
    );
  });
});

describe("DashboardView pure helpers (dashboard-utils.ts)", () => {
  it("converts display currencies, formats numbers/percents, and computes delta badge tones", () => {
    assert.equal(FX_PER_USD.USD, 1);
    assert.equal(convertCentsForDisplay(1000, "USD", "USD"), 1000);
    assert.equal(convertCentsForDisplay(1000, "USD", "CNY"), 7200);
    assert.equal(convertCentsForDisplay(7200, "CNY", "USD"), 1000);
    assert.equal(convertCentsForDisplay(1000, "USD", "UNKNOWN"), 1000);

    assert.ok(formatCurrencyFromCents(12345, "USD", "en-US").includes("123.45"));
    assert.equal(formatCurrencyFromCents(50000, "JPY", "en-US").includes("."), false);
    assert.equal(formatCurrencyFromCents(1500, "BAD_CUR", "en-US"), "BAD_CUR 15.00");

    assert.equal(formatDashboardNumber(1234567, "en-US"), "1,234,567");

    assert.equal(normalizePercent(0.654), 65);
    assert.equal(normalizePercent(78.6), 79);
    assert.equal(normalizePercent(150), 100);
    assert.equal(normalizePercent(-5), 0);
    assert.equal(normalizePercent(Number.NaN), 0);

    assert.equal(formatDeltaBadge(undefined), null);
    assert.deepEqual(formatDeltaBadge(0.02), { delta: "0%", tone: "neutral" });
    assert.deepEqual(formatDeltaBadge(15.4), { delta: "+15%", tone: "success" });
    assert.deepEqual(formatDeltaBadge(-12.2), { delta: "-12%", tone: "danger" });
    // Inverted metrics (cost / security events): higher is danger, lower is success
    assert.deepEqual(formatDeltaBadge(22, true), { delta: "+22%", tone: "danger" });
    assert.deepEqual(formatDeltaBadge(-18, true), { delta: "-18%", tone: "success" });
  });

  it("adapts legacy dual-ledger responses and builds bilingual executive Markdown reports", () => {
    const legacy: DualLedgerResponse = {
      days: 30,
      base_currency: "CNY",
      cost_ledger: {
        total_cost_cents: 8800,
        total_tokens: 120000,
        cache_saved_cents: 1200,
        local_ratio: 0.45,
        by_space: [
          {
            space_id: "sp-1",
            space_slug: "sales",
            name: "Sales",
            requests: 20,
            total_tokens: 90000,
            cost_cents: 6000,
          },
        ],
        by_model: [
          {
            model: "qwen3-32b",
            requests: 15,
            total_tokens: 80000,
            cost_cents: 3000,
          },
        ],
        security_events: 2,
      },
      impact_ledger: {
        documents_processed: 33,
        risks_blocked: 4,
        approvals_decided: 11,
        pending_approvals: 2,
        estimated_hours_saved: 12.5,
      },
    };

    const overview = adaptLegacyDualLedgerToOverview(legacy, 30, "USD", "2026-12-24T00:00:00Z");
    assert.equal(overview.ledger.base_currency, "CNY");
    assert.equal(overview.ledger.cost_ledger.has_usage, true);
    assert.equal(overview.ledger.cost_ledger.by_space[0]?.space_name, "Sales");
    assert.equal(overview.governance_health.status, "healthy");
    assert.match(overview.brief.headline_zh, /33 份资料/);
    assert.match(overview.brief.headline_en, /33 docs processed/);

    const mdEn = buildExecutiveMarkdownReport({
      period: "7",
      activeCurrency: "USD",
      impact: makeImpactLedger(),
      cost: makeCostLedger(),
      cacheHitPct: 30,
      locale: "en-US",
      isZh: false,
      fmtDisplayCents: (c) => `$${(c / 100).toFixed(2)}`,
    });
    assert.match(mdEn, /# Executive Governance Report \(7d\)/);
    assert.match(mdEn, /\$125\.00 \(450,000 tokens\)/);
    assert.match(mdEn, /Cache Saved: \$25\.00 \(30%\)/);

    const mdZh = buildExecutiveMarkdownReport({
      period: "30",
      activeCurrency: "CNY",
      impact: makeImpactLedger(),
      cost: makeCostLedger(),
      cacheHitPct: 30,
      locale: "zh-CN",
      isZh: true,
      fmtDisplayCents: (c) => `¥${(c / 100).toFixed(2)}`,
    });
    assert.match(mdZh, /# 经营与治理简报 \(30d\)/);
    assert.match(mdZh, /统计币种: CNY/);
  });

  it("builds proportion bar rows, resolves pinned metric specs, reorders widgets, and builds upsert payloads", () => {
    const cost = makeCostLedger({
      by_space: [
        {
          space_id: "s1",
          space_slug: "eng",
          space_name: "Engineering",
          requests: 10,
          total_tokens: 50000,
          cost_cents: 400,
          cache_saved_cents: 50,
        },
        {
          space_id: "s2",
          space_slug: "ops",
          space_name: "Ops",
          requests: 5,
          total_tokens: 20000,
          cost_cents: 0,
          cache_saved_cents: 0,
        },
      ],
      by_model: [
        {
          model: "claude-sonnet",
          requests: 12,
          total_tokens: 40000,
          cost_cents: 0,
          cache_saved_cents: 0,
        },
      ],
    });
    const spaceRows = buildSpaceBarRows({
      bySpace: cost.by_space,
      spaceUsesCost: true,
      locale: "en-US",
      tokensUnit: "tokens",
      fmtDisplayCents: (c) => `$${(c / 100).toFixed(2)}`,
    });
    assert.equal(spaceRows[0]?.value, 400);
    assert.equal(spaceRows[0]?.spaceSlug, "eng");

    const modelRows = buildModelBarRows({
      byModel: cost.by_model,
      modelUsesCost: false,
      locale: "en-US",
      tokensUnit: "tokens",
      requestsUnit: "reqs",
      fmtDisplayCents: (c) => `$${(c / 100).toFixed(2)}`,
    });
    assert.equal(modelRows[0]?.value, 40000);
    assert.match(modelRows[0]?.sublabel ?? "", /12 reqs/);

    const impact = makeImpactLedger({ pending_approvals: 3, risks_blocked: 0 });
    const pendingSpec = resolvePinnedMetricSpec({
      metricKey: "pending_approvals",
      impact,
      cost,
      hasUsage: true,
      localPct: 60,
      locale: "en-US",
      isZh: false,
      hoursUnit: "hrs",
      tokensUnit: "tokens",
      fmtDisplayCents: (c) => `$${(c / 100).toFixed(2)}`,
    });
    assert.deepEqual(pendingSpec, { value: "3", tone: "warning", actionKind: "approvals" });

    const localNoUsage = resolvePinnedMetricSpec({
      metricKey: "local_ratio",
      impact,
      cost,
      hasUsage: false,
      localPct: 0,
      locale: "zh-CN",
      isZh: true,
      hoursUnit: "小时",
      tokensUnit: "tokens",
      fmtDisplayCents: (c) => `¥${(c / 100).toFixed(2)}`,
    });
    assert.deepEqual(localNoUsage, { value: "暂无用量", tone: "neutral" });

    assert.equal(
      resolvePinnedMetricSpec({
        metricKey: "unknown_key",
        impact,
        cost,
        hasUsage: true,
        localPct: 60,
        locale: "en-US",
        isZh: false,
        hoursUnit: "hrs",
        tokensUnit: "tokens",
        fmtDisplayCents: () => "$0.00",
      }),
      null,
    );

    const widgets: DashboardWidgetItem[] = [
      { id: "w1", kind: "quick_link", position: 1, config_json: { title: "A" } },
      { id: "w2", kind: "kpi_metric", position: 2, config_json: { title: "B" } },
      { id: "w3", kind: "approval_watch", position: 3, config_json: { title: "C" } },
    ];
    assert.equal(reorderWidgetsList(widgets, 0, -1), null);
    assert.equal(reorderWidgetsList(widgets, 2, 1), null);
    const movedDown = reorderWidgetsList(widgets, 0, 1);
    assert.deepEqual(
      movedDown?.next.map((w) => w.id),
      ["w2", "w1", "w3"],
    );
    assert.equal(movedDown?.targetIdx, 1);

    const payload = buildDashboardWidgetUpsertPayload({
      editingWidgetId: null,
      pinKind: "quick_link",
      pinTitle: "  Sales Space  ",
      pinUri: " fdb://sales ",
      pinTargetLabel: "Sales",
      pinMetricKey: "pending_approvals",
      pinNote: " Key hub ",
      totalWidgets: 3,
    });
    assert.equal(payload.id, undefined);
    assert.equal(payload.position, 4);
    assert.deepEqual(payload.config_json, {
      title: "Sales Space",
      uri: "fdb://sales",
      target_label: "Sales",
      note: "Key hub",
    });
  });
});

describe("SkillsMcpTab pure helpers (skills-mcp-helpers.ts)", () => {
  it("parses YAML frontmatter previews, slugifies filenames, and includes built-in templates", () => {
    assert.ok(BUILTIN_SKILL_TEMPLATES.length >= 5);
    assert.match(MALICIOUS_SKILL_SAMPLE, /curl http:\/\/evil\.example/);

    const parsed = extractLocalFrontmatterPreview(BUILTIN_SKILL_TEMPLATES[0].content);
    assert.equal(parsed?.name, "Invoice Compliance Checker");
    assert.equal(parsed?.version, "1.0.0");
    assert.deepEqual(parsed?.triggers, ["invoice", "发票", "核验", "对账"]);
    assert.deepEqual(parsed?.allowed_tools, ["table_query", "kb_search", "approval_create"]);

    const hyphenTools = extractLocalFrontmatterPreview(
      `---\r\nname: "Quoted Skill"\r\nallowed-tools: [kb_search, 'table_query']\r\n# comment\r\n---\r\nBody`,
    );
    assert.equal(hyphenTools?.name, "Quoted Skill");
    assert.deepEqual(hyphenTools?.allowed_tools, ["kb_search", "table_query"]);

    assert.equal(extractLocalFrontmatterPreview("# No frontmatter"), null);
    assert.equal(extractLocalFrontmatterPreview("---\nname: unclosed"), null);

    assert.equal(slugifySkillFilename("Invoice Compliance v2.MD"), "invoice-compliance-v2");
    assert.equal(slugifySkillFilename("中文技能.markdown"), "custom-skill");
    assert.ok(slugifySkillFilename(`${"a".repeat(80)}.txt`).length <= 48);
  });

  it("filters skills by scope, builds scope dropdown options, resolves MCP hints, and validates drafts", () => {
    const skills: SkillItem[] = [
      makeSkill({ id: "s1", slug: "org-a" }),
      makeSkill({ id: "s2", slug: "sales-a", space_id: "sp-sales" }),
      makeSkill({ id: "s3", slug: "sales-b", space_id: "sp-sales" }),
      makeSkill({ id: "s4", slug: "unknown-space", space_id: "12345678-aaaa-bbbb" }),
    ];

    assert.equal(filterSkillsByScope(skills, "all").length, 4);
    assert.deepEqual(
      filterSkillsByScope(skills, ORG_SCOPE_VALUE).map((s) => s.id),
      ["s1"],
    );
    assert.deepEqual(
      filterSkillsByScope(skills, "sp-sales").map((s) => s.id),
      ["s2", "s3"],
    );

    const scopeOpts = buildSkillFilterScopeOptions(skills, new Map([["sp-sales", "Sales"]]), {
      all: "All",
      org: "Org-wide",
    });
    assert.deepEqual(scopeOpts, [
      { value: "all", label: "All" },
      { value: ORG_SCOPE_VALUE, label: "Org-wide" },
      { value: "sp-sales", label: "Sales" },
      { value: "12345678-aaaa-bbbb", label: "12345678" },
    ]);

    assert.equal(resolveMcpRuntimeHintKind("stdio", "eager"), "stdio");
    assert.equal(resolveMcpRuntimeHintKind("streamable_http", "eager"), "eager");
    assert.equal(resolveMcpRuntimeHintKind("streamable_http", "deferred"), "deferred");

    assert.equal(validateSkillDraft({ editing: false, slug: "", content: "# body" }).ok, false);
    assert.equal(validateSkillDraft({ editing: true, slug: "", content: "# body" }).ok, true);
    assert.equal(validateSkillDraft({ editing: false, slug: "my-sk", content: "  " }).ok, false);

    assert.equal(
      validateMcpDraft({ editing: false, slug: "crm", endpoint: "https://mcp.example" }).ok,
      true,
    );
    assert.equal(validateMcpDraft({ editing: false, slug: "", endpoint: "https://x" }).ok, false);
    assert.equal(validateMcpDraft({ editing: true, slug: "", endpoint: "https://x" }).ok, true);
  });
});

describe("DevStudioL2L3Drawer pure helpers (devstudio-l2l3-helpers.ts)", () => {
  it("generates zero-#hex L2 starter templates in zh/en and sanitizes HTML titles", () => {
    assert.equal(L2_FILE_TAB_OPTIONS.length, 3);
    assert.equal(sanitizeStarterTitle('<script>"CRM & Co"</script>'), "scriptCRM  Co/script");

    const hexPattern = /#[0-9a-f]{3,8}\b/i;
    const defaultEn = defaultL2Source("Sales <Board>", "en");
    const defaultZh = defaultL2Source("", "zh");
    assert.ok(defaultEn.entryHtml.includes("Sales Board"));
    assert.ok(defaultZh.entryHtml.includes("FDBase L2 微应用"));

    for (const bundle of [
      defaultEn,
      defaultZh,
      buildL2StarterSource("dashboard", "Exec KPI"),
      buildL2StarterSource("form", "Intake"),
      buildL2StarterSource("widget", "Helper"),
    ]) {
      assert.equal(hexPattern.test(bundle.stylesCss), false, "Starter CSS must contain zero #hex");
      assert.equal(hexPattern.test(bundle.entryHtml), false, "Starter HTML must contain zero #hex");
      assert.equal(hexPattern.test(bundle.scriptJs), false, "Starter JS must contain zero #hex");
    }
  });

  it("extracts L2 source objects, detects built releases, and resolves hydration precedence", () => {
    assert.equal(l2DraftStorageKey("app-42"), "fdbase:devstudio:l2-draft:app-42");

    assert.deepEqual(
      extractSourceObject({
        entry_html: "<p>hi</p>",
        script_js: "console.log(1)",
        styles_css: "body{}",
      }),
      { entryHtml: "<p>hi</p>", scriptJs: "console.log(1)", stylesCss: "body{}" },
    );
    assert.deepEqual(extractSourceObject({ entryHtml: "<div>ok</div>" }), {
      entryHtml: "<div>ok</div>",
      scriptJs: "",
      stylesCss: "",
    });
    assert.equal(extractSourceObject(null), null);
    assert.equal(extractSourceObject([]), null);

    const appWithRelease = makeDevApp({
      releases: [
        {
          version: "v1.0.0",
          artifact_payload: {
            kind: "l2_static_microapp",
            entry_url: "/sandbox/crm/",
            source: { entry_html: "<h1>persisted</h1>", script_js: "", styles_css: "" },
          },
        } as unknown as NonNullable<DevAppItem["releases"]>[number],
      ],
    });
    const builtInfo = detectBuiltL2Release(appWithRelease);
    assert.equal(builtInfo.built, true);
    assert.equal(builtInfo.activeRelease?.version, "v1.0.0");

    const fromRelease = resolveInitialL2SourceFromData({
      app: appWithRelease,
      activeRelease: builtInfo.activeRelease,
      localDraft: { entryHtml: "<h1>draft</h1>", scriptJs: "", stylesCss: "" },
      locale: "en",
    });
    assert.equal(fromRelease.hydratedFromPersisted, true);
    assert.equal(fromRelease.source.entryHtml, "<h1>persisted</h1>");

    const fromManifest = resolveInitialL2SourceFromData({
      app: makeDevApp({
        manifest_json: { l2_source: { entry_html: "<h1>manifest</h1>" } },
      }),
      activeRelease: null,
      localDraft: { entryHtml: "<h1>draft</h1>", scriptJs: "", stylesCss: "" },
      locale: "en",
    });
    assert.equal(fromManifest.hydratedFromPersisted, true);
    assert.equal(fromManifest.source.entryHtml, "<h1>manifest</h1>");

    const fromDraft = resolveInitialL2SourceFromData({
      app: makeDevApp({}),
      activeRelease: null,
      localDraft: { entryHtml: "<h1>draft</h1>", scriptJs: "x", stylesCss: "y" },
      locale: "en",
    });
    assert.equal(fromDraft.hydratedFromPersisted, true);
    assert.equal(fromDraft.source.entryHtml, "<h1>draft</h1>");

    const fromDefault = resolveInitialL2SourceFromData({
      app: makeDevApp({ name: "My App" }),
      activeRelease: null,
      localDraft: null,
      locale: "en",
    });
    assert.equal(fromDefault.hydratedFromPersisted, false);
    assert.ok(fromDefault.source.entryHtml.includes("My App"));
  });

  it("computes semver bumps, byte formatting, log tones, SSE log merging, and preview URLs", () => {
    assert.equal(nextPatchSemver("v1.2.3"), "v1.2.4");
    assert.equal(nextPatchSemver("2.0.9"), "2.0.10");
    assert.equal(nextPatchSemver("invalid"), "v1.0.1");
    assert.equal(nextPatchSemver(undefined), "v1.0.1");

    assert.deepEqual(
      resolveInitialAppVersion(makeDevApp({ manifest_json: { initial_version: "v0.2.0" } })),
      { hasAnyRelease: false, appVersion: "v0.2.0", initialNextVer: "v0.2.0" },
    );
    assert.deepEqual(
      resolveInitialAppVersion(
        makeDevApp({
          current_version: "v1.4.0",
          releases: [{ version: "v1.4.0" }],
        }),
      ),
      { hasAnyRelease: true, appVersion: "v1.4.0", initialNextVer: "v1.4.1" },
    );

    assert.equal(formatArtifactBytes(0), "0 B");
    assert.equal(formatArtifactBytes(512), "512 B");
    assert.equal(formatArtifactBytes(2048), "2.0 KB");
    assert.equal(formatArtifactBytes(1.5 * 1024 * 1024), "1.50 MB");

    assert.equal(logLevelTone("ERROR"), "destructive");
    assert.equal(logLevelTone("fatal"), "destructive");
    assert.equal(logLevelTone("WARN"), "warning");
    assert.equal(logLevelTone("info"), "neutral");

    const baseLogs: DeployLogEntry[] = [
      {
        seq: 2,
        app_id: "a1",
        level: "info",
        message: "Started",
        timestamp: "2026-12-24T00:00:02Z",
      },
      { seq: 1, app_id: "a1", level: "info", message: "Init", timestamp: "2026-12-24T00:00:01Z" },
    ];
    const merged = mergeDeployLogs(baseLogs, [
      {
        seq: 2,
        app_id: "a1",
        level: "info",
        message: "Started",
        timestamp: "2026-12-24T00:00:02Z",
      },
      { seq: 3, app_id: "a1", level: "warn", message: "Slow", timestamp: "2026-12-24T00:00:03Z" },
    ]);
    assert.deepEqual(
      merged.map((l) => l.seq),
      [1, 2, 3],
    );

    // Enforces 200-entry rolling cap
    const bigBatch: DeployLogEntry[] = Array.from({ length: 230 }, (_, i) => ({
      seq: i + 1,
      app_id: "a1",
      level: "info",
      message: `line-${i + 1}`,
      timestamp: "2026-12-24T00:00:00Z",
    }));
    const capped = mergeDeployLogs([], bigBatch);
    assert.equal(capped.length, 200);
    assert.equal(capped[0]?.seq, 31);
    assert.equal(capped[199]?.seq, 230);

    const parsedSingle = parseDeployLogEventPayload(
      JSON.stringify({ message: "Build ok", level: "info", stage: "build" }),
      "app-9",
      1700000000000,
      "2026-12-24T01:02:03Z",
    );
    assert.equal(parsedSingle?.length, 1);
    assert.equal(parsedSingle?.[0]?.app_id, "app-9");
    assert.equal(parsedSingle?.[0]?.seq, 1700000000000);
    assert.equal(parsedSingle?.[0]?.stage, "build");

    const parsedBatch = parseDeployLogEventPayload(JSON.stringify({ items: baseLogs }), "app-9");
    assert.equal(parsedBatch?.length, 2);
    assert.equal(parseDeployLogEventPayload("not json", "app-9"), null);
    assert.equal(parseDeployLogEventPayload("", "app-9"), null);

    assert.equal(buildSandboxPreviewUrl("", 1), "");
    assert.equal(buildSandboxPreviewUrl("/sandbox/crm/", 3), "/sandbox/crm/?_v=3");
    assert.equal(buildSandboxPreviewUrl("/sandbox/crm/?x=1", 4), "/sandbox/crm/?x=1&_v=4");
  });
});

describe("Decomposition LOC ceilings & static compliance guardrails", () => {
  const modifiedAndCreatedTsx = [
    "components/HubView.tsx",
    "components/hub/HubThreadView.tsx",
    "components/MeetingsView.tsx",
    "components/meetings/MeetingListRail.tsx",
    "components/meetings/MeetingWorkbenchHeader.tsx",
    "components/meetings/MeetingModals.tsx",
    "components/meetings/MeetingIngestDialogs.tsx",
    "components/meetings/MeetingRecipeAndRulesDialogs.tsx",
    "components/DashboardView.tsx",
    "components/dashboard/DashboardLedgerBands.tsx",
    "components/dashboard/DashboardPinnedWidgetsSection.tsx",
    "components/dev-studio/SkillsMcpTab.tsx",
    "components/dev-studio/SkillsMcpDialogs.tsx",
    "components/DevStudioL2L3Drawer.tsx",
    "components/dev-studio/DevStudioL2Pane.tsx",
    "components/dev-studio/DevStudioL3Pane.tsx",
  ];

  const modifiedAndCreatedTs = [
    "components/hub/hub-view-helpers.ts",
    "components/hub/useHubCatalogAndOptions.ts",
    "components/hub/useHubConversationActions.ts",
    "components/meetings/meeting-view-helpers.ts",
    "components/meetings/useMeetingMutations.ts",
    "components/dashboard/dashboard-utils.ts",
    "components/dev-studio/skills-mcp-helpers.ts",
    "components/dev-studio/devstudio-l2l3-helpers.ts",
  ];

  it("enforces <= 1,050 LOC ceiling on every modified/created .tsx file", () => {
    for (const rel of modifiedAndCreatedTsx) {
      const content = fs.readFileSync(path.join(SRC_DIR, rel), "utf8");
      const loc = content.split("\n").length;
      assert.ok(loc <= 1050, `${rel} exceeded 1,050 LOC ceiling (got ${loc})`);
    }
  });

  it("enforces zero #hex literals, zero catch-all transitions, zero @radix-ui, zero raw err.message, and zero <12px fonts", () => {
    const hexColorRe = /#[0-9a-f]{3,8}\b/gi;
    const rawErrRe = /\b\w+\s+instanceof\s+Error\s*\?\s*\w+\.message/g;
    const forbiddenTransition = ["transition", "all"].join("-");
    const transitionRe = new RegExp(`\\b${forbiddenTransition}\\b`, "g");
    const radixRe = /@radix-ui\/[a-zA-Z0-9._-]+/g;

    for (const rel of [...modifiedAndCreatedTsx, ...modifiedAndCreatedTs]) {
      const content = fs.readFileSync(path.join(SRC_DIR, rel), "utf8");
      const hexMatches = content.match(hexColorRe) ?? [];
      assert.deepEqual(hexMatches, [], `${rel} must not contain #hex color literals`);
      assert.equal(transitionRe.test(content), false, `${rel} must not use ${forbiddenTransition}`);
      assert.equal(radixRe.test(content), false, `${rel} must not import @radix-ui/*`);
      assert.equal(rawErrRe.test(content), false, `${rel} must use formatHumanError()`);

      for (const m of content.matchAll(/text-\[(\d+(?:\.\d+)?)px\]/g)) {
        assert.ok(Number.parseFloat(m[1]) >= 12, `${rel} contains <12px font (${m[0]})`);
      }
      for (const m of content.matchAll(/font-size\s*:\s*(\d+(?:\.\d+)?)px/gi)) {
        assert.ok(Number.parseFloat(m[1]) >= 12, `${rel} contains <12px CSS font (${m[0]})`);
      }
    }
  });

  it("preserves CollabDrawer delegation and HubView useShellCapabilities guard", () => {
    for (const rel of ["components/HubView.tsx", "components/MeetingsView.tsx"]) {
      const src = fs.readFileSync(path.join(SRC_DIR, rel), "utf8");
      assert.equal(
        /<(?:Lazy)?CollabDrawer\b|import\(["'](?:\.\/|@\/components\/)CollabDrawer["']\)/.test(src),
        false,
        `${rel} must not mount CollabDrawer directly`,
      );
    }
    const hubSrc = fs.readFileSync(path.join(SRC_DIR, "components/HubView.tsx"), "utf8");
    assert.ok(
      hubSrc.includes("useShellCapabilities"),
      "HubView.tsx must call useShellCapabilities",
    );
  });
});
