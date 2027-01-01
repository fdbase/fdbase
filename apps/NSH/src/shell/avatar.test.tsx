import { describe, expect, open, test } from "nsh/test";
import {
  AVATAR_TONE_SWATCHES,
  type AvatarTone,
  resolveAvatarInitials,
  resolveAvatarTone,
} from "../ui/ToneAvatar";

const DESKTOP_VIEWPORT = { width: 1280, height: 800, locale: "zh-Hans-CN" as const };

// Minimal valid 1x1 transparent PNG bytes for Picker.pickImages tests
const TINY_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

describe("ToneAvatar pure helpers", () => {
  test("resolveAvatarInitials handles CJK 1-char, English 2-char, single word, and empty fallback", () => {
    // CJK-leading / CJK-dominant names stay crisp as 1 character
    expect(resolveAvatarInitials("我的本机")).toBe("我");
    expect(resolveAvatarInitials("陈大黄")).toBe("陈");
    expect(resolveAvatarInitials("田中太郎")).toBe("田");
    expect(resolveAvatarInitials("김철수")).toBe("김");

    // Multi-word English names take first letter of first two words
    expect(resolveAvatarInitials("Ada Lovelace")).toBe("AL");
    expect(resolveAvatarInitials("grace.hopper")).toBe("GH");
    expect(resolveAvatarInitials("alan-turing")).toBe("AT");
    expect(resolveAvatarInitials("  linus   torvalds  ")).toBe("LT");

    // Single-word English names take first 2 uppercase chars
    expect(resolveAvatarInitials("FDBase")).toBe("FD");
    expect(resolveAvatarInitials("alice")).toBe("AL");
    expect(resolveAvatarInitials("z")).toBe("Z");

    // Empty / whitespace falls back cleanly to "FD"
    expect(resolveAvatarInitials("")).toBe("FD");
    expect(resolveAvatarInitials("   ")).toBe("FD");
  });

  test("resolveAvatarTone is deterministic via FNV-1a and honors explicit valid tones", () => {
    const validTones = new Set(AVATAR_TONE_SWATCHES.map((s) => s.tone));
    expect(AVATAR_TONE_SWATCHES.length).toBe(6);

    const t1 = resolveAvatarTone("user-alpha@fdbase.dev");
    const t2 = resolveAvatarTone("user-alpha@fdbase.dev", "auto");
    const t3 = resolveAvatarTone("user-alpha@fdbase.dev", null);
    expect(validTones.has(t1)).toBe(true);
    expect(t2).toBe(t1);
    expect(t3).toBe(t1);

    // Explicit valid tones override hash directly
    for (const swatch of AVATAR_TONE_SWATCHES) {
      expect(resolveAvatarTone("any-seed", swatch.tone)).toBe(swatch.tone);
    }

    // Invalid tone falls back to deterministic seed hash
    expect(resolveAvatarTone("user-alpha@fdbase.dev", "neon" as unknown as AvatarTone)).toBe(t1);

    // Empty seed still deterministically yields a valid tone
    expect(validTones.has(resolveAvatarTone(""))).toBe(true);
    expect(resolveAvatarTone("")).toBe(resolveAvatarTone("   "));
  });
});

