import assert from "node:assert/strict";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";

import { api } from "../api.ts";
import {
  buildFallbackUpgradeCommands,
  computeClusterParity,
  drainSSEBuffer,
  formatShortCommit,
  getClusterNodes,
  hasImmediateSecurityAlert,
  isImmediateSecurityAdvisory,
  isTerminalUpgradeEvent,
  isUpdaterAvailable,
  shouldShowL0UpdateDot,
  shouldShowL2SecurityBanner,
} from "../lib/system-update.ts";
import type { SystemUpdateStatus, SystemUpgradeEvent } from "../types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");

const originalFetch = globalThis.fetch;

interface CapturedCall {
  url: string;
  init?: RequestInit;
}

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

function makeBaseStatus(overrides: Partial<SystemUpdateStatus> = {}): SystemUpdateStatus {
  return {
    current_version: "0.3.0",
    commit: "abcdef1234567890",
    build_time: "2026-06-15T08:00:00Z",
    image_variant: "full",
    boot_id: "boot-aaa-111",
    deploy_mode: "docker",
    offline_mode: false,
    update_check_enabled: true,
    external_db_backup: false,
    channel: "stable",
    update_available: false,
    latest_version: "0.3.0",
    current_yanked: false,
    urgency: "none",
    migration_risk: "safe",
    banner_visible: false,
    dismissed: false,
    updater_socket_ready: false,
    ...overrides,
  };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("System Update L0 / L2 logic, HA parity & SSE frame helpers", () => {
  it("distinguishes routine updates (L0 dot only) from high/critical immediate CVEs and yanked releases (L2 banner)", () => {
    const routineUpdate = makeBaseStatus({
      update_available: true,
      latest_version: "0.4.0",
      urgency: "routine",
      banner_visible: true,
    });
    assert.equal(shouldShowL0UpdateDot(routineUpdate), true);
    assert.equal(shouldShowL2SecurityBanner(routineUpdate), false);

    // Snoozing a routine update suppresses the L0 dot
    const snoozedRoutine = makeBaseStatus({
      ...routineUpdate,
      snoozed_until: new Date(Date.now() + 3 * 86400 * 1000).toISOString(),
      banner_visible: false,
    });
    assert.equal(shouldShowL0UpdateDot(snoozedRoutine), false);
    assert.equal(shouldShowL2SecurityBanner(snoozedRoutine), false);

    // Dismissing a routine update suppresses the L0 dot
    const dismissedRoutine = makeBaseStatus({
      ...routineUpdate,
      dismissed: true,
      banner_visible: false,
    });
    assert.equal(shouldShowL0UpdateDot(dismissedRoutine), false);
    assert.equal(shouldShowL2SecurityBanner(dismissedRoutine), false);

    // Medium severity advisory does NOT trigger L2 banner
    const mediumAdv = makeBaseStatus({
      update_available: true,
      latest_version: "0.4.1",
      urgency: "recommended",
      advisories: [
        {
          id: "GHSA-med-1",
          severity: "medium",
          urgency: "recommended",
          summary_en: "Minor issue",
        },
      ],
    });
    assert.equal(hasImmediateSecurityAlert(mediumAdv), false);
    assert.equal(shouldShowL2SecurityBanner(mediumAdv), false);

    // Critical CVE triggers L2 banner even if routine snoozed_until was present
    const criticalCVE = makeBaseStatus({
      update_available: true,
      latest_version: "0.4.2",
      urgency: "immediate",
      banner_visible: true,
      snoozed_until: new Date(Date.now() + 7 * 86400 * 1000).toISOString(),
      advisories: [
        {
          id: "GHSA-crit-1",
          cve: "CVE-2026-99999",
          cvss: 9.8,
          severity: "critical",
          urgency: "immediate",
          summary_en: "Critical fix",
        },
      ],
    });
    assert.equal(isImmediateSecurityAdvisory(criticalCVE.advisories![0]), true);
    assert.equal(hasImmediateSecurityAlert(criticalCVE), true);
    assert.equal(shouldShowL2SecurityBanner(criticalCVE), true);
    assert.equal(shouldShowL0UpdateDot(criticalCVE), true);

    // Yanked version triggers L2 banner, and 24h emergency defer hides it when banner_visible === false
    const yankedActive = makeBaseStatus({
      current_yanked: true,
      yank_reason: "Regression in pgvector index",
      urgency: "immediate",
      banner_visible: true,
    });
    assert.equal(shouldShowL2SecurityBanner(yankedActive), true);

    const yankedDeferred24h = makeBaseStatus({
      ...yankedActive,
      banner_visible: false,
    });
    assert.equal(shouldShowL2SecurityBanner(yankedDeferred24h), false);
    assert.equal(shouldShowL0UpdateDot(yankedDeferred24h), false);
  });

  it("computes HA cluster version parity and extracts peers from either cluster_nodes or ha_peers", () => {
    const status = makeBaseStatus({
      cluster_nodes: [
        {
          node_id: "node-a",
          version: "0.4.0",
          deploy_mode: "docker",
          status: "online",
          self: true,
          last_seen: "2026-06-15T08:00:00Z",
        },
        {
          node_id: "node-b",
          version: "0.3.0",
          deploy_mode: "docker",
          status: "online",
          self: false,
          last_seen: "2026-06-15T08:00:00Z",
        },
      ],
    });
    const nodes = getClusterNodes(status);
    assert.equal(nodes.length, 2);
    const parity = computeClusterParity(nodes, "0.4.0");
    assert.equal(parity.isConsistent, false);
    assert.equal(parity.alignedCount, 1);
    assert.equal(parity.driftedCount, 1);
    assert.equal(parity.expectedVersion, "0.4.0");

    const alignedParity = computeClusterParity(
      nodes.map((n) => ({ ...n, version: "v0.4.0" })),
      "0.4.0",
    );
    assert.equal(alignedParity.isConsistent, true);
    assert.equal(alignedParity.alignedCount, 2);
  });

  it("parses incremental SSE chunks, detects terminal phases, and supports updater_available alias", () => {
    const first = drainSSEBuffer('id: 1\ndata: {"phase":"preflight"}\n\nid: 2\ndata: {"pha');
    assert.equal(first.frames.length, 1);
    assert.equal(first.frames[0].id, "1");
    assert.equal(first.frames[0].data, '{"phase":"preflight"}');

    const second = drainSSEBuffer(first.remainder + 'se":"completed"}\n\n');
    assert.equal(second.frames.length, 1);
    assert.equal(second.frames[0].id, "2");
    assert.equal(second.frames[0].data, '{"phase":"completed"}');
    assert.equal(second.remainder, "");

    assert.equal(
      isTerminalUpgradeEvent({
        id: "2",
        job_id: "j1",
        phase: "completed",
        status: "completed",
        message: "ok",
        progress_pct: 100,
        timestamp: "2026-06-15T08:05:00Z",
      }),
      true,
    );
    assert.equal(isUpdaterAvailable(makeBaseStatus({ updater_socket_ready: true })), true);
    assert.equal(isUpdaterAvailable(makeBaseStatus({ updater_available: true })), true);
    assert.equal(formatShortCommit("abcdef1234567890"), "abcdef12");
    assert.equal(formatShortCommit("unknown"), "—");

    const cmds = buildFallbackUpgradeCommands(
      makeBaseStatus({
        deploy_mode: "kubernetes",
        latest_version: "0.5.0",
        update_available: true,
      }),
    );
    assert.equal(cmds.length, 1);
    assert.match(cmds[0].command, /helm upgrade fdbase/);
  });
});

describe("System Update API client contracts", () => {
  it("calls all /api/v1/system/update/* endpoints and POST /api/v1/ops/backups with require_full_dump", async () => {
    const calls = mockFetch((url) => {
      if (url === "/api/v1/system/update") return jsonResponse(makeBaseStatus());
      if (url === "/api/v1/system/update/check")
        return jsonResponse(makeBaseStatus({ update_available: true, latest_version: "0.5.0" }));
      if (url.startsWith("/api/v1/system/update/plan")) {
        return jsonResponse({
          current_version: "0.3.0",
          channel: "stable",
          target_version: "0.5.0",
          update_available: true,
          current_yanked: false,
          overall_risk: "backup_recommended",
          backup_required: true,
          urgency: "recommended",
          deploy_mode: "docker",
          hops: [],
          commands: [],
        });
      }
      if (url === "/api/v1/system/update/channel")
        return jsonResponse(makeBaseStatus({ channel: "beta" }));
      if (url === "/api/v1/system/update/snooze" || url === "/api/v1/system/update/dismiss") {
        return new Response(null, { status: 204 });
      }
      if (url === "/api/v1/system/update/import") {
        return jsonResponse({
          staging_dir: "/var/lib/fdbase/cache/updates/staging/pkg-1",
          staged_version: "0.5.0",
          manifest_seq: 42,
          extracted_files: { "manifest.json": "abc" },
          total_bytes: 1024,
        });
      }
      if (url === "/api/v1/system/update/apply" || url === "/api/v1/system/update/rollback") {
        return jsonResponse({
          accepted: true,
          job_id: "job-123",
          phase: "preflight",
          target_version: "0.5.0",
        });
      }
      if (url === "/api/v1/ops/backups") {
        return jsonResponse({
          id: "bak-001",
          label: "pre-upgrade-v0.5.0",
          mode: "pg_dump",
          sha256: "deadbeef",
          size_bytes: 204800,
          table_count: 65,
          created_at: "2026-06-15T08:00:00Z",
        });
      }
      return jsonResponse({});
    });

    await api.getSystemUpdateStatus();
    await api.checkSystemUpdates();
    await api.getSystemUpgradePlan("0.5.0");
    await api.setSystemUpdateChannel("beta");
    await api.snoozeSystemUpdate("0.5.0", 7);
    await api.dismissSystemUpdate("0.5.0");

    const fakeFile = new File(["bundle-bytes"], "fdbase_0.5.0.fdbpkg", {
      type: "application/octet-stream",
    });
    const imported = await api.importOfflineUpdateBundle(fakeFile);
    assert.equal(imported.staged_version, "0.5.0");

    const applyJob = await api.applySystemUpdate({ target_version: "0.5.0", skip_backup: false });
    assert.equal(applyJob.job_id, "job-123");
    await api.rollbackSystemUpdate({ reason: "smoke_test" });

    const backup = await api.createBackup({
      label: "pre-upgrade-v0.5.0",
      require_full_dump: true,
    });
    assert.equal(backup.mode, "pg_dump");
    assert.equal(backup.table_count, 65);

    const urls = calls.map((c) => `${c.init?.method ?? "GET"} ${c.url}`);
    assert.deepEqual(urls, [
      "GET /api/v1/system/update",
      "POST /api/v1/system/update/check",
      "GET /api/v1/system/update/plan?target=0.5.0",
      "PUT /api/v1/system/update/channel",
      "POST /api/v1/system/update/snooze",
      "POST /api/v1/system/update/dismiss",
      "POST /api/v1/system/update/import",
      "POST /api/v1/system/update/apply",
      "POST /api/v1/system/update/rollback",
      "POST /api/v1/ops/backups",
    ]);

    const importCall = calls[6];
    assert.ok(importCall.init?.body instanceof FormData);
    const backupBody = JSON.parse(String(calls[9].init?.body ?? "{}")) as Record<string, unknown>;
    assert.equal(backupBody.require_full_dump, true);
    assert.equal(backupBody.label, "pre-upgrade-v0.5.0");
  });

  it("streams SSE upgrade events with Last-Event-ID reconnect and detects X-FDBase-Boot-Id change", async () => {
    let sseCalls = 0;
    const seenLastEventIDs: Array<string | undefined> = [];

    mockFetch((url, init) => {
      if (url.startsWith("/api/v1/system/update/events")) {
        sseCalls += 1;
        const headers = init?.headers as Record<string, string> | undefined;
        seenLastEventIDs.push(headers?.["Last-Event-ID"]);
        const encoder = new TextEncoder();
        if (sseCalls === 1) {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  'id: 1\ndata: {"id":"1","job_id":"job-1","phase":"restart","status":"running","message":"restarting","progress_pct":70,"timestamp":"2026-06-15T08:01:00Z"}\n\n',
                ),
              );
              // Simulate connection drop during server restart
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: {
              "Content-Type": "text/event-stream",
              "X-FDBase-Boot-Id": "boot-old",
            },
          });
        }
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                'id: 2\ndata: {"id":"2","job_id":"job-1","phase":"completed","status":"completed","message":"upgraded","progress_pct":100,"timestamp":"2026-06-15T08:01:10Z"}\n\n',
              ),
            );
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: {
            "Content-Type": "text/event-stream",
            "X-FDBase-Boot-Id": "boot-new",
          },
        });
      }
      if (url === "/api/v1/health") {
        return jsonResponse({ status: "ok", version: "0.5.0" }, 200, {
          "X-FDBase-Boot-Id": "boot-new",
        });
      }
      return jsonResponse({});
    });

    const events: SystemUpgradeEvent[] = [];
    let detectedBootId: string | null = null;

    await new Promise<void>((resolve, reject) => {
      const stop = api.streamSystemUpdateEvents({
        jobId: "job-1",
        initialBootId: "boot-old",
        reconnectDelayMs: 100,
        maxReconnectAttempts: 5,
        onEvent: (ev) => events.push(ev),
        onBootIdChanged: (nextId) => {
          detectedBootId = nextId;
        },
        onError: (err) => {
          stop();
          reject(err);
        },
        onComplete: () => {
          stop();
          resolve();
        },
      });
    });

    assert.equal(events.length, 2);
    assert.equal(events[0].phase, "restart");
    assert.equal(events[1].phase, "completed");
    assert.equal(seenLastEventIDs[0], undefined);
    assert.equal(seenLastEventIDs[1], "1");
    assert.equal(detectedBootId, "boot-new");
  });
});

