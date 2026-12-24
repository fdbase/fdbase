import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  apiKbGovernance,
  getLifecycleBadgeTone,
  getLifecycleLabel,
  getReviewBadgeTone,
  getReviewStateLabel,
} from "../lib/api-kb-governance.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "../..");
const SRC_DIR = path.join(WEB_ROOT, "src");

const ORIGINAL_FETCH = globalThis.fetch;

interface RecordedRequest {
  url: string;
  method: string;
  body?: unknown;
}

function installMockFetch(handler: (req: RecordedRequest) => { status?: number; body?: unknown }) {
  const recorded: RecordedRequest[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
    const rec: RecordedRequest = { url, method, body };
    recorded.push(rec);
    const resp = handler(rec);
    const status = resp.status ?? 200;
    return {
      ok: status >= 200 && status < 300,
      status,
      headers: new Headers(),
      text: async () => (resp.body === undefined ? "" : JSON.stringify(resp.body)),
    } as Response;
  }) as typeof fetch;
  return recorded;
}

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
});

describe("KB Enterprise Governance UI API client (api-kb-governance.ts)", () => {
  it("routes all governance, publish, verify, deprecate, taxonomy & ACL calls via requestJSON", async () => {
    const recorded = installMockFetch((req) => {
      if (req.url.includes("/kb/governance")) {
        return {
          body: { space: "corp", items: [{ file_id: "f-1", lifecycle_status: "published" }] },
        };
      }
      if (req.url.includes("/files/governance")) {
        return { body: { file_id: "f-1", lifecycle_status: "draft", review_state: "ok" } };
      }
      if (req.url.includes("/files/publish")) {
        return { body: { status: "in_review", approval_id: "apv-1", direct_published: false } };
      }
      if (req.url.includes("/files/verify")) {
        return { body: { file_id: "f-1", review_state: "ok" } };
      }
      if (req.url.includes("/files/deprecate")) {
        return { body: { status: "deprecated" } };
      }
      if (req.url.includes("/kb/taxonomy") && req.method === "GET") {
        return { body: { space: "corp", items: [{ id: "t-1", slug: "hr", name: "HR" }] } };
      }
      if (req.url.includes("/kb/taxonomy") && req.method === "POST") {
        return { status: 201, body: { id: "t-2", slug: "benefits", name: "Benefits" } };
      }
      if (req.url.includes("/kb/acl") && req.method === "GET") {
        return { body: { space: "corp", items: [{ id: "p-1", mode: "restricted", entries: [] }] } };
      }
      if (req.url.includes("/kb/acl") && req.method === "PUT") {
        return { body: { id: "p-1", mode: "restricted", entries: [] } };
      }
      return { body: { deleted: true } };
    });

    const list = await apiKbGovernance.listSpaceGovernance("corp", {
      lifecycle_status: "published",
      review_state: "overdue",
      tag: "hr",
    });
    assert.equal(list.length, 1);
    assert.match(recorded[0].url, /\/api\/v1\/spaces\/corp\/kb\/governance\?/);
    assert.match(recorded[0].url, /lifecycle_status=published/);
    assert.match(recorded[0].url, /review_state=overdue/);
    assert.match(recorded[0].url, /tag=hr/);

    await apiKbGovernance.getFileGovernance("corp", "policies/handbook.md");
    assert.equal(
      recorded[1].url,
      "/api/v1/spaces/corp/files/governance?path=policies%2Fhandbook.md",
    );

    await apiKbGovernance.patchFileGovernance("corp", "policies/handbook.md", {
      review_cycle_days: 90,
      authority_tier: "canonical",
    });
    assert.equal(recorded[2].method, "PATCH");
    assert.deepEqual(recorded[2].body, {
      path: "policies/handbook.md",
      review_cycle_days: 90,
      authority_tier: "canonical",
    });

    const pub = await apiKbGovernance.publishFile("corp", {
      path: "policies/handbook.md",
      publish_policy: "require_hitl_approval",
    });
    assert.equal(pub.approval_id, "apv-1");
    assert.equal(recorded[3].method, "POST");
    assert.equal(recorded[3].url, "/api/v1/spaces/corp/files/publish");

    await apiKbGovernance.verifyFile("corp", { path: "policies/handbook.md" });
    assert.equal(recorded[4].url, "/api/v1/spaces/corp/files/verify");

    await apiKbGovernance.deprecateFile("corp", {
      path: "policies/handbook.md",
      target_status: "deprecated",
    });
    assert.equal(recorded[5].url, "/api/v1/spaces/corp/files/deprecate");

    const terms = await apiKbGovernance.listTaxonomy("corp");
    assert.equal(terms.length, 1);
    await apiKbGovernance.createTaxonomyTerm("corp", { slug: "benefits", name: "Benefits" });
    await apiKbGovernance.deleteTaxonomyTerm("corp", "t-2");
    assert.equal(recorded[8].method, "DELETE");

    const policies = await apiKbGovernance.listAclPolicies("corp", {
      target_kind: "folder",
      target_path: "finance",
    });
    assert.equal(policies.length, 1);
    await apiKbGovernance.upsertAclPolicy("corp", {
      target_kind: "folder",
      target_path: "finance",
      mode: "restricted",
      entries: [
        { subject_type: "department", subject_id: "dept-1", effect: "allow", permission: "read" },
      ],
    });
    assert.equal(recorded[10].method, "PUT");
    await apiKbGovernance.deleteAclPolicy("corp", {
      target_kind: "folder",
      target_path: "finance",
    });
    assert.equal(recorded[11].method, "DELETE");
  });

  it("maps lifecycle and review SLA tones and labels cleanly for zh/en", () => {
    assert.equal(getLifecycleBadgeTone("published"), "success");
    assert.equal(getLifecycleBadgeTone("in_review"), "accent");
    assert.equal(getLifecycleBadgeTone("deprecated"), "warning");
    assert.equal(getLifecycleBadgeTone("archived"), "destructive");
    assert.equal(getLifecycleBadgeTone("draft"), "neutral");

    assert.equal(getLifecycleLabel("published", true), "已生效");
    assert.equal(getLifecycleLabel("in_review", false), "In Review");
    assert.equal(getReviewBadgeTone("overdue"), "destructive");
    assert.equal(getReviewBadgeTone("due_soon"), "warning");
    assert.equal(getReviewBadgeTone("ok"), "success");
    assert.equal(getReviewStateLabel("overdue", true), "复审已逾期");
    assert.equal(getReviewStateLabel("due_soon", false), "Review Due Soon");
  });
});

