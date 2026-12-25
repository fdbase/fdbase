import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PublicPortalView } from "@/components/portal/PublicPortalView";
import { parsePortalInternalDocHref } from "@/components/portal/portal-helpers";
import { SharePortalDialog } from "@/components/spaces/SharePortalDialog";
import { I18nProvider } from "@/lib/i18n";
import { en } from "@/lib/locales/en";
import { zhCN } from "@/lib/locales/zh-CN";
import { buildPortalShareUrl, parsePortalTokenFromHash } from "@/lib/portal-route";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  window.localStorage.clear();
  window.location.hash = "";
});

function jsonRes(body: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...extraHeaders,
    },
  });
}

function getHeaderCaseInsensitive(headers: HeadersInit | undefined, name: string): string | null {
  if (!headers) return null;
  const target = name.toLowerCase();
  if (headers instanceof Headers) {
    return headers.get(name);
  }
  if (Array.isArray(headers)) {
    const found = headers.find(([k]) => k.toLowerCase() === target);
    return found ? found[1] : null;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return null;
}

describe("ADR-0007 P2: PublicPortalView (S4 zero-leakage external reading portal)", () => {
  it("parses #/p/{token} cleanly, builds share URLs in hash fragment, and strips section anchors from #portal-doc/ links", () => {
    expect(parsePortalTokenFromHash("#/p/tok_abc123")).toBe("tok_abc123");
    expect(parsePortalTokenFromHash("#/p/tok_abc123?doc=guides/intro.md")).toBe("tok_abc123");
    expect(parsePortalTokenFromHash("#/spaces/sales")).toBeNull();
    expect(buildPortalShareUrl("tok_abc123", "https://box.fdbase.com")).toBe(
      "https://box.fdbase.com/#/p/tok_abc123",
    );
    expect(parsePortalInternalDocHref("#portal-doc/guides/pricing.md#tier1")).toBe(
      "guides/pricing.md",
    );
    expect(parsePortalInternalDocHref("#portal-doc/guides%2Fpricing.md#section-2")).toBe(
      "guides/pricing.md",
    );
    expect(parsePortalInternalDocHref("#portal-doc/overview.md")).toBe("overview.md");
    expect(parsePortalInternalDocHref("#portal-doc/#only-anchor")).toBeNull();
    expect(parsePortalInternalDocHref("https://fdbase.com")).toBeNull();
  });

  it("hard-locks Powered by FDBase footer, enforces header-only token, supports passcode unlock (401/429/200), doc switching, internal link navigation, zero-token search, and renders zero AI Q&A input", async () => {
    window.localStorage.setItem("fdbase-locale", "en");
    const portalToken = "secret-portal-tok-999";
    const seenRequests: Array<{
      url: string;
      tokenHeader: string | null;
      credentials?: RequestCredentials;
    }> = [];
    let unlockAttempt = 0;

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const tokenHeader = getHeaderCaseInsensitive(init?.headers, "X-Portal-Token");
      seenRequests.push({ url, tokenHeader, credentials: init?.credentials });

      if (url === "/api/v1/public/portal/meta") {
        return jsonRes({
          title: "2026 Product Handbook",
          subtitle: "External partner guide",
          space_name: "Sales Knowledge Space",
          scope_type: "space",
          scope_label: "Sales Knowledge Space",
          password_required: true,
          unlocked: false,
        });
      }

      if (url === "/api/v1/public/portal/unlock" && init?.method === "POST") {
        unlockAttempt += 1;
        const parsed =
          typeof init.body === "string" ? (JSON.parse(init.body) as { password?: string }) : {};
        if (unlockAttempt === 1) {
          return jsonRes({ code: "PORTAL_INVALID_PASSWORD", message: "invalid password" }, 401);
        }
        if (unlockAttempt === 2) {
          return jsonRes({ code: "PORTAL_RATE_LIMITED", message: "too many attempts" }, 429, {
            "Retry-After": "1",
          });
        }
        if (parsed.password === "open-sesame") {
          return jsonRes({ unlocked: true, expires_at: "2026-12-26T00:00:00Z" }, 200);
        }
        return jsonRes({ code: "PORTAL_INVALID_PASSWORD", message: "wrong" }, 401);
      }

      if (url.startsWith("/api/v1/public/portal/tree")) {
        const parsedUrl = new URL(url, "https://example.test");
        const q = parsedUrl.searchParams.get("q") ?? "";
        if (q) {
          return jsonRes({
            title: "2026 Product Handbook",
            default_doc_path: "overview.md",
            nodes: [],
            total_docs: 2,
            query: q,
            search_hits: [
              {
                path: "guides/pricing.md",
                title: "Pricing Policy",
                snippet: "Standard annual plan starts at 128,000 CNY.",
                updated_at: "2026-12-25T00:00:00Z",
              },
            ],
          });
        }
        return jsonRes({
          title: "2026 Product Handbook",
          default_doc_path: "overview.md",
          total_docs: 2,
          query: "",
          search_hits: [],
          nodes: [
            {
              path: "overview.md",
              name: "overview.md",
              title: "Overview",
              is_dir: false,
              updated_at: "2026-12-25T00:00:00Z",
            },
            {
              path: "guides",
              name: "guides",
              title: "Guides",
              is_dir: true,
              children: [
                {
                  path: "guides/pricing.md",
                  name: "pricing.md",
                  title: "Pricing Policy",
                  is_dir: false,
                  updated_at: "2026-12-25T00:00:00Z",
                },
              ],
            },
          ],
        });
      }

      if (url.startsWith("/api/v1/public/portal/doc?")) {
        const parsedUrl = new URL(url, "https://example.test");
        const docPath = parsedUrl.searchParams.get("path");
        if (docPath === "guides/pricing.md") {
          return jsonRes({
            path: "guides/pricing.md",
            title: "Pricing Policy",
            content_md: "Standard annual plan is **128,000 CNY**.",
            updated_at: "2026-12-25T00:00:00Z",
            published_version_no: 4,
          });
        }
        return jsonRes({
          path: "overview.md",
          title: "Overview",
          content_md:
            "Welcome! Check [Pricing Guide](#portal-doc/guides/pricing.md#tier1) for rates.",
          updated_at: "2026-12-25T00:00:00Z",
          published_version_no: 2,
        });
      }

      return jsonRes({ code: "NOT_FOUND" }, 404);
    }) as unknown as typeof fetch;

    const { container } = render(
      <I18nProvider>
        <PublicPortalView token={portalToken} />
      </I18nProvider>,
    );

    // 1. Locked state renders passcode card AND hard-locked Powered by FDBase footer
    await waitFor(() => {
      expect(container.querySelector('[data-slot="portal-unlock-card"]')).not.toBeNull();
    });
    const footer = container.querySelector('[data-slot="portal-powered-by"]');
    expect(footer).not.toBeNull();
    const brandLink = screen.getByRole("link", { name: /Powered by FDBase/i });
    expect(brandLink.getAttribute("href")).toBe("https://fdbase.com");

    // 2. Wrong passcode -> friendly error
    const passcodeInput = screen.getByLabelText("Enter passcode");
    fireEvent.change(passcodeInput, { target: { value: "bad-pass" } });
    fireEvent.click(screen.getByRole("button", { name: "Unlock & Read" }));
    await waitFor(() => {
      expect(screen.getByText("Incorrect passcode. Please check and try again.")).toBeTruthy();
    });

    // 3. Rate-limited (429) -> friendly Retry-After countdown message
    fireEvent.click(screen.getByRole("button", { name: "Unlock & Read" }));
    await waitFor(() => {
      expect(
        screen.getAllByText(/Too many attempts\. Please try again in 1s\./).length,
      ).toBeGreaterThanOrEqual(1);
    });

    // Wait for 1s countdown to expire, then submit valid passcode
    await waitFor(
      () => {
        const submitBtn = screen.getByRole("button", {
          name: "Unlock & Read",
        }) as HTMLButtonElement;
        expect(submitBtn.disabled).toBe(false);
      },
      { timeout: 2500 },
    );

    fireEvent.change(passcodeInput, { target: { value: "open-sesame" } });
    fireEvent.click(screen.getByRole("button", { name: "Unlock & Read" }));

    // 4. Unlocked -> renders TOC & initial Overview doc
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Overview" })).toBeTruthy();
    });
    expect(screen.getByText(/Welcome!/)).toBeTruthy();

    // 5. Internal portal link with section anchor (#portal-doc/guides/pricing.md#tier1) strips #tier1 and switches doc cleanly
    fireEvent.click(screen.getByRole("link", { name: "Pricing Guide" }));
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "Pricing Policy" })).toBeTruthy();
    });
    expect(screen.getByText(/128,000 CNY/)).toBeTruthy();
    expect(
      seenRequests.some((req) => req.url === "/api/v1/public/portal/doc?path=guides%2Fpricing.md"),
    ).toBe(true);
    expect(seenRequests.some((req) => req.url.includes("tier1"))).toBe(false);

    // 6. Zero-token full-text search calls /api/v1/public/portal/tree?q=...
    const searchInput = screen.getByLabelText("Search handbook pages");
    fireEvent.change(searchInput, { target: { value: "annual plan" } });
    await waitFor(() => {
      expect(container.querySelector('[data-slot="portal-search-results"]')).not.toBeNull();
    });
    await waitFor(() => {
      expect(screen.getByText("Search Results (1)")).toBeTruthy();
    });

    // 7. Hard-lock assertions:
    // - Powered by FDBase remains present in reading mode
    expect(container.querySelector('[data-slot="portal-powered-by"]')).not.toBeNull();
    // - Zero AI Q&A input/textarea/ask-assistant UI exists anywhere in PublicPortalView
    expect(container.querySelector("textarea")).toBeNull();
    expect(screen.queryByText(/Ask AI|AI Assistant|问 AI/i)).toBeNull();
    // - Every public portal request sent X-Portal-Token header + credentials: include and ZERO token in URL
    expect(seenRequests.length).toBeGreaterThanOrEqual(5);
    for (const req of seenRequests) {
      expect(req.url).not.toContain(portalToken);
      expect(req.tokenHeader).toBe(portalToken);
      expect(req.credentials).toBe("include");
    }
  });

  it("renders clear unavailable state when link is revoked or expired while keeping Powered by FDBase footer", async () => {
    window.localStorage.setItem("fdbase-locale", "en");
    globalThis.fetch = vi.fn(async () =>
      jsonRes({ code: "PORTAL_NOT_FOUND", message: "portal revoked" }, 404),
    ) as unknown as typeof fetch;

    const { container } = render(
      <I18nProvider>
        <PublicPortalView token="revoked-tok" />
      </I18nProvider>,
    );

    await waitFor(() => {
      expect(container.querySelector('[data-slot="portal-unavailable-card"]')).not.toBeNull();
    });
    expect(screen.getByText("Link Unavailable or Revoked")).toBeTruthy();
    expect(container.querySelector('[data-slot="portal-powered-by"]')).not.toBeNull();
    expect(screen.getByRole("link", { name: /Powered by FDBase/i })).toBeTruthy();
  });
});

