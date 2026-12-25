import assert from "node:assert/strict";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import type { ViteDevServer } from "vite";

import { createTestViteServer } from "./helpers/vite-test-server.ts";

import {
  type PreviewFileDescriptor,
  extractPreviewFileDescriptor,
  isRenderablePreviewTabSlot,
  isSafePreviewStreamUrl,
  matchPreviewSlots,
  resolveDefaultPreviewTab,
  resolveEffectivePreviewTab,
} from "../components/spaces/preview-slot-utils.ts";
import {
  IFRAME_CROSS_ORIGIN_TRUSTED_SANDBOX_ATTR,
  IFRAME_RPC_CHANNEL,
  IFRAME_SANDBOX_ATTR,
  dispatchIframeRpcPortMessage,
  hasForbiddenTokenInUrlQuery,
  resolveSlotIframeSecurity,
  validateSessionEndpoint,
  validateTrustedPostActionUrl,
} from "../shell/iframe-security.ts";
import { ShellPluginRegistry } from "../shell/plugin-registry.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("space.previewTab slot contract, matching, and default_for_binary", () => {
  it("preserves full previewTab meta from ui-manifest without falsely enabling refinery/rag", () => {
    const registry = new ShellPluginRegistry();
    registry.applyUIManifest({
      profile: "minimal",
      allowed_entry_origins: ["https://wopi.corp.example"],
      capabilities: { fts: true },
      extensions: [
        { slug: "ext-vfs", enabled: true },
        { slug: "ext-doc-preview", enabled: true },
      ],
      slots: [
        {
          id: "doc-pdf-preview",
          slot: "space.previewTab",
          extension: "ext-doc-preview",
          title: "Document Preview",
          title_zh: "文档预览",
          icon: "file-text",
          uri_pattern: "fdb://*/vfs/file/*",
          order: 10,
          meta: {
            render_mode: "stream_pdf",
            default_for_binary: true,
            modes: ["view"],
            platforms: ["web", "desktop"],
            file_match: {
              extensions: [".docx", ".pptx"],
              mime_types: [
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
              ],
              max_bytes: 52_428_800,
            },
            mobile_fallback: {
              mode: "summary_card",
              title_zh: "移动端暂不支持",
              title_en: "Desktop/Web only",
            },
            session_endpoint: "/api/v1/ext/routes/ext-doc-preview/session",
            render_tool: "doc.render_preview",
            session_tool: "doc.session",
          },
        },
      ],
    });

    const snap = registry.getCapabilitiesSnapshot();
    assert.equal(snap.refineryEnabled, false);
    assert.equal(snap.ragChunksEnabled, false);
    assert.deepEqual([...snap.allowedEntryOrigins], ["https://wopi.corp.example"]);

    const previewSlots = registry.getPreviewTabSlots();
    assert.equal(previewSlots.length, 1);
    assert.equal(previewSlots[0]?.id, "doc-pdf-preview");
    assert.equal(previewSlots[0]?.extensionSlug, "ext-doc-preview");
    assert.equal(previewSlots[0]?.meta?.render_mode, "stream_pdf");
    assert.equal(previewSlots[0]?.meta?.default_for_binary, true);
    assert.equal(
      previewSlots[0]?.meta?.session_endpoint,
      "/api/v1/ext/routes/ext-doc-preview/session",
    );
  });

  it("matches slots by extensions, mime_types (OR when both set), max_bytes, platforms, and ignores capability-only slots", () => {
    const registry = new ShellPluginRegistry();
    registry.applyUIManifest({
      profile: "enterprise",
      capabilities: { refinery: true },
      extensions: [
        { slug: "ext-refinery", enabled: true },
        { slug: "ext-preview-a", enabled: true },
        { slug: "ext-preview-b", enabled: true },
      ],
      slots: [
        {
          id: "preview-parsed",
          slot: "space.previewTab",
          extension: "ext-refinery",
          capability: "refinery",
        },
        {
          id: "slot-stream",
          slot: "space.previewTab",
          extension: "ext-preview-a",
          order: 10,
          title: "PDF Stream",
          meta: {
            render_mode: "stream_pdf",
            default_for_binary: true,
            platforms: ["web", "desktop"],
            file_match: {
              extensions: [".docx", ".pptx"],
              mime_types: [
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
              ],
              max_bytes: 10 * 1024 * 1024,
            },
          },
        },
        {
          id: "slot-desktop-only",
          slot: "space.previewTab",
          extension: "ext-preview-b",
          order: 20,
          title: "Desktop Editor",
          meta: {
            render_mode: "iframe",
            platforms: ["desktop"],
            file_match: {
              mime_types: ["application/vnd.ms-*"],
            },
          },
        },
      ],
    });

    const slots = registry.getPreviewTabSlots();
    assert.equal(isRenderablePreviewTabSlot(slots[0]!), true);
    const refineryFlag = slots.find((s) => s.id === "preview-parsed");
    assert.ok(refineryFlag);
    assert.equal(isRenderablePreviewTabSlot(refineryFlag), false);

    // 1. Matches by extension even when mime_type is generic octet-stream
    const pptxFile: PreviewFileDescriptor = {
      name: "deck.pptx",
      relPath: "sales/deck.pptx",
      mimeType: "application/octet-stream",
      sizeBytes: 1024 * 500,
      kind: "binary",
    };
    const webMatches = matchPreviewSlots(slots, pptxFile, "web");
    assert.deepEqual(
      webMatches.map((s) => s.id),
      ["slot-stream"],
    );

    // 2. Matches by mime_type even without file extension
    const mimeOnlyFile: PreviewFileDescriptor = {
      name: "proposal",
      relPath: "sales/proposal",
      mimeType:
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document; charset=binary",
      sizeBytes: 4096,
      kind: "binary",
    };
    assert.deepEqual(
      matchPreviewSlots(slots, mimeOnlyFile, "web").map((s) => s.id),
      ["slot-stream"],
    );

    // 3. Rejects oversized file exceeding max_bytes
    const oversizedFile: PreviewFileDescriptor = {
      ...pptxFile,
      sizeBytes: 20 * 1024 * 1024,
    };
    assert.deepEqual(matchPreviewSlots(slots, oversizedFile, "web"), []);

    // 4. Platform filter: desktop-only slot matches on desktop, hidden on web
    const legacyXls: PreviewFileDescriptor = {
      name: "legacy.xls",
      relPath: "finance/legacy.xls",
      mimeType: "application/vnd.ms-excel",
      sizeBytes: 2048,
      kind: "sheet",
    };
    assert.deepEqual(matchPreviewSlots(slots, legacyXls, "web"), []);
    assert.deepEqual(
      matchPreviewSlots(slots, legacyXls, "desktop").map((s) => s.id),
      ["slot-desktop-only"],
    );

    // 5. Git blobs never match plugin preview tabs
    const gitBlob: PreviewFileDescriptor = {
      name: "deck.pptx",
      relPath: "deck.pptx",
      mimeType: "",
      sizeBytes: 1024,
      kind: "git-blob",
    };
    assert.deepEqual(matchPreviewSlots(slots, gitBlob, "web"), []);

    // 6. default_for_binary auto-selects slot:<id> for binary files, keeps "original" for non-binary
    assert.equal(resolveDefaultPreviewTab("binary", webMatches), "slot:slot-stream");
    assert.equal(resolveDefaultPreviewTab("pdf", webMatches), "original");
    assert.equal(resolveDefaultPreviewTab("text", webMatches), "original");

    // 7. User can switch from default plugin tab back to original or parsed cleanly
    assert.deepEqual(
      resolveEffectivePreviewTab({
        isGitBlob: false,
        selectedTab: "original",
        defaultTab: "slot:slot-stream",
        refineryEnabled: true,
        ragChunksEnabled: false,
        matchedSlots: webMatches,
      }),
      { viewTab: "original", activePluginSlot: null },
    );
    const defaultResolved = resolveEffectivePreviewTab({
      isGitBlob: false,
      selectedTab: null,
      defaultTab: "slot:slot-stream",
      refineryEnabled: false,
      ragChunksEnabled: false,
      matchedSlots: webMatches,
    });
    assert.equal(defaultResolved.viewTab, "slot:slot-stream");
    assert.equal(defaultResolved.activePluginSlot?.id, "slot-stream");

    assert.equal(
      extractPreviewFileDescriptor({
        kind: "binary",
        entry: {
          name: "a.docx",
          rel_path: "docs/a.docx",
          mime_type: "application/octet-stream",
          size_bytes: 99,
        },
        sha256: "abc123",
      })?.sha256,
      "abc123",
    );
  });
});

