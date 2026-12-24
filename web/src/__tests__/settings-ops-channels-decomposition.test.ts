import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  UUID_RE,
  applyMentionInsert,
  buildUserNameMap,
  computeGraphPeerPositions,
  extractActiveMentionQuery,
  extractMentionTokens,
  filterMentionSuggestions,
  formatAnchorLabel,
  formatEntityKindLabel,
  formatRelationLabel,
  formatTargetNoun,
  formatTimestamp,
  groupThreadedComments,
  normalizeCollabTargetUri,
  resolveAuthorDisplay,
  resolveMentionDisplay,
  resolveMentionUuids,
} from "../components/collab/collab-utils.ts";
import {
  BUILTIN_PRESETS,
  OFFICIAL_PLUGIN_PRESETS,
  buildChannelCopyTarget,
  buildChannelMetaParts,
  collectChannelCredentials,
  findOfficialPluginPreset,
  getPluginUrls,
  indexCatalogChannelSchemas,
  nextAvailableSlug,
  presetFallbackSchema,
  resolveActivePluginSchema,
  resolveChannelKindForCreate,
  resolveChannelLogoKey,
  resolveEmailPresetHosts,
} from "../components/settings/channels/channels-utils.ts";
import {
  METRIC_HIGHLIGHTS,
  buildGdprUserOptions,
  computeJobMetrics,
  computeStorageBudgetBytes,
  computeTotalBackupBytes,
  filterOpsJobs,
  formatBackupCreatedDisplay,
  formatBytes as formatOpsBytes,
  formatResolvedUserDisplay,
  isRetryableJobState,
  resolveClusterPeers,
  resolveHealthOverallTone,
  resolveJobStateTone,
  resolveRefineryBadgeState,
} from "../components/settings/ops/ops-utils.ts";
import {
  eventStatusTone,
  formatBytes as formatVersionBytes,
  formatDateTime,
  mergeUpgradeEvent,
  normalizeChannel,
  progressBarTone,
  resolveBundleSummary,
  resolveDeployModeKey,
  resolveDeployModeLabel,
  resolveEffectiveUpgradeArtifacts,
  resolveRiskKey,
  resolveRiskLabel,
  resolveUrgencyKey,
  resolveUrgencyLabel,
  resolveVariantKey,
  resolveVariantLabel,
  riskTone,
  selectLocalizedReleaseNotes,
  severityTone,
  stripLeadingV,
  urgencyTone,
} from "../components/settings/system-version/system-version-utils.ts";
import type { CollabCommentV2, CollabGraphNode, CollabMentionUser } from "../lib/api-gov-ops.ts";
import type { KBRefineryStatusResponse } from "../lib/api-kb.ts";
import type { ClusterStatusSnapshot, OrgUserItem } from "../lib/api-ops.ts";
import type { NormalizedOpsJobsSnapshot, OpsHealthOverview } from "../lib/api-settings-ops.ts";
import type {
  ChannelItem,
  ExtensionConfigSchema,
  OfflineBundleImportResult,
  SystemUpdateStatus,
  SystemUpgradeEvent,
  SystemUpgradePlan,
} from "../types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, "..");

function makeChannel(overrides: Partial<ChannelItem> = {}): ChannelItem {
  return {
    id: "ch-1",
    kind: "official_builtin",
    driver: "feishu_larkws",
    transport: "builtin",
    slug: "feishu-main",
    name: "Feishu Main",
    risk_level: "official_api",
    enabled: true,
    connected: false,
    ...overrides,
  };
}

function makeUpdateStatus(overrides: Partial<SystemUpdateStatus> = {}): SystemUpdateStatus {
  return {
    current_version: "0.4.0",
    commit: "1234567890abcdef",
    build_time: "2026-08-01T10:30:00Z",
    image_variant: "full",
    boot_id: "boot-1",
    deploy_mode: "docker",
    offline_mode: false,
    update_check_enabled: true,
    external_db_backup: false,
    channel: "stable",
    update_available: false,
    latest_version: "0.4.0",
    current_yanked: false,
    urgency: "none",
    migration_risk: "safe",
    banner_visible: false,
    dismissed: false,
    updater_socket_ready: false,
    ...overrides,
  };
}

function makeComment(overrides: Partial<CollabCommentV2> = {}): CollabCommentV2 {
  return {
    id: "cm-1",
    target_uri: "fdb://org-all/vfs/file/spec.md",
    body: "Looks good",
    mentions: [],
    created_at: "2026-08-01T12:00:00Z",
    ...overrides,
  };
}

