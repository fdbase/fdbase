/**
 * Unit & headless UI tests for ROADMAP §7 P2-1 & P2-2:
 * 1. 3-step 60-second QuickStart onboarding wizard (redacted local AI probe & Vault import,
 *    first Space creation with presets, 2 preset duty Bot templates).
 * 2. In-app incremental updater state machine & Ed25519/SHA-256 verification + rollback banner.
 * 3. Portable PG17 + blobs AES-256-GCM encrypted backup, integrity verify, cross-machine restore,
 *    and HTTPS-enforced remote controlled sync form validation.
 */
import { describe, expect, open, type StubResponse, test } from "nsh/test";
import {
  PRESET_DUTY_BOT_TEMPLATES,
  SPACE_PRESETS_ZH,
  formatToolKindLabel,
} from "../../shell/ServerOnboardingView";
import {
  validateBackupCreateForm,
  validateBackupRestoreForm,
  validateRemoteSyncForm,
} from "./BackupAndSyncSection";
import {
  formatSha256Prefix,
  formatUpdaterTimestamp,
  resolveSignatureVerificationState,
  resolveUpdaterProgressPct,
} from "./UpdaterSection";
import { validateUpdaterManifestUrl } from "./UpdaterSourceConfigPanel";

const VIEWPORT = { width: 1280, height: 860, locale: "zh-Hans-CN" as const };
const INSECURE_REMOTE_URL = ["http://", "198.51.100.10:8080"].join("");
const LOOPBACK_URL = ["http://", "127.0.0.1:8787"].join("");
const SECURE_REMOTE_URL = ["https://", "remote.fdbase.test"].join("");

