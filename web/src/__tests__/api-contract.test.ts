import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { ApiError, api, isAbortError } from "../api.ts";

interface CapturedCall {
  url: string;
  init?: RequestInit;
}

const originalFetch = globalThis.fetch;

function mockFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): CapturedCall[] {
  const calls: CapturedCall[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push({ url, init });
    return handler(url, init);
  }) as typeof fetch;
  return calls;
}

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("api.ts client contract & M6 endpoints", () => {
  it("always sends credentials: 'include', sets JSON Content-Type for bodies, and handles 204/empty bodies", async () => {
    const calls = mockFetch((url) => {
      if (url === "/api/v1/auth/me") {
        return jsonResponse({
          user: { id: "u1", username: "admin", display_name: "Admin", role: "owner" },
          org: { id: "o1", name: "Acme", mode: "enterprise", base_currency: "USD" },
        });
      }
      if (url === "/api/v1/auth/logout") {
        return new Response(null, { status: 204 });
      }
      return new Response("", { status: 200 });
    });

    await api.getMe();
    await api.logout();
    await api.login({ username: "admin", password: "secret" });

    assert.equal(calls.length, 3);
    assert.equal(calls[0].url, "/api/v1/auth/me");
    assert.equal(calls[0].init?.credentials, "include");
    const getHeaders = calls[0].init?.headers as Record<string, string> | undefined;
    assert.equal(getHeaders?.["Content-Type"], undefined);

    assert.equal(calls[1].url, "/api/v1/auth/logout");
    assert.equal(calls[1].init?.method, "POST");
    assert.equal(calls[1].init?.credentials, "include");

    assert.equal(calls[2].url, "/api/v1/auth/login");
    assert.equal(calls[2].init?.method, "POST");
    assert.equal(calls[2].init?.credentials, "include");
    const postHeaders = calls[2].init?.headers as Record<string, string> | undefined;
    assert.equal(postHeaders?.["Content-Type"], "application/json");
  });

  it("normalizes structured JSON, validation errors, plain text, and empty HTTP errors into ApiError", async () => {
    mockFetch((url) => {
      if (url.includes("/detail")) {
        return jsonResponse(
          { detail: "Space local_only blocks public cloud", title: "Forbidden" },
          403,
        );
      }
      if (url.includes("/errors")) {
        return jsonResponse({ errors: [{ message: "slug must match ^[a-z0-9-]+$" }] }, 422);
      }
      if (url.includes("/text")) {
        return new Response("upstream timeout", { status: 504 });
      }
      return new Response("", { status: 500 });
    });

    await assert.rejects(
      () =>
        api.createAssetStore("detail", {
          name: "g",
          provider: "gdrive",
          role: "primary",
          root_ref: "/",
        }),
      (err: unknown) =>
        err instanceof ApiError &&
        err.status === 403 &&
        err.message === "Space local_only blocks public cloud" &&
        err.detail === "Space local_only blocks public cloud",
    );

    await assert.rejects(
      () =>
        api.createAssetStore("errors", {
          name: "g",
          provider: "s3",
          role: "primary",
          root_ref: "/",
        }),
      (err: unknown) =>
        err instanceof ApiError &&
        err.status === 422 &&
        err.message === "slug must match ^[a-z0-9-]+$",
    );

    await assert.rejects(
      () =>
        api.createAssetStore("text", { name: "g", provider: "s3", role: "primary", root_ref: "/" }),
      (err: unknown) =>
        err instanceof ApiError && err.status === 504 && err.message === "upstream timeout",
    );

    await assert.rejects(
      () =>
        api.createAssetStore("empty", {
          name: "g",
          provider: "s3",
          role: "primary",
          root_ref: "/",
        }),
      (err: unknown) => err instanceof ApiError && err.status === 500 && err.message === "HTTP 500",
    );
  });

  it("handles M6 /api/v1/extensions with slot normalization and empty/null array fallbacks", async () => {
    let callCount = 0;
    const calls = mockFetch(() => {
      callCount += 1;
      if (callCount === 1) {
        return jsonResponse({
          items: [
            { id: "mod-dev-studio", name: "Dev Studio", version: "1.0.0", status: "healthy" },
          ],
        });
      }
      return jsonResponse({ items: null });
    });

    const first = await api.listExtensions();
    assert.equal(calls[0].url, "/api/v1/extensions");
    assert.equal(calls[0].init?.credentials, "include");
    assert.equal(first.length, 1);
    assert.deepEqual(first[0].slots, []);

    const second = await api.listExtensions();
    assert.deepEqual(second, []);
  });

  it("handles M6 backlinks & comments paths, encoding, inbound/outbound partitioning, and safe empty fallbacks", async () => {
    const calls = mockFetch((url) => {
      if (url.includes("/backlinks?")) {
        if (url.includes("structured")) {
          return jsonResponse({
            uri: "fdb://org-all/file/structured.md",
            inbound: [
              {
                id: "b1",
                from_uri: "fdb://org-all/file/a.md",
                to_uri: "fdb://org-all/file/structured.md",
              },
            ],
          });
        }
        return jsonResponse({
          items: [
            {
              id: "b2",
              from_uri: "fdb://org-all/file/src.md",
              to_uri: "fdb://org-all/file/target.md",
            },
            {
              id: "b3",
              from_uri: "fdb://org-all/file/other.md",
              to_uri: "fdb://org-all/file/src.md",
            },
          ],
        });
      }
      if (url.includes("/comments?")) {
        return jsonResponse({
          items: [{ id: "c1", target_uri: "fdb://org-all/file/src.md", body_md: "LGTM @alice" }],
        });
      }
      return jsonResponse({ items: null });
    });

    const structured = await api.listBacklinks("org-all", "fdb://org-all/file/structured.md");
    assert.equal(
      calls[0].url,
      "/api/v1/spaces/org-all/backlinks?uri=fdb%3A%2F%2Forg-all%2Ffile%2Fstructured.md",
    );
    assert.equal(structured.inbound.length, 1);
    assert.deepEqual(structured.outbound, []);

    const flat = await api.listBacklinks("org-all", "fdb://org-all/file/src.md");
    assert.equal(flat.outbound.length, 1);
    assert.equal(flat.outbound[0].id, "b2");
    assert.equal(flat.inbound.length, 1);
    assert.equal(flat.inbound[0].id, "b3");

    const comments = await api.listComments("org-all", "fdb://org-all/file/src.md");
    assert.equal(
      calls[2].url,
      "/api/v1/spaces/org-all/comments?uri=fdb%3A%2F%2Forg-all%2Ffile%2Fsrc.md",
    );
    assert.equal(comments.length, 1);
    assert.deepEqual(comments[0].mentions, []);
  });

  it("handles M6 asset-stores, sync stats fallback, and asset-conflicts empty safety", async () => {
    const calls = mockFetch((url) => {
      if (url.endsWith("/asset-stores")) return jsonResponse({});
      if (url.endsWith("/sync")) {
        return jsonResponse({
          run: {
            id: "run-1",
            status: "succeeded",
            stats: { files_synced: 4, conflicts_created: 1 },
          },
        });
      }
      if (url.endsWith("/asset-conflicts")) return jsonResponse(null);
      return jsonResponse({});
    });

    const stores = await api.listAssetStores("ops space");
    assert.equal(calls[0].url, "/api/v1/spaces/ops%20space/asset-stores");
    assert.deepEqual(stores, []);

    const syncRun = await api.syncAssetStore("store/1");
    assert.equal(calls[1].url, "/api/v1/asset-stores/store%2F1/sync");
    assert.equal(calls[1].init?.method, "POST");
    assert.equal(syncRun.files_synced, 4);
    assert.equal(syncRun.conflicts_created, 1);

    const conflicts = await api.listAssetConflicts("org-all");
    assert.equal(calls[2].url, "/api/v1/spaces/org-all/asset-conflicts");
    assert.deepEqual(conflicts, []);
  });

  it("handles M6 apps listing, creation, publish, and 1-second rollback paths & defaults", async () => {
    const calls = mockFetch((url, init) => {
      if (url === "/api/v1/apps" && !init?.method) {
        return jsonResponse({
          items: [{ id: "app-1", slug: "quote-board", kind: "view_app", version: "v1.0.0" }],
        });
      }
      if (url === "/api/v1/apps/app-1/rollback") {
        return jsonResponse({
          app: { id: "app-1", slug: "quote-board", kind: "view_app", current_version: "v1.0.0" },
        });
      }
      return jsonResponse({ items: [] });
    });

    const apps = await api.listApps();
    assert.equal(calls[0].url, "/api/v1/apps");
    assert.equal(apps.length, 1);
    assert.equal(apps[0].name, "quote-board");
    assert.equal(apps[0].current_version, "v1.0.0");
    assert.deepEqual(apps[0].releases, []);

    const rolled = await api.rollbackApp("app-1", { target_version: "v1.0.0" });
    assert.equal(calls[1].url, "/api/v1/apps/app-1/rollback");
    assert.equal(calls[1].init?.method, "POST");
    assert.equal(calls[1].init?.credentials, "include");
    assert.equal(calls[1].init?.body, JSON.stringify({ target_version: "v1.0.0" }));
    assert.equal(rolled.current_version, "v1.0.0");
    assert.deepEqual(rolled.releases, []);
  });

  it("handles M6 erp-connectors listing & read-only SQL query row normalization", async () => {
    const calls = mockFetch((url) => {
      if (url === "/api/v1/erp-connectors") {
        return jsonResponse({ items: [{ id: "erp-1", slug: "sap-ro", driver: "postgres" }] });
      }
      if (url === "/api/v1/erp-connectors/erp-1/query") {
        return jsonResponse({
          rows: [
            { sku: "SKU-1", qty: 12 },
            { sku: "SKU-2", qty: 30 },
          ],
          duration_ms: 8,
        });
      }
      return jsonResponse({});
    });

    const connectors = await api.listERPConnectors();
    assert.equal(calls[0].url, "/api/v1/erp-connectors");
    assert.equal(connectors.length, 1);
    assert.deepEqual(connectors[0].allowed_tables, []);

    const result = await api.queryERPConnector("erp-1", "SELECT sku, qty FROM orders LIMIT 2");
    assert.equal(calls[1].url, "/api/v1/erp-connectors/erp-1/query");
    assert.equal(calls[1].init?.method, "POST");
    assert.deepEqual(result.columns, ["sku", "qty"]);
    assert.deepEqual(result.rows, [
      ["SKU-1", 12],
      ["SKU-2", 30],
    ]);
    assert.equal(result.row_count, 2);
  });

  it("handles M6 sqpkg export/import paths, filename extraction, FormData upload, and security gate errors", async () => {
    const calls = mockFetch((url) => {
      if (url.endsWith("/sqpkg/export")) {
        return new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04]), {
          status: 200,
          headers: {
            "Content-Type": "application/zip",
            "Content-Disposition": 'attachment; filename="trade-kit.sqpkg.zip"',
          },
        });
      }
      if (url.includes("/spaces/blocked/sqpkg/import")) {
        return jsonResponse({ detail: "binary executable rejected: ELF header detected" }, 400);
      }
      return new Response("", { status: 200 });
    });

    const exported = await api.exportSqpkg("org-all");
    assert.equal(calls[0].url, "/api/v1/spaces/org-all/sqpkg/export");
    assert.equal(calls[0].init?.method, "POST");
    assert.equal(calls[0].init?.credentials, "include");
    assert.equal(exported.filename, "trade-kit.sqpkg.zip");
    assert.equal(exported.blob.size, 4);

    const file = new File([new Uint8Array([1, 2, 3])], "starter.sqpkg.zip", {
      type: "application/zip",
    });
    const imported = await api.importSqpkg("org-all", file);
    assert.equal(calls[1].url, "/api/v1/spaces/org-all/sqpkg/import");
    assert.equal(calls[1].init?.method, "POST");
    assert.equal(calls[1].init?.credentials, "include");
    assert.ok(calls[1].init?.body instanceof FormData);
    assert.deepEqual(imported, { imported: true, safe: true });

    await assert.rejects(
      () => api.importSqpkg("blocked", file),
      (err: unknown) =>
        err instanceof ApiError &&
        err.status === 400 &&
        err.message.includes("binary executable rejected"),
    );
  });

  it("handles P1 testAssetStoreConnection endpoint encoding, normalization, and error states", async () => {
    const calls = mockFetch((url) => {
      if (url.includes("/asset-stores/store-ok/test")) {
        return jsonResponse({
          ok: true,
          provider: "s3",
          latency_ms: 37,
          message: "HEAD /fdbase-assets 200 OK",
        });
      }
      if (url.includes("/asset-stores/store-wrapped/test")) {
        return jsonResponse({
          result: {
            connected: false,
            latency_ms: 120,
            error: "PROPFIND 401 Unauthorized",
          },
        });
      }
      return jsonResponse({ detail: "store not found" }, 404);
    });

    const okRes = await api.testAssetStoreConnection("ops space", "store-ok");
    assert.equal(calls[0].url, "/api/v1/spaces/ops%20space/asset-stores/store-ok/test");
    assert.equal(calls[0].init?.method, "POST");
    assert.equal(calls[0].init?.credentials, "include");
    assert.equal(okRes.ok, true);
    assert.equal(okRes.connected, true);
    assert.equal(okRes.latency_ms, 37);
    assert.equal(okRes.message, "HEAD /fdbase-assets 200 OK");

    const failRes = await api.testAssetStoreConnection("org-all", "store-wrapped");
    assert.equal(calls[1].url, "/api/v1/spaces/org-all/asset-stores/store-wrapped/test");
    assert.equal(failRes.ok, false);
    assert.equal(failRes.connected, false);
    assert.equal(failRes.latency_ms, 120);
    assert.equal(failRes.error, "PROPFIND 401 Unauthorized");

    await assert.rejects(
      () => api.testAssetStoreConnection("org-all", "missing-id"),
      (err: unknown) =>
        err instanceof ApiError && err.status === 404 && err.message === "store not found",
    );
  });

  it("handles P1 transcribeMeetingAudio via both multipart FormData and JSON/base64 payloads", async () => {
    const calls = mockFetch((url, init) => {
      if (url.includes("/spaces/blocked/meetings/transcribe")) {
        return jsonResponse({ detail: "consent_ack is required" }, 400);
      }
      if (init?.body instanceof FormData) {
        return jsonResponse({
          meeting: {
            id: "mtg-mp-1",
            title: "Q2 Audio Kickoff",
            source: "audio_ingest",
            transcript_md: "[00:00] Speaker 1: Hello",
            retention_policy: "burn_24h",
          },
        });
      }
      return jsonResponse({
        id: "mtg-json-2",
        title: "Voice Memo",
        source: "audio_ingest",
        transcript_md: "[00:01] Confirmed pricing",
      });
    });

    const audioFile = new File([new Uint8Array([0x49, 0x44, 0x33])], "kickoff.mp3", {
      type: "audio/mpeg",
    });
    const multipartMeeting = await api.transcribeMeetingAudio("sales team", {
      title: "Q2 Audio Kickoff",
      file: audioFile,
      language: "zh",
      user_notes_md: "- Confirm FOB terms",
      consent_ack: true,
      retention_policy: "burn_24h",
    });

    assert.equal(calls[0].url, "/api/v1/spaces/sales%20team/meetings/transcribe");
    assert.equal(calls[0].init?.method, "POST");
    assert.equal(calls[0].init?.credentials, "include");
    const formBody = calls[0].init?.body;
    assert.ok(formBody instanceof FormData);
    assert.equal(formBody.get("title"), "Q2 Audio Kickoff");
    assert.equal(formBody.get("language"), "zh");
    assert.equal(formBody.get("consent_ack"), "true");
    assert.equal(multipartMeeting.id, "mtg-mp-1");
    assert.equal(multipartMeeting.user_notes_md, "");
    assert.deepEqual(multipartMeeting.action_items, []);

    const jsonMeeting = await api.transcribeMeetingAudio("org-all", {
      title: "Voice Memo",
      filename: "memo.wav",
      audio_base64: "UklGRg==",
      mime_type: "audio/wav",
      consent_ack: true,
    });

    assert.equal(calls[1].url, "/api/v1/spaces/org-all/meetings/transcribe");
    assert.equal(calls[1].init?.method, "POST");
    assert.equal(calls[1].init?.credentials, "include");
    assert.equal(typeof calls[1].init?.body, "string");
    const parsedBody = JSON.parse(calls[1].init?.body as string) as Record<string, unknown>;
    assert.equal(parsedBody.audio_base64, "UklGRg==");
    assert.equal(parsedBody.retention_policy, "keep");
    assert.equal(jsonMeeting.id, "mtg-json-2");
    assert.equal(jsonMeeting.retention_policy, "keep");

    await assert.rejects(
      () =>
        api.transcribeMeetingAudio("blocked", {
          title: "Unconsented",
          audio_base64: "AAAA",
          consent_ack: false,
        }),
      (err: unknown) =>
        err instanceof ApiError &&
        err.status === 400 &&
        err.message.includes("consent_ack is required"),
    );
  });

  it("handles P2 buildL2App, deployL3App, and getAppLogs paths, SSE URL, and null-safety", async () => {
    const calls = mockFetch((url) => {
      if (url.endsWith("/build-l2")) {
        return jsonResponse({
          result: {
            app_id: "app/1",
            slug: "quote-l2",
            version: "v1.2.0",
            sha256: "abcdef123456",
            size_bytes: 2048,
            builder: "builtin",
            files: null,
          },
        });
      }
      if (url.endsWith("/deploy-l3")) {
        return jsonResponse({
          app_id: "app/1",
          version: "v2.0.0",
          active_version: "v2.0.0",
          previous_active_version: "v1.2.0",
          slot: "green",
          stage: "active",
          health_passed: true,
        });
      }
      if (url.includes("/apps/empty-logs/logs")) {
        return jsonResponse({ items: null });
      }
      if (url.endsWith("/logs")) {
        return jsonResponse({
          items: [
            {
              seq: 1,
              app_id: "app/1",
              level: "info",
              stage: "health_checking",
              message: "GET /healthz 200 OK",
              timestamp: "2026-12-17T10:00:00Z",
            },
          ],
        });
      }
      return jsonResponse({});
    });

    const buildRes = await api.buildL2App("app/1", {
      version: "v1.2.0",
      entry_html: "<h1>Hello</h1>",
      script_js: "console.log('ok')",
      styles_css: "body { margin: 0; }",
    });
    assert.equal(calls[0].url, "/api/v1/apps/app%2F1/build-l2");
    assert.equal(calls[0].init?.method, "POST");
    assert.equal(calls[0].init?.credentials, "include");
    assert.equal(buildRes.entry_url, "/apps/quote-l2/");
    assert.equal(buildRes.builder, "builtin");
    assert.deepEqual(buildRes.files, []);

    const deployRes = await api.deployL3App("app/1", {
      version: "v2.0.0",
      image: "ghcr.io/fdbase/quote:v2.0.0",
      healthcheck_path: "/healthz",
    });
    assert.equal(calls[1].url, "/api/v1/apps/app%2F1/deploy-l3");
    assert.equal(calls[1].init?.method, "POST");
    assert.equal(deployRes.slot, "green");
    assert.equal(deployRes.healthy, true);
    assert.equal(deployRes.previous_active_version, "v1.2.0");

    const logs = await api.getAppLogs("app/1");
    assert.equal(calls[2].url, "/api/v1/apps/app%2F1/logs");
    assert.equal(logs.length, 1);
    assert.equal(logs[0].stage, "health_checking");

    const emptyLogs = await api.getAppLogs("empty-logs");
    assert.deepEqual(emptyLogs, []);
    assert.equal(api.getAppLogsStreamUrl("app/1"), "/api/v1/apps/app%2F1/logs?stream=1");
    assert.equal(api.getAppSandboxUrl("quote-l2"), "/apps/quote-l2/");
  });

  it("handles P2 OIDC providers public/admin listing, upsert, delete, and empty/null safety", async () => {
    const calls = mockFetch((url, init) => {
      if (url === "/api/v1/auth/oidc/providers" && !init?.method) {
        return jsonResponse({
          items: [{ slug: "okta", display_name: "Okta Corp", enabled: true }],
        });
      }
      if (url === "/api/v1/auth/oidc/providers?all=1") {
        return jsonResponse({ items: null });
      }
      if (url === "/api/v1/auth/oidc/providers" && init?.method === "POST") {
        return jsonResponse({
          provider: {
            slug: "keycloak",
            display_name: "Keycloak SSO",
            issuer_url: "https://idp.example.com/realms/main",
            client_id: "fdbase-web",
            has_client_secret: true,
            auto_provision: true,
            enabled: true,
          },
        });
      }
      if (url === "/api/v1/auth/oidc/providers/keycloak" && init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      return jsonResponse({});
    });

    const publicList = await api.listPublicOIDCProviders();
    assert.equal(calls[0].url, "/api/v1/auth/oidc/providers");
    assert.equal(publicList.length, 1);
    assert.equal(publicList[0].login_url, "/api/v1/auth/oidc/okta/login");
    assert.deepEqual(publicList[0].scopes, []);

    const adminList = await api.listPublicOIDCProviders(true);
    assert.equal(calls[1].url, "/api/v1/auth/oidc/providers?all=1");
    assert.deepEqual(adminList, []);

    const saved = await api.upsertOIDCProvider({
      slug: "keycloak",
      display_name: "Keycloak SSO",
      issuer_url: "https://idp.example.com/realms/main",
      client_id: "fdbase-web",
      client_secret: "top-secret",
      auto_provision: true,
      enabled: true,
    });
    assert.equal(calls[2].url, "/api/v1/auth/oidc/providers");
    assert.equal(calls[2].init?.method, "POST");
    assert.equal(saved.has_client_secret, true);
    assert.equal(saved.login_url, "/api/v1/auth/oidc/keycloak/login");

    await api.deleteOIDCProvider("keycloak");
    assert.equal(calls[3].url, "/api/v1/auth/oidc/providers/keycloak");
    assert.equal(calls[3].init?.method, "DELETE");
  });

  it("handles P2 PG17 backups list, create, verify, dry-run-restore, and null-safety", async () => {
    const calls = mockFetch((url, init) => {
      if (url === "/api/v1/ops/backups" && !init?.method) {
        return jsonResponse({ items: null });
      }
      if (url === "/api/v1/ops/backups" && init?.method === "POST") {
        return jsonResponse({
          backup: {
            id: "bkp-20261217",
            label: "pre-release",
            sha256: "deadbeef1234",
            size_bytes: 4096,
            table_count: 14,
            created_at: "2026-12-17T10:00:00Z",
          },
        });
      }
      if (url === "/api/v1/ops/backups/bkp-20261217/verify") {
        return jsonResponse({
          id: "bkp-20261217",
          valid: true,
          sha256_match: true,
          size_bytes: 4096,
          table_count: 14,
        });
      }
      if (url === "/api/v1/ops/backups/bkp-20261217/dry-run-restore") {
        return jsonResponse({
          id: "bkp-20261217",
          compatible: true,
          backup_pg_major: 17,
          tables_to_restore: ["users", "spaces"],
          warnings: null,
        });
      }
      return jsonResponse({});
    });

    const empty = await api.listBackups();
    assert.equal(calls[0].url, "/api/v1/ops/backups");
    assert.deepEqual(empty, []);

    const created = await api.createBackup("pre-release");
    assert.equal(calls[1].url, "/api/v1/ops/backups");
    assert.equal(calls[1].init?.method, "POST");
    assert.equal(created.id, "bkp-20261217");
    assert.equal(created.size_bytes, 4096);

    const verified = await api.verifyBackup("bkp-20261217");
    assert.equal(calls[2].url, "/api/v1/ops/backups/bkp-20261217/verify");
    assert.equal(calls[2].init?.method, "POST");
    assert.equal(verified.valid, true);
    assert.equal(verified.sha256_match, true);

    const dryRun = await api.dryRunRestoreBackup("bkp-20261217");
    assert.equal(calls[3].url, "/api/v1/ops/backups/bkp-20261217/dry-run-restore");
    assert.equal(calls[3].init?.method, "POST");
    assert.equal(dryRun.compatible, true);
    assert.equal(dryRun.pg_version, "PG17");
    assert.deepEqual(dryRun.tables, ["users", "spaces"]);
    assert.equal(dryRun.table_count, 2);
    assert.deepEqual(dryRun.warnings, []);
  });

  it("handles P2 lazy NetMesh status & PUT configuration without echoing auth_key", async () => {
    const calls = mockFetch((url, init) => {
      if (url === "/api/v1/ops/netmesh" && !init?.method) {
        return jsonResponse({});
      }
      if (url === "/api/v1/ops/netmesh" && init?.method === "PUT") {
        return jsonResponse({
          enabled: true,
          state: "connected",
          control_url: "https://headscale.corp.internal",
          hostname: "fdbase-hq",
          magic_dns: "fdbase-hq.tailnet.ts.net",
          tailnet_ips: ["100.64.0.10"],
          has_auth_key: true,
        });
      }
      return jsonResponse({});
    });

    const initial = await api.getNetMeshStatus();
    assert.equal(calls[0].url, "/api/v1/ops/netmesh");
    assert.equal(initial.enabled, false);
    assert.equal(initial.status, "disabled");
    assert.equal(initial.has_auth_key, false);
    assert.equal(initial.zero_overhead, true);

    const configured = await api.configureNetMesh({
      enabled: true,
      control_url: "https://headscale.corp.internal",
      hostname: "fdbase-hq",
      auth_key: "tskey-auth-secret",
    });
    assert.equal(calls[1].url, "/api/v1/ops/netmesh");
    assert.equal(calls[1].init?.method, "PUT");
    assert.equal(calls[1].init?.credentials, "include");
    assert.equal(configured.enabled, true);
    assert.equal(configured.status, "connected");
    assert.equal(configured.magic_dns, "fdbase-hq.tailnet.ts.net");
    assert.equal(configured.tailscale_ip, "100.64.0.10");
    assert.equal(configured.has_auth_key, true);
  });

  it("handles Unified Intelligence Fabric gateway catalog, parse-paste, probe, discover, patch, alias delete, runtimes, enroll, and frozen error envelopes", async () => {
    const calls = mockFetch((url, init) => {
      if (url.startsWith("/api/v1/gateway/catalog")) {
        return jsonResponse({
          items: [
            {
              slug: "deepseek",
              name: "DeepSeek",
              name_zh: "DeepSeek",
              region: "cn",
              group: "domestic",
              tier: "curated",
              protocol: "openai",
              base_url: "https://api.deepseek.com/v1",
              pricing_currency: "CNY",
              is_local: false,
              icon_path: "/provider-icons/deepseek.webp",
              icon_tone: "color",
              icon_frame: "none",
              sample_models: ["deepseek-chat"],
            },
          ],
          total: 226,
          curated_count: 54,
        });
      }
      if (url === "/api/v1/gateway/providers/parse-paste") {
        return jsonResponse({
          format: "curl",
          provider_slug: "anthropic",
          provider_name: "Anthropic",
          protocol: "anthropic",
          base_url: "https://api.anthropic.com",
          model: "claude-sonnet-4-6",
          has_api_key: true,
          api_key_masked: "sk-***9999",
          key_count: 1,
        });
      }
      if (url === "/api/v1/gateway/providers/probe") {
        return jsonResponse(
          {
            ok: false,
            code: "PROBE_REDIRECT",
            message: "cross-origin redirect blocked",
            params: { host: "evil.example" },
            detail: "302 redirect rejected",
          },
          502,
        );
      }
      if (url === "/api/v1/gateway/providers/prov-1/probe") {
        return jsonResponse({
          ok: true,
          provider_id: "prov-1",
          protocol: "openai",
          model: "deepseek-chat",
          target_url: "https://api.deepseek.com/v1/chat/completions",
          status_code: 200,
          latency_ms: 215,
          health_status: "healthy",
          message: "ok",
        });
      }
      if (url === "/api/v1/gateway/providers/discover") {
        return jsonResponse({
          ok: true,
          protocol: "openai",
          target_url: "https://api.deepseek.com/v1/models",
          latency_ms: 88,
          models: [{ id: "deepseek-chat", owned_by: "deepseek" }],
        });
      }
      if (url === "/api/v1/gateway/providers/prov-1/discover") {
        return jsonResponse({
          ok: true,
          provider_id: "prov-1",
          protocol: "openai",
          target_url: "https://api.deepseek.com/v1/models",
          latency_ms: 91,
          models: [{ id: "deepseek-reasoner" }],
        });
      }
      if (url === "/api/v1/gateway/providers/prov-1" && init?.method === "PATCH") {
        return jsonResponse({
          id: "prov-1",
          slug: "deepseek",
          name: "DeepSeek Prod",
          protocol: "openai",
          pricing_currency: "CNY",
          base_url: "https://api.deepseek.com/v1",
          is_local: false,
          enabled: true,
          revision: 3,
        });
      }
      if (url === "/api/v1/gateway/aliases/vision" && init?.method === "DELETE") {
        return jsonResponse({ deleted: "vision" });
      }
      if (url.startsWith("/api/v1/runtimes")) {
        return jsonResponse({
          model_policy: "any",
          items: [
            {
              engine: "pi",
              display_name: "Pi RPC",
              protocol: "pi-rpc",
              billing_mode: "byok_api",
              locality: "server_process",
              available: true,
              auth_ready: true,
              allowed_in_space: true,
              capabilities: {
                engine: "pi",
                display_name: "Pi RPC",
                protocol: "pi-rpc",
                billing_mode: "byok_api",
                supports_streaming: true,
                supports_steer: true,
                supports_fork: true,
                supports_hitl: true,
                supports_local_only: true,
                locality: "server_process",
              },
            },
          ],
          local_models: [
            {
              engine: "ollama",
              base_url: "http://127.0.0.1:11434/v1",
              protocol: "openai",
              status: "online",
              latency_ms: 14,
              models: ["qwen3:14b"],
            },
          ],
        });
      }
      if (url === "/api/v1/compute-nodes/enroll" && init?.method === "POST") {
        return jsonResponse(
          {
            node: {
              id: "node-1",
              slug: "macbook-pro",
              name: "MacBook Pro",
              kind: "electron_local",
              runtime_driver: "local",
              max_slots: 4,
              active_slots: 0,
              status: "offline",
            },
            node_token: "fdbnode_live_secret_once",
            ws_path: "/api/v1/compute-nodes/macbook-pro/ws",
          },
          201,
        );
      }
      return jsonResponse({});
    });

    const cat = await api.searchGatewayCatalog({ q: "deep", region: "cn", limit: 20 });
    assert.equal(calls[0].url, "/api/v1/gateway/catalog?q=deep&region=cn&limit=20");
    assert.equal(cat.total, 226);
    assert.equal(cat.curated_count, 54);
    assert.equal(cat.items[0].slug, "deepseek");

    const parsed = await api.parseGatewayPaste("curl https://api.anthropic.com/v1/messages");
    assert.equal(parsed.provider_slug, "anthropic");
    assert.equal(parsed.key_count, 1);

    await assert.rejects(
      () =>
        api.probeGatewayDraft({
          protocol: "anthropic",
          base_url: "https://evil.example",
          api_key: "sk-ant-test",
          model: "claude-sonnet-4-6",
        }),
      (err: unknown) =>
        err instanceof ApiError &&
        err.status === 502 &&
        err.code === "PROBE_REDIRECT" &&
        err.params?.host === "evil.example",
    );

    const probeSaved = await api.probeGatewayProvider("prov-1", "deepseek-chat");
    assert.equal(probeSaved.ok, true);
    assert.equal(probeSaved.latency_ms, 215);

    const discDraft = await api.discoverGatewayDraft({
      protocol: "openai",
      base_url: "https://api.deepseek.com/v1",
      api_key: "sk-test",
    });
    assert.equal(discDraft.models[0].id, "deepseek-chat");

    const discSaved = await api.discoverGatewayProvider("prov-1");
    assert.equal(discSaved.models[0].id, "deepseek-reasoner");

    const updated = await api.updateGatewayProvider("prov-1", {
      name: "DeepSeek Prod",
      expected_revision: 2,
    });
    assert.equal(updated.revision, 3);

    const deleted = await api.deleteGatewayAlias("vision");
    assert.equal(deleted.deleted, "vision");

    const runtimes = await api.listRuntimes({ spaceSlug: "ops" });
    assert.equal(runtimes.items[0].engine, "pi");
    assert.equal(runtimes.local_models[0].engine, "ollama");

    const enrolled = await api.enrollComputeNode({
      slug: "macbook-pro",
      name: "MacBook Pro",
      scope: "personal",
      kind: "electron_local",
      transport: "reverse_ws",
      max_slots: 4,
    });
    assert.equal(enrolled.node_token, "fdbnode_live_secret_once");
    assert.equal(enrolled.ws_path, "/api/v1/compute-nodes/macbook-pro/ws");
  });

  it("forwards AbortSignal on read/search hot paths, detects AbortError, preserves pending_approvals & workflow latest_run", async () => {
    const controller = new AbortController();
    const calls = mockFetch((url) => {
      if (url.startsWith("/api/v1/search")) {
        return jsonResponse({ query: "q", items: [], total: 0 });
      }
      if (url.startsWith("/api/v1/audit/impact-summary")) {
        return jsonResponse({
          docs_processed: 7,
          exceptions_blocked: 2,
          approvals_decided: 4,
          pending_approvals: 3,
          estimated_hours_saved: 5.5,
        });
      }
      if (url.startsWith("/api/v1/spaces/ops/workflows")) {
        return jsonResponse({
          items: [
            {
              id: "wf-1",
              name: "Quote Gate",
              trigger_type: "manual",
              enabled: true,
              steps: [],
              latest_run: {
                id: "run-1",
                status: "waiting_approval",
                started_at: "2026-12-20T00:00:00Z",
              },
            },
          ],
        });
      }
      return jsonResponse({});
    });

    await api.globalSearch("invoice", { limit: 12, signal: controller.signal });
    const impact = await api.getImpactSummary(7, { signal: controller.signal });
    const wfs = await api.listWorkflows("ops", { signal: controller.signal });

    assert.equal(calls.length, 3);
    assert.equal(calls[0].init?.signal, controller.signal);
    assert.equal(calls[1].init?.signal, controller.signal);
    assert.equal(calls[2].init?.signal, controller.signal);
    assert.equal(impact.pending_approvals, 3);
    assert.equal(wfs[0].latest_run?.id, "run-1");
    assert.equal(wfs[0].latest_run?.status, "waiting_approval");

    const abortErr = new DOMException("aborted", "AbortError");
    assert.equal(isAbortError(abortErr), true);
    assert.equal(isAbortError(new Error("network")), false);
  });

  it("handles Client-Server Wave 1+2 auth, password, session, pair-code, capabilities, org mode, and compute-node delete contracts", async () => {
    const calls = mockFetch((url, init) => {
      if (url === "/api/v1/capabilities") {
        return jsonResponse({
          server_version: "0.2.0",
          api_version: "v1",
          min_desktop_version: "0.2.0",
          ws_protocol_version: 1,
          setup_required: false,
          oidc_enabled: true,
          features: ["capabilities", "password_lifecycle", "sessions", "pair_codes"],
        });
      }
      if (url === "/api/v1/auth/password" && init?.method === "POST") {
        return jsonResponse({ ok: true, revoked_sessions: 2 });
      }
      if (url === "/api/v1/users/u-2/password" && init?.method === "POST") {
        return jsonResponse({
          ok: true,
          user_id: "u-2",
          temporary_password: "TempPass12345678",
          revoked_sessions: 1,
          revoked_nodes: 1,
        });
      }
      if (url === "/api/v1/users/u-2/enable" && init?.method === "POST") {
        return jsonResponse({ ok: true, user: { id: "u-2", status: "active" } });
      }
      if (url === "/api/v1/auth/me" && init?.method === "PATCH") {
        return jsonResponse({
          user: { id: "u-1", username: "alice", display_name: "Alice C", locale: "zh-CN" },
        });
      }
      if (url === "/api/v1/auth/organization" && init?.method === "PATCH") {
        return jsonResponse({
          org: {
            id: "o-1",
            name: "Acme HQ",
            mode: "enterprise",
            base_currency: "USD",
            default_locale: "en",
            default_timezone: "UTC",
          },
        });
      }
      if (url === "/api/v1/auth/sessions" && !init?.method) {
        return jsonResponse({
          items: [
            {
              id: "s-1",
              client_kind: "desktop",
              client_label: "FDBase Desktop · macOS",
              is_current: true,
            },
            {
              id: "s-2",
              client_kind: "browser",
              client_label: "Chrome · macOS",
              is_current: false,
            },
          ],
        });
      }
      if (url === "/api/v1/auth/sessions/s-2" && init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (url === "/api/v1/auth/sessions/revoke-others" && init?.method === "POST") {
        return jsonResponse({ ok: true, revoked_sessions: 1 });
      }
      if (url === "/api/v1/compute-nodes/desk-mbp-a1b2c3" && init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (url === "/api/v1/auth/pair-codes" && init?.method === "POST") {
        return jsonResponse({
          code: "PAIR123456",
          expires_at: "2026-12-21T14:00:00Z",
          pair_uri: "fdb://pair?origin=https%3A%2F%2Ffdbase.example.com&code=PAIR123456",
        });
      }
      return jsonResponse({});
    });

    const caps = await api.getCapabilities();
    assert.equal(caps.api_version, "v1");
    assert.equal(caps.ws_protocol_version, 1);

    const pw = await api.changePassword({
      current_password: "oldpassword1",
      new_password: "newpassword2",
      revoke_other_sessions: true,
      revoke_tokens_and_nodes: false,
    });
    assert.equal(pw.ok, true);
    assert.equal(pw.revoked_sessions, 2);

    const reset = await api.adminResetUserPassword("u-2", { require_change: true });
    assert.equal(reset.temporary_password, "TempPass12345678");

    const enabled = await api.enableUser("u-2");
    assert.equal(enabled.ok, true);
    assert.equal(enabled.user?.status, "active");

    const meRes = await api.updateMe({ display_name: "Alice C", locale: "zh-CN" });
    assert.equal(meRes.user.display_name, "Alice C");

    const orgRes = await api.updateOrganization({ name: "Acme HQ", mode: "enterprise" });
    assert.equal(orgRes.org.mode, "enterprise");

    const sessions = await api.listAuthSessions();
    assert.equal(sessions.length, 2);
    assert.equal(sessions[0].is_current, true);

    await api.revokeSession("s-2");
    const revOthers = await api.revokeOtherSessions();
    assert.equal(revOthers.revoked_sessions, 1);

    await api.deleteComputeNode("desk-mbp-a1b2c3");

    const pair = await api.createPairCode();
    assert.equal(pair.code, "PAIR123456");
    assert.match(pair.pair_uri, /^fdb:\/\/pair\?/);

    assert.equal(calls.length, 11);
  });

  it("handles channel update/test, non-persisting gateway discover, and space-scoped agent profiles", async () => {
    const calls = mockFetch((url, init) => {
      if (url === "/api/v1/channels/ch-1" && init?.method === "PATCH") {
        return jsonResponse({
          id: "ch-1",
          kind: "official_plugin",
          driver: "plugin",
          transport: "reverse_ws",
          slug: "channel-slack",
          name: "Slack Ops",
          risk_level: "official_api",
          enabled: false,
          credentials_masked: "xoxb-***1234",
        });
      }
      if (url === "/api/v1/channels/ch-1/test" && init?.method === "POST") {
        return jsonResponse({
          ok: true,
          status: "connected",
          connected: true,
          latency_ms: 12,
          detail: "Reverse WebSocket sidecar connected",
        });
      }
      if (
        url === "/api/v1/gateway/providers/prov-1/discover?persist=0" &&
        init?.method === "POST"
      ) {
        return jsonResponse({
          ok: true,
          models: [{ id: "gpt-5.4" }],
        });
      }
      if (url === "/api/v1/agent-profiles?space_id=sp-1") {
        return jsonResponse({ items: [{ id: "ag-1", name: "Analyst" }] });
      }
      return jsonResponse({});
    });

    const updated = await api.updateChannel("ch-1", { enabled: false, name: "Slack Ops" });
    assert.equal(updated.enabled, false);
    assert.equal(updated.credentials_masked, "xoxb-***1234");

    const check = await api.testChannel("ch-1");
    assert.equal(check.ok, true);
    assert.equal(check.connected, true);

    const disc = await api.discoverGatewayProvider("prov-1", { persist: false });
    assert.equal(disc.models.length, 1);

    const profiles = await api.listAgentProfiles("sp-1");
    assert.equal(profiles.length, 1);
    assert.equal(calls.length, 4);
  });
});
