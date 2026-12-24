import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  normalizeInitialPanel,
  resolveEffectiveRightPanel,
  resolveMobileDetailTitle,
} from "../components/spaces/spaces-view-helpers.ts";
import {
  KB_CONNECTOR_PRESETS,
  apiKbConnectors,
  buildCreateConnectorPayload,
  findConnectorPreset,
  parseEgressDomainsInput,
  resolveConnectorStatusTone,
} from "../lib/api-kb-connectors.ts";

interface CapturedCall {
  url: string;
  init?: RequestInit;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, "..");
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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("apiKbConnectors REST client contract (web/src/lib/api-kb-connectors.ts)", () => {
  it("routes list/create/update/remove/sync/probe/listRuns through requestJSON with credentials", async () => {
    const sampleBinding = {
      id: "conn-1",
      org_id: "org-1",
      space_id: "sp-1",
      plugin_slug: "ext-conn-feishu-docs",
      name: "Engineering Wiki",
      root_ref: "wiki-7289",
      sync_mode: "mirror_index",
      schedule_cron: "*/30 * * * *",
      sync_cursor: "cur-1",
      acl_mirror_mode: "intersection",
      egress_domains: ["open.feishu.cn"],
      config: { app_id: "cli_123" },
      has_credentials: true,
      secret_keys: ["app_secret"],
      status: "ready",
      created_at: "2026-04-01T00:00:00Z",
      updated_at: "2026-04-01T00:00:00Z",
    };

    const sampleRun = {
      id: "run-1",
      org_id: "org-1",
      binding_id: "conn-1",
      trigger: "manual",
      status: "succeeded",
      stats: {
        upserted: 3,
        deleted: 1,
        attachments_stored: 1,
        pages_fetched: 2,
        total_bytes: 2048,
      },
      started_at: "2026-04-01T00:00:00Z",
      finished_at: "2026-04-01T00:00:02Z",
    };

    const calls = mockFetch((url, init) => {
      const method = init?.method ?? "GET";
      if (url === "/api/v1/spaces/eng%20kb/kb/connectors" && method === "GET") {
        return jsonResponse({
          items: [sampleBinding],
          available: [{ plugin_slug: "ext-conn-feishu-docs", connected: true }],
        });
      }
      if (url === "/api/v1/spaces/eng%20kb/kb/connectors" && method === "POST") {
        return jsonResponse(sampleBinding, 201);
      }
      if (url === "/api/v1/spaces/eng%20kb/kb/connectors/conn-1" && method === "PATCH") {
        return jsonResponse({ ...sampleBinding, status: "paused" });
      }
      if (url === "/api/v1/spaces/eng%20kb/kb/connectors/conn-1/sync" && method === "POST") {
        return jsonResponse(sampleRun);
      }
      if (url === "/api/v1/spaces/eng%20kb/kb/connectors/conn-1/probe" && method === "POST") {
        return jsonResponse({
          ok: true,
          status: "ready",
          rate_limit_remaining: 99,
          checked_at: "2026-04-01T00:01:00Z",
        });
      }
      if (
        url === "/api/v1/spaces/eng%20kb/kb/connectors/conn-1/runs?limit=10" &&
        method === "GET"
      ) {
        return jsonResponse({ items: [sampleRun] });
      }
      if (url === "/api/v1/spaces/eng%20kb/kb/connectors/conn-1" && method === "DELETE") {
        return jsonResponse({ deleted: "conn-1" });
      }
      return jsonResponse({ error: `unexpected ${method} ${url}` }, 404);
    });

    const listRes = await apiKbConnectors.list("eng kb");
    assert.equal(listRes.items.length, 1);
    assert.equal(listRes.available.length, 1);
    assert.equal(calls[0].init?.credentials, "include");

    const created = await apiKbConnectors.create("eng kb", {
      plugin_slug: "ext-conn-feishu-docs",
      name: "Engineering Wiki",
      root_ref: "wiki-7289",
      secrets: { app_secret: "secret-value" },
    });
    assert.equal(created.id, "conn-1");
    assert.equal(calls[1].init?.method, "POST");
    assert.match(String(calls[1].init?.body ?? ""), /"app_secret":"secret-value"/);

    const updated = await apiKbConnectors.update("eng kb", "conn-1", { status: "paused" });
    assert.equal(updated.status, "paused");
    assert.equal(calls[2].init?.method, "PATCH");

    const run = await apiKbConnectors.sync("eng kb", "conn-1", "manual");
    assert.equal(run.stats.upserted, 3);
    assert.equal(calls[3].init?.method, "POST");

    const probe = await apiKbConnectors.probe("eng kb", "conn-1");
    assert.equal(probe.ok, true);
    assert.equal(calls[4].init?.method, "POST");

    const runs = await apiKbConnectors.listRuns("eng kb", "conn-1", 10);
    assert.equal(runs.length, 1);

    const removed = await apiKbConnectors.remove("eng kb", "conn-1");
    assert.equal(removed.deleted, "conn-1");
    assert.equal(calls[6].init?.method, "DELETE");
  });
});