describe("SettingsChannelsTab pure helpers (channels-utils.ts)", () => {
  it("exposes all 3 builtin presets and 7 official Tier C sidecar plugin presets", () => {
    assert.equal(BUILTIN_PRESETS.length, 3);
    assert.deepEqual(
      BUILTIN_PRESETS.map((p) => p.driver),
      ["feishu_larkws", "wecom_openws", "email_imap_smtp"],
    );
    assert.equal(OFFICIAL_PLUGIN_PRESETS.length, 7);
    assert.deepEqual(
      OFFICIAL_PLUGIN_PRESETS.map((p) => p.provider),
      ["dingtalk", "discord", "slack", "teams", "telegram", "wechat_clawbot", "whatsapp_cloud"],
    );
    for (const preset of OFFICIAL_PLUGIN_PRESETS) {
      assert.ok(preset.id.startsWith("fdbase.channel-"));
      assert.ok(preset.fields.length >= 3);
      assert.ok(preset.fields.some((f) => f.required));
    }
  });

  it("resolves channel logo keys across drivers, slugs, names, and fallback cases", () => {
    assert.equal(resolveChannelLogoKey({ driver: "feishu_larkws" }), "feishu");
    assert.equal(resolveChannelLogoKey({ name: "Lark Global Bot" }), "feishu");
    assert.equal(resolveChannelLogoKey({ driver: "wecom_openws" }), "wecom");
    assert.equal(resolveChannelLogoKey({ driver: "email_imap_smtp" }), "email");
    assert.equal(resolveChannelLogoKey({ slug: "smtp-relay" }), "email");
    assert.equal(resolveChannelLogoKey({ slug: "channel-dingtalk" }), "dingtalk");
    assert.equal(resolveChannelLogoKey({ slug: "channel-discord" }), "discord");
    assert.equal(resolveChannelLogoKey({ slug: "channel-slack" }), "slack");
    assert.equal(resolveChannelLogoKey({ name: "MS Teams Ops" }), "teams");
    assert.equal(resolveChannelLogoKey({ slug: "channel-telegram" }), "telegram");
    assert.equal(resolveChannelLogoKey({ slug: "channel-whatsapp-cloud" }), "whatsapp");
    assert.equal(resolveChannelLogoKey({ slug: "channel-wechat-clawbot" }), "wechat");
    assert.equal(resolveChannelLogoKey({ slug: "custom-bridge" }), "custom-bridge");
    assert.equal(resolveChannelLogoKey({ driver: "plugin" }), "plugin");
    assert.equal(resolveChannelLogoKey({}), "slack");
  });

  it("computes plugin WebSocket & Webhook URLs for SSR, HTTP, and HTTPS origins", () => {
    const ssrUrls = getPluginUrls("channel-slack", null);
    assert.equal(ssrUrls.wsUrl, "ws://127.0.0.1:8080/api/v1/channels/plugins/channel-slack/ws");
    assert.equal(
      ssrUrls.webhookUrl,
      "http://127.0.0.1:8080/api/v1/channels/plugins/channel-slack/events",
    );

    const httpUrls = getPluginUrls("bot-1", {
      protocol: "http:",
      host: "10.0.0.5:3000",
      origin: "http://10.0.0.5:3000",
    });
    assert.equal(httpUrls.wsUrl, "ws://10.0.0.5:3000/api/v1/channels/plugins/bot-1/ws");
    assert.equal(httpUrls.webhookUrl, "http://10.0.0.5:3000/api/v1/channels/plugins/bot-1/events");

    const httpsUrls = getPluginUrls("bot-2", {
      protocol: "https:",
      host: "app.fdbase.io",
      origin: "https://app.fdbase.io",
    });
    assert.equal(httpsUrls.wsUrl, "wss://app.fdbase.io/api/v1/channels/plugins/bot-2/ws");
    assert.equal(
      httpsUrls.webhookUrl,
      "https://app.fdbase.io/api/v1/channels/plugins/bot-2/events",
    );
  });

  it("synthesizes fallback JSON schema and resolves active plugin schemas in precedence order", () => {
    const slackPreset = OFFICIAL_PLUGIN_PRESETS.find((p) => p.provider === "slack")!;
    const fallback = presetFallbackSchema(slackPreset);
    assert.equal(fallback.type, "object");
    assert.deepEqual(fallback.required, ["bot_token", "signing_secret"]);
    assert.equal(fallback.properties?.bot_token?.["x-secret"], true);
    assert.equal(fallback.properties?.bot_token?.format, "password");
    assert.equal(fallback.properties?.default_channel?.description, "C01234567");
    assert.equal(fallback.properties?.default_channel?.["x-secret"], undefined);

    const serverSchema: ExtensionConfigSchema = {
      type: "object",
      required: ["bot_token"],
      properties: { bot_token: { type: "string", title: "Server Token" } },
    };
    const catalogMap = indexCatalogChannelSchemas([
      { slug: "channel-slack", provider: "slack", config_schema: serverSchema },
      { slug: "no-schema-plugin", provider: "noop" },
    ]);
    assert.equal(catalogMap["channel-slack"], serverSchema);
    assert.equal(catalogMap.slack, serverSchema);
    assert.equal(catalogMap["no-schema-plugin"], undefined);

    // Precedence: catalogSchemas[slug] > catalogSchemas[provider] > presetFallbackSchema
    assert.equal(resolveActivePluginSchema(slackPreset, catalogMap, null), serverSchema);
    assert.equal(
      resolveActivePluginSchema(slackPreset, { slack: serverSchema }, null),
      serverSchema,
    );
    const fallbackResolved = resolveActivePluginSchema(slackPreset, {}, null);
    assert.deepEqual(fallbackResolved?.required, ["bot_token", "signing_secret"]);

    // Editing external channel with inline manifest_json.configSchema
    const inlineSchema: ExtensionConfigSchema = {
      type: "object",
      properties: { api_key: { type: "string" } },
    };
    const editingCh = makeChannel({
      driver: "plugin",
      slug: "custom-hook",
      manifest_json: { configSchema: inlineSchema },
    });
    assert.equal(resolveActivePluginSchema(null, {}, editingCh), inlineSchema);
    assert.equal(
      resolveActivePluginSchema(
        null,
        {},
        makeChannel({ driver: "plugin", manifest_json: { configSchema: [] } }),
      ),
      null,
    );
  });

  it("matches official plugin presets by manifest provider, exact slug, or suffixed slug", () => {
    const byProvider = makeChannel({
      driver: "plugin",
      slug: "my-corp-chat",
      manifest_json: { provider: "teams" },
    });
    assert.equal(findOfficialPluginPreset(byProvider)?.id, "fdbase.channel-teams");

    const bySlug = makeChannel({ driver: "plugin", slug: "channel-discord" });
    assert.equal(findOfficialPluginPreset(bySlug)?.provider, "discord");

    const byPrefix = makeChannel({ driver: "plugin", slug: "channel-telegram-2" });
    assert.equal(findOfficialPluginPreset(byPrefix)?.provider, "telegram");

    const unknown = makeChannel({ driver: "plugin", slug: "custom-matrix" });
    assert.equal(findOfficialPluginPreset(unknown), null);
  });

  it("generates deduplicated slugs, resolves email preset hosts, and computes channel kind", () => {
    assert.equal(nextAvailableSlug("feishu-main", []), "feishu-main");
    assert.equal(nextAvailableSlug("feishu-main", [{ slug: "feishu-main" }]), "feishu-main-2");
    assert.equal(
      nextAvailableSlug("feishu-main", [{ slug: "feishu-main" }, { slug: "feishu-main-2" }]),
      "feishu-main-3",
    );

    assert.deepEqual(resolveEmailPresetHosts("gmail"), {
      imapHost: "imap.gmail.com",
      smtpHost: "smtp.gmail.com",
    });
    assert.deepEqual(resolveEmailPresetHosts("microsoft365"), {
      imapHost: "outlook.office365.com",
      smtpHost: "smtp.office365.com",
    });
    assert.equal(resolveEmailPresetHosts("generic"), null);

    assert.equal(resolveChannelKindForCreate("feishu_larkws", "official_api"), "official_builtin");
    assert.equal(resolveChannelKindForCreate("plugin", "official_api"), "official_plugin");
    assert.equal(resolveChannelKindForCreate("plugin", "unofficial_bridge"), "external_plugin");
  });

  it("collects trimmed credentials per driver without leaking blank fields", () => {
    const emptyDraft = {
      driver: "feishu_larkws" as const,
      appId: "",
      appSecret: "",
      corpId: "",
      agentId: "",
      wecomSecret: "",
      emailPreset: "generic",
      emailUser: "",
      emailPass: "",
      imapHost: "",
      smtpHost: "",
      oauthClientId: "",
      oauthClientSecret: "",
      oauthRefreshToken: "",
    };

    assert.deepEqual(
      collectChannelCredentials({
        ...emptyDraft,
        driver: "feishu_larkws",
        appId: " cli_123 ",
        appSecret: " sec_456 ",
      }),
      { app_id: "cli_123", app_secret: "sec_456" },
    );

    assert.deepEqual(
      collectChannelCredentials({
        ...emptyDraft,
        driver: "wecom_openws",
        corpId: " ww999 ",
        agentId: " 1000002 ",
        wecomSecret: "  ",
      }),
      { corp_id: "ww999", agent_id: "1000002" },
    );

    assert.deepEqual(
      collectChannelCredentials({
        ...emptyDraft,
        driver: "email_imap_smtp",
        emailUser: " ops@acme.io ",
        emailPass: " pass123 ",
        imapHost: " imap.acme.io ",
        smtpHost: " smtp.acme.io ",
      }),
      {
        username: "ops@acme.io",
        imap_host: "imap.acme.io",
        smtp_host: "smtp.acme.io",
        password: "pass123",
      },
    );

    assert.deepEqual(
      collectChannelCredentials({
        ...emptyDraft,
        driver: "email_oauth2",
        emailPreset: "gmail",
        emailUser: "ops@gmail.com",
        imapHost: "imap.gmail.com",
        smtpHost: "smtp.gmail.com",
        oauthClientId: "cid-1",
        oauthClientSecret: "",
        oauthRefreshToken: "rt-9",
      }),
      {
        provider_preset: "gmail",
        username: "ops@gmail.com",
        imap_host: "imap.gmail.com",
        smtp_host: "smtp.gmail.com",
        oauth_client_id: "cid-1",
        oauth_refresh_token: "rt-9",
      },
    );

    assert.deepEqual(
      collectChannelCredentials(
        { ...emptyDraft, driver: "plugin" },
        { bot_token: "xoxb-1", signing_secret: "s1" },
      ),
      { bot_token: "xoxb-1", signing_secret: "s1" },
    );
  });

  it("builds channel metadata summary parts and transport-aware copy targets", () => {
    const parts = buildChannelMetaParts(
      makeChannel({
        driver: "plugin",
        transport: "webhook",
        slug: "channel-slack",
        credentials_masked: "xoxb-***",
        webhook_secret_masked: "whsec_***",
      }),
      {
        credMasked: (m) => `cred:${m}`,
        secretMasked: (m) => `sec:${m}`,
      },
    );
    assert.deepEqual(parts, [
      "plugin",
      "webhook",
      "channel-slack",
      "cred:xoxb-***",
      "sec:whsec_***",
    ]);

    const urls = { wsUrl: "wss://x/ws", webhookUrl: "https://x/events" };
    assert.deepEqual(buildChannelCopyTarget("reverse_ws", urls), {
      url: "wss://x/ws",
      kind: "ws",
    });
    assert.deepEqual(buildChannelCopyTarget("webhook", urls), {
      url: "https://x/events",
      kind: "webhook",
    });
    assert.equal(buildChannelCopyTarget("builtin", urls), null);
  });
});

