import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isSafeHref } from "../src/lib/safeHref.ts";

describe("isSafeHref (ExtensionReadme link sanitizer)", () => {
  it("allows explicit http(s) URLs and same-origin root-relative paths", () => {
    for (const ok of [
      "https://fdbase.com/docs",
      "http://localhost:8080/healthz",
      "/extensions/ext-office-refinery",
      "/docs#self-host",
      "/",
    ]) {
      assert.equal(isSafeHref(ok), true, `expected ${ok} to be allowed`);
    }
  });

  it("blocks protocol-relative URLs, backslash variants, and dangerous schemes", () => {
    for (const bad of [
      "",
      "   ",
      "//evil.com",
      "//evil.com/phish",
      "  //evil.com/phish  ",
      "/\\evil.com",
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "ftp://files.example.com/a",
      "https://fdbase.com/\nEvil: 1",
    ]) {
      assert.equal(isSafeHref(bad), false, `expected ${bad} to be blocked`);
    }
  });
});
