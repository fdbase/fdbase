import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

import {
  buildClientCrashPayload,
  clearBreadcrumbs,
  getBreadcrumbs,
  parseStackFrames,
  recordBreadcrumb,
  redactSensitiveText,
} from "../lib/crash-capture.ts";

describe("crash-capture redaction & breadcrumbs (ADR-0009)", () => {
  it("matches all golden redaction vectors in docs/contracts/diagnostics-redaction-golden.json", () => {
    const goldenPath = path.resolve(
      process.cwd(),
      "..",
      "docs",
      "contracts",
      "diagnostics-redaction-golden.json",
    );
    const raw = fs.readFileSync(goldenPath, "utf8");
    const doc = JSON.parse(raw) as {
      cases: Array<{
        name: string;
        input: string;
        must_not_contain: string[];
        must_contain?: string[];
      }>;
    };
    assert.ok(doc.cases.length >= 8);
    for (const tc of doc.cases) {
      const out = redactSensitiveText(tc.input);
      for (const forbidden of tc.must_not_contain) {
        assert.ok(!out.includes(forbidden), `case ${tc.name} leaked ${forbidden} in ${out}`);
      }
      for (const expected of tc.must_contain ?? []) {
        assert.ok(out.includes(expected), `case ${tc.name} missing ${expected} in ${out}`);
      }
    }
  });

  it("caps breadcrumbs at 20 and redacts secrets inside messages and stack frames", () => {
    clearBreadcrumbs();
    for (let i = 0; i < 25; i++) {
      recordBreadcrumb("nav", `visit #${i} with sk-secret-abcdef123456`);
    }
    const crumbs = getBreadcrumbs();
    assert.equal(crumbs.length, 20);
    assert.ok(!crumbs[0]!.msg.includes("sk-secret-abcdef123456"));

    const frames = parseStackFrames(
      "Error: boom\n    at renderView (/Users/alice/repo/src/App.tsx:42:10)",
    );
    assert.equal(frames.length, 1);
    assert.ok(!frames[0]!.file?.includes("/Users/alice/"));
    assert.equal(frames[0]!.line, 42);

    const payload = buildClientCrashPayload({
      error: new TypeError("failed with fdb_live_987654321"),
      source: "web_boundary",
      userNote: "postgres://admin:topsecret@db.internal:5432/fdbase",
    });
    assert.ok(!payload.error.message.includes("fdb_live_987654321"));
    assert.ok(!payload.user_note?.includes("topsecret"));
  });
});