describe("SystemVersionTab pure helpers (system-version-utils.ts)", () => {
  it("formats byte sizes, timestamps, and version strings safely", () => {
    assert.equal(formatVersionBytes(undefined), "0 B");
    assert.equal(formatVersionBytes(0), "0 B");
    assert.equal(formatVersionBytes(-50), "0 B");
    assert.equal(formatVersionBytes(512), "512 B");
    assert.equal(formatVersionBytes(1536), "1.5 KB");
    assert.equal(formatVersionBytes(2 * 1024 * 1024), "2.00 MB");
    assert.equal(formatVersionBytes(3 * 1024 * 1024 * 1024), "3.00 GB");

    assert.equal(formatDateTime(null), "—");
    assert.equal(formatDateTime(""), "—");
    assert.equal(formatDateTime("not-a-date"), "not-a-date");
    const formatted = formatDateTime("2026-08-01T10:30:00Z", "en-US");
    assert.match(formatted, /2026/);

    assert.equal(stripLeadingV("v0.5.0"), "0.5.0");
    assert.equal(stripLeadingV(" V1.2.3 "), "1.2.3");
    assert.equal(stripLeadingV("0.5.0"), "0.5.0");
    assert.equal(stripLeadingV(undefined), "");
  });

  it("maps risk, severity, urgency, event status, and progress bar tones deterministically", () => {
    assert.equal(riskTone("breaking"), "destructive");
    assert.equal(riskTone("BACKUP_RECOMMENDED"), "warning");
    assert.equal(riskTone("safe"), "success");
    assert.equal(riskTone("unknown"), "neutral");

    assert.equal(severityTone("critical"), "destructive");
    assert.equal(severityTone("HIGH"), "destructive");
    assert.equal(severityTone("medium"), "warning");
    assert.equal(severityTone("low"), "info");
    assert.equal(severityTone(undefined), "neutral");

    assert.equal(urgencyTone("immediate"), "destructive");
    assert.equal(urgencyTone("recommended"), "warning");
    assert.equal(urgencyTone("routine"), "info");
    assert.equal(urgencyTone("none"), "neutral");

    assert.equal(eventStatusTone("completed"), "success");
    assert.equal(eventStatusTone("ok"), "success");
    assert.equal(eventStatusTone("warn"), "warning");
    assert.equal(eventStatusTone("rolled_back"), "warning");
    assert.equal(eventStatusTone("failed"), "destructive");
    assert.equal(eventStatusTone("running"), "info");

    const baseEv: SystemUpgradeEvent = {
      id: "1",
      job_id: "j1",
      phase: "download",
      status: "running",
      message: "downloading",
      progress_pct: 40,
      timestamp: "2026-08-01T10:00:00Z",
    };
    assert.equal(progressBarTone(null), "accent");
    assert.equal(progressBarTone(baseEv), "accent");
    assert.equal(progressBarTone({ ...baseEv, status: "failed" }), "destructive");
    assert.equal(progressBarTone({ ...baseEv, phase: "rolled_back" }), "warning");
    assert.equal(progressBarTone({ ...baseEv, phase: "completed" }), "success");
  });

  it("resolves deploy mode, variant, risk, urgency translation keys and channel normalization", () => {
    const echo = (k: string) => k;
    assert.equal(resolveDeployModeKey("docker"), "update.deployMode.docker");
    assert.equal(resolveDeployModeKey("1panel"), "update.deployMode.1panel");
    assert.equal(resolveDeployModeKey("casaos"), "update.deployMode.casaos");
    assert.equal(resolveDeployModeKey("kubernetes"), "update.deployMode.kubernetes");
    assert.equal(resolveDeployModeKey("helm"), "update.deployMode.helm");
    assert.equal(resolveDeployModeKey("systemd"), "update.deployMode.systemd");
    assert.equal(resolveDeployModeKey("oem"), "update.deployMode.oem");
    assert.equal(resolveDeployModeLabel("weird-mode", echo), "update.deployMode.binary");

    assert.equal(resolveVariantKey("full"), "update.variant.full");
    assert.equal(resolveVariantKey("slim"), "update.variant.slim");
    assert.equal(resolveVariantLabel("native", echo), "update.variant.native");

    assert.equal(resolveRiskKey("breaking"), "update.risk.breaking");
    assert.equal(resolveRiskKey("backup_recommended"), "update.risk.backup_recommended");
    assert.equal(resolveRiskLabel("", echo), "update.risk.safe");

    assert.equal(resolveUrgencyKey("immediate"), "update.urgency.immediate");
    assert.equal(resolveUrgencyKey("recommended"), "update.urgency.recommended");
    assert.equal(resolveUrgencyKey("routine"), "update.urgency.routine");
    assert.equal(resolveUrgencyLabel("none", echo), "update.urgency.none");

    assert.equal(normalizeChannel("BETA"), "beta");
    assert.equal(normalizeChannel(" lts "), "lts");
    assert.equal(normalizeChannel("stable"), "stable");
    assert.equal(normalizeChannel("canary"), "stable");
    assert.equal(normalizeChannel(undefined), "stable");
  });

  it("selects bilingual release notes with graceful cross-language fallbacks", () => {
    const notes = {
      summary_zh: "中文摘要",
      summary_en: "English summary",
      highlights_zh: ["亮点 A"],
      highlights_en: ["Highlight A", "Highlight B"],
      breaking_zh: [],
      breaking_en: ["Breaking EN"],
    };
    const zh = selectLocalizedReleaseNotes(notes, "zh");
    assert.equal(zh.summary, "中文摘要");
    assert.deepEqual(zh.highlights, ["亮点 A"]);
    assert.deepEqual(zh.breaking, ["Breaking EN"]);

    const en = selectLocalizedReleaseNotes(notes, "en");
    assert.equal(en.summary, "English summary");
    assert.deepEqual(en.highlights, ["Highlight A", "Highlight B"]);
    assert.deepEqual(en.breaking, ["Breaking EN"]);

    const empty = selectLocalizedReleaseNotes(null, "zh");
    assert.equal(empty.summary, undefined);
    assert.deepEqual(empty.highlights, []);
    assert.deepEqual(empty.breaking, []);
  });

  it("resolves offline bundle summaries, deduplicates SSE events, and prioritizes upgrade plan artifacts", () => {
    const status = makeUpdateStatus({
      update_available: true,
      latest_version: "0.5.0",
      manifest_seq: 11,
      deploy_mode: "kubernetes",
      hops: [{ from: "0.4.0", to: "0.5.0", migration_risk: "safe", mandatory: false }],
    });

    const bundle: OfflineBundleImportResult = {
      staging_dir: "/tmp/stage",
      staged_version: "v0.6.0",
      manifest_seq: 42,
      extracted_files: { "manifest.json": "sha1", "fdbase.bin": "sha2" },
      total_bytes: 2048,
    };
    assert.deepEqual(resolveBundleSummary(bundle, "stable", status), {
      stagedVersion: "0.6.0",
      seq: 42,
      fileCount: 2,
    });

    const manifestFallbackBundle: OfflineBundleImportResult = {
      staging_dir: "/tmp/stage2",
      manifest: {
        seq: 55,
        channels: { beta: { latest: "v0.7.0-beta.1" } },
      },
      total_bytes: 100,
    };
    assert.deepEqual(resolveBundleSummary(manifestFallbackBundle, "beta", status), {
      stagedVersion: "0.7.0-beta.1",
      seq: 55,
      fileCount: 0,
    });

    // Event deduplication by id
    const ev1: SystemUpgradeEvent = {
      id: "ev-1",
      job_id: "j1",
      phase: "preflight",
      status: "running",
      message: "check",
      progress_pct: 10,
      timestamp: "2026-08-01T10:00:00Z",
    };
    const ev2: SystemUpgradeEvent = { ...ev1, id: "ev-2", phase: "apply", progress_pct: 60 };
    const after1 = mergeUpgradeEvent([], ev1);
    assert.equal(after1.length, 1);
    assert.equal(mergeUpgradeEvent(after1, ev1), after1);
    assert.equal(mergeUpgradeEvent(after1, ev2).length, 2);

    // Effective artifacts without plan -> fallback commands from buildFallbackUpgradeCommands
    const fromStatus = resolveEffectiveUpgradeArtifacts(status, null);
    assert.equal(fromStatus.hops.length, 1);
    assert.equal(fromStatus.commands.length, 1);
    assert.match(fromStatus.commands[0].command, /helm upgrade fdbase/);

    // Effective artifacts with plan -> plan takes precedence
    const plan: SystemUpgradePlan = {
      current_version: "0.4.0",
      channel: "stable",
      target_version: "0.5.0",
      update_available: true,
      current_yanked: false,
      overall_risk: "backup_recommended",
      backup_required: true,
      urgency: "recommended",
      deploy_mode: "kubernetes",
      hops: [
        { from: "0.4.0", to: "0.4.5", migration_risk: "backup_recommended", mandatory: true },
        { from: "0.4.5", to: "0.5.0", migration_risk: "safe", mandatory: false },
      ],
      commands: [{ label: "Plan Cmd", command: "kubectl rollout restart deploy/fdbase" }],
      advisories: [
        {
          id: "GHSA-1",
          severity: "high",
          urgency: "immediate",
          summary_en: "Fix",
        },
      ],
    };
    const fromPlan = resolveEffectiveUpgradeArtifacts(status, plan);
    assert.equal(fromPlan.hops.length, 2);
    assert.equal(fromPlan.commands[0].label, "Plan Cmd");
    assert.equal(fromPlan.advisories.length, 1);
  });
});