describe("KB Governance UI static guardrails (Issue #116 & Tone UI v1.3)", () => {
  const files = [
    path.join(SRC_DIR, "lib/api-kb-governance.ts"),
    path.join(SRC_DIR, "components/spaces/DocGovernanceHeader.tsx"),
    path.join(SRC_DIR, "components/spaces/DocAclDialog.tsx"),
  ];

  it("keeps DocGovernanceHeader.tsx <= 250 LOC", () => {
    const raw = fs.readFileSync(
      path.join(SRC_DIR, "components/spaces/DocGovernanceHeader.tsx"),
      "utf8",
    );
    const loc = raw.endsWith("\n") ? raw.split("\n").length - 1 : raw.split("\n").length;
    assert.ok(loc <= 250, `DocGovernanceHeader.tsx must be <= 250 LOC, got ${loc}`);
  });

  it("enforces zero bare fetch(), zero #hex literals, zero catch-all transitions, and zero @radix-ui", () => {
    const bareFetchPattern = /\bfetch\s*\(/;
    const hexPattern = /#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/;
    const forbiddenTransition = ["transition", "all"].join("-");
    const transitionAllPattern = new RegExp(`\\b${forbiddenTransition}\\b`);
    const radixPattern = /@radix-ui\//;

    for (const file of files) {
      const content = fs.readFileSync(file, "utf8");
      const rel = path.relative(WEB_ROOT, file);
      assert.equal(bareFetchPattern.test(content), false, `${rel} must not use bare fetch()`);
      assert.equal(hexPattern.test(content), false, `${rel} must not contain #hex color literals`);
      assert.equal(
        transitionAllPattern.test(content),
        false,
        `${rel} must not use ${forbiddenTransition}`,
      );
      assert.equal(radixPattern.test(content), false, `${rel} must not import @radix-ui`);
    }

    const apiSrc = fs.readFileSync(path.join(SRC_DIR, "lib/api-kb-governance.ts"), "utf8");
    assert.match(apiSrc, /import\s*\{[^}]*\brequestJSON\b[^}]*\}\s*from\s*"\.\/http\.ts"/);
  });
});
