import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, afterEach, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import type { ViteDevServer } from "vite";

import { createTestViteServer } from "./helpers/vite-test-server.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");
const API_DIR = path.join(WEB_ROOT, "src/api");
const LIB_DIR = path.join(WEB_ROOT, "src/lib");
const originalFetch = globalThis.fetch;

const TARGET_API_FILES = [
  "api-data.ts",
  "api-gov-ops.ts",
  "api-kb.ts",
  "api-ops.ts",
  "api-settings-ops.ts",
  "api-workflows-studio.ts",
] as const;

const FORBIDDEN_DUPLICATE_WRAPPERS = [
  "requestDataJSON",
  "requestGovOpsJSON",
  "requestKbJSON",
  "requestOpsJSON",
  "requestControlPlaneJSON",
  "requestWSJSON",
] as const;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("Wave 0C (#86): unify lib/api-*.ts onto http.ts:requestJSON", () => {
  it("static guard: none of the 6 lib/api-*.ts files define duplicate JSON fetch wrappers or raw ApiError parsing bypassing http.ts", () => {
    for (const fileName of TARGET_API_FILES) {
      const src = fs.readFileSync(path.join(LIB_DIR, fileName), "utf8");

      assert.match(
        src,
        /\brequestJSON\b/,
        `${fileName} must delegate JSON requests to requestJSON from ./http.ts`,
      );
      assert.match(
        src,
        /from\s+["'](?:\.\/http(?:\.ts)?|@\/lib\/http)["']/,
        `${fileName} must import requestJSON from http.ts`,
      );

      for (const legacyFn of FORBIDDEN_DUPLICATE_WRAPPERS) {
        assert.equal(
          src.includes(legacyFn),
          false,
          `${fileName} must not retain legacy duplicate JSON helper ${legacyFn}`,
        );
      }

      assert.equal(
        /function\s+extractErrorMessage\s*\(/.test(src),
        false,
        `${fileName} must not duplicate extractErrorMessage`,
      );
      assert.equal(
        /\bnew\s+ApiError\s*\(/.test(src),
        false,
        `${fileName} must not manually construct ApiError bypassing http.ts`,
      );

      if (fileName !== "api-workflows-studio.ts") {
        assert.equal(
          /\bfetch\s*\(/.test(src),
          false,
          `${fileName} must not invoke raw fetch() directly (use requestJSON / requestResponse from http.ts)`,
        );
      } else {
        // Only the intentional raw REST playground inspector executeRawAPI may call fetch().
        const fetchMatches = src.match(/\bfetch\s*\(/g) ?? [];
        assert.equal(
          fetchMatches.length,
          1,
          `${fileName} should only have 1 raw fetch() call (inside executeRawAPI)`,
        );
      }
    }
  });

  it("static guard: zero raw fetch() calls bypass http.ts across all src/api/*.ts modules", () => {
    const apiFiles = fs
      .readdirSync(API_DIR, { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.endsWith(".ts"))
      .map((d) => d.name);

    const offenders: string[] = [];
    for (const fileName of apiFiles) {
      const src = fs.readFileSync(path.join(API_DIR, fileName), "utf8");
      if (/\bfetch\s*\(/.test(src)) {
        offenders.push(`src/api/${fileName}`);
      }
    }

    assert.deepEqual(
      offenders,
      [],
      `src/api/*.ts must delegate all HTTP calls to lib/http.ts (requestJSON/requestBlob/requestFormData/requestResponse), found raw fetch() in: ${offenders.join(", ")}`,
    );
  });

  it("Issue #135 static guard: zero duplicated /api/v1/* (METHOD + PATH) endpoints between src/api/*.ts and src/lib/api-*.ts (or across src/lib/api-*.ts)", () => {
    function extractEndpoints(files: string[]) {
      const entries: Array<{ file: string; line: number; key: string }> = [];
      for (const fullPath of files) {
        const src = fs.readFileSync(fullPath, "utf8");
        const lines = src.split("\n");
        const rel = path.relative(WEB_ROOT, fullPath);
        const re = /(["`])(\/api\/v1\/[^"`]*?)\1/g;
        let match: RegExpExecArray | null;
        while ((match = re.exec(src)) !== null) {
          const idx = match.index;
          const line = src.slice(0, idx).split("\n").length;
          const lineText = lines[line - 1] ?? "";
          if (/description_|^\s*\/\/|^\s*\*/.test(lineText)) continue;
          const raw = match[2] ?? "";
          const normPath = raw
            .split("?")[0]!
            .replace(/\$\{(?:suffix|q|qs)\}$/, "")
            .replace(/\$\{[^}]+\}/g, "{param}");
          const after = src.slice(idx + match[0].length, idx + match[0].length + 260);
          const before = src.slice(Math.max(0, idx - 120), idx);
          let method = "GET";
          if (/return\s+$/.test(before)) {
            method = "URL";
          } else {
            const callChunk = after.split(/\n\s{2,4}(?:async\s+)?\w+\s*\(/)[0] ?? "";
            const methodMatch = callChunk.match(/method:\s*["'](GET|POST|PUT|PATCH|DELETE)["']/);
            if (methodMatch?.[1]) method = methodMatch[1];
          }
          entries.push({ file: rel, line, key: `${method} ${normPath}` });
        }
      }
      return entries;
    }

    const apiFiles = fs
      .readdirSync(API_DIR, { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.endsWith(".ts"))
      .map((d) => path.join(API_DIR, d.name));
    const libApiFiles = fs
      .readdirSync(LIB_DIR, { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.startsWith("api-") && d.name.endsWith(".ts"))
      .map((d) => path.join(LIB_DIR, d.name));

    const apiEntries = extractEndpoints(apiFiles);
    const libEntries = extractEndpoints(libApiFiles);

    const apiByKey = new Map<string, string[]>();
    for (const e of apiEntries) {
      const list = apiByKey.get(e.key) ?? [];
      list.push(`${e.file}:${e.line}`);
      apiByKey.set(e.key, list);
    }

    const crossLayerDupes: string[] = [];
    const libByKey = new Map<string, Array<{ file: string; loc: string }>>();
    for (const e of libEntries) {
      const apiLocs = apiByKey.get(e.key);
      if (apiLocs) {
        crossLayerDupes.push(
          `${e.key} -> api=[${apiLocs.join(", ")}] vs lib=[${e.file}:${e.line}]`,
        );
      }
      const list = libByKey.get(e.key) ?? [];
      list.push({ file: e.file, loc: `${e.file}:${e.line}` });
      libByKey.set(e.key, list);
    }

    const intraLibDupes: string[] = [];
    for (const [key, list] of libByKey.entries()) {
      const uniqFiles = new Set(list.map((x) => x.file));
      if (uniqFiles.size > 1) {
        intraLibDupes.push(`${key} -> [${list.map((x) => x.loc).join(", ")}]`);
      }
    }

    assert.deepEqual(
      crossLayerDupes,
      [],
      `Duplicated /api/v1/* endpoints found between src/api/*.ts and src/lib/api-*.ts:\n${crossLayerDupes.join("\n")}`,
    );
    assert.deepEqual(
      intraLibDupes,
      [],
      `Duplicated /api/v1/* endpoints found across src/lib/api-*.ts files:\n${intraLibDupes.join("\n")}`,
    );
  });

  describe("behavioral verification across unified api-* clients (401 auth revocation, RFC 9457 error metadata, FormData)", () => {
    let vite: ViteDevServer;

    before(async () => {
      vite = await createTestViteServer(WEB_ROOT, { logLevel: "error" });
    });

    after(async () => {
      await vite?.close();
    });

    it("triggers broadcastAuthRevoked() on HTTP 401 across api-data, api-ops, api-gov-ops, api-kb, api-settings-ops (JSON + Blob export), and api-workflows-studio", async () => {
      const [
        httpMod,
        sseMod,
        apiDataMod,
        apiOpsMod,
        apiGovOpsMod,
        apiKbMod,
        apiSettingsOpsMod,
        apiWsMod,
      ] = await Promise.all([
        vite.ssrLoadModule("/src/lib/http.ts") as Promise<typeof import("../lib/http.ts")>,
        vite.ssrLoadModule("/src/lib/sse-leader.ts") as Promise<
          typeof import("../lib/sse-leader.ts")
        >,
        vite.ssrLoadModule("/src/lib/api-data.ts") as Promise<typeof import("../lib/api-data.ts")>,
        vite.ssrLoadModule("/src/lib/api-ops.ts") as Promise<typeof import("../lib/api-ops.ts")>,
        vite.ssrLoadModule("/src/lib/api-gov-ops.ts") as Promise<
          typeof import("../lib/api-gov-ops.ts")
        >,
        vite.ssrLoadModule("/src/lib/api-kb.ts") as Promise<typeof import("../lib/api-kb.ts")>,
        vite.ssrLoadModule("/src/lib/api-settings-ops.ts") as Promise<
          typeof import("../lib/api-settings-ops.ts")
        >,
        vite.ssrLoadModule("/src/lib/api-workflows-studio.ts") as Promise<
          typeof import("../lib/api-workflows-studio.ts")
        >,
      ]);

      let revokedCount = 0;
      const unsub = sseMod.subscribeAuthRevoked(() => {
        revokedCount += 1;
      });

      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            code: "AUTH_UNAUTHORIZED",
            detail: "session expired",
          }),
          {
            status: 401,
            headers: { "Content-Type": "application/problem+json" },
          },
        )) as typeof fetch;

      const cases: Array<{ name: string; run: () => Promise<unknown> }> = [
        { name: "apiData.listTrashedFiles", run: () => apiDataMod.apiData.listTrashedFiles("ops") },
        { name: "apiOps.listUsers", run: () => apiOpsMod.apiOps.listUsers() },
        {
          name: "apiGovOps.listApprovalsV2",
          run: () => apiGovOpsMod.apiGovOps.listApprovalsV2({ status: "pending" }),
        },
        { name: "apiKb.getRefineryStatus", run: () => apiKbMod.apiKb.getRefineryStatus("ops") },
        {
          name: "apiSettingsOps.getOpsHealthOverview",
          run: () => apiSettingsOpsMod.apiSettingsOps.getOpsHealthOverview(),
        },
        {
          name: "apiSettingsOps.exportAuditLogs (Blob)",
          run: () => apiSettingsOpsMod.apiSettingsOps.exportAuditLogs("csv"),
        },
        {
          name: "apiWorkflowsStudio.listWorkflowTemplates",
          run: () => apiWsMod.apiWorkflowsStudio.listWorkflowTemplates(),
        },
      ];

      try {
        for (const tc of cases) {
          const beforeCount = revokedCount;
          await assert.rejects(
            tc.run,
            (err: unknown) =>
              err instanceof httpMod.ApiError &&
              err.status === 401 &&
              err.code === "AUTH_UNAUTHORIZED" &&
              err.detail === "session expired",
            `${tc.name} must throw structured ApiError with status=401 and code=AUTH_UNAUTHORIZED`,
          );
          assert.equal(
            revokedCount,
            beforeCount + 1,
            `${tc.name} 401 must trigger broadcastAuthRevoked()`,
          );
        }
      } finally {
        unsub();
      }
    });

    it("preserves RFC 9457 code, params, and validationErrors on ApiError for human-error.ts translation", async () => {
      const [httpMod, humanErrMod, apiDataMod, apiOpsMod] = await Promise.all([
        vite.ssrLoadModule("/src/lib/http.ts") as Promise<typeof import("../lib/http.ts")>,
        vite.ssrLoadModule("/src/lib/human-error.ts") as Promise<
          typeof import("../lib/human-error.ts")
        >,
        vite.ssrLoadModule("/src/lib/api-data.ts") as Promise<typeof import("../lib/api-data.ts")>,
        vite.ssrLoadModule("/src/lib/api-ops.ts") as Promise<typeof import("../lib/api-ops.ts")>,
      ]);

      // 1. 422 validation error from apiOps.createUser preserves validationErrors -> human-error.ts fieldRequired
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            title: "Unprocessable Entity",
            status: 422,
            code: "INVALID_INPUT",
            detail: "validation failed",
            errors: [
              {
                location: "body.username",
                message: "required property username",
                value: "",
              },
            ],
          }),
          { status: 422, headers: { "Content-Type": "application/problem+json" } },
        )) as typeof fetch;

      let caught422: unknown;
      try {
        await apiOpsMod.apiOps.createUser({ username: "", password: "pw", role: "member" });
      } catch (err) {
        caught422 = err;
      }
      assert.ok(caught422 instanceof httpMod.ApiError);
      assert.equal(caught422.status, 422);
      assert.equal(caught422.code, "INVALID_INPUT");
      assert.equal(caught422.validationErrors?.length, 1);
      assert.equal(caught422.validationErrors?.[0]?.location, "body.username");

      const classified422 = humanErrMod.classifyHumanError(caught422);
      assert.equal(classified422.titleKey, "humanError.title.validation");
      assert.equal(classified422.summaryKey, "humanError.validation.fieldRequired");
      assert.equal(classified422.summaryVars?.__fieldKey, "humanError.field.username");

      // 2. 409 domain error code from apiData.updateTable preserves code + params -> human-error.ts code mapping
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            status: 409,
            code: "VERSION_CONFLICT",
            detail: "record updated concurrently",
            params: { expected_version: 3, actual_version: 4 },
          }),
          { status: 409, headers: { "Content-Type": "application/problem+json" } },
        )) as typeof fetch;

      let caught409: unknown;
      try {
        await apiDataMod.apiData.updateTable("tbl-1", { name: "Orders" });
      } catch (err) {
        caught409 = err;
      }
      assert.ok(caught409 instanceof httpMod.ApiError);
      assert.equal(caught409.code, "VERSION_CONFLICT");
      assert.deepEqual(caught409.params, { expected_version: 3, actual_version: 4 });

      const classified409 = humanErrMod.classifyHumanError(caught409);
      assert.equal(classified409.titleKey, "humanError.title.conflict");
      assert.equal(classified409.summaryKey, "humanError.code.versionConflict");
    });

    it("preserves FormData multipart uploads without clobbering Content-Type to application/json", async () => {
      const apiDataMod = (await vite.ssrLoadModule(
        "/src/lib/api-data.ts",
      )) as typeof import("../lib/api-data.ts");

      let capturedHeaders: Record<string, string> | undefined;
      let capturedBody: BodyInit | null | undefined;
      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        capturedHeaders = init?.headers as Record<string, string> | undefined;
        capturedBody = init?.body;
        return new Response(
          JSON.stringify({
            format: "csv",
            headers: ["name"],
            total_rows: 1,
            suggested_mapping: {},
            sample_rows: [],
            warnings: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }) as typeof fetch;

      const fd = new FormData();
      fd.append("file", new Blob(["name\nAlice\n"], { type: "text/csv" }), "data.csv");
      await apiDataMod.apiData.previewTableImport("tbl-1", fd);

      assert.ok(capturedBody instanceof FormData);
      assert.equal(
        capturedHeaders?.["Content-Type"],
        undefined,
        "FormData uploads must NOT set Content-Type: application/json",
      );
    });

    it("executeRawAPI triggers broadcastAuthRevoked on 401 for cookie auth (and blank Authorization) but skips when explicit Bearer Authorization is provided", async () => {
      const [sseMod, apiWsMod] = await Promise.all([
        vite.ssrLoadModule("/src/lib/sse-leader.ts") as Promise<
          typeof import("../lib/sse-leader.ts")
        >,
        vite.ssrLoadModule("/src/lib/api-workflows-studio.ts") as Promise<
          typeof import("../lib/api-workflows-studio.ts")
        >,
      ]);

      let revokedCount = 0;
      const unsub = sseMod.subscribeAuthRevoked(() => {
        revokedCount += 1;
      });
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ code: "AUTH_UNAUTHORIZED" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        })) as typeof fetch;

      try {
        await apiWsMod.apiWorkflowsStudio.executeRawAPI("GET", "/api/v1/spaces");
        assert.equal(revokedCount, 1, "cookie-based 401 must broadcast auth revoked");

        await apiWsMod.apiWorkflowsStudio.executeRawAPI("GET", "/api/v1/spaces", undefined, {
          Authorization: "   ",
        });
        assert.equal(revokedCount, 2, "blank Authorization header must still treat as cookie auth");

        await apiWsMod.apiWorkflowsStudio.executeRawAPI("GET", "/api/v1/spaces", undefined, {
          Authorization: "Bearer fdb_test_invalid_pat",
        });
        assert.equal(
          revokedCount,
          2,
          "explicit non-empty Authorization header must NOT revoke browser cookie session",
        );
      } finally {
        unsub();
      }
    });

    it("sends X-FDBase-Locale header from stored fdbase-locale without overriding explicit caller header", async () => {
      const httpMod = (await vite.ssrLoadModule(
        "/src/lib/http.ts",
      )) as typeof import("../lib/http.ts");
      const store = new Map<string, string>();
      const prevLS = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: {
          getItem: (k: string) => store.get(k) ?? null,
          setItem: (k: string, v: string) => {
            store.set(k, v);
          },
          removeItem: (k: string) => {
            store.delete(k);
          },
        },
      });

      const seenHeaders: Array<Record<string, string> | undefined> = [];
      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        seenHeaders.push(init?.headers as Record<string, string> | undefined);
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as typeof fetch;

      try {
        store.set("fdbase-locale", "en");
        await httpMod.requestJSON("/api/v1/conversations/c1/messages", {
          method: "POST",
          body: JSON.stringify({ content: "smoke ping" }),
        });
        assert.equal(seenHeaders[0]?.["X-FDBase-Locale"], "en");

        store.set("fdbase-locale", "zh-CN");
        await httpMod.requestResponse("/api/v1/health");
        assert.equal(seenHeaders[1]?.["X-FDBase-Locale"], "zh-CN");

        // Explicit caller header wins over localStorage.
        await httpMod.requestJSON("/api/v1/conversations/c1/messages", {
          method: "POST",
          headers: { "x-fdbase-locale": "en" },
          body: JSON.stringify({ content: "explicit" }),
        });
        assert.equal(seenHeaders[2]?.["x-fdbase-locale"], "en");
        assert.equal(seenHeaders[2]?.["X-FDBase-Locale"], undefined);
      } finally {
        if (prevLS) {
          Object.defineProperty(globalThis, "localStorage", prevLS);
        } else {
          delete (globalThis as Record<string, unknown>).localStorage;
        }
      }
    });
  });
});