describe("ADR-0007 P2: SharePortalDialog lifecycle (create, one-time copy link, passcode update & revoke)", () => {
  it("creates portal link with one-time copy URL, updates passcode, and revokes with confirmation", async () => {
    window.localStorage.setItem("fdbase-locale", "en");
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];

    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });

      if (url === "/api/v1/spaces/sales/kb/portals" && method === "GET") {
        return jsonRes({
          total: 1,
          items: [
            {
              id: "p-existing",
              target_type: "space",
              target_path: "",
              title: "Existing Help Center",
              subtitle: "",
              has_password: false,
              status: "active",
              created_at: "2026-12-20T00:00:00Z",
              updated_at: "2026-12-20T00:00:00Z",
            },
          ],
        });
      }

      if (url === "/api/v1/spaces/sales/kb/portals" && method === "POST") {
        return jsonRes(
          {
            token: "one-time-tok-xyz",
            portal: {
              id: "p-new",
              target_type: "folder",
              target_path: "pricing",
              title: "Partner Pricing Portal",
              subtitle: "",
              has_password: true,
              status: "active",
              expires_at: "2027-01-24T00:00:00Z",
              created_at: "2026-12-25T00:00:00Z",
              updated_at: "2026-12-25T00:00:00Z",
            },
          },
          201,
        );
      }

      if (url === "/api/v1/spaces/sales/kb/portals/p-existing" && method === "PATCH") {
        const patch = (body ?? {}) as { password?: string; revoked?: boolean };
        return jsonRes({
          id: "p-existing",
          target_type: "space",
          target_path: "",
          title: "Existing Help Center",
          subtitle: "",
          has_password: Boolean(patch.password),
          status: patch.revoked ? "revoked" : "active",
          revoked_at: patch.revoked ? "2026-12-25T10:00:00Z" : undefined,
          created_at: "2026-12-20T00:00:00Z",
          updated_at: "2026-12-25T10:00:00Z",
        });
      }

      return jsonRes({ code: "NOT_FOUND" }, 404);
    }) as unknown as typeof fetch;

    render(
      <I18nProvider>
        <SharePortalDialog
          open={true}
          spaceSlug="sales"
          spaceName="Sales Knowledge Space"
          folderPath="pricing"
          onClose={vi.fn()}
        />
      </I18nProvider>,
    );

    // 1. Existing portal link appears
    await waitFor(() => {
      expect(screen.getByText("Existing Help Center")).toBeTruthy();
    });

    // 2. Fill L0 <= 4 fields and create a folder-scoped portal link
    fireEvent.change(screen.getByLabelText("Portal Title"), {
      target: { value: "Partner Pricing Portal" },
    });
    fireEvent.change(screen.getByLabelText("Access Passcode (Optional)"), {
      target: { value: "partner-2026" },
    });
    fireEvent.click(screen.getByRole("radio", { name: "30 days" }));
    fireEvent.click(screen.getByRole("button", { name: "Create Portal Link" }));

    // 3. One-time copyable URL banner + Preview in New Tab appear
    const expectedUrl = `${window.location.origin}/#/p/one-time-tok-xyz`;
    await waitFor(() => {
      expect(screen.getByText(expectedUrl)).toBeTruthy();
    });
    expect(screen.getByRole("button", { name: "Copy Link" })).toBeTruthy();
    const previewLink = screen.getByRole("link", { name: "Preview in New Tab" });
    expect(previewLink.getAttribute("href")).toBe(expectedUrl);

    const postCall = calls.find((c) => c.method === "POST");
    expect(postCall?.body).toEqual({
      target_type: "folder",
      target_path: "pricing",
      title: "Partner Pricing Portal",
      password: "partner-2026",
      expires_in_days: 30,
    });

    // 4. Update passcode on existing portal
    const editButtons = screen.getAllByRole("button", { name: "Change Passcode" });
    fireEvent.click(editButtons[editButtons.length - 1]!);
    const newPassInput = screen.getByLabelText("Enter new passcode (leave empty to remove)");
    fireEvent.change(newPassInput, { target: { value: "rotated-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Passcode" }));

    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.method === "PATCH" &&
            c.url === "/api/v1/spaces/sales/kb/portals/p-existing" &&
            (c.body as { password?: string })?.password === "rotated-secret",
        ),
      ).toBe(true);
    });

    // 5. Revoke existing portal with confirmation dialog
    const revokeButtons = screen.getAllByRole("button", { name: "Revoke" });
    fireEvent.click(revokeButtons[revokeButtons.length - 1]!);
    await waitFor(() => {
      expect(screen.getByText("Revoke this public portal link?")).toBeTruthy();
    });
    fireEvent.click(screen.getByRole("button", { name: "Revoke Link" }));

    await waitFor(() => {
      expect(screen.getByText("Revoked")).toBeTruthy();
    });
    expect(
      calls.some(
        (c) =>
          c.method === "PATCH" &&
          c.url === "/api/v1/spaces/sales/kb/portals/p-existing" &&
          (c.body as { revoked?: boolean })?.revoked === true,
      ),
    ).toBe(true);
  });

  it("enforces 100% zh-CN/en parity and L0 zero-jargon across all kbLiving.portal.* dictionary keys", () => {
    const portalKeys = Object.keys(zhCN).filter((k) => k.startsWith("kbLiving.portal.")) as Array<
      keyof typeof zhCN
    >;
    expect(portalKeys.length).toBeGreaterThanOrEqual(40);

    const forbiddenJargonRe =
      /\b(Git|Repo|Branch|Commit|Slug|Token|ACL|RAG|CAS|SHA256|WOPI|README\.md|fdb:\/\/)\b/i;
    for (const key of portalKeys) {
      const zhVal = zhCN[key];
      const enVal = en[key];
      expect(typeof zhVal === "string" && zhVal.trim().length > 0).toBe(true);
      expect(typeof enVal === "string" && enVal.trim().length > 0).toBe(true);
      expect(forbiddenJargonRe.test(zhVal)).toBe(false);
      expect(forbiddenJargonRe.test(enVal)).toBe(false);
    }
  });
});
