import { fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  IFRAME_RPC_CHANNEL,
  IFRAME_RPC_INIT_TYPE,
  IFRAME_RPC_THEME_EVENT,
  IFRAME_SANDBOX_ATTR,
  type IframeResourceDrawerRequest,
  type IframeRpcChannelHost,
  createIframeRpcChannelHost,
  dispatchIframeRpcMessage,
  dispatchIframeRpcPortMessage,
  extractBoundPluginSlugFromEntryUrl,
  readHostThemeState,
  resolveSafeBoundPluginSlug,
  validateApiProxyTarget,
} from "@/shell/iframe-security";
import { SandboxedSlotIframe } from "@/shell/SandboxedSlotIframe";

afterEach(() => {
  document.documentElement.classList.remove("dark");
  document.documentElement.removeAttribute("data-theme");
  document.documentElement.removeAttribute("data-tone-mode");
  document.documentElement.removeAttribute("data-tn-mode");
  document.documentElement.style.removeProperty("--tone-bg");
  document.documentElement.style.removeProperty("--tone-accent");
  vi.restoreAllMocks();
});

function createRpcClient(port: MessagePort) {
  return (msg: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("RPC reply timed out")), 1500);
      port.onmessage = (evt: MessageEvent) => {
        clearTimeout(timer);
        resolve(evt.data as Record<string, unknown>);
      };
      port.postMessage(msg);
    });
}