describe("SettingsOpsTab pure helpers (ops-utils.ts)", () => {
  it("formats bytes, sums valid backup sizes, and computes storage budget", () => {
    assert.equal(METRIC_HIGHLIGHTS.length, 5);
    assert.equal(formatOpsBytes(0), "0 B");
    assert.equal(formatOpsBytes(Number.NaN), "0 B");
    assert.equal(formatOpsBytes(999), "999 B");
    assert.equal(formatOpsBytes(2048), "2.0 KB");
    assert.equal(formatOpsBytes(5 * 1024 * 1024), "5.00 MB");
    assert.equal(formatOpsBytes(2.5 * 1024 * 1024 * 1024), "2.50 GB");

    assert.equal(
      computeTotalBackupBytes([
        { size_bytes: 1000 },
        { size_bytes: -200 },
        { size_bytes: Number.NaN },
        { size_bytes: 2500 },
      ]),
      3500,
    );

    const health: OpsHealthOverview = {
      overall_status: "healthy",
      collected_at: "2026-08-01T10:00:00Z",
      database: {
        configured: true,
        connected: true,
        latency_ms: 4,
        pg_version: "17.2",
        max_conns: 100,
        acquired_conns: 10,
        idle_conns: 90,
      },
      storage: {
        total_bytes: 50 * 1024 * 1024 * 1024,
        used_bytes: 10 * 1024 * 1024 * 1024,
        free_bytes: 40 * 1024 * 1024 * 1024,
        used_percent: 20,
        status: "ok",
        backups_bytes: 3500,
        backups_count: 2,
      },
      runtime: {
        version: "0.4.0",
        go_version: "go1.25",
        heap_alloc_mb: 64.5,
        sys_mb: 128,
        num_gc: 12,
        goroutines: 42,
      },
      security: {
        auth_enabled: true,
        process_uid: 1000,
        non_root: true,
        master_key_present: true,
        master_key_secure: true,
        master_key_mode: "0600",
      },
      subsystems: {
        gateway_providers_total: 2,
        gateway_providers_healthy: 2,
        gateway_providers_enabled: 2,
        channels_total: 1,
        channels_enabled: 1,
        channels_connected: 1,
        asr_configured: false,
        asr_source: "none",
        jobs_connected: true,
        jobs_pending: 0,
        jobs_running: 0,
        jobs_discarded: 0,
        ha_enabled: false,
        ha_nodes_online: 1,
        netmesh_status: "disabled",
      },
    };
    assert.equal(computeStorageBudgetBytes(health, 3500), 50 * 1024 * 1024 * 1024);
    assert.equal(computeStorageBudgetBytes(null, 3500), 1024 * 1024 * 1024);
    assert.equal(computeStorageBudgetBytes(null, 2 * 1024 * 1024 * 1024), 2 * 1024 * 1024 * 1024);
  });

  it("computes job metrics, filters states, and classifies retryable states & badge tones", () => {
    assert.deepEqual(computeJobMetrics(null), {
      backlogJobsCount: 0,
      failedJobsCount: 0,
      totalJobsCount: 0,
    });
    assert.deepEqual(filterOpsJobs(null, "all"), []);

    const snap: NormalizedOpsJobsSnapshot = {
      connected: true,
      worker_id: "worker-1",
      channel: "pg-river",
      total: { pending: 3, running: 1, retryable: 2, discarded: 1, completed: 5, total: 12 },
      queues: {
        default: { pending: 3, running: 1, retryable: 2, discarded: 1, completed: 5, total: 12 },
      },
      jobs: [
        {
          id: "j1",
          kind: "kb.index",
          state: "running",
          queue: "default",
          attempt: 1,
          max_attempts: 3,
        },
        {
          id: "j2",
          kind: "mail.sync",
          state: "failed",
          queue: "default",
          attempt: 3,
          max_attempts: 3,
        },
        {
          id: "j3",
          kind: "export.pdf",
          state: "dead",
          queue: "default",
          attempt: 3,
          max_attempts: 3,
        },
        {
          id: "j4",
          kind: "backup.verify",
          state: "completed",
          queue: "default",
          attempt: 1,
          max_attempts: 3,
        },
      ],
    };
    assert.deepEqual(computeJobMetrics(snap), {
      backlogJobsCount: 5,
      failedJobsCount: 2,
      totalJobsCount: 12,
    });
    assert.equal(filterOpsJobs(snap, "all").length, 4);
    assert.equal(filterOpsJobs(snap, "failed").length, 1);
    assert.equal(filterOpsJobs(snap, "pending").length, 0);

    assert.equal(isRetryableJobState("discarded"), true);
    assert.equal(isRetryableJobState("failed"), true);
    assert.equal(isRetryableJobState("dead"), true);
    assert.equal(isRetryableJobState("running"), false);

    assert.equal(resolveJobStateTone("failed"), "destructive");
    assert.equal(resolveJobStateTone("running"), "info");
    assert.equal(resolveJobStateTone("completed"), "success");
    assert.equal(resolveJobStateTone("pending"), "neutral");
  });

  it("resolves HA cluster peers, GDPR user options, display strings, and Kreuzberg Refinery badges", () => {
    assert.deepEqual(resolveClusterPeers(null), []);
    const standaloneCluster: ClusterStatusSnapshot = {
      ha_enabled: false,
      bus_connected: false,
      node_id: "node-solo",
      peer_url: "http://127.0.0.1:8080",
      nodes: [],
    };
    assert.deepEqual(resolveClusterPeers(standaloneCluster), [
      {
        node_id: "node-solo",
        peer_url: "http://127.0.0.1:8080",
        status: "online",
        self: true,
      },
    ]);

    const users: OrgUserItem[] = [
      {
        id: "u1",
        username: "alice",
        display_name: "Alice Chen",
        email: "alice@acme.io",
        role: "owner",
        status: "active",
      },
      { id: "u2", username: "bob", display_name: "", role: "member", status: "active" },
    ];
    const opts = buildGdprUserOptions(users, "Custom UUID");
    assert.deepEqual(opts, [
      { value: "u1", label: "Alice Chen (@alice) — alice@acme.io" },
      { value: "u2", label: "@bob" },
      { value: "__custom__", label: "Custom UUID" },
    ]);

    assert.equal(
      formatResolvedUserDisplay("u1", users, null),
      "Alice Chen (@alice, alice@acme.io) [u1]",
    );
    assert.equal(
      formatResolvedUserDisplay("u3", users, {
        id: "u3",
        org_id: "o1",
        username: "carol",
        display_name: "Carol",
        role: "admin",
        locale: "en",
        timezone: "UTC",
        status: "active",
      }),
      "Carol (@carol) [u3]",
    );
    assert.equal(formatResolvedUserDisplay("custom-uuid", users, null), "custom-uuid");

    const refineryBase: KBRefineryStatusResponse = {
      space_slug: "org-all",
      sidecar_configured: true,
      sidecar_healthy: true,
      counts: { pending: 0, indexed: 10, queued: 1, parsing: 0, partial: 0, failed: 0 },
    };
    assert.deepEqual(resolveRefineryBadgeState(null, true), null);
    assert.deepEqual(resolveRefineryBadgeState(refineryBase, true), {
      tone: "success",
      label: "Kreuzberg 边车在线",
    });
    assert.deepEqual(
      resolveRefineryBadgeState({ ...refineryBase, sidecar_healthy: false }, false),
      { tone: "warning", label: "Kreuzberg Sidecar Degraded" },
    );
    assert.deepEqual(
      resolveRefineryBadgeState({ ...refineryBase, sidecar_configured: false }, false),
      { tone: "neutral", label: "Tier-0 Built-in" },
    );

    assert.equal(resolveHealthOverallTone("critical"), "destructive");
    assert.equal(resolveHealthOverallTone("degraded"), "warning");
    assert.equal(resolveHealthOverallTone("healthy"), "success");

    assert.equal(formatBackupCreatedDisplay("", true), "");
    assert.equal(formatBackupCreatedDisplay("invalid-date", false), "invalid-date");
    assert.ok(formatBackupCreatedDisplay("2026-08-01T10:00:00Z", false).includes("2026"));
  });
});

