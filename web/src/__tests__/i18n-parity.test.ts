import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { en } from "../lib/locales/en.ts";
import { zhCN } from "../lib/locales/zh-CN.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, "..");

/**
 * Recursively flattens a nested translation dictionary into dot-delimited leaf entries.
 * Preserves existing flat keys (`"a.b"`) and also supports nested objects if introduced later.
 */
function flattenLocale(obj: Record<string, unknown>, prefix = ""): Map<string, string> {
  const result = new Map<string, string>();
  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      const nested = flattenLocale(value as Record<string, unknown>, fullKey);
      for (const [nestedKey, nestedVal] of nested) {
        result.set(nestedKey, nestedVal);
      }
    } else {
      assert.equal(
        typeof value,
        "string",
        `Expected string translation at "${fullKey}", got ${typeof value}`,
      );
      result.set(fullKey, value as string);
    }
  }
  return result;
}

function extractPlaceholders(template: string): string[] {
  const vars: string[] = [];
  for (const match of template.matchAll(/\{\{(\w+)\}\}/g)) {
    vars.push(match[1]);
  }
  return vars.sort();
}

function hasMalformedPlaceholder(template: string): boolean {
  const stripped = template.replace(/\{\{\w+\}\}/g, "");
  return (
    stripped.includes("{{") ||
    stripped.includes("}}") ||
    stripped.includes("{") ||
    stripped.includes("}")
  );
}

function collectSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "__tests__") continue;
      files.push(...collectSourceFiles(fullPath));
    } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
      files.push(fullPath);
    }
  }
  return files;
}

describe("i18n parity & interpolation integrity (zh-CN <-> en)", () => {
  const zhMap = flattenLocale(zhCN);
  const enMap = flattenLocale(en);

  it("maintains 100% identical translation key sets between zh-CN and en", () => {
    assert.ok(zhMap.size > 0, "zh-CN locale dictionary must not be empty");
    assert.ok(enMap.size > 0, "en locale dictionary must not be empty");

    const missingInEn = [...zhMap.keys()].filter((key) => !enMap.has(key));
    const missingInZh = [...enMap.keys()].filter((key) => !zhMap.has(key));

    assert.deepEqual(
      missingInEn,
      [],
      `Keys present in zh-CN but missing in en: ${missingInEn.join(", ")}`,
    );
    assert.deepEqual(
      missingInZh,
      [],
      `Keys present in en but missing in zh-CN: ${missingInZh.join(", ")}`,
    );
    assert.equal(zhMap.size, enMap.size);
  });

  it("contains zero empty or whitespace-only translation strings", () => {
    const emptyZh: string[] = [];
    const emptyEn: string[] = [];

    for (const [key, val] of zhMap) {
      if (val.trim().length === 0) emptyZh.push(key);
    }
    for (const [key, val] of enMap) {
      if (val.trim().length === 0) emptyEn.push(key);
    }

    assert.deepEqual(emptyZh, [], `Empty zh-CN values: ${emptyZh.join(", ")}`);
    assert.deepEqual(emptyEn, [], `Empty en values: ${emptyEn.join(", ")}`);
  });

  it("contains zero unclosed or malformed {{...}} interpolation placeholders and matching variable sets", () => {
    const malformed: string[] = [];
    const mismatchedVars: string[] = [];

    for (const [key, zhVal] of zhMap) {
      const enVal = enMap.get(key) ?? "";

      if (hasMalformedPlaceholder(zhVal)) {
        malformed.push(`zh-CN[${key}] = ${JSON.stringify(zhVal)}`);
      }
      if (hasMalformedPlaceholder(enVal)) {
        malformed.push(`en[${key}] = ${JSON.stringify(enVal)}`);
      }

      const zhVars = extractPlaceholders(zhVal);
      const enVars = extractPlaceholders(enVal);
      if (zhVars.join(",") !== enVars.join(",")) {
        mismatchedVars.push(`${key}: zh=[${zhVars.join(",")}] vs en=[${enVars.join(",")}]`);
      }
    }

    assert.deepEqual(
      malformed,
      [],
      `Malformed interpolation placeholders:\n${malformed.join("\n")}`,
    );
    assert.deepEqual(
      mismatchedVars,
      [],
      `Interpolation placeholder mismatch between zh-CN and en:\n${mismatchedVars.join("\n")}`,
    );
  });

  it("resolves every static t('...') key referenced in web/src against both locale dictionaries", () => {
    const sourceFiles = collectSourceFiles(SRC_DIR);
    const unresolved: string[] = [];
    let checkedRefs = 0;

    for (const file of sourceFiles) {
      const content = fs.readFileSync(file, "utf8");
      for (const match of content.matchAll(/\bt\(\s*["']([a-zA-Z0-9_.-]+)["']/g)) {
        checkedRefs += 1;
        const key = match[1];
        if (!zhMap.has(key) || !enMap.has(key)) {
          unresolved.push(`${path.relative(SRC_DIR, file)}: ${key}`);
        }
      }
    }

    assert.ok(checkedRefs > 0, "Expected static t(...) usages in web/src");
    assert.deepEqual(unresolved, [], `Unresolved translation keys:\n${unresolved.join("\n")}`);
  });
});