describe("L2-03 MessageChannel secure RPCs: api_proxy, get_theme_state, open_resource_drawer", () => {
  it("validates api_proxy targets: allows bound prefix and rejects traversal, cross-plugin, admin, and absolute URLs", () => {
    const okSimple = validateApiProxyTarget("/api/v1/ext/routes/ext-demo/items", "ext-demo", {
      status: "active",
      page: 2,
    });
    expect(okSimple).toEqual({
      ok: true,
      normalizedPath: "/api/v1/ext/routes/ext-demo/items",
      targetUrl: "/api/v1/ext/routes/ext-demo/items?status=active&page=2",
    });

    // Traversal attempts (raw, encoded, double-encoded, backslash) MUST be hard-rejected
    for (const badPath of [
      "/api/v1/ext/routes/ext-demo/../../admin/users",
      "/api/v1/ext/routes/ext-demo/%2e%2e/%2e%2e/admin/users",
      "/api/v1/ext/routes/ext-demo/%252e%252e/%252e%252e/admin/users",
      "/api/v1/ext/routes/ext-demo/./items",
      "/api/v1/ext/routes/ext-demo/items\\..\\..\\admin",
      "/api/v1/ext/routes/ext-demo//items",
      "/api/v1/ext/routes/ext-demo/%00/items",
    ]) {
      const res = validateApiProxyTarget(badPath, "ext-demo");
      expect(res.ok, `expected traversal rejection for ${badPath}`).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("PATH_TRAVERSAL_FORBIDDEN");
      }
    }

    // Cross-plugin escalation & prefix-collision slug MUST be hard-rejected
    for (const crossPath of [
      "/api/v1/ext/routes/ext-other/items",
      "/api/v1/ext/routes/ext-demo-evil/items",
    ]) {
      const res = validateApiProxyTarget(crossPath, "ext-demo");
      expect(res.ok, `expected cross-plugin rejection for ${crossPath}`).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("CROSS_PLUGIN_FORBIDDEN");
      }
    }

    // Admin / core API escalation MUST be hard-rejected
    for (const corePath of ["/api/v1/admin/users", "/api/v1/auth/me", "/api/v1/system/info"]) {
      const res = validateApiProxyTarget(corePath, "ext-demo");
      expect(res.ok, `expected core path rejection for ${corePath}`).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("PATH_FORBIDDEN");
      }
    }

    // Absolute & protocol-relative URLs MUST be hard-rejected
    for (const absUrl of [
      "https://evil.example/api/v1/ext/routes/ext-demo/items",
      "http://127.0.0.1:8080/api/v1/ext/routes/ext-demo/items",
      "//evil.example/api/v1/ext/routes/ext-demo/items",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
    ]) {
      const res = validateApiProxyTarget(absUrl, "ext-demo");
      expect(res.ok, `expected absolute URL rejection for ${absUrl}`).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("ABSOLUTE_URL_FORBIDDEN");
      }
    }

    expect(extractBoundPluginSlugFromEntryUrl("/apps/ext-widget/index.html")).toBe("ext-widget");
    expect(extractBoundPluginSlugFromEntryUrl("/api/v1/ext/routes/ext-widget/ui")).toBe(
      "ext-widget",
    );
    expect(extractBoundPluginSlugFromEntryUrl("https://evil.example/apps/ext-widget/")).toBeNull();

    // Fail-closed boundPluginSlug conflict resolution: explicit slug vs entryUrl mismatch -> undefined
    expect(resolveSafeBoundPluginSlug("ext-alpha", "/apps/ext-alpha/index.html")).toBe("ext-alpha");
    expect(resolveSafeBoundPluginSlug(undefined, "/apps/ext-alpha/index.html")).toBe("ext-alpha");
    expect(resolveSafeBoundPluginSlug("ext-alpha", "/apps/ext-beta/index.html")).toBeUndefined();
    expect(resolveSafeBoundPluginSlug("../bad", "/apps/ext-alpha/index.html")).toBeUndefined();
  });

  it("proxies legitimate api_proxy requests with same-origin credentials, strips sensitive headers, and blocks redirects", async () => {
    const fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      fetchCalls.push({ url, init });
      if (url.includes("/redirect")) {
        return new Response(null, {
          status: 302,
          headers: { Location: "/api/v1/admin/users" },
        });
      }
      return new Response(JSON.stringify({ items: [{ id: "1" }] }), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "X-Plugin-Trace": "ok-42",
          "Set-Cookie": "fdbase_session=hijacked; Path=/",
          "Access-Control-Allow-Origin": "*",
          "Content-Security-Policy": "default-src *",
          "X-Frame-Options": "ALLOWALL",
        },
      });
    }) as unknown as typeof fetch;

    const initCalls: Array<{ transfer?: Transferable[] }> = [];
    const fakeWin = {
      postMessage(_payload: unknown, _origin: string, transfer?: Transferable[]) {
        initCalls.push({ transfer });
      },
    } as unknown as Window;

    const host = createIframeRpcChannelHost({
      getContext: () => ({
        locale: "zh-CN",
        spaceSlug: "eng",
        boundPluginSlug: "ext-demo",
        fetchImpl: mockFetch,
      }),
    });

    expect(host.handleIframeLoad(fakeWin)).toBe(true);
    const guestPort = initCalls[0]?.transfer?.[0] as MessagePort;
    expect(guestPort).toBeDefined();
    const callRpc = createRpcClient(guestPort);

    try {
      // 1. Legitimate POST through api_proxy
      const okReply = await callRpc({
        channel: IFRAME_RPC_CHANNEL,
        version: 1,
        id: "proxy-1",
        method: "api_proxy",
        params: {
          method: "POST",
          path: "/api/v1/ext/routes/ext-demo/items",
          query: { space_slug: "eng" },
          headers: {
            "Idempotency-Key": "idem-123",
            Cookie: "forged=1",
            Authorization: "Bearer forged",
            "X-FDBase-User-Id": "forged-admin",
          },
          body: { title: "Ship release" },
        },
      });

      expect(okReply.ok).toBe(true);
      expect(fetchCalls).toHaveLength(1);
      expect(fetchCalls[0]?.url).toBe("/api/v1/ext/routes/ext-demo/items?space_slug=eng");
      expect(fetchCalls[0]?.init?.credentials).toBe("same-origin");
      expect(fetchCalls[0]?.init?.redirect).toBe("manual");
      const sentHeaders = fetchCalls[0]?.init?.headers as Record<string, string>;
      expect(sentHeaders["Idempotency-Key"]).toBe("idem-123");
      expect(sentHeaders["Content-Type"]).toBe("application/json");
      expect(sentHeaders["Cookie"]).toBeUndefined();
      expect(sentHeaders["Authorization"]).toBeUndefined();
      expect(sentHeaders["X-FDBase-User-Id"]).toBeUndefined();

      const resPayload = okReply.result as {
        status: number;
        ok: boolean;
        headers: Record<string, string>;
        body: { items: Array<{ id: string }> };
      };
      expect(resPayload.status).toBe(200);
      expect(resPayload.ok).toBe(true);
      expect(resPayload.body).toEqual({ items: [{ id: "1" }] });
      expect(resPayload.headers["x-plugin-trace"]).toBe("ok-42");
      expect(resPayload.headers["set-cookie"]).toBeUndefined();
      expect(resPayload.headers["access-control-allow-origin"]).toBeUndefined();
      expect(resPayload.headers["content-security-policy"]).toBeUndefined();
      expect(resPayload.headers["x-frame-options"]).toBeUndefined();

      // 2. Traversal attack over MessagePort returns structured error and NEVER calls fetch
      const travReply = await callRpc({
        channel: IFRAME_RPC_CHANNEL,
        version: 1,
        id: "proxy-trav",
        method: "api_proxy",
        params: {
          method: "GET",
          path: "/api/v1/ext/routes/ext-demo/../../admin/users",
        },
      });
      expect(travReply.ok).toBe(false);
      expect(travReply.error).toBe("PATH_TRAVERSAL_FORBIDDEN");
      expect(travReply.errorDetail).toMatchObject({ code: "PATH_TRAVERSAL_FORBIDDEN" });
      expect(fetchCalls).toHaveLength(1);

      // 3. Cross-plugin attack returns structured CROSS_PLUGIN_FORBIDDEN and NEVER calls fetch
      const crossReply = await callRpc({
        channel: IFRAME_RPC_CHANNEL,
        version: 1,
        id: "proxy-cross",
        method: "api_proxy",
        params: {
          method: "GET",
          path: "/api/v1/ext/routes/ext-billing/invoices",
        },
      });
      expect(crossReply.ok).toBe(false);
      expect(crossReply.error).toBe("CROSS_PLUGIN_FORBIDDEN");
      expect(fetchCalls).toHaveLength(1);

      // 4. Absolute URL attack returns ABSOLUTE_URL_FORBIDDEN and NEVER calls fetch
      const absReply = await callRpc({
        channel: IFRAME_RPC_CHANNEL,
        version: 1,
        id: "proxy-abs",
        method: "api_proxy",
        params: {
          method: "GET",
          path: "https://evil.example/api/v1/ext/routes/ext-demo/items",
        },
      });
      expect(absReply.ok).toBe(false);
      expect(absReply.error).toBe("ABSOLUTE_URL_FORBIDDEN");
      expect(fetchCalls).toHaveLength(1);

      // 5. Upstream 302 redirect is rejected fail-closed (never follows redirect with cookies)
      const redirReply = await callRpc({
        channel: IFRAME_RPC_CHANNEL,
        version: 1,
        id: "proxy-redir",
        method: "api_proxy",
        params: {
          method: "GET",
          path: "/api/v1/ext/routes/ext-demo/redirect",
        },
      });
      expect(redirReply.ok).toBe(false);
      expect(redirReply.error).toBe("REDIRECT_FORBIDDEN");
    } finally {
      guestPort.close();
      host.dispose();
    }
  });

  it("blocks api_proxy over ambient window.message (requires per-mount MessageChannel port)", () => {
    const replies: unknown[] = [];
    const iframeWindow = {
      postMessage(payload: unknown) {
        replies.push(payload);
      },
    } as unknown as Window;

    const res = dispatchIframeRpcMessage(
      {
        origin: "https://trusted.corp.example",
        source: iframeWindow,
        data: {
          channel: IFRAME_RPC_CHANNEL,
          version: 1,
          id: "win-proxy",
          method: "api_proxy",
          params: { method: "GET", path: "/api/v1/ext/routes/ext-demo/items" },
        },
      },
      {
        iframeWindow,
        expectedOrigin: "https://trusted.corp.example",
        boundPluginSlug: "ext-demo",
      },
    );
    expect(res).toEqual({ accepted: false, reason: "api_proxy_port_required" });
    expect(replies[0]).toMatchObject({ ok: false, error: "API_PROXY_PORT_REQUIRED" });
  });

  it("returns active light/dark mode and --tone-* tokens for get_theme_state and validates open_resource_drawer URIs", () => {
    document.documentElement.classList.add("dark");
    document.documentElement.setAttribute("data-theme", "dark");
    document.documentElement.style.setProperty("--tone-bg", "rgb(10, 10, 11)");
    document.documentElement.style.setProperty("--tone-accent", "rgb(0, 104, 192)");

    const themeSnap = readHostThemeState(document);
    expect(themeSnap.mode).toBe("dark");
    expect(themeSnap.tokens["--tone-bg"]).toBe("rgb(10, 10, 11)");
    expect(themeSnap.tokens["--tone-accent"]).toBe("rgb(0, 104, 192)");

    const replies: Array<Record<string, unknown>> = [];
    const mockPort = {
      postMessage(payload: unknown) {
        replies.push(payload as Record<string, unknown>);
      },
    };
    const openedDrawers: IframeResourceDrawerRequest[] = [];

    // 1. get_theme_state RPC
    const themeDispatch = dispatchIframeRpcPortMessage(
      { channel: IFRAME_RPC_CHANNEL, version: 1, id: "t-1", method: "get_theme_state" },
      mockPort,
      { locale: "zh-CN", spaceSlug: "ops" },
    );
    expect(themeDispatch.accepted).toBe(true);
    expect(replies[0]).toMatchObject({
      ok: true,
      id: "t-1",
      result: {
        mode: "dark",
        tokens: {
          "--tone-bg": "rgb(10, 10, 11)",
          "--tone-accent": "rgb(0, 104, 192)",
        },
      },
    });

    // 2. open_resource_drawer with valid fdb:// URI
    replies.length = 0;
    const validDrawer = dispatchIframeRpcPortMessage(
      {
        channel: IFRAME_RPC_CHANNEL,
        version: 1,
        id: "d-ok",
        method: "open_resource_drawer",
        params: { uri: "fdb://sales/vfs/file/docs/spec.md", title: "Spec Doc" },
      },
      mockPort,
      {
        spaceSlug: "default",
        onOpenResourceDrawer: (req) => openedDrawers.push(req),
      },
    );
    expect(validDrawer.accepted).toBe(true);
    expect(replies[0]).toMatchObject({
      ok: true,
      id: "d-ok",
      result: { opened: true, uri: "fdb://sales/vfs/file/docs/spec.md" },
    });
    expect(openedDrawers).toEqual([
      {
        uri: "fdb://sales/vfs/file/docs/spec.md",
        spaceSlug: "sales",
        title: "Spec Doc",
      },
    ]);

    // 3. open_resource_drawer MUST hard-reject non-fdb:// schemes & traversal URIs
    for (const badUri of [
      "javascript:alert(1)",
      "https://evil.example/phish",
      "data:text/html,<h1>pwn</h1>",
      "fdb://sales/vfs/file/../../etc/passwd",
      "fdb://sales/vfs/file/%2e%2e/secret",
      "",
    ]) {
      replies.length = 0;
      const rej = dispatchIframeRpcPortMessage(
        {
          channel: IFRAME_RPC_CHANNEL,
          version: 1,
          id: "d-bad",
          method: "open_resource_drawer",
          params: { uri: badUri },
        },
        mockPort,
        {
          spaceSlug: "sales",
          onOpenResourceDrawer: (req) => openedDrawers.push(req),
        },
      );
      expect(rej, `expected rejection for ${badUri}`).toEqual({
        accepted: false,
        reason: "invalid_uri",
      });
      expect(replies[0]).toMatchObject({ ok: false, error: "INVALID_URI" });
    }
    expect(openedDrawers).toHaveLength(1);
  });

  it("SandboxedSlotIframe fails closed on mismatched boundPluginSlug vs entryUrl", async () => {
    const mockFetch = vi.fn() as unknown as typeof fetch;
    const initTransfers: Array<{ transfer?: Transferable[] }> = [];

    const { container, unmount } = render(
      <SandboxedSlotIframe
        entryUrl="/apps/ext-widget/index.html"
        title="Conflicting Slug Workspace"
        rpcContext={{
          locale: "en",
          spaceSlug: "eng",
          boundPluginSlug: "ext-other",
          fetchImpl: mockFetch,
        }}
      />,
    );

    const iframe = container.querySelector("iframe") as HTMLIFrameElement;
    Object.defineProperty(iframe, "contentWindow", {
      value: {
        postMessage(_p: unknown, _t: string, transfer?: Transferable[]) {
          initTransfers.push({ transfer });
        },
      } as unknown as Window,
      configurable: true,
    });
    fireEvent.load(iframe);

    const guestPort = initTransfers[0]?.transfer?.[0] as MessagePort;
    const callRpc = createRpcClient(guestPort);
    try {
      const reply = await callRpc({
        channel: IFRAME_RPC_CHANNEL,
        version: 1,
        id: "conflict-1",
        method: "api_proxy",
        params: { method: "GET", path: "/api/v1/ext/routes/ext-other/items" },
      });
      expect(reply.ok).toBe(false);
      expect(reply.error).toBe("PROXY_UNBOUND");
      expect(mockFetch).not.toHaveBeenCalled();
    } finally {
      guestPort.close();
      unmount();
    }
  });

  it("SandboxedSlotIframe locks same-origin sandbox, pushes live theme updates, and permanently revokes MessagePort on reload", async () => {
    const hostsRef = { current: new WeakMap<HTMLIFrameElement, IframeRpcChannelHost>() };
    const initTransfers: Array<{ payload: unknown; transfer?: Transferable[] }> = [];
    const opened: IframeResourceDrawerRequest[] = [];

    document.documentElement.setAttribute("data-theme", "light");
    document.documentElement.style.setProperty("--tone-bg", "rgb(255, 255, 255)");

    const { container, unmount } = render(
      <SandboxedSlotIframe
        entryUrl="/apps/ext-widget/index.html"
        title="Plugin Workspace"
        sandboxPolicy="auto"
        strictSandbox="allow-scripts allow-same-origin"
        iframeHostsRef={hostsRef}
        rpcContext={{
          locale: "zh-CN",
          spaceSlug: "eng",
          onOpenResourceDrawer: (req) => opened.push(req),
        }}
      />,
    );

    const iframe = container.querySelector("iframe") as HTMLIFrameElement;
    expect(iframe).not.toBeNull();
    // Same-origin iframe MUST permanently remain locked without allow-same-origin!
    expect(iframe.getAttribute("sandbox")).toBe(IFRAME_SANDBOX_ATTR);
    expect(iframe.getAttribute("sandbox")).not.toContain("allow-same-origin");

    // Mock contentWindow.postMessage to capture transferred port2 on initial load.
    const fakeContentWindow = {
      postMessage(payload: unknown, _targetOrigin: string, transfer?: Transferable[]) {
        initTransfers.push({ payload, transfer });
      },
    } as unknown as Window;
    Object.defineProperty(iframe, "contentWindow", {
      value: fakeContentWindow,
      configurable: true,
    });

    // 1. Initial load binds MessageChannel and transfers port2 once.
    fireEvent.load(iframe);
    expect(initTransfers).toHaveLength(1);
    expect(initTransfers[0]?.payload).toEqual({
      type: IFRAME_RPC_INIT_TYPE,
      channel: IFRAME_RPC_CHANNEL,
      version: 1,
    });
    const guestPort = initTransfers[0]?.transfer?.[0] as MessagePort;
    expect(guestPort).toBeDefined();

    const receivedEvents: Array<Record<string, unknown>> = [];
    guestPort.onmessage = (evt: MessageEvent) => {
      receivedEvents.push(evt.data as Record<string, unknown>);
    };

    try {
      // 2. Toggling host theme on documentElement pushes live theme_state_changed over MessagePort.
      document.documentElement.classList.add("dark");
      document.documentElement.setAttribute("data-theme", "dark");
      document.documentElement.style.setProperty("--tone-bg", "rgb(10, 10, 11)");

      await waitFor(() => {
        expect(receivedEvents.some((e) => e.event === IFRAME_RPC_THEME_EVENT)).toBe(true);
      });
      const themeEvt = receivedEvents.find((e) => e.event === IFRAME_RPC_THEME_EVENT);
      expect(themeEvt?.params).toMatchObject({
        mode: "dark",
        tokens: { "--tone-bg": "rgb(10, 10, 11)" },
      });

      // 3. Reloading/navigating iframe immediately and permanently revokes the MessagePort.
      const host = hostsRef.current.get(iframe);
      expect(host?.getState()).toBe("bound");
      fireEvent.load(iframe);
      expect(host?.getState()).toBe("closed");
      expect(initTransfers).toHaveLength(1);

      // Post-revocation RPC on stale port produces zero side effects.
      guestPort.postMessage({
        channel: IFRAME_RPC_CHANNEL,
        version: 1,
        id: "stale-drawer",
        method: "open_resource_drawer",
        params: { uri: "fdb://eng/vfs/file/secret.md" },
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(opened).toHaveLength(0);
    } finally {
      guestPort.close();
      unmount();
    }
  });
});