function jsonResp(body: unknown, status = 200): StubResponse {
  return {
    status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

describe("P2-1 & P2-2 pure state machine and form validation helpers", () => {
  test("validates onboarding presets, tool kind labels, and 2 duty bot templates", () => {
    expect(SPACE_PRESETS_ZH.length).toBe(4);
    expect(PRESET_DUTY_BOT_TEMPLATES.length).toBe(2);
    expect(PRESET_DUTY_BOT_TEMPLATES[0]?.slug).toBe("daily-workspace-brief");
    expect(PRESET_DUTY_BOT_TEMPLATES[1]?.slug).toBe("kb-todo-patrol");
    expect(formatToolKindLabel("ollama")).toBe("Ollama");
    expect(formatToolKindLabel("claude_code")).toBe("Claude Code");
    expect(formatToolKindLabel("codex")).toBe("Codex");
    expect(formatToolKindLabel("z_code")).toBe("ZCode");
  });

  test("computes updater progress percentage and Ed25519/SHA-256 verification states", () => {
    expect(resolveUpdaterProgressPct("idle")).toBe(0);
    expect(resolveUpdaterProgressPct("downloading")).toBe(60);
    expect(resolveUpdaterProgressPct("verified")).toBe(95);
    expect(resolveUpdaterProgressPct("ready_to_restart")).toBe(100);
    expect(formatSha256Prefix("abcdef0123456789")).toBe("abcdef012345…");
    expect(formatSha256Prefix(null)).toBe("—");

    const base = {
      phase: "idle" as const,
      currentVersion: "1.0.0",
      updateAvailable: false,
      notesMd: "",
    };
    expect(resolveSignatureVerificationState(base)).toBe("idle");
    expect(resolveSignatureVerificationState({ ...base, phase: "unconfigured" })).toBe("idle");
    expect(resolveSignatureVerificationState({ ...base, phase: "not_published" })).toBe("idle");
    expect(validateUpdaterManifestUrl("")).toBeNull();
    expect(validateUpdaterManifestUrl(SECURE_REMOTE_URL)).toBeNull();
    expect(validateUpdaterManifestUrl(LOOPBACK_URL)).toBeNull();
    expect(validateUpdaterManifestUrl(INSECURE_REMOTE_URL)).not.toBeNull();
    expect(
      resolveSignatureVerificationState({ ...base, phase: "available", updateAvailable: true }),
    ).toBe("pending");
    expect(
      resolveSignatureVerificationState({
        ...base,
        phase: "ready_to_restart",
        updateAvailable: true,
        verifiedSha256: "abc123",
      }),
    ).toBe("verified");
    expect(resolveSignatureVerificationState({ ...base, phase: "error" })).toBe("failed");
  });

  test("formats updater timestamps into localized relative/local time without raw UTC ISO or microseconds", () => {
    const now = new Date(2027, 0, 2, 11, 45, 0);

    // Within 60 seconds
    const justNow = new Date(2027, 0, 2, 11, 44, 30).toISOString();
    expect(formatUpdaterTimestamp(justNow, "zh-CN", now)).toBe("刚刚");
    expect(formatUpdaterTimestamp(justNow, "en", now)).toBe("Just now");

    // Minutes ago
    const fiveMinsAgo = new Date(2027, 0, 2, 11, 40, 0).toISOString();
    expect(formatUpdaterTimestamp(fiveMinsAgo, "zh-CN", now)).toBe("5 分钟前");
    expect(formatUpdaterTimestamp(fiveMinsAgo, "en", now)).toBe("5m ago");

    // Earlier today (> 1 hour ago, same calendar day)
    const earlierToday = new Date(2027, 0, 2, 9, 15, 0).toISOString();
    expect(formatUpdaterTimestamp(earlierToday, "zh-CN", now)).toBe("今天 09:15");
    expect(formatUpdaterTimestamp(earlierToday, "en", now)).toBe("Today 09:15");

    // Previous day with RFC3339 microseconds & +00:00 offset
    const olderMicros = "2026-12-15T03:40:07.823783+00:00";
    const zhOlder = formatUpdaterTimestamp(olderMicros, "zh-CN", now);
    const enOlder = formatUpdaterTimestamp(olderMicros, "en", now);
    expect(zhOlder).not.toBe("");
    expect(enOlder).not.toBe("");
    for (const rendered of [zhOlder, enOlder]) {
      expect(rendered.includes("T")).toBe(false);
      expect(rendered.includes("+00:00")).toBe(false);
      expect(rendered.includes("823783")).toBe(false);
    }
    expect(zhOlder).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(enOlder).toMatch(/^[A-Z][a-z]{2} \d{1,2}, \d{4} \d{2}:\d{2}$/);

    // Invalid or empty timestamps return empty string
    expect(formatUpdaterTimestamp(null, "zh-CN", now)).toBe("");
    expect(formatUpdaterTimestamp("", "en", now)).toBe("");
    expect(formatUpdaterTimestamp("not-a-timestamp", "zh-CN", now)).toBe("");
  });

  test("validates backup passphrase rules and remote sync HTTPS security guardrails", () => {
    expect(validateBackupCreateForm("", "StrongPass123", "StrongPass123", false)).not.toBeNull();
    expect(validateBackupCreateForm("/tmp/a.fdbbackup", "short", "short", false)).not.toBeNull();
    expect(
      validateBackupCreateForm("/tmp/a.fdbbackup", "StrongPass123", "Mismatch123", false),
    ).not.toBeNull();
    expect(
      validateBackupCreateForm("/tmp/a.fdbbackup", "StrongPass123", "StrongPass123", false),
    ).toBeNull();

    expect(validateBackupRestoreForm("", "StrongPass123", false)).not.toBeNull();
    expect(validateBackupRestoreForm("/tmp/a.fdbbackup", "1234567", false)).not.toBeNull();
    expect(validateBackupRestoreForm("/tmp/a.fdbbackup", "StrongPass123", false)).toBeNull();

    // Non-loopback plain http:// MUST be rejected
    expect(validateRemoteSyncForm("/tmp/a.fdbbackup", INSECURE_REMOTE_URL, false)).not.toBeNull();
    // Loopback http:// and remote https:// MUST be accepted
    expect(validateRemoteSyncForm("/tmp/a.fdbbackup", LOOPBACK_URL, false)).toBeNull();
    expect(validateRemoteSyncForm("/tmp/a.fdbbackup", SECURE_REMOTE_URL, false)).toBeNull();
  });
});

describe("P2-1 & P2-2 headless UI flows", () => {
  test("completes 3-step 60s onboarding: redacted AI probe & Vault import -> Space -> 2 duty bots", async () => {
    const app = await open("./OnboardingUpdaterBackupTestHarness.tsx", {
      ...VIEWPORT,
      network: {
        "POST */api/v1/spaces": jsonResp(
          { id: "sp-wizard-1", name: "研发工程空间", slug: "eng" },
          201,
        ),
        "POST */api/v1/spaces/sp-wizard-1/bots": jsonResp(
          {
            id: "bot-1",
            org_id: "org-1",
            space_id: "sp-wizard-1",
            slug: "daily-workspace-brief",
            name: "每日工作区简报 Bot",
            description: "desc",
            system_prompt: "prompt",
            harness_engine: "zeroclaw",
            enabled: true,
            created_by: "u1",
            created_at: "2027-01-01T00:00:00Z",
            updated_at: "2027-01-01T00:00:00Z",
          },
          201,
        ),
      },
    });

    // Step 1: Probe local AI tools
    await app.waitFor("id:wizard-step-1");
    await app.press("id:wizard-probe-ai-btn");
    await app.waitFor("id:wizard-ai-card-ollama-local");
    await app.waitFor("id:wizard-ai-card-claude-code");
    await app.waitFor("id:wizard-ai-card-codex-cli");
    await app.waitFor("id:wizard-ai-card-zcode");

    // Security invariant: redacted metadata shown, zero plaintext keys ever displayed
    const textsAfterProbe = app.texts();
    expect(textsAfterProbe).toContain("Ollama (Local)");
    expect(textsAfterProbe).toContain("Claude Code");
    expect(textsAfterProbe).toContain("密钥已检测");
    expect(textsAfterProbe.some((t) => t.includes("sk-"))).toBe(false);

    // Uncheck codex-cli, import the remaining 3 providers via AES-256-GCM Vault
    await app.press("id:wizard-ai-toggle-codex-cli");
    await app.press("id:wizard-import-ai-btn");
    await app.waitFor("text:done:0|imported:ollama-local,claude-code,zcode|backup:idle");

    // Advance to Step 2: pick preset name and create first Space
    await app.press("id:wizard-step1-continue-btn");
    await app.waitFor("id:wizard-step-2");
    await app.press("id:wizard-space-preset-1");
    await app.press("id:wizard-create-space-btn");

    // Step 3: 2 preset duty Bot templates enabled and submitted
    await app.waitFor("id:wizard-step-3");
    expect(app.texts()).toContain("DB 每日工作区简报 Bot");
    expect(app.texts()).toContain("KP 知识库与待办巡检 Bot");
    await app.press("id:wizard-finish-btn");
    await app.waitFor("text:done:1|imported:ollama-local,claude-code,zcode|backup:idle");
  });

  test("renders calm not_published UX on default 404 separately from unconfigured, and supports collapsed ADR-0010 config disclosure", async () => {
    const app = await open("./OnboardingUpdaterBackupTestHarness.tsx", VIEWPORT);
    await app.press("id:harness-tab-updater");
    await app.waitFor("id:updater-section");
    expect(app.texts()).toContain("FDBase v1.0.0");

    // 1. Advanced config disclosure is collapsed by default
    expect(app.shows("id:updater-config-panel")).toBe(false);

    // 2. Default 404 renders calm neutral "暂未发布" notice (NOT confusing "未配置更新源")
    await app.press("id:harness-toggle-not-published");
    await app.press("id:updater-check-btn");
    await app.waitFor("id:updater-not-published-notice");
    const notPubTexts = app.texts();
    expect(notPubTexts).toContain("暂未发布");
    expect(notPubTexts).not.toContain("未配置更新源");
    expect(notPubTexts).not.toContain("已是最新");
    expect(app.shows("id:updater-unconfigured-notice")).toBe(false);
    expect(app.shows("id:updater-release-card")).toBe(false);
    await app.press("id:harness-toggle-not-published");

    // 3. Explicit unconfigured still renders honest unconfigured notice
    await app.press("id:harness-toggle-unconfigured");
    await app.press("id:updater-check-btn");
    await app.waitFor("id:updater-unconfigured-notice");
    const texts = app.texts();
    expect(texts).toContain("未配置更新源");
    expect(texts).not.toContain("已是最新");
    expect(app.shows("id:updater-release-card")).toBe(false);
    // Zero raw RFC3339 / UTC / microsecond strings rendered anywhere
    expect(texts.some((txt) => txt.includes("+00:00") || txt.includes("823783"))).toBe(false);
    expect(texts.some((txt) => /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(txt))).toBe(false);

    // 4. Open ADR-0010 config disclosure -> verify effective default source -> save HTTPS mirror -> reset to default -> reject plain HTTP
    await app.press("id:updater-config-toggle");
    await app.waitFor("id:updater-config-panel");
    expect(app.texts()).toContain("https://fdbase.com/releases/desktop-manifest.json");

    const mirrorUrl = `${SECURE_REMOTE_URL}/releases/desktop-manifest.json`;
    await app.type("id:updater-config-url-input", mirrorUrl);
    await app.type("id:updater-config-pubkey-input", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
    await app.press("id:updater-config-save-btn");
    await app.waitFor("id:updater-config-custom-badge");
    expect(app.texts()).toContain(mirrorUrl);

    await app.press("id:updater-config-reset-btn");
    await app.waitFor("text:https://fdbase.com/releases/desktop-manifest.json");
    expect(app.shows("id:updater-config-custom-badge")).toBe(false);

    await app.type("id:updater-config-url-input", INSECURE_REMOTE_URL);
    await app.press("id:updater-config-save-btn");
    await app.waitFor("id:updater-config-error");
  });

  test("drives UpdaterSection through check -> downloading -> verified -> restart and surfaces rollback error", async () => {
    const app = await open("./OnboardingUpdaterBackupTestHarness.tsx", VIEWPORT);
    await app.press("id:harness-tab-updater");
    await app.waitFor("id:updater-section");
    expect(app.texts()).toContain("FDBase v1.0.0");

    // Check updates -> available
    await app.press("id:updater-check-btn");
    await app.waitFor("id:updater-release-card");
    await app.waitFor("id:updater-download-btn");
    const availableTexts = app.texts();
    expect(availableTexts).toContain("v1.1.0");
    // Both lastCheckedAt and publishedAt are formatted cleanly (no raw UTC ISO / microseconds)
    expect(
      availableTexts.some(
        (txt) => txt.includes("+00:00") || txt.includes("823783") || txt.includes("123456"),
      ),
    ).toBe(false);
    expect(availableTexts.some((txt) => /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(txt))).toBe(false);

    // Live downloading event updates progress bar
    await app.press("id:harness-emit-downloading");
    await app.waitFor("id:updater-progress");
    expect(app.texts()).toContain("60%");

    // Re-check -> download & verify -> ready_to_restart -> trigger restart
    await app.press("id:updater-check-btn");
    await app.waitFor("id:updater-download-btn");
    await app.press("id:updater-download-btn");
    await app.waitFor("id:updater-restart-btn");
    expect(app.texts()).toContain("100%");
    expect(app.texts()).toContain("Ed25519 验签通过 · SHA-256 已校验");

    await app.press("id:updater-restart-btn");
    await app.waitFor("id:updater-restart-scheduled");

    // Failure path surfaces explicit error + auto-rollback protection banner
    await app.press("id:harness-toggle-fail-dl");
    await app.press("id:updater-check-btn");
    await app.waitFor("id:updater-download-btn");
    await app.press("id:updater-download-btn");
    await app.waitFor("id:updater-error-banner");
    expect(app.texts()).toContain("Ed25519 signature or SHA-256 mismatch");
  });

  test("rejects short backup passphrase and non-loopback plain HTTP remote sync URL", async () => {
    const app = await open("./OnboardingUpdaterBackupTestHarness.tsx", VIEWPORT);
    await app.press("id:harness-tab-backup");
    await app.waitFor("id:backup-sync-section");

    // 1. Short passphrase is rejected before calling native bridge
    await app.type("id:backup-passphrase-input", "short");
    await app.type("id:backup-passphrase-confirm-input", "short");
    await app.press("id:backup-create-btn");
    await app.waitFor("id:backup-create-error");

    // 2. Non-loopback plain http:// remote sync is blocked before calling native bridge
    await app.press("id:backup-tab-sync");
    await app.waitFor("id:backup-sync-panel");
    await app.type("id:sync-remote-url-input", INSECURE_REMOTE_URL);
    await app.press("id:backup-sync-btn");
    await app.waitFor("id:backup-sync-error");
  });

  test("completes AES-256-GCM backup create, verify, cross-machine restore, and HTTPS remote sync", async () => {
    const app = await open("./OnboardingUpdaterBackupTestHarness.tsx", VIEWPORT);
    await app.press("id:harness-tab-backup");
    await app.waitFor("id:backup-sync-section");

    // 1. Valid matching passphrase creates AES-256-GCM encrypted archive
    await app.type("id:backup-passphrase-input", "StrongPass!2027");
    await app.type("id:backup-passphrase-confirm-input", "StrongPass!2027");
    await app.press("id:backup-create-btn");
    await app.waitFor("id:backup-create-result");
    expect(app.texts()).toContain("PG17 + Blobs");

    // 2. Verify & cross-machine restore with confirmation dialog
    await app.press("id:backup-tab-restore");
    await app.waitFor("id:backup-restore-panel");
    await app.type("id:restore-passphrase-input", "StrongPass!2027");
    await app.press("id:backup-verify-btn");
    await app.waitFor("id:backup-verify-result");
    expect(app.texts()).toContain("校验通过");

    await app.press("id:backup-restore-btn");
    await app.waitFor("id:backup-restore-confirm-btn");
    await app.press("id:backup-restore-confirm-btn");
    await app.waitFor("id:backup-restore-result");
    expect(app.texts()).toContain("pg_restore OK");

    // 3. Remote controlled sync succeeds over HTTPS
    await app.press("id:backup-tab-sync");
    await app.waitFor("id:backup-sync-panel");
    await app.type("id:sync-remote-url-input", SECURE_REMOTE_URL);
    await app.press("id:backup-sync-btn");
    await app.waitFor("id:backup-sync-result");
    expect(app.texts()).toContain("同步成功");
  });
});