describe("KB connector pure helpers & Spaces right panel integration", () => {
  it("resolves badge tones, presets, egress domains, and create payloads cleanly", () => {
    assert.equal(resolveConnectorStatusTone("ready"), "success");
    assert.equal(resolveConnectorStatusTone("syncing"), "info");
    assert.equal(resolveConnectorStatusTone("reauth_required"), "warning");
    assert.equal(resolveConnectorStatusTone("paused"), "warning");
    assert.equal(resolveConnectorStatusTone("error"), "destructive");
    assert.equal(resolveConnectorStatusTone("pending"), "neutral");

    assert.equal(KB_CONNECTOR_PRESETS.length, 3);
    assert.equal(findConnectorPreset("ext-conn-feishu-docs")?.secretKey, "app_secret");
    assert.equal(findConnectorPreset("ext-conn-notion")?.secretKey, "integration_token");
    assert.equal(findConnectorPreset("ext-conn-confluence")?.secretKey, "api_token");
    assert.equal(findConnectorPreset("ext-conn-unknown"), undefined);

    assert.deepEqual(
      parseEgressDomainsInput("Open.Feishu.cn., api.notion.com\nopen.feishu.cn, *.atlassian.net"),
      ["open.feishu.cn", "api.notion.com", "*.atlassian.net"],
    );

    assert.equal(
      buildCreateConnectorPayload({
        pluginSlug: "ext-conn-notion",
        name: "  ",
        rootRef: "page-1",
        syncMode: "mirror_index",
        aclMirrorMode: "intersection",
        secretKey: "integration_token",
        secretValue: "secret",
      }),
      null,
    );

    const payload = buildCreateConnectorPayload({
      pluginSlug: "ext-conn-confluence",
      name: "  Core Docs ",
      rootRef: " ENG ",
      syncMode: "federated_live",
      aclMirrorMode: "strict_external",
      scheduleCron: "0 */2 * * *",
      egressRaw: "*.atlassian.net, api.atlassian.com",
      secretKey: "api_token",
      secretValue: "tok-abc",
      extraConfig: { base_url: "https://acme.atlassian.net/wiki" },
    });
    assert.deepEqual(payload, {
      plugin_slug: "ext-conn-confluence",
      name: "Core Docs",
      root_ref: "ENG",
      sync_mode: "federated_live",
      acl_mirror_mode: "strict_external",
      schedule_cron: "0 */2 * * *",
      egress_domains: ["*.atlassian.net", "api.atlassian.com"],
      config: { base_url: "https://acme.atlassian.net/wiki" },
      secrets: { api_token: "tok-abc" },
    });
  });

  it("supports connectors tab in spaces-view-helpers", () => {
    assert.equal(normalizeInitialPanel("connectors"), "connectors");
    assert.equal(
      resolveEffectiveRightPanel("connectors", {
        gitEnabled: true,
        cloudEnabled: true,
        connectorsEnabled: true,
      }),
      "connectors",
    );
    assert.equal(
      resolveEffectiveRightPanel("connectors", {
        gitEnabled: true,
        cloudEnabled: true,
        connectorsEnabled: false,
      }),
      "preview",
    );
    assert.equal(
      resolveMobileDetailTitle({
        rightPanel: "connectors",
        activeFilePath: null,
        activeGitKey: null,
        isZh: true,
      }),
      "外部知识库连接器",
    );
    assert.equal(
      resolveMobileDetailTitle({
        rightPanel: "connectors",
        activeFilePath: null,
        activeGitKey: null,
        isZh: false,
      }),
      "External KB Connectors",
    );
  });
});

describe("SpacesConnectorsTab Tone UI v1.3 & Shell Slot Guardrails", () => {
  it("enforces zero bare fetch, zero hex colors, zero catch-all transitions, zero raw err.message, and registers space.rightPanel slot", () => {
    const tabSrc = fs.readFileSync(
      path.join(SRC_DIR, "components/spaces/SpacesConnectorsTab.tsx"),
      "utf8",
    );
    const clientSrc = fs.readFileSync(path.join(SRC_DIR, "lib/api-kb-connectors.ts"), "utf8");
    const builtinPluginsSrc = fs.readFileSync(
      path.join(SRC_DIR, "shell/builtin-plugins.ts"),
      "utf8",
    );
    const forbiddenTransition = ["transition", "all"].join("-");
    const forbiddenTransitionRe = new RegExp(`\\b${forbiddenTransition}\\b`);

    assert.equal(/\bfetch\s*\(/.test(tabSrc), false, "SpacesConnectorsTab must not use bare fetch");
    assert.equal(/\bfetch\s*\(/.test(clientSrc), false, "api-kb-connectors must use requestJSON");
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(tabSrc), false, "No hardcoded hex colors in Tone UI");
    assert.equal(forbiddenTransitionRe.test(tabSrc), false, `No ${forbiddenTransition} in Tone UI`);
    assert.equal(
      /\berr\.message\b/.test(tabSrc),
      false,
      "No raw err.message; use formatHumanError",
    );
    assert.match(tabSrc, /ToneDialog/);
    assert.match(tabSrc, /ToneCollapsible/);
    assert.match(tabSrc, /ToneSheet/);
    assert.match(tabSrc, /ToneConfirmDialog/);
    assert.ok(tabSrc.split("\n").length <= 1050, "SpacesConnectorsTab LOC must stay <= 1050");

    assert.match(builtinPluginsSrc, /id:\s*"spaces\.kb-connectors"/);
    assert.match(builtinPluginsSrc, /slot:\s*"space\.rightPanel"/);
    assert.match(builtinPluginsSrc, /SpacesConnectorsTab/);
  });
});
