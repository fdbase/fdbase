import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SpacesFilePreview } from "@/components/spaces/SpacesFilePreview";
import { SpacesPluginPreviewPane } from "@/components/spaces/SpacesPluginPreviewPane";
import { I18nProvider } from "@/lib/i18n";
import {
  IFRAME_CROSS_ORIGIN_TRUSTED_SANDBOX_ATTR,
  IFRAME_SANDBOX_ATTR,
} from "@/shell/iframe-security";
import {
  ShellPluginRegistry,
  ShellRegistryContext,
  type ShellSlotEntry,
} from "@/shell/plugin-registry";
import { SandboxedSlotIframe } from "@/shell/SandboxedSlotIframe";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  window.localStorage.clear();
});

describe("SandboxedSlotIframe dual-track sandbox & POST form launch", () => {
  it("locks same-origin iframe strictly without allow-same-origin", () => {
    const { container } = render(
      <SandboxedSlotIframe
        entryUrl="/apps/doc-viewer/index.html"
        title="Doc Viewer"
        allowedOrigins={["https://wopi.corp.example"]}
        currentOrigin="https://box.corp.example"
        sandboxPolicy="auto"
      />,
    );

    const iframe = container.querySelector("iframe");
    expect(iframe).not.toBeNull();
    expect(iframe?.getAttribute("src")).toBe("/apps/doc-viewer/index.html");
    expect(iframe?.getAttribute("sandbox")).toBe(IFRAME_SANDBOX_ATTR);
    expect(iframe?.getAttribute("sandbox")?.includes("allow-same-origin")).toBe(false);
  });

  it("launches allowlisted cross-origin iframe via hidden POST form without leaking access_token in URL query", () => {
    const submitSpy = vi
      .spyOn(HTMLFormElement.prototype, "submit")
      .mockImplementation(() => undefined);

    const { container } = render(
      <SandboxedSlotIframe
        postLaunch={{
          actionUrl:
            "https://wopi.corp.example/browser/dist/cool.html?WOPISrc=https%3A%2F%2Fbox.corp.example%2Fwopi",
          fields: {
            access_token: "wopi-secret-token-123",
            access_token_ttl: "1799999999000",
          },
          engineOrigin: "https://wopi.corp.example",
        }}
        title="Collaborative Editor"
        allowedOrigins={["https://wopi.corp.example"]}
        currentOrigin="https://box.corp.example"
        sandboxPolicy="auto"
      />,
    );

    const form = container.querySelector("form");
    const iframe = container.querySelector("iframe");
    expect(form).not.toBeNull();
    expect(iframe).not.toBeNull();
    expect(form?.getAttribute("method")).toBe("POST");
    expect(form?.getAttribute("target")).toBe(iframe?.getAttribute("name"));
    expect(form?.getAttribute("action")).not.toContain("access_token");
    expect(iframe?.getAttribute("src")).toBe("about:blank");
    expect(iframe?.getAttribute("sandbox")).toBe(IFRAME_CROSS_ORIGIN_TRUSTED_SANDBOX_ATTR);
    expect(iframe?.getAttribute("sandbox")?.includes("allow-top-navigation")).toBe(false);

    const tokenInput = form?.querySelector('input[name="access_token"]');
    expect(tokenInput?.getAttribute("type")).toBe("hidden");
    expect(tokenInput?.getAttribute("value")).toBe("wopi-secret-token-123");
    expect(submitSpy).toHaveBeenCalledTimes(1);
  });

  it("blocks cross-origin POST launch when actionUrl leaks access_token in query string", () => {
    const { container } = render(
      <SandboxedSlotIframe
        postLaunch={{
          actionUrl: "https://wopi.corp.example/edit?access_token=leaked",
          fields: { access_token: "leaked" },
        }}
        title="Blocked"
        allowedOrigins={["https://wopi.corp.example"]}
        currentOrigin="https://box.corp.example"
        sandboxPolicy="auto"
        fallback={<div data-testid="blocked-fallback">Blocked</div>}
      />,
    );

    expect(container.querySelector("iframe")).toBeNull();
    expect(container.querySelector("form")).toBeNull();
    expect(screen.getByTestId("blocked-fallback")).toBeTruthy();
  });
});