describe("CollabDrawer pure helpers (collab-utils.ts)", () => {
  const users: CollabMentionUser[] = [
    { id: "11111111-1111-1111-1111-111111111111", username: "alice", display_name: "Alice Lin" },
    { id: "22222222-2222-2222-2222-222222222222", username: "bob", display_name: "Bob Wang" },
    { id: "33333333-3333-3333-3333-333333333333", username: "chen", display_name: "陈大黄" },
  ];

  it("extracts and resolves @mention tokens (handles, display names, CJK punctuation, direct UUIDs)", () => {
    const rawUuid = "44444444-4444-4444-4444-444444444444";
    assert.equal(UUID_RE.test(rawUuid), true);
    assert.equal(UUID_RE.test("not-a-uuid"), false);

    assert.deepEqual(extractMentionTokens(`请 @alice 和 @陈大黄，还有 @alice 以及 @${rawUuid}！`), [
      "alice",
      "陈大黄",
      rawUuid,
    ]);

    assert.deepEqual(resolveMentionUuids(`cc @ALICE @陈大黄 @${rawUuid} @nobody`, users), [
      "11111111-1111-1111-1111-111111111111",
      "33333333-3333-3333-3333-333333333333",
      rawUuid,
    ]);
  });

  it("handles active @mention autocomplete query, suggestion filtering, and inline insertion", () => {
    assert.equal(extractActiveMentionQuery("Hello @al"), "al");
    assert.equal(extractActiveMentionQuery("@"), "");
    assert.equal(extractActiveMentionQuery("email test@example.com"), null);
    assert.equal(extractActiveMentionQuery("done @alice "), null);

    assert.equal(filterMentionSuggestions(users, null).length, 0);
    assert.equal(filterMentionSuggestions(users, "").length, 3);
    assert.deepEqual(
      filterMentionSuggestions(users, "wang").map((u) => u.username),
      ["bob"],
    );
    assert.equal(filterMentionSuggestions(users, "", 2).length, 2);

    assert.equal(applyMentionInsert("Hi @al", "alice"), "Hi @alice ");
    assert.equal(applyMentionInsert("@bo", "bob"), "@bob ");
  });

  it("normalizes FDB URIs and formats entity kinds, relations, target nouns, anchors, and timestamps", () => {
    const normalized = normalizeCollabTargetUri("fdb://sales/vfs/file/quote.pdf", "org-all");
    assert.match(normalized, /^fdb:\/\/sales\//);
    assert.equal(
      normalizeCollabTargetUri("https://example.com/doc", "org-all"),
      "https://example.com/doc",
    );

    assert.equal(formatEntityKindLabel("documents", true), "文件");
    assert.equal(formatEntityKindLabel("table", false), "Table");
    assert.equal(formatEntityKindLabel("projects", true), "项目");
    assert.equal(formatEntityKindLabel("meeting", false), "Meeting");
    assert.equal(formatEntityKindLabel("approvals", true), "审批");
    assert.equal(formatEntityKindLabel("custom_kind", false), "custom_kind");

    assert.equal(formatRelationLabel("references", true), "引用");
    assert.equal(formatRelationLabel("derived_from", false), "Derived from");
    assert.equal(formatRelationLabel("evidence", true), "佐证");
    assert.equal(formatRelationLabel("related", false), "Related");
    assert.equal(formatRelationLabel("blocks", false), "blocks");

    assert.equal(formatTargetNoun("file", true), "当前文件");
    assert.equal(formatTargetNoun("project", true), "当前项目");
    assert.equal(formatTargetNoun("meeting", false), "this meeting");
    assert.equal(formatTargetNoun("record", true), "当前业务表");
    assert.equal(formatTargetNoun("approval", false), "this approval");
    assert.equal(formatTargetNoun("unknown", true), "当前条目");

    assert.equal(formatAnchorLabel(null), null);
    assert.equal(formatAnchorLabel({ label: " Page 4 " }), "Page 4");
    assert.equal(formatAnchorLabel({ line: 42 }), "#42");
    assert.equal(formatAnchorLabel({ page: 3 }), "#3");
    assert.equal(formatAnchorLabel({}), null);

    assert.equal(formatTimestamp(null, "en-US"), null);
    assert.equal(formatTimestamp("bad-ts", "en-US"), null);
    assert.ok(formatTimestamp("2026-08-01T10:30:00Z", "en-US"));
  });

  it("resolves author & mention display names without leaking raw UUIDs, and threads comments accurately", () => {
    const map = buildUserNameMap(users);
    assert.equal(map.get("11111111-1111-1111-1111-111111111111"), "Alice Lin");

    const c1 = makeComment({
      id: "root-1",
      author_id: "11111111-1111-1111-1111-111111111111",
      mention_users: [
        { id: "22222222-2222-2222-2222-222222222222", username: "bob", display_name: "Bobby" },
      ],
    });
    assert.equal(resolveAuthorDisplay(c1, map, false), "Alice Lin");
    assert.equal(
      resolveAuthorDisplay(makeComment({ author_name: " Explicit " }), map, false),
      "Explicit",
    );
    assert.equal(resolveAuthorDisplay(makeComment({}), map, true), "团队成员");

    assert.equal(
      resolveMentionDisplay(c1, "22222222-2222-2222-2222-222222222222", map, false),
      "Bobby",
    );
    assert.equal(
      resolveMentionDisplay(c1, "33333333-3333-3333-3333-333333333333", map, true),
      "陈大黄",
    );
    assert.equal(
      resolveMentionDisplay(c1, "99999999-9999-9999-9999-999999999999", map, false),
      "Member",
    );
    assert.equal(resolveMentionDisplay(c1, "external_handle", map, false), "external_handle");

    const allComments: CollabCommentV2[] = [
      makeComment({ id: "r1", body: "Root open" }),
      makeComment({ id: "r1-c1", parent_id: "r1", body: "Reply 1" }),
      makeComment({ id: "r2", body: "Root resolved", resolved_at: "2026-08-02T00:00:00Z" }),
      makeComment({ id: "r2-c1", parent_id: "r2", body: "Open reply under resolved root" }),
    ];
    const allThreaded = groupThreadedComments(allComments, "all");
    assert.equal(allThreaded.length, 2);
    assert.equal(allThreaded[0].root.id, "r1");
    assert.equal(allThreaded[0].replies.length, 1);
    assert.equal(allThreaded[1].root.id, "r2");
    assert.equal(allThreaded[1].replies.length, 1);

    // When filtering "open", reply whose parent is filtered out promotes safely to a root item
    const openThreaded = groupThreadedComments(allComments, "open");
    assert.equal(openThreaded.length, 2);
    assert.deepEqual(
      openThreaded.map((g) => g.root.id),
      ["r1", "r2-c1"],
    );
    assert.equal(openThreaded[0].replies.length, 1);
  });

  it("computes radial BacklinkMiniGraph peer node positions and truncates long labels", () => {
    const nodes: CollabGraphNode[] = [
      { uri: "fdb://org-all/vfs/file/center.md", title: "Center", in_degree: 1, out_degree: 1 },
      { uri: "fdb://org-all/vfs/file/a.md", title: "Short", in_degree: 1, out_degree: 0 },
      {
        uri: "fdb://org-all/vfs/file/b.md",
        title: "Very Long Document Title Here",
        in_degree: 0,
        out_degree: 1,
      },
    ];
    const peers = computeGraphPeerPositions(nodes, "fdb://org-all/vfs/file/center.md");
    assert.equal(peers.length, 2);
    assert.equal(peers[0].shortLabel, "Short");
    assert.equal(peers[1].shortLabel, "Very Long D…");
    // First peer sits at top (-PI/2): x == cx, y == cy - ry
    assert.ok(Math.abs(peers[0].x - 170) < 0.001);
    assert.ok(Math.abs(peers[0].y - (115 - 76)) < 0.001);
    // Second peer sits at bottom (+PI/2): x == cx, y == cy + ry
    assert.ok(Math.abs(peers[1].x - 170) < 0.001);
    assert.ok(Math.abs(peers[1].y - (115 + 76)) < 0.001);
  });
});

describe("Decomposition static guardrails for Channels, SystemVersion, Ops, and CollabDrawer", () => {
  const managedFiles = [
    "components/SettingsChannelsTab.tsx",
    "components/settings/channels/channels-utils.ts",
    "components/settings/channels/ChannelListCard.tsx",
    "components/settings/channels/ChannelCatalogDialog.tsx",
    "components/settings/channels/ChannelEditorDialog.tsx",
    "components/SystemVersionTab.tsx",
    "components/settings/system-version/system-version-utils.ts",
    "components/settings/system-version/SystemAvailabilitySection.tsx",
    "components/settings/system-version/SystemUpgradeConsoleSection.tsx",
    "components/settings/system-version/SystemClusterParitySection.tsx",
    "components/settings/system-version/SystemReleaseNotesSheet.tsx",
    "components/settings/system-version/SystemOfflineBundleSection.tsx",
    "components/SettingsOpsTab.tsx",
    "components/settings/ops/ops-utils.ts",
    "components/settings/ops/OpsHealthSection.tsx",
    "components/settings/ops/OpsBackupsSection.tsx",
    "components/settings/ops/OpsJobsSection.tsx",
    "components/settings/ops/OpsDiagnosticsSection.tsx",
    "components/CollabDrawer.tsx",
    "components/collab/collab-utils.ts",
    "components/collab/BacklinkMiniGraph.tsx",
    "components/collab/CollabBacklinksTab.tsx",
    "components/collab/CollabCommentsTab.tsx",
    "components/collab/CollabMentionsTab.tsx",
  ];

  it("enforces LOC <= 1,050, zero #hex literals, zero catch-all transitions, zero @radix-ui, and zero raw err.message in TSX", () => {
    const forbiddenTransition = ["transition", "all"].join("-");
    for (const rel of managedFiles) {
      const fullPath = path.join(SRC_DIR, rel);
      const src = fs.readFileSync(fullPath, "utf8");
      const lines = src.split("\n").length;

      assert.ok(lines <= 1050, `${rel} exceeds 1,050 LOC cap (got ${lines})`);
      assert.equal(
        /#[0-9a-f]{3,8}\b/i.test(src),
        false,
        `${rel} must not contain #hex color literals or #hex-like tokens`,
      );
      assert.equal(
        src.includes(forbiddenTransition),
        false,
        `${rel} must not use ${forbiddenTransition}`,
      );
      assert.equal(src.includes("@radix-ui/"), false, `${rel} must not import @radix-ui/*`);
      if (rel.endsWith(".tsx")) {
        assert.equal(
          /err instanceof Error\s*\?\s*err\.message/.test(src),
          false,
          `${rel} must use formatHumanError() instead of raw err instanceof Error ? err.message`,
        );
      }
    }
  });
});
