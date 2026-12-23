import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { registerBuiltinShellPlugins } from "../shell/builtin-plugins.ts";
import {
  IFRAME_RPC_CHANNEL,
  IFRAME_SANDBOX_ATTR,
  dispatchIframeRpcMessage,
  validateIframeEntryUrl,
} from "../shell/iframe-security.ts";
import { ShellPluginRegistry } from "../shell/plugin-registry.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, "..");

describe("Issue #16: Web Shell iframe sandbox, entryUrl allowlist & origin-pinned postMessage RPC", () => {
  it("strips allow-same-origin from ShellViewHost iframe sandbox attribute", () => {
    assert.equal(IFRAME_SANDBOX_ATTR, "allow-scripts allow-forms");
    assert.equal(IFRAME_SANDBOX_ATTR.includes("allow-same-origin"), false);

    const hostSrc = fs.readFileSync(path.join(SRC_DIR, "shell/ShellViewHost.tsx"), "utf8");
    assert.equal(
      hostSrc.includes("allow-same-origin"),
      false,
      "ShellViewHost.tsx must NEVER include allow-same-origin on L2/L3 sandboxed iframes",
    );
    assert.ok(
      hostSrc.includes("validateIframeEntryUrl") && hostSrc.includes("IFRAME_SANDBOX_ATTR"),
      "ShellViewHost.tsx must validate entryUrl and use hardened sandbox constant",
    );
  });

  it("validates iframe entryUrl allowlist (/apps/..., /api/v1/ext/..., allowlisted HTTPS) and rejects unsafe schemes", () => {
    assert.equal(validateIframeEntryUrl("/apps/quote-calc/"), "/apps/quote-calc/");
    assert.equal(
      validateIframeEntryUrl("/api/v1/ext/crm/ui/index.html"),
      "/api/v1/ext/crm/ui/index.html",
    );
    assert.equal(
      validateIframeEntryUrl("https://trusted.corp.example/app/", ["https://trusted.corp.example"]),
      "https://trusted.corp.example/app/",
    );

    for (const bad of [
      "",
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "blob:https://box.example.com/123",
      "vbscript:msgbox(1)",
      "//evil.example.com/pwn",
      "/apps/../etc/passwd",
      "/apps/%2e%2e/secret",
      "http://evil.example.com/app/",
      "https://evil.example.com/app/",
      "/ext/unallowlisted/index.html",
    ]) {
      assert.equal(
        validateIframeEntryUrl(bad, ["https://trusted.corp.example"]),
        null,
        `Should reject unsafe entryUrl: ${bad}`,
      );
    }
  });

  it("rejects cross-origin and untrusted-source postMessage RPC calls", () => {
    const iframeWindow = { postMessage() {} } as unknown as Window;
    const otherWindow = { postMessage() {} } as unknown as Window;
    const navigated: string[] = [];

    const validMsg = {
      channel: IFRAME_RPC_CHANNEL,
      version: 1,
      id: "req-1",
      method: "navigate_uri",
      params: { uri: "fdb://sales/vfs/file/spec.md" },
    };

    // Cross-origin attacker rejected even if payload matches protocol
    const crossOrigin = dispatchIframeRpcMessage(
      {
        origin: "https://evil.attacker.example",
        source: iframeWindow,
        data: validMsg,
      },
      {
        iframeWindow,
        expectedOrigin: "https://app.fdbase.example",
        onNavigateUri: (uri) => navigated.push(uri),
      },
    );
    assert.equal(crossOrigin.accepted, false);
    assert.equal(navigated.length, 0);

    // Wrong source window rejected even with opaque sandbox origin "null"
    const wrongSource = dispatchIframeRpcMessage(
      {
        origin: "null",
        source: otherWindow,
        data: validMsg,
      },
      {
        iframeWindow,
        expectedOrigin: "https://app.fdbase.example",
        onNavigateUri: (uri) => navigated.push(uri),
      },
    );
    assert.equal(wrongSource.accepted, false);
    assert.equal(navigated.length, 0);

    // Disallowed URI scheme in navigate_uri rejected
    const badUri = dispatchIframeRpcMessage(
      {
        origin: "null",
        source: iframeWindow,
        data: { ...validMsg, params: { uri: "javascript:alert(1)" } },
      },
      {
        iframeWindow,
        expectedOrigin: "https://app.fdbase.example",
        onNavigateUri: (uri) => navigated.push(uri),
      },
    );
    assert.equal(badUri.accepted, false);
    assert.equal(navigated.length, 0);

    // Valid source-pinned opaque sandboxed iframe message with fdb:// URI accepted
    const ok = dispatchIframeRpcMessage(
      {
        origin: "null",
        source: iframeWindow,
        data: validMsg,
      },
      {
        iframeWindow,
        expectedOrigin: "https://app.fdbase.example",
        onNavigateUri: (uri) => navigated.push(uri),
      },
    );
    assert.equal(ok.accepted, true);
    assert.deepEqual(navigated, ["fdb://sales/vfs/file/spec.md"]);
  });
});