describe("UserAccountPopover & ProfileEditorDialog headless UI", () => {
  test("UserAccountPopover opens upward from a single bottom-left entry with clickable-only actions (profile, quick capture, settings, remote server) and omits version/diagnostics/inline bloat", async () => {
    const app = await open("./ShellTestHarness.tsx", DESKTOP_VIEWPORT);

    // Settings is folded inside the bottom-left account menu (not duplicated as a separate rail button)
    expect(app.shows("id:nav-settings")).toBe(false);

    // Open account popover from Sidebar trigger
    await app.press("id:nav-user-menu");
    await app.waitFor("id:nav-settings");

    // Shows clean clickable items only — no version string, diagnostics, email copy, or inline theme/lang widgets
    expect(app.texts()).toContain("我的本机");
    expect(app.texts()).toContain("快速捕获");
    expect(app.texts()).toContain("设置");
    expect(app.texts()).toContain("连接远程服务器…");
    expect(app.texts()).not.toContain("FDBase v1.0.0");
    expect(app.texts()).not.toContain("诊断");
    expect(app.texts()).not.toContain("local@fdbase.local");
    expect(app.shows("id:user-theme-segmented")).toBe(false);
    expect(app.shows("id:user-locale-segmented")).toBe(false);

    // Clicking Settings inside the popover navigates to dedicated Settings shell and closes the popover
    await app.press("id:nav-settings");
    await app.waitFor("text:route:settings");
    await app.waitFor("id:nav-settings", { state: "gone" });

    // Exit dedicated Settings shell to return to workspace Sidebar, then open quick capture via popover
    await app.press("id:test-exit-settings");
    await app.waitFor("id:nav-user-menu");
    await app.press("id:nav-user-menu");
    await app.waitFor("id:open-quick-capture");
    await app.press("id:open-quick-capture");
    await app.waitFor("text:随手记");
  });

  test("UserAccountPopover supports remote instance sign-out and rail-mode trigger", async () => {
    const app = await open("./ShellTestHarness.tsx", {
      ...DESKTOP_VIEWPORT,
      network: {
        "GET */api/v1/shell/bootstrap": {
          status: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            user: { id: "local-owner", email: "local@fdbase.local", name: "" },
            spaces: [{ id: "default", name: "个人空间" }],
            default_space_id: "default",
          }),
        },
        "GET */api/v1/approvals*": {
          status: 200,
          headers: { "content-type": "application/json" },
          body: JSON.stringify([]),
        },
      },
    });

    // Switch Sidebar to rail mode (60px icon-only) and verify avatar trigger still opens popover
    await app.press("id:toggle-sidebar");
    await app.press("id:nav-user-menu");
    await app.waitFor("id:user-connect-remote");
    // Close popover via Escape (Tone UI P1-08 keyboard dismiss)
    await app.keyboard.press("escape");
    await app.waitFor("id:user-connect-remote", { state: "gone" });

    // Switch to a remote server and test sign-out from popover
    await app.press("id:enter-remote-server");
    await app.waitFor("text:server:Remote Team|https://remote.fdbase.test");

    await app.press("id:nav-user-menu");
    await app.waitFor("id:user-sign-out-remote");
    expect(app.shows("id:user-connect-remote")).toBe(false);

    await app.press("id:user-sign-out-remote");
    await app.waitFor("text:已断开远程账号");
    await app.waitFor("text:log:vaultDel:server:srv-remote-1:token");
    await app.waitFor("text:boot:ready");
  });

  test("ProfileEditorDialog edits display name, status note, tone swatch, picks & removes avatar photo, saves live, and resets to default", async () => {
    const app = await open("./ShellTestHarness.tsx", DESKTOP_VIEWPORT);

    app.onPick(() => [
      {
        name: "avatar.png",
        type: "image/png",
        data: TINY_PNG_BYTES,
      },
    ]);

    // Open account popover -> open ProfileEditorDialog
    await app.press("id:nav-user-menu");
    await app.waitFor("id:open-profile-editor");
    await app.press("id:open-profile-editor");
    await app.waitFor("id:profile-editor-dialog");

    // Edit display name, status note, and tone swatch
    await app.type("id:profile-name-input", "陈大黄");
    await app.type("id:profile-status-input", "专注架构中");
    await app.press("id:profile-tone-cobalt");

    // Pick avatar photo via Picker.pickImages, verify remove button shows, test remove, then re-pick
    await app.press("id:profile-choose-photo");
    await app.waitFor("id:profile-remove-photo");
    expect(app.picks().length).toBe(1);
    expect(app.picks()[0]?.kind).toBe("images");

    await app.press("id:profile-remove-photo");
    await app.waitFor("id:profile-remove-photo", { state: "gone" });

    // Pick again before saving so saved profile includes image data URL
    await app.press("id:profile-choose-photo");
    await app.waitFor("id:profile-remove-photo");
    expect(app.picks().length).toBe(2);

    // Save profile and verify Sidebar & Popover update live
    await app.press("id:profile-save-btn");
    await app.waitFor("id:profile-editor-dialog", { state: "gone" });
    await app.waitFor("text:个人资料已更新");
    await app.waitFor("text:user:陈大黄");
    await app.waitFor("text:profile:cobalt|专注架构中|img");

    // Sidebar expanded trigger shows updated single-line name without clutter subtitle
    expect(app.texts()).toContain("陈大黄");

    // Reopen popover -> shows updated identity -> reopen editor and reset
    await app.press("id:nav-user-menu");
    await app.waitFor("id:open-profile-editor");
    expect(app.texts()).toContain("陈大黄");

    await app.press("id:open-profile-editor");
    await app.waitFor("id:profile-reset-btn");
    await app.press("id:profile-reset-btn");

    // Verify reset reverts live to default localized user & monogram
    await app.waitFor("id:profile-editor-dialog", { state: "gone" });
    await app.waitFor("text:已恢复默认资料");
    await app.waitFor("text:user:我的本机");
    await app.waitFor("text:profile:auto||monogram");
  });
});
