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
  test("UserAccountPopover displays identity/instance meta, copies email, switches appearance & locale live while staying open, and launches command palette & quick capture", async () => {
    const app = await open("./ShellTestHarness.tsx", DESKTOP_VIEWPORT);

    // Open account popover from Sidebar trigger
    await app.press("id:nav-user-menu");
    await app.waitFor("id:copy-user-email");

    // Shows identity + instance meta
    expect(app.texts()).toContain("我的本机");
    expect(app.texts()).toContain("local@fdbase.local");
    expect(app.texts().some((line) => line.includes("我的本机 · "))).toBe(true);

    // Copies email to clipboard & surfaces subtle confirmation toast
    await app.press("id:copy-user-email");
    await app.waitFor("text:已复制邮箱");
    expect(app.clipboardItem()?.text).toBe("local@fdbase.local");

    // 3-way appearance switch stays open for live preview
    await app.press("id:user-theme-dark");
    await app.waitFor("text:appearance:dark");
    expect(app.texts()).toContain("外观");

    await app.press("id:user-theme-light");
    await app.waitFor("text:appearance:light");
    expect(app.texts()).toContain("外观");

    await app.press("id:user-theme-system");
    await app.waitFor("text:appearance:system");
    expect(app.texts()).toContain("外观");

    // Language switch stays open and updates copy reactively
    await app.press("id:user-locale-en");
    await app.waitFor("text:Appearance");
    expect(app.texts()).toContain("Language");
    expect(app.texts()).toContain("Command palette");

    await app.press("id:user-locale-zh");
    await app.waitFor("text:外观");
    expect(app.texts()).toContain("命令面板");

    // Opens command palette and closes popover
    await app.press("id:open-command-palette");
    await app.waitFor("text:导航");

    // Reopen popover (after dismissing command palette via nav-user-menu or reopen directly in fresh flow)
    // Open quick capture via popover
    const app2 = await open("./ShellTestHarness.tsx", DESKTOP_VIEWPORT);
    await app2.press("id:nav-user-menu");
    await app2.waitFor("id:open-quick-capture");
    await app2.press("id:open-quick-capture");
    await app2.waitFor("text:随手记");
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
    expect(app.texts().some((line) => line.includes("Remote Team · 已连接"))).toBe(true);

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

    // Sidebar expanded trigger shows updated name & status note
    expect(app.texts()).toContain("陈大黄");
    expect(app.texts()).toContain("专注架构中");

    // Reopen popover -> shows updated identity & status note -> reopen editor and reset
    await app.press("id:nav-user-menu");
    await app.waitFor("id:open-profile-editor");
    expect(app.texts()).toContain("陈大黄");
    expect(app.texts()).toContain("专注架构中");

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