describe("Issue #16: 0-extension bare kernel L1 nav & --fdbase-* brand palette wiring", () => {
  it("defaults 0-extension bare kernel to L1 views (approvals/dashboard/settings) with 0 L3 hub/conversations navs", () => {
    const registry = new ShellPluginRegistry();
    const dispose = registerBuiltinShellPlugins(registry, { connectNavigation: false });
    try {
      registry.applyUIManifest({
        profile: "minimal",
        capabilities: { fts: true, native_tools: true, refinery: false, rag_pgvector: false },
        extensions: [],
        slots: [],
      });

      const workspaceNavs = registry.getVisibleSlots("nav.workspace").map((s) => s.navKey);
      const opsNavs = registry.getVisibleSlots("nav.operations").map((s) => s.navKey);
      const snap = registry.getCapabilitiesSnapshot();

      assert.deepEqual(
        workspaceNavs,
        [],
        "0-extension bare kernel must hide L3 workspace navs including hub",
      );
      assert.deepEqual(opsNavs, ["approvals", "dashboard", "settings"]);
      assert.equal(snap.isNavEnabled("hub"), false);
      assert.equal(snap.isNavEnabled("approvals"), true);
      assert.equal(snap.isNavEnabled("dashboard"), true);
      assert.equal(snap.isNavEnabled("settings"), true);
      assert.equal(snap.isExtensionEnabled("ext-channels", ["mod-channels", "channels"]), false);
      assert.ok(
        snap.defaultNav === "approvals" ||
          snap.defaultNav === "dashboard" ||
          snap.defaultNav === "settings",
        `0-extension bare kernel defaultNav must be an L1 view, got ${snap.defaultNav}`,
      );
      assert.equal(registry.getRouteEntry("hub"), undefined);
      assert.ok(registry.getRouteEntry("approvals"));
      assert.ok(registry.getRouteEntry("dashboard"));
      assert.ok(registry.getRouteEntry("settings"));
    } finally {
      dispose();
    }
  });

  it("gates L3 channels in SettingsView and mobile capture/hub in ShellWorkspace", () => {
    const settingsSrc = fs.readFileSync(path.join(SRC_DIR, "components/SettingsView.tsx"), "utf8");
    assert.ok(
      settingsSrc.includes("useShellCapabilities") && settingsSrc.includes("channels"),
      "SettingsView must gate channels tab via useShellCapabilities()",
    );

    const workspaceSrc = fs.readFileSync(path.join(SRC_DIR, "shell/ShellWorkspace.tsx"), "utf8");
    assert.ok(
      workspaceSrc.includes('shellCapabilities.isNavEnabled("hub")'),
      "ShellWorkspace mobile dock must gate hub on isNavEnabled('hub')",
    );
    assert.ok(
      workspaceSrc.includes("shellCapabilities.defaultNav"),
      "ShellWorkspace must resolve fallback nav via shellCapabilities.defaultNav",
    );

    const appSrc = fs.readFileSync(path.join(SRC_DIR, "App.tsx"), "utf8");
    assert.ok(
      appSrc.includes("shellCapabilities.defaultNav"),
      "App.tsx must resolve fallback nav via shellCapabilities.defaultNav",
    );
  });

  it("wires --fdbase-* brand palette CSS vars into tone-theme-override.css for light and dark themes", () => {
    const css = fs.readFileSync(path.join(SRC_DIR, "styles/tone-theme-override.css"), "utf8");
    for (const brandVar of [
      "--fdbase-canvas",
      "--fdbase-surface",
      "--fdbase-border",
      "--fdbase-accent",
      "--fdbase-accent-soft",
      "--fdbase-ink-muted",
    ]) {
      assert.ok(
        css.includes(`var(${brandVar},`),
        `tone-theme-override.css must consume ${brandVar}`,
      );
    }
  });
});
