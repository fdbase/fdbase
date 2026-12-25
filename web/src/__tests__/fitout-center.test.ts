import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { en } from "../lib/locales/en.ts";
import { zhCN } from "../lib/locales/zh-CN.ts";
import { fitoutEn } from "../lib/locales/en/fitout.ts";
import { fitoutZh } from "../lib/locales/zh-CN/fitout.ts";
import {
  apiFitout,
  arrayBufferToBase64,
  classifyPlanAction,
  getLocalizedFitoutText,
  normalizeTransitionPlan,
  resolveStorageIsolation,
  summarizeTransitionPlan,
} from "../lib/api-fitout.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");
const FITOUT_UI_DIR = path.join(WEB_ROOT, "src/components/fitout");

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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("api-fitout.ts HTTP contract", () => {
  it("covers listFitouts, getFitoutEffective, put/patch/reset overlay with space_id query encoding", async () => {
    const calls = mockFetch((url, init) => {
      if (url === "/api/v1/extensions/fitouts") {
        return jsonResponse({
          items: [
            {
              slug: "acme-fitout",
              version: "1.1.0",
              display_name: "Acme Fit-Out",
              base_defaults: {},
              bundle_config: { theme: { density: "comfortable" } },
              schema_name: "app_acme_fitout",
              installed_at: "2026-12-20T00:00:00Z",
              updated_at: "2026-12-23T00:00:00Z",
            },
          ],
        });
      }
      if (url.includes("/effective")) {
        return jsonResponse({
          slug: "acme-fitout",
          version: "1.1.0",
          org_id: "org-1",
          space_id: "sp-1",
          effective: { theme: { density: "compact" } },
          overlay_active: true,
          overridden_keys: ["theme.density"],
          bundle_updated_at: "2026-12-23T00:00:00Z",
        });
      }
      if (url.includes("/overlay") && (init?.method === "PUT" || init?.method === "PATCH")) {
        return jsonResponse({
          overlay: {
            id: "ov-1",
            org_id: "org-1",
            space_id: "sp-1",
            fitout_slug: "acme-fitout",
            patch: { theme: { density: "compact" } },
            created_at: "2026-12-23T00:00:00Z",
            updated_at: "2026-12-23T01:00:00Z",
          },
          effective: {
            slug: "acme-fitout",
            version: "1.1.0",
            org_id: "org-1",
            space_id: "sp-1",
            effective: { theme: { density: "compact" } },
            overlay_active: true,
            overridden_keys: ["theme.density"],
            bundle_updated_at: "2026-12-23T00:00:00Z",
          },
        });
      }
      if (url.includes("/overlay") && init?.method === "DELETE") {
        return jsonResponse({
          reset: true,
          effective: {
            slug: "acme-fitout",
            version: "1.1.0",
            org_id: "org-1",
            effective: { theme: { density: "comfortable" } },
            overlay_active: false,
            overridden_keys: [],
            bundle_updated_at: "2026-12-23T00:00:00Z",
          },
        });
      }
      return jsonResponse({});
    });

    const bundles = await apiFitout.listFitouts();
    assert.equal(bundles.length, 1);
    assert.equal(bundles[0]!.slug, "acme-fitout");
    assert.equal(calls[0]!.url, "/api/v1/extensions/fitouts");

    const eff = await apiFitout.getFitoutEffective("acme-fitout", "sp-1");
    assert.equal(calls[1]!.url, "/api/v1/extensions/fitouts/acme-fitout/effective?space_id=sp-1");
    assert.equal(eff.overlay_active, true);
    assert.deepEqual(eff.overridden_keys, ["theme.density"]);

    await apiFitout.putFitoutOverlay("acme-fitout", { theme: { density: "compact" } }, "sp-1");
    assert.equal(calls[2]!.url, "/api/v1/extensions/fitouts/acme-fitout/overlay?space_id=sp-1");
    assert.equal(calls[2]!.init?.method, "PUT");
    assert.equal(
      calls[2]!.init?.body,
      JSON.stringify({ patch: { theme: { density: "compact" } } }),
    );

    await apiFitout.patchFitoutOverlay("acme-fitout", { theme: { density: "compact" } });
    assert.equal(calls[3]!.url, "/api/v1/extensions/fitouts/acme-fitout/overlay");
    assert.equal(calls[3]!.init?.method, "PATCH");

    const reset = await apiFitout.resetFitoutOverlay("acme-fitout", "sp-1");
    assert.equal(calls[4]!.url, "/api/v1/extensions/fitouts/acme-fitout/overlay?space_id=sp-1");
    assert.equal(calls[4]!.init?.method, "DELETE");
    assert.equal(reset.reset, true);
    assert.equal(reset.effective.overlay_active, false);
  });

  it("covers import, plan, releases, rollback, and uninstall endpoints with exact payloads", async () => {
    const calls = mockFetch((url, init) => {
      if (url === "/api/v1/extensions/fitouts/import" && init?.method === "POST") {
        return jsonResponse({
          dry_run: true,
          sha256: "abc123",
          signature_verified: true,
          signature_key_id: "key-01",
          spec: {
            schema_version: "fdbase.fitout/v1",
            slug: "acme-fitout",
            version: "1.2.0",
            name: { en: "Acme Fit-Out", "zh-CN": "Acme 精装" },
          },
          plan: {
            slug: "acme-fitout",
            action: "upgrade",
            from_version: "1.1.0",
            to_version: "1.2.0",
            added_keys: ["alerts.enabled"],
            updated_keys: ["theme.density"],
            removed_keys: [],
            preserved_tenant_overrides: ["theme.density"],
            conflicting_tenant_overrides: ["theme.density"],
            assets_summary: {
              spaces: ["ops"],
              tables: ["orders"],
              workflows: [],
              skills: ["assistant"],
              tone_blocks: [],
              has_brand: true,
              total_assets: 4,
            },
          },
        });
      }
      if (url.includes("/plan")) {
        return jsonResponse({
          slug: "acme-fitout",
          action: "upgrade",
          from_version: "1.1.0",
          to_version: "1.2.0",
          added_keys: ["k1"],
          updated_keys: [],
          removed_keys: [],
          preserved_tenant_overrides: [],
          conflicting_tenant_overrides: [],
          assets_summary: { total_assets: 0 },
        });
      }
      if (url.endsWith("/releases")) {
        return jsonResponse({
          items: [
            {
              id: "rel-2",
              fitout_slug: "acme-fitout",
              revision: 2,
              version: "1.2.0",
              action: "upgrade",
              defaults: {},
              assets: {},
              manifest: {},
              signature_verified: true,
              created_at: "2026-12-23T02:00:00Z",
            },
          ],
        });
      }
      if (url.includes("/rollback")) {
        return jsonResponse({
          target_revision: 1,
          bundle: {
            slug: "acme-fitout",
            version: "1.1.0",
            display_name: "Acme Fit-Out",
            base_defaults: {},
            bundle_config: {},
            installed_at: "2026-12-20T00:00:00Z",
            updated_at: "2026-12-23T03:00:00Z",
          },
          release: {
            id: "rel-3",
            fitout_slug: "acme-fitout",
            revision: 3,
            version: "1.1.0",
            action: "rollback",
            defaults: {},
            assets: {},
            manifest: {},
            signature_verified: true,
            created_at: "2026-12-23T03:00:00Z",
          },
          plan: {
            slug: "acme-fitout",
            action: "rollback",
            to_version: "1.1.0",
          },
        });
      }
      if (url.startsWith("/api/v1/extensions/fitouts/acme-fitout?") && init?.method === "DELETE") {
        return jsonResponse({
          slug: "acme-fitout",
          removed: true,
          overlays_purged: 0,
        });
      }
      return jsonResponse({});
    });

    const imported = await apiFitout.importFitoutArchive({
      archive_b64: "AAAA",
      pubkey_b64: "PUBKEY",
      require_signature: true,
      dry_run: true,
      provision_schema: true,
      space_id: "sp-1",
    });
    assert.equal(calls[0]!.url, "/api/v1/extensions/fitouts/import");
    assert.equal(calls[0]!.init?.method, "POST");
    assert.deepEqual(JSON.parse(calls[0]!.init?.body as string), {
      archive_b64: "AAAA",
      pubkey_b64: "PUBKEY",
      require_signature: true,
      dry_run: true,
      provision_schema: true,
      space_id: "sp-1",
    });
    assert.equal(imported.signature_verified, true);
    assert.equal(imported.plan.action, "upgrade");

    const plan = await apiFitout.planFitoutTransition(
      "acme-fitout",
      { version: "1.2.0", defaults: { k1: true } },
      "sp-1",
    );
    assert.equal(calls[1]!.url, "/api/v1/extensions/fitouts/acme-fitout/plan?space_id=sp-1");
    assert.deepEqual(plan.added_keys, ["k1"]);

    const releases = await apiFitout.listFitoutReleases("acme-fitout");
    assert.equal(calls[2]!.url, "/api/v1/extensions/fitouts/acme-fitout/releases");
    assert.equal(releases.length, 1);
    assert.equal(releases[0]!.revision, 2);

    const rb = await apiFitout.rollbackFitoutRelease("acme-fitout", 1, "sp-1");
    assert.equal(calls[3]!.url, "/api/v1/extensions/fitouts/acme-fitout/rollback?space_id=sp-1");
    assert.deepEqual(JSON.parse(calls[3]!.init?.body as string), { target_revision: 1 });
    assert.equal(rb.target_revision, 1);
    assert.equal(rb.release.action, "rollback");

    const un = await apiFitout.uninstallFitoutBundle("acme-fitout", false);
    assert.equal(calls[4]!.url, "/api/v1/extensions/fitouts/acme-fitout?purge_overlays=false");
    assert.equal(calls[4]!.init?.method, "DELETE");
    assert.equal(un.removed, true);
    assert.equal(un.overlays_purged, 0);
  });
});