describe("Dual-track iframe sandbox security, POST form validation & extended RPC", () => {
  it("enforces zero allow-same-origin for same-origin iframes and controlled sandbox for allowlisted cross-origin HTTPS", () => {
    const currentOrigin = "https://box.corp.example";
    const allowed = ["https://wopi.corp.example", "https://box.corp.example"];

    // Same-origin relative URL -> strictly locked without allow-same-origin
    const rel = resolveSlotIframeSecurity("/apps/viewer/index.html", allowed, currentOrigin);
    assert.ok(rel);
    assert.equal(rel.isSameOrigin, true);
    assert.equal(rel.isTrustedCrossOrigin, false);
    assert.equal(rel.sandbox, IFRAME_SANDBOX_ATTR);
    assert.equal(rel.sandbox.includes("allow-same-origin"), false);

    // Same-origin absolute URL (even if mistakenly placed in allowed_entry_origins!) -> STILL zero allow-same-origin
    const sameAbs = resolveSlotIframeSecurity(
      "https://box.corp.example/apps/viewer/index.html",
      allowed,
      currentOrigin,
    );
    assert.ok(sameAbs);
    assert.equal(sameAbs.isSameOrigin, true);
    assert.equal(sameAbs.isTrustedCrossOrigin, false);
    assert.equal(sameAbs.sandbox, IFRAME_SANDBOX_ATTR);
    assert.equal(sameAbs.sandbox.includes("allow-same-origin"), false);

    // Cross-origin allowlisted HTTPS -> controlled trusted sandbox WITHOUT allow-top-navigation
    const cross = resolveSlotIframeSecurity(
      "https://wopi.corp.example/browser/dist/cool.html?WOPISrc=https%3A%2F%2Fbox.corp.example%2Fwopi",
      allowed,
      currentOrigin,
    );
    assert.ok(cross);
    assert.equal(cross.isSameOrigin, false);
    assert.equal(cross.isTrustedCrossOrigin, true);
    assert.equal(cross.sandbox, IFRAME_CROSS_ORIGIN_TRUSTED_SANDBOX_ATTR);
    assert.equal(cross.sandbox.includes("allow-same-origin"), true);
    assert.equal(cross.sandbox.includes("allow-downloads"), true);
    assert.equal(cross.sandbox.includes("allow-modals"), true);
    assert.equal(cross.sandbox.includes("allow-top-navigation"), false);

    // Unallowlisted origin -> fail-closed null
    assert.equal(
      resolveSlotIframeSecurity("https://evil.example/editor", allowed, currentOrigin),
      null,
    );
  });

  it("blocks access_token leakage in POST action_url query/hash and enforces cross-origin + engine_origin match", () => {
    const currentOrigin = "https://box.corp.example";
    const allowed = ["https://wopi.corp.example"];

    assert.equal(
      hasForbiddenTokenInUrlQuery("https://wopi.corp.example/edit?WOPISrc=abc&access_token=secret"),
      true,
    );
    assert.equal(
      hasForbiddenTokenInUrlQuery("https://wopi.corp.example/edit#access_token=secret"),
      true,
    );
    assert.equal(
      hasForbiddenTokenInUrlQuery("https://wopi.corp.example/edit?WOPISrc=abc&lang=zh-CN"),
      false,
    );

    // Valid WOPI action URL (no access_token in query)
    const validPost = validateTrustedPostActionUrl(
      "https://wopi.corp.example/browser/dist/cool.html?WOPISrc=https%3A%2F%2Fbox.corp.example%2Fwopi",
      allowed,
      currentOrigin,
      "https://wopi.corp.example",
    );
    assert.ok(validPost);
    assert.equal(validPost.isTrustedCrossOrigin, true);

    // Rejects access_token in URL query
    assert.equal(
      validateTrustedPostActionUrl(
        "https://wopi.corp.example/edit?access_token=leaked",
        allowed,
        currentOrigin,
      ),
      null,
    );

    // Rejects same-origin POST action URL
    assert.equal(
      validateTrustedPostActionUrl("/api/v1/ext/local/edit", allowed, currentOrigin),
      null,
    );

    // Rejects mismatched engine_origin
    assert.equal(
      validateTrustedPostActionUrl(
        "https://wopi.corp.example/edit",
        allowed,
        currentOrigin,
        "https://other.corp.example",
      ),
      null,
    );

    // Validates session_endpoint & preview_stream_url parity
    assert.equal(
      validateSessionEndpoint("/api/v1/ext/routes/ext-doc/session"),
      "/api/v1/ext/routes/ext-doc/session",
    );
    assert.equal(validateSessionEndpoint("https://evil.example/session"), null);
    assert.equal(validateSessionEndpoint("//evil.example/session"), null);
    assert.equal(validateSessionEndpoint("/api/v1/ext/../secret"), null);
    assert.equal(
      isSafePreviewStreamUrl("/api/v1/spaces/sales/files/preview-stream/fdft_v1.abc.def"),
      true,
    );
    assert.equal(isSafePreviewStreamUrl("https://evil.example/preview.pdf"), false);
    assert.equal(isSafePreviewStreamUrl("/api/v1/spaces/sales/files/../../etc/passwd"), false);
  });

  it("extends get_context with file metadata and supports request_resource_session RPC safely", async () => {
    const replies: Array<Record<string, unknown>> = [];
    const mockPort = {
      postMessage(payload: unknown) {
        replies.push(payload as Record<string, unknown>);
      },
    };

    const fileCtx = {
      spaceSlug: "sales",
      relPath: "docs/proposal.docx",
      fdbUri: "fdb://sales/vfs/file/docs/proposal.docx",
      fileName: "proposal.docx",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      sha256: "deadbeef",
      canWrite: false,
    };

    const ctxRes = dispatchIframeRpcPortMessage(
      { channel: IFRAME_RPC_CHANNEL, version: 1, id: "ctx-file", method: "get_context" },
      mockPort,
      { locale: "zh-CN", spaceSlug: "sales", file: fileCtx },
    );
    assert.equal(ctxRes.accepted, true);
    assert.deepEqual(replies[0]?.result, {
      locale: "zh-CN",
      spaceSlug: "sales",
      relPath: "docs/proposal.docx",
      fdbUri: "fdb://sales/vfs/file/docs/proposal.docx",
      fileName: "proposal.docx",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      sha256: "deadbeef",
      canWrite: false,
    });

    // Write session denied when canWrite === false
    replies.length = 0;
    const deniedWrite = dispatchIframeRpcPortMessage(
      {
        channel: IFRAME_RPC_CHANNEL,
        version: 1,
        id: "sess-write",
        method: "request_resource_session",
        params: { mode: "write" },
      },
      mockPort,
      {
        locale: "zh-CN",
        file: fileCtx,
        onRequestResourceSession: async () => ({ ticket: "should-not-run" }),
      },
    );
    assert.deepEqual(deniedWrite, { accepted: false, reason: "forbidden" });
    assert.equal(replies[0]?.error, "FORBIDDEN");

    // Read session resolves asynchronously over bound port
    replies.length = 0;
    const receivedCalls: Array<{ mode?: string; ttlSeconds?: number }> = [];
    const okRead = dispatchIframeRpcPortMessage(
      {
        channel: IFRAME_RPC_CHANNEL,
        version: 1,
        id: "sess-read",
        method: "request_resource_session",
        params: { mode: "read", ttl_seconds: 120 },
      },
      mockPort,
      {
        locale: "zh-CN",
        file: fileCtx,
        onRequestResourceSession: async (p) => {
          receivedCalls.push(p);
          return { ticket: "fdft_v1.mock.sig", mode: "read" };
        },
      },
    );
    assert.equal(okRead.accepted, true);
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(receivedCalls, [{ mode: "read", ttlSeconds: 120 }]);
    assert.deepEqual(replies[0], {
      channel: IFRAME_RPC_CHANNEL,
      version: 1,
      id: "sess-read",
      ok: true,
      result: { ticket: "fdft_v1.mock.sig", mode: "read" },
    });
  });

  it("issues scoped file tickets via POST /api/v1/spaces/{slug}/files/scoped-ticket", async () => {
    let vite: ViteDevServer | undefined;
    try {
      vite = await createTestViteServer(WEB_ROOT, { logLevel: "error" });
      const { apiKb, issueScopedFileTicket } = (await vite.ssrLoadModule(
        "/src/lib/api-kb.ts",
      )) as typeof import("../lib/api-kb.ts");

      const calls: Array<{ url: string; method?: string; body?: string }> = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        calls.push({
          url,
          method: init?.method,
          body: typeof init?.body === "string" ? init.body : undefined,
        });
        return new Response(
          JSON.stringify({
            ticket: "fdft_v1.payload.hmac",
            expires_at: "2026-12-25T12:05:00Z",
            mode: "read",
            space_slug: "sales-dept",
            rel_path: "docs/proposal.docx",
            plugin_id: "ext-doc-preview",
            sha256: "abc123",
            size_bytes: 12345,
            mime_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            stream_url: "/api/v1/ext/vfs-stream/fdft_v1.payload.hmac",
            preview_stream_url:
              "/api/v1/spaces/sales-dept/files/preview-stream/fdft_v1.payload.hmac",
            preview_upload_url: "/api/v1/ext/preview-stream/fdft_v1.payload.hmac",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      const ticket = await issueScopedFileTicket("sales-dept", {
        rel_path: "docs/proposal.docx",
        plugin_id: "ext-doc-preview",
        mode: "read",
        ttl_seconds: 300,
      });
      assert.equal(ticket.ticket, "fdft_v1.payload.hmac");
      assert.equal(
        ticket.preview_stream_url,
        "/api/v1/spaces/sales-dept/files/preview-stream/fdft_v1.payload.hmac",
      );
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.url, "/api/v1/spaces/sales-dept/files/scoped-ticket");
      assert.equal(calls[0]?.method, "POST");
      assert.deepEqual(JSON.parse(calls[0]!.body!), {
        rel_path: "docs/proposal.docx",
        plugin_id: "ext-doc-preview",
        mode: "read",
        ttl_seconds: 300,
      });

      // Also exposed via apiKb.issueScopedFileTicket
      const ticket2 = await apiKb.issueScopedFileTicket("sales-dept", {
        rel_path: "docs/proposal.docx",
        plugin_id: "ext-doc-preview",
      });
      assert.equal(ticket2.mode, "read");
    } finally {
      await vite?.close();
    }
  });
});
