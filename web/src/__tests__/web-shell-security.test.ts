import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { registerBuiltinShellPlugins } from "../shell/builtin-plugins.ts";
import {
  IFRAME_RPC_CHANNEL,
  IFRAME_RPC_INIT_TYPE,
  IFRAME_SANDBOX_ATTR,
  createIframeRpcChannelHost,
  dispatchIframeRpcMessage,
  dispatchIframeRpcPortMessage,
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
    assert.ok(
      hostSrc.includes("createIframeRpcChannelHost") &&
        hostSrc.includes("onLoad") &&
        hostSrc.includes("WeakMap"),
      "ShellViewHost.tsx must bind per-DOM-iframe MessageChannel RPC synchronously via WeakMap ref",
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

  it("rejects cross-origin, untrusted-source, and ambient opaque null-origin window postMessage RPC calls", () => {
    const replies: Array<{ payload: unknown; targetOrigin: string }> = [];
    const iframeWindow = {
      postMessage(payload: unknown, targetOrigin: string) {
        replies.push({ payload, targetOrigin });
      },
    } as unknown as Window;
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

    // Wave 0C (#86): ambient window.message with opaque origin "null" MUST BE REJECTED
    // even when source === iframeWindow (defeats post-navigation opaque-origin RPC bypass).
    const ambientNull = dispatchIframeRpcMessage(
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
    assert.deepEqual(ambientNull, { accepted: false, reason: "opaque_origin_rejected" });
    assert.equal(navigated.length, 0);

    // Ambient window.message with plaintext http:// origin MUST BE REJECTED even when matching expectedOrigin
    const plaintextHttp = dispatchIframeRpcMessage(
      {
        origin: "http://localhost:8080",
        source: iframeWindow,
        data: validMsg,
      },
      {
        iframeWindow,
        expectedOrigin: "http://localhost:8080",
        onNavigateUri: (uri) => navigated.push(uri),
      },
    );
    assert.deepEqual(plaintextHttp, { accepted: false, reason: "origin_mismatch" });
    assert.equal(navigated.length, 0);

    // Disallowed URI scheme rejected even on exact matching HTTPS allowlisted origin
    const badUri = dispatchIframeRpcMessage(
      {
        origin: "https://trusted.corp.example",
        source: iframeWindow,
        data: { ...validMsg, params: { uri: "javascript:alert(1)" } },
      },
      {
        iframeWindow,
        expectedOrigin: "https://trusted.corp.example",
        onNavigateUri: (uri) => navigated.push(uri),
      },
    );
    assert.equal(badUri.accepted, false);
    assert.equal(navigated.length, 0);

    // Backward-compatible explicit HTTPS allowlisted origin with strict origin + source pin works
    // and replies strictly to exact expectedOrigin (never "*").
    replies.length = 0;
    const okHttps = dispatchIframeRpcMessage(
      {
        origin: "https://trusted.corp.example",
        source: iframeWindow,
        data: validMsg,
      },
      {
        iframeWindow,
        expectedOrigin: "https://trusted.corp.example",
        onNavigateUri: (uri) => navigated.push(uri),
      },
    );
    assert.equal(okHttps.accepted, true);
    assert.deepEqual(navigated, ["fdb://sales/vfs/file/spec.md"]);
    assert.equal(replies.length, 1);
    assert.equal(replies[0]?.targetOrigin, "https://trusted.corp.example");
  });

  it("Wave 0C (#86): binds per-mount MessageChannel on first load, handles RPC on port1, and tears down on navigation/reload or unmount", async () => {
    const initCalls: Array<{
      payload: unknown;
      targetOrigin: string;
      transfer?: Transferable[];
    }> = [];
    const iframeWindow = {
      postMessage(payload: unknown, targetOrigin: string, transfer?: Transferable[]) {
        initCalls.push({ payload, targetOrigin, transfer });
      },
    } as unknown as Window;

    let currentLocale = "zh-CN";
    let currentSpace = "sales";
    const navigated: string[] = [];

    const host = createIframeRpcChannelHost({
      getContext: () => ({
        locale: currentLocale,
        spaceSlug: currentSpace,
        onNavigateUri: (uri) => navigated.push(uri),
      }),
    });

    assert.equal(host.getState(), "pending");

    // 1. First iframe load transfers port2 exactly once via fdbase:rpc-init
    const bound = host.handleIframeLoad(iframeWindow);
    assert.equal(bound, true);
    assert.equal(host.getState(), "bound");
    assert.equal(initCalls.length, 1);
    assert.deepEqual(initCalls[0]?.payload, {
      type: IFRAME_RPC_INIT_TYPE,
      channel: IFRAME_RPC_CHANNEL,
      version: 1,
    });
    assert.equal(initCalls[0]?.targetOrigin, "*");
    assert.equal(initCalls[0]?.transfer?.length, 1);

    const guestPort = initCalls[0]?.transfer?.[0] as MessagePort;
    assert.ok(guestPort, "expected transferred MessagePort port2");

    const callRpc = (msg: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("RPC reply timed out")), 500);
        guestPort.onmessage = (evt: MessageEvent) => {
          clearTimeout(timer);
          resolve(evt.data as Record<string, unknown>);
        };
        guestPort.postMessage(msg);
      });

    try {
      // 2. Valid RPC calls over bound MessagePort succeed and see live context updates
      const pingReply = await callRpc({
        channel: IFRAME_RPC_CHANNEL,
        version: 1,
        id: "p-1",
        method: "ping",
      });
      assert.deepEqual(pingReply, {
        channel: IFRAME_RPC_CHANNEL,
        version: 1,
        id: "p-1",
        ok: true,
        result: { pong: true },
      });

      currentLocale = "en";
      currentSpace = "ops";
      const ctxReply = await callRpc({
        channel: IFRAME_RPC_CHANNEL,
        version: 1,
        id: "c-1",
        method: "get_context",
      });
      assert.deepEqual(ctxReply.result, { locale: "en", spaceSlug: "ops" });

      const navReply = await callRpc({
        channel: IFRAME_RPC_CHANNEL,
        version: 1,
        id: "n-1",
        method: "navigate_uri",
        params: { uri: "fdb://ops/vfs/file/report.md" },
      });
      assert.equal(navReply.ok, true);
      assert.deepEqual(navigated, ["fdb://ops/vfs/file/report.md"]);

      // Invalid URI over port is still rejected cleanly
      const badNavReply = await callRpc({
        channel: IFRAME_RPC_CHANNEL,
        version: 1,
        id: "n-bad",
        method: "navigate_uri",
        params: { uri: "javascript:alert(1)" },
      });
      assert.equal(badNavReply.ok, false);
      assert.equal(badNavReply.error, "INVALID_URI");
      assert.equal(navigated.length, 1);

      // 3. Second load event (iframe navigated away / reloaded) tears down channel and NEVER transfers another port
      const secondLoad = host.handleIframeLoad(iframeWindow);
      assert.equal(secondLoad, false);
      assert.equal(host.getState(), "closed");
      assert.equal(
        initCalls.length,
        1,
        "must never transfer a second MessagePort after navigation",
      );

      // Post-navigation message on stale port is ignored
      let receivedAfterClose = false;
      guestPort.onmessage = () => {
        receivedAfterClose = true;
      };
      guestPort.postMessage({
        channel: IFRAME_RPC_CHANNEL,
        version: 1,
        id: "stale-1",
        method: "navigate_uri",
        params: { uri: "fdb://ops/vfs/file/pwn.md" },
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(receivedAfterClose, false);
      assert.deepEqual(navigated, ["fdb://ops/vfs/file/report.md"]);
    } finally {
      guestPort.close();
      host.dispose();
    }

    // 4. Unmount dispose closes active port and refuses subsequent load handshakes
    const host2 = createIframeRpcChannelHost({
      getContext: () => ({ locale: "en", spaceSlug: "" }),
    });
    const sent2: Transferable[] = [];
    const win2 = {
      postMessage(_p: unknown, _t: string, tr?: Transferable[]) {
        if (tr) sent2.push(...tr);
      },
    } as unknown as Window;
    assert.equal(host2.handleIframeLoad(win2), true);
    host2.dispose();
    assert.equal(host2.getState(), "closed");
    assert.equal(host2.handleIframeLoad(win2), false);
    for (const p of sent2) (p as MessagePort).close();

    // Direct dispatchIframeRpcPortMessage helper replies directly on port
    const portReplies: unknown[] = [];
    const fakePort = {
      postMessage(msg: unknown) {
        portReplies.push(msg);
      },
    };
    assert.deepEqual(
      dispatchIframeRpcPortMessage(
        { channel: IFRAME_RPC_CHANNEL, version: 1, id: 1, method: "ping" },
        fakePort,
        {},
      ),
      { accepted: true },
    );
    assert.equal(portReplies.length, 1);
  });

  it("Wave 0C (#86): isolates per-DOM-iframe WeakMap hosts across fast switching and StrictMode ref cycling", async () => {
    // Mirrors ShellViewHost's synchronous callback-ref WeakMap pattern across mount/switch/StrictMode
    const hosts = new WeakMap<object, ReturnType<typeof createIframeRpcChannelHost>>();
    let currentEl: object | null = null;
    const setIframeElement = (el: object | null) => {
      const prev = currentEl;
      if (prev && prev !== el) {
        hosts.get(prev)?.dispose();
        hosts.delete(prev);
      }
      currentEl = el;
      if (el && !hosts.has(el)) {
        hosts.set(el, createIframeRpcChannelHost({ getContext: () => ({ locale: "en" }) }));
      }
    };

    const portsA: Transferable[] = [];
    const portsB: Transferable[] = [];
    const elA = {
      contentWindow: {
        postMessage(_p: unknown, _t: string, tr?: Transferable[]) {
          if (tr) portsA.push(...tr);
        },
      } as unknown as Window,
    };
    const elB = {
      contentWindow: {
        postMessage(_p: unknown, _t: string, tr?: Transferable[]) {
          if (tr) portsB.push(...tr);
        },
      } as unknown as Window,
    };

    try {
      // 1. StrictMode double-ref commit before async load: ref(elA) -> ref(null) -> ref(elA)
      setIframeElement(elA);
      const strictFirstHost = hosts.get(elA);
      setIframeElement(null);
      assert.equal(strictFirstHost?.getState(), "closed");
      setIframeElement(elA);
      const activeHostA = hosts.get(elA);
      assert.equal(activeHostA?.getState(), "pending");

      // Load elA -> binds cleanly
      assert.equal(activeHostA?.handleIframeLoad(elA.contentWindow), true);
      assert.equal(activeHostA?.getState(), "bound");
      assert.equal(portsA.length, 1);

      // 2. Fast switch /apps/a -> /apps/b (React commits ref(null) then ref(elB) synchronously)
      setIframeElement(null);
      assert.equal(activeHostA?.getState(), "closed");
      setIframeElement(elB);
      const activeHostB = hosts.get(elB);
      assert.equal(activeHostB?.getState(), "pending");

      // elB loads immediately -> receives its own fresh MessagePort without interference from elA
      assert.equal(activeHostB?.handleIframeLoad(elB.contentWindow), true);
      assert.equal(activeHostB?.getState(), "bound");
      assert.equal(portsB.length, 1);

      // Unmount elB disposes hostB cleanly
      setIframeElement(null);
      assert.equal(activeHostB?.getState(), "closed");
    } finally {
      for (const p of [...portsA, ...portsB]) {
        (p as MessagePort).close();
      }
    }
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