describe("SpacesPluginPreviewPane stream_pdf & iframe flows", () => {
  it("runs stream_pdf flow (scoped-ticket -> session_endpoint -> same-origin preview_stream_url iframe) and retries on error", async () => {
    window.localStorage.setItem("fdbase-locale", "en");
    const registry = new ShellPluginRegistry();
    let attempt = 0;
    const seenRequests: Array<{ url: string; body: Record<string, unknown> }> = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const body =
        typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      seenRequests.push({ url, body });

      if (url === "/api/v1/spaces/sales/files/scoped-ticket") {
        attempt += 1;
        if (attempt === 1) {
          return new Response(JSON.stringify({ detail: "temporary upstream overload" }), {
            status: 503,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            ticket: "fdft_v1.tok.sig",
            expires_at: "2026-12-25T12:05:00Z",
            mode: "read",
            space_slug: "sales",
            rel_path: "docs/proposal.docx",
            plugin_id: "ext-doc-preview",
            sha256: "sha256-xyz",
            size_bytes: 2048,
            mime_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            stream_url: "/api/v1/ext/vfs-stream/fdft_v1.tok.sig",
            preview_stream_url: "/api/v1/spaces/sales/files/preview-stream/fdft_v1.tok.sig",
            preview_upload_url: "/api/v1/ext/preview-stream/fdft_v1.tok.sig",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/v1/ext/routes/ext-doc-preview/session") {
        return new Response(
          JSON.stringify({
            preview_stream_url: "/api/v1/spaces/sales/files/preview-stream/fdft_v1.tok.sig",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const slot: ShellSlotEntry = {
      id: "doc-preview",
      slot: "space.previewTab",
      pluginId: "manifest:remote",
      extensionSlug: "ext-doc-preview",
      order: 10,
      title: "Document Preview",
      meta: {
        render_mode: "stream_pdf",
        default_for_binary: true,
        session_endpoint: "/api/v1/ext/routes/ext-doc-preview/session",
      },
    };

    const { container } = render(
      <I18nProvider>
        <ShellRegistryContext.Provider value={registry}>
          <SpacesPluginPreviewPane
            slot={slot}
            spaceSlug="sales"
            relPath="docs/proposal.docx"
            fileName="proposal.docx"
            mimeType="application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            sizeBytes={2048}
            sha256="sha256-xyz"
            fdbUri="fdb://sales/vfs/file/docs/proposal.docx"
            downloadUrl="/api/v1/spaces/sales/download?path=docs%2Fproposal.docx"
          />
        </ShellRegistryContext.Provider>
      </I18nProvider>,
    );

    // First attempt fails -> calm human error + Retry button (no raw backend detail in L0 message)
    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeTruthy();
    });
    expect(screen.getByRole("alert").textContent).not.toContain("temporary upstream overload");

    fireEvent.click(screen.getByRole("button", { name: /Retry/i }));

    await waitFor(() => {
      const iframe = container.querySelector("iframe");
      expect(iframe?.getAttribute("src")).toBe(
        "/api/v1/spaces/sales/files/preview-stream/fdft_v1.tok.sig",
      );
    });

    const sessionCall = seenRequests.find(
      (r) => r.url === "/api/v1/ext/routes/ext-doc-preview/session",
    );
    expect(sessionCall?.body).toMatchObject({
      ticket: "fdft_v1.tok.sig",
      stream_url: "/api/v1/ext/vfs-stream/fdft_v1.tok.sig",
      preview_upload_url: "/api/v1/ext/preview-stream/fdft_v1.tok.sig",
      filename: "proposal.docx",
      sha256: "sha256-xyz",
    });
  });

  it("auto-selects default_for_binary plugin preview tab in SpacesFilePreview and lets user switch back to Original", async () => {
    window.localStorage.setItem("fdbase-locale", "en");
    const registry = new ShellPluginRegistry();
    registry.applyUIManifest({
      profile: "minimal",
      allowed_entry_origins: ["https://wopi.corp.example"],
      extensions: [
        { slug: "ext-vfs", enabled: true },
        { slug: "ext-wopi", enabled: true },
      ],
      slots: [
        {
          id: "wopi-preview",
          slot: "space.previewTab",
          extension: "ext-wopi",
          title: "Online Preview",
          title_zh: "在线预览",
          order: 10,
          meta: {
            render_mode: "iframe",
            default_for_binary: true,
            modes: ["view"],
            platforms: ["web", "desktop"],
            file_match: { extensions: [".docx"] },
            session_endpoint: "/api/v1/ext/routes/ext-wopi/session",
          },
        },
      ],
    });

    const submitSpy = vi
      .spyOn(HTMLFormElement.prototype, "submit")
      .mockImplementation(() => undefined);

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/v1/spaces/sales/files/scoped-ticket") {
        return new Response(
          JSON.stringify({
            ticket: "fdft_v1.wopi.sig",
            expires_at: "2026-12-25T12:05:00Z",
            mode: "read",
            space_slug: "sales",
            rel_path: "docs/proposal.docx",
            plugin_id: "ext-wopi",
            sha256: "abc",
            size_bytes: 4096,
            mime_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            stream_url: "/api/v1/ext/vfs-stream/fdft_v1.wopi.sig",
            preview_stream_url: "/api/v1/spaces/sales/files/preview-stream/fdft_v1.wopi.sig",
            preview_upload_url: "/api/v1/ext/preview-stream/fdft_v1.wopi.sig",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "/api/v1/ext/routes/ext-wopi/session") {
        return new Response(
          JSON.stringify({
            action_url: "https://wopi.corp.example/cool.html?WOPISrc=https%3A%2F%2Fbox%2Fwopi",
            access_token: "secret-wopi-tok",
            engine_origin: "https://wopi.corp.example",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const { container } = render(
      <I18nProvider>
        <ShellRegistryContext.Provider value={registry}>
          <SpacesFilePreview
            spaceSlug="sales"
            preview={{
              kind: "binary",
              entry: {
                name: "proposal.docx",
                rel_path: "docs/proposal.docx",
                is_dir: false,
                size_bytes: 4096,
                mime_type:
                  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                updated_at: "2026-12-25T00:00:00Z",
              },
              sha256: "abc",
            }}
            loading={false}
            draftContent=""
            saving={false}
            onChangeDraft={() => undefined}
            onSaveTextFile={async () => undefined}
            onLoadSheetPage={async () => undefined}
            onOpenCollab={() => undefined}
            onOpenRenameMove={() => undefined}
            onOpenVersions={() => undefined}
            onReindexFile={() => undefined}
            onAskAiAboutFile={() => undefined}
          />
        </ShellRegistryContext.Provider>
      </I18nProvider>,
    );

    // Defaults to plugin preview tab and launches POST form cleanly
    await waitFor(() => {
      const form = container.querySelector("form");
      expect(form?.getAttribute("action")).toBe(
        "https://wopi.corp.example/cool.html?WOPISrc=https%3A%2F%2Fbox%2Fwopi",
      );
    });
    expect(submitSpy).toHaveBeenCalled();

    // User can switch back to Original binary download view at any time
    fireEvent.click(screen.getByRole("radio", { name: "Original" }));
    await waitFor(() => {
      expect(container.querySelector("form")).toBeNull();
    });
  });
});