describe("api-fitout.ts pure helpers", () => {
  it("encodes Uint8Array & ArrayBuffer to standard Base64 including empty and multi-chunk payloads", () => {
    assert.equal(arrayBufferToBase64(new Uint8Array(0)), "");
    const hello = new TextEncoder().encode("Hello .fdbpkg!");
    assert.equal(arrayBufferToBase64(hello), "SGVsbG8gLmZkYnBrZyE=");
    assert.equal(arrayBufferToBase64(hello.buffer), "SGVsbG8gLmZkYnBrZyE=");

    // Multi-chunk (> 32 KiB) payload round-trip check
    const large = new Uint8Array(40_000);
    for (let i = 0; i < large.length; i += 1) {
      large[i] = i % 251;
    }
    const encoded = arrayBufferToBase64(large);
    const decoded = atob(encoded);
    assert.equal(decoded.length, large.length);
    for (let i = 0; i < large.length; i += 1) {
      assert.equal(decoded.charCodeAt(i), large[i]);
    }
  });

  it("normalizes and summarizes TransitionPlan diffs, conflicts, actions, and localization", () => {
    const plan = normalizeTransitionPlan({
      slug: "starter-pack",
      action: "upgrade",
      from_version: "1.0.0",
      to_version: "1.1.0",
      added_keys: ["alerts.sla"],
      updated_keys: ["theme.density", "locale.default"],
      removed_keys: [],
      preserved_tenant_overrides: ["theme.density", "brand.name"],
      conflicting_tenant_overrides: ["theme.density"],
      assets_summary: {
        spaces: ["ops"],
        tables: ["orders", "quotes"],
        workflows: ["approval"],
        skills: [],
        tone_blocks: ["overview"],
        has_brand: true,
        total_assets: 6,
      },
    });

    const summary = summarizeTransitionPlan(plan);
    assert.equal(summary.action, "upgrade");
    assert.equal(summary.addedCount, 1);
    assert.equal(summary.updatedCount, 2);
    assert.equal(summary.removedCount, 0);
    assert.equal(summary.totalDefaultChanges, 3);
    assert.equal(summary.preservedCount, 2);
    assert.equal(summary.conflictCount, 1);
    assert.equal(summary.hasConflicts, true);
    assert.equal(summary.riskLevel, "caution");
    assert.equal(summary.totalAssets, 6);
    assert.equal(summary.assetCounts.tables, 2);
    assert.equal(summary.assetCounts.hasBrand, true);

    assert.equal(classifyPlanAction("reinstall", 0), "noop");
    assert.equal(classifyPlanAction("reinstall", 2), "reinstall");
    assert.equal(
      getLocalizedFitoutText({ en: "Starter", "zh-CN": "样板套件" }, true, "fallback"),
      "样板套件",
    );
    assert.equal(
      getLocalizedFitoutText({ en: "Starter", "zh-CN": "样板套件" }, false, "fallback"),
      "Starter",
    );
    assert.deepEqual(resolveStorageIsolation("app_starter"), {
      isolated: true,
      mode: "app_schema",
      schemaName: "app_starter",
    });
    assert.deepEqual(resolveStorageIsolation(""), {
      isolated: false,
      mode: "shared_rls",
    });
  });
});