describe("SystemVersionTab SSR rendering (Tone UI v1.3)", () => {
  let vite: ViteDevServer;

  before(async () => {
    vite = await createServer({
      root: WEB_ROOT,
      logLevel: "error",
      server: { middlewareMode: true, hmr: false },
      appType: "custom",
    });
  });

  after(async () => {
    await vite?.close();
  });

  it("renders full System & Version Center with multi-hop path, CVEs, HA cluster parity, backup CTA, commands, OEM console, and offline dropzone", async () => {
    const [{ I18nProvider }, { SystemVersionTab }] = await Promise.all([
      vite.ssrLoadModule("/src/lib/i18n.tsx") as Promise<{
        I18nProvider: React.ComponentType<{ children: React.ReactNode }>;
      }>,
      vite.ssrLoadModule("/src/components/SystemVersionTab.tsx") as Promise<{
        SystemVersionTab: React.ComponentType<{ initialStatus?: SystemUpdateStatus | null }>;
      }>,
    ]);

    const richStatus = makeBaseStatus({
      current_version: "0.3.0",
      latest_version: "0.5.0",
      deploy_mode: "oem",
      image_variant: "native",
      update_available: true,
      urgency: "immediate",
      migration_risk: "backup_recommended",
      updater_socket_ready: true,
      advisories: [
        {
          id: "GHSA-2026-0001",
          cve: "CVE-2026-12345",
          cvss: 8.8,
          severity: "high",
          urgency: "immediate",
          summary_zh: "修复插件 Webhook 签名时序侧信道风险。",
          summary_en: "Fixes timing side-channel in plugin webhook verification.",
          url: "https://github.com/realchendahuang/fdbase/security/advisories/GHSA-2026-0001",
        },
      ],
      hops: [
        {
          from: "0.3.0",
          to: "0.4.2",
          migration_risk: "backup_recommended",
          mandatory: true,
          reason_zh: "0.4.2 包含必经历史数据回填迁移。",
          reason_en: "0.4.2 runs required backfill migrations.",
        },
        {
          from: "0.4.2",
          to: "0.5.0",
          migration_risk: "safe",
          mandatory: false,
        },
      ],
      commands: [
        {
          label: "OEM 1-Click Socket Upgrade",
          command: "sudo /opt/fdbase/current/install.sh upgrade --version 0.5.0",
          description: "Atomic A/B symlink flip with 60s readyz watchdog.",
        },
      ],
      cluster_nodes: [
        {
          node_id: "oem-node-1",
          version: "0.3.0",
          deploy_mode: "oem",
          status: "online",
          self: true,
          last_seen: "2026-06-15T08:00:00Z",
        },
        {
          node_id: "oem-node-2",
          version: "0.4.2",
          deploy_mode: "oem",
          status: "online",
          self: false,
          last_seen: "2026-06-15T08:00:00Z",
        },
      ],
      release_notes: {
        url: "https://github.com/realchendahuang/fdbase/releases/tag/v0.5.0",
        highlights_zh: ["新增系统与版本中心"],
        highlights_en: ["Added System & Version Center"],
      },
    });

    const html = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(SystemVersionTab, { initialStatus: richStatus }),
      ),
    );

    assert.match(html, /v0\.3\.0/);
    assert.match(html, /0\.5\.0/);
    assert.match(html, /CVE-2026-12345/);
    assert.match(html, /0\.4\.2/);
    assert.match(html, /oem-node-1/);
    assert.match(html, /oem-node-2/);
    assert.match(html, /install\.sh upgrade --version 0\.5\.0/);
    assert.match(html, /\.fdbpkg/);
  });
});