describe("Fit-Out Center Tone UI v1.3 static compliance & bilingual parity", () => {
  const fitoutFiles = fs
    .readdirSync(FITOUT_UI_DIR, { withFileTypes: true })
    .filter((d) => d.isFile() && (d.name.endsWith(".ts") || d.name.endsWith(".tsx")))
    .map((d) => path.join(FITOUT_UI_DIR, d.name));

  it("verifies all fitout UI files exist and contain ZERO #hex literals, ZERO catch-all transitions, ZERO @radix-ui, and ZERO raw err.message", () => {
    assert.ok(fitoutFiles.length >= 5, "Expected Fit-Out Center component files");

    const hexViolations: string[] = [];
    const transitionAllViolations: string[] = [];
    const radixViolations: string[] = [];
    const rawErrViolations: string[] = [];

    const hexPattern = /#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/g;
    const forbiddenTransition = ["transition", "all"].join("-");
    const transitionAllPattern = new RegExp(`\\b${forbiddenTransition}\\b`);
    const rawErrPattern = /\b\w+\s+instanceof\s+Error\s*\?\s*\w+\.message/g;

    for (const file of fitoutFiles) {
      const content = fs.readFileSync(file, "utf8");
      const rel = path.relative(WEB_ROOT, file);

      for (const m of content.matchAll(hexPattern)) {
        hexViolations.push(`${rel} (${m[0]})`);
      }
      if (transitionAllPattern.test(content)) {
        transitionAllViolations.push(rel);
      }
      if (/@radix-ui\//.test(content)) {
        radixViolations.push(rel);
      }
      if (rawErrPattern.test(content)) {
        rawErrViolations.push(rel);
      }
    }

    assert.deepEqual(hexViolations, [], `Forbidden #hex literals: ${hexViolations.join(", ")}`);
    assert.deepEqual(
      transitionAllViolations,
      [],
      `Forbidden ${forbiddenTransition}: ${transitionAllViolations.join(", ")}`,
    );
    assert.deepEqual(
      radixViolations,
      [],
      `Forbidden @radix-ui imports: ${radixViolations.join(", ")}`,
    );
    assert.deepEqual(
      rawErrViolations,
      [],
      `Forbidden raw err.message passthroughs: ${rawErrViolations.join(", ")}`,
    );
  });

  it("verifies 100% en / zh-CN bilingual key parity for unified fitout.* locale keys", () => {
    const enKeys = Object.keys(fitoutEn).sort();
    const zhKeys = Object.keys(fitoutZh).sort();
    assert.deepEqual(zhKeys, enKeys);
    for (const key of enKeys) {
      const k = key as keyof typeof fitoutZh;
      assert.ok(fitoutEn[k].trim().length > 0, `Empty en value for ${key}`);
      assert.ok(fitoutZh[k].trim().length > 0, `Empty zh-CN value for ${key}`);
      assert.equal(en[k], fitoutEn[k], `en dictionary missing unified key ${key}`);
      assert.equal(zhCN[k], fitoutZh[k], `zh-CN dictionary missing unified key ${key}`);
    }
    assert.equal(en["fitout.tab.title"], "Fit-Out Center");
    assert.equal(zhCN["fitout.tab.title"], "精装中心");
  });

  it("verifies SettingsView lazy-loads FitoutCenterTab to protect main bundle budget", () => {
    const settingsSrc = fs.readFileSync(
      path.join(WEB_ROOT, "src/components/SettingsView.tsx"),
      "utf8",
    );
    assert.match(settingsSrc, /import\("\.\/fitout\/FitoutCenterTab"\)/);
    assert.match(settingsSrc, /id:\s*"fitouts"/);
  });
});
