import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import worker, {
  resetRateLimiterForTests,
  type D1DatabaseLike,
  type D1PreparedStatementLike,
  type Env,
  type R2BucketLike,
} from "../src/index.ts";
import { redactSensitiveText } from "../src/redaction.ts";

class InMemoryD1 implements D1DatabaseLike {
  crashGroups = new Map<string, Record<string, unknown>>();
  crashEvents = new Map<string, Record<string, unknown>>();
  feedbackTickets = new Map<string, Record<string, unknown>>();
  telemetryDaily = new Map<string, Record<string, unknown>>();

  prepare(query: string): D1PreparedStatementLike {
    const db = this;
    let params: unknown[] = [];
    const stmt: D1PreparedStatementLike = {
      bind(...values: unknown[]) {
        params = values;
        return stmt;
      },
      async first<T>() {
        const q = query.replace(/\s+/g, " ").trim();
        if (q.startsWith("SELECT crash_id FROM crash_events WHERE fingerprint = ? AND install_id = ?")) {
          const fp = String(params[0]);
          const installId = String(params[1]);
          for (const row of db.crashEvents.values()) {
            if (row.fingerprint === fp && row.install_id === installId) {
              return { crash_id: row.crash_id } as T;
            }
          }
          return null;
        }
        if (q.startsWith("SELECT crash_id, install_id, fingerprint, triggered_by FROM crash_events WHERE crash_id = ?") || q.startsWith("SELECT crash_id FROM crash_events WHERE crash_id = ?")) {
          const row = db.crashEvents.get(String(params[0]));
          return (row ?? null) as T | null;
        }
        if (q.startsWith("SELECT fingerprint, occurrence_count FROM crash_groups")) {
          const row = db.crashGroups.get(String(params[0]));
          return (row ?? null) as T | null;
        }
        if (q.includes("COUNT(*) AS cnt FROM feedback_tickets")) {
          const cnt = [...db.feedbackTickets.values()].filter((r) => r.status === "new").length;
          return { cnt } as T;
        }
        if (q.includes("COUNT(*) AS cnt FROM crash_groups")) {
          const cnt = [...db.crashGroups.values()].filter((r) => r.status === "open").length;
          return { cnt } as T;
        }
        if (q.includes("COUNT(DISTINCT install_id) AS cnt FROM telemetry_daily")) {
          const set = new Set([...db.telemetryDaily.values()].map((r) => r.install_id));
          return { cnt: set.size } as T;
        }
        return null;
      },
      async all<T>() {
        const q = query.replace(/\s+/g, " ").trim();
        if (q.startsWith("SELECT * FROM feedback_tickets")) {
          return { results: [...db.feedbackTickets.values()] as T[] };
        }
        if (q.startsWith("SELECT r2_artifact_keys FROM feedback_tickets")) {
          const results = [...db.feedbackTickets.values()].filter((r) => r.install_id === params[0]);
          return { results: results as T[] };
        }
        if (q.startsWith("SELECT * FROM crash_groups")) {
          return { results: [...db.crashGroups.values()] as T[] };
        }
        return { results: [] };
      },
      async run() {
        const q = query.replace(/\s+/g, " ").trim();
        if (q.startsWith("INSERT INTO crash_groups")) {
          db.crashGroups.set(String(params[0]), {
            fingerprint: params[0],
            client: params[1],
            source: params[2],
            error_type: params[3],
            sample_message: params[4],
            first_version: params[5],
            last_version: params[6],
            first_seen_at: params[7],
            last_seen_at: params[8],
            occurrence_count: 1,
            affected_installs: 1,
            status: "open",
          });
        } else if (q.startsWith("UPDATE crash_groups SET last_version")) {
          const g = db.crashGroups.get(String(params[3]));
          if (g) {
            g.last_version = params[0];
            g.last_seen_at = params[1];
            g.occurrence_count = Number(g.occurrence_count || 0) + 1;
            g.affected_installs = Number(g.affected_installs || 0) + Number(params[2] || 0);
          }
        } else if (q.startsWith("UPDATE crash_groups SET status")) {
          const g = db.crashGroups.get(String(params[2]));
          if (g) g.status = params[0];
        } else if (q.startsWith("INSERT INTO crash_events")) {
          db.crashEvents.set(String(params[0]), {
            crash_id: params[0],
            fingerprint: params[1],
            install_id: params[2],
            client: params[3],
            app_version: params[4],
            os: params[5],
            arch: params[6],
            fatal: params[7],
            payload_json: params[8],
            user_note: params[9],
            contact: params[10],
            triggered_by: params[11],
            created_at: params[12],
          });
        } else if (q.startsWith("UPDATE crash_events")) {
          const ev = db.crashEvents.get(String(params[3]));
          if (ev && ev.install_id === params[4] && ev.fingerprint === params[5]) {
            if (params[0]) ev.user_note = params[0];
            if (params[1]) ev.contact = params[1];
            ev.triggered_by = params[2];
          }
        } else if (q.startsWith("INSERT INTO feedback_tickets")) {
          db.feedbackTickets.set(String(params[0]), {
            feedback_id: params[0],
            ticket_code: params[1],
            install_id: params[2],
            client: params[3],
            category: params[4],
            severity: params[5],
            title: params[6],
            description: params[7],
            contact: params[8],
            app_version: params[9],
            related_crash_id: params[10],
            env_json: params[11],
            r2_artifact_keys: params[12],
            status: "new",
            created_at: params[13],
          });
        } else if (q.startsWith("UPDATE feedback_tickets SET status")) {
          const fb = db.feedbackTickets.get(String(params[1]));
          if (fb) fb.status = params[0];
        } else if (q.startsWith("INSERT INTO telemetry_daily")) {
          const key = `${params[0]}:${params[1]}:${params[2]}`;
          db.telemetryDaily.set(key, {
            day: params[0],
            install_id: params[1],
            client: params[2],
            app_version: params[3],
            os: params[4],
            arch: params[5],
            deploy_mode: params[6],
            profile: params[7],
            metrics_json: params[8],
            updated_at: params[9],
          });
        } else if (q.startsWith("DELETE FROM feedback_tickets")) {
          for (const [k, v] of db.feedbackTickets.entries()) {
            if (v.install_id === params[0]) db.feedbackTickets.delete(k);
          }
        } else if (q.startsWith("DELETE FROM crash_events")) {
          for (const [k, v] of db.crashEvents.entries()) {
            if (v.install_id === params[0]) db.crashEvents.delete(k);
          }
        } else if (q.startsWith("DELETE FROM telemetry_daily")) {
          for (const [k, v] of db.telemetryDaily.entries()) {
            if (v.install_id === params[0]) db.telemetryDaily.delete(k);
          }
        }
        return { success: true };
      },
    };
    return stmt;
  }
}

class InMemoryR2 implements R2BucketLike {
  store = new Map<string, { bytes: Uint8Array; contentType?: string }>();
  async put(key: string, value: ArrayBuffer | Uint8Array | string, options?: { httpMetadata?: { contentType?: string } }) {
    const bytes =
      value instanceof Uint8Array
        ? value
        : typeof value === "string"
          ? new TextEncoder().encode(value)
          : new Uint8Array(value);
    this.store.set(key, { bytes, contentType: options?.httpMetadata?.contentType });
  }
  async get(key: string) {
    const found = this.store.get(key);
    if (!found) return null;
    return {
      key,
      size: found.bytes.byteLength,
      httpMetadata: { contentType: found.contentType },
      body: new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(found.bytes);
          c.close();
        },
      }),
    };
  }
  async delete(keys: string | string[]) {
    for (const k of Array.isArray(keys) ? keys : [keys]) {
      this.store.delete(k);
    }
  }
}

describe("fdbase-ingest-worker (ADR-0009)", () => {
  let db: InMemoryD1;
  let bucket: InMemoryR2;
  let env: Env;

  beforeEach(() => {
    resetRateLimiterForTests();
    db = new InMemoryD1();
    bucket = new InMemoryR2();
    env = {
      INGEST_DB: db,
      INGEST_BUCKET: bucket,
      INGEST_ADMIN_TOKEN: "super-secret-admin-token-for-tests",
    };
  });

  it("redacts all 8 golden contract secret and home-path classes", () => {
    const samples = [
      ["postgres://admin:s3cr3tPass@db.internal:5432/fdbase", "s3cr3tPass"],
      ["https://deploy:topsecret@proxy.corp.local/api", "topsecret"],
      ["Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV", "eyJhbGciOi"],
      ["sk-proj-" + "abcd1234efgh5678 " + "fdb_live_" + "99887766 " + "ghp_" + "1234567890abcdef1234", "fdb_live_" + "99887766"],
      ["enc:v1:YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXo=", "YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXo="],
      ['{"api_key":"my-secret-value","password":"hunter2","safe":"visible"}', "hunter2"],
      ["-----BEGIN " + "PRIVATE KEY-----\nMIIEvQIBADAN\n-----END " + "PRIVATE KEY-----", "MIIEvQIBADAN"],
      [["", "Users", "alice", "work", "main.go:42"].join("/") + " and " + ["C:", "Users", "bob", "config.json"].join("\\"), ["", "Users", "alice", ""].join("/")],
      ["open /Users/alice and " + ["C:", "Users", "bob"].join("\\") + " without trailing separators", "alice"],
      ["AKIA" + "IOSFODNN7EXAMPLE leaked", "AKIA" + "IOSFODNN7EXAMPLE"],
    ] as const;

    for (const [input, secret] of samples) {
      const out = redactSensitiveText(input);
      assert.ok(!out.includes(secret), `failed to redact ${secret} in ${out}`);
    }
  });

  it("aggregates crashes by fingerprint and upserts user_note on same crash_id", async () => {
    const baseCrash = {
      schema_version: 1,
      crash_id: "crash-uuid-0001",
      install_id: "install-uuid-0001",
      client: "web",
      app_version: "0.9.2",
      os: "macos",
      arch: "arm64",
      fatal: true,
      source: "web_boundary",
      error: {
        type: "TypeError",
        message: "Failed with sk-live-secret999999",
        frames: [{ file: ["", "Users", "alice", "src", "App.tsx"].join("/"), fn: "render", line: 10 }],
      },
      triggered_by: "auto_background",
    };

    const r1 = await worker.fetch(
      new Request("https://ingest.fdbase.com/v1/crashes", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "1.1.1.1" },
        body: JSON.stringify(baseCrash),
      }),
      env,
    );
    assert.equal(r1.status, 201);
    const d1 = (await r1.json()) as { fingerprint: string };
    assert.equal(db.crashGroups.get(d1.fingerprint)?.occurrence_count, 1);
    assert.ok(!String(db.crashEvents.get("crash-uuid-0001")?.payload_json).includes("sk-live-secret999999"));

    // User adds note to same crash_id -> upsert without double counting group.
    const r2 = await worker.fetch(
      new Request("https://ingest.fdbase.com/v1/crashes", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "1.1.1.1" },
        body: JSON.stringify({ ...baseCrash, user_note: "clicked drawer", triggered_by: "user_confirmed" }),
      }),
      env,
    );
    assert.equal(r2.status, 201);
    assert.equal(db.crashGroups.get(d1.fingerprint)?.occurrence_count, 1);
    assert.equal(db.crashEvents.get("crash-uuid-0001")?.user_note, "clicked drawer");

    // Second distinct crash_id with same stack increments occurrence_count.
    const r3 = await worker.fetch(
      new Request("https://ingest.fdbase.com/v1/crashes", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "1.1.1.1" },
        body: JSON.stringify({ ...baseCrash, crash_id: "crash-uuid-0002" }),
      }),
      env,
    );
    assert.equal(r3.status, 201);
    assert.equal(db.crashGroups.get(d1.fingerprint)?.occurrence_count, 2);
  });

  it("handles multipart feedback with valid PNG magic bytes and rejects spoofed images", async () => {
    const validPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
    const form = new FormData();
    form.set(
      "payload",
      JSON.stringify({
        schema_version: 1,
        feedback_id: "fb-uuid-0001",
        install_id: "install-uuid-0001",
        client: "web",
        category: "bug",
        description: "DSN postgres://u:pass123@db.local:5432/fdb failed",
      }),
    );
    form.set("screenshot_0", new Blob([validPng], { type: "image/png" }), "shot.png");

    const okRes = await worker.fetch(
      new Request("https://ingest.fdbase.com/v1/feedback", {
        method: "POST",
        headers: { "CF-Connecting-IP": "2.2.2.2" },
        body: form,
      }),
      env,
    );
    assert.equal(okRes.status, 201);
    const body = (await okRes.json()) as { ticket_code: string; feedback_id: string };
    assert.match(body.ticket_code, /^FB-\d{8}-[A-F0-9]{8}$/);
    assert.notEqual(body.feedback_id, "fb-uuid-0001");
    assert.match(body.feedback_id, /^[0-9a-f-]{36}$/);
    assert.equal(bucket.store.size, 1);
    assert.ok([...bucket.store.keys()][0]?.includes(body.feedback_id));
    assert.ok(!String(db.feedbackTickets.get(body.feedback_id)?.description).includes("pass123"));

    // Spoofed PNG must be rejected.
    const badForm = new FormData();
    badForm.set(
      "payload",
      JSON.stringify({ schema_version: 1, install_id: "install-uuid-0001", client: "web", description: "bad" }),
    );
    badForm.set("screenshot_0", new Blob(["<html>evil</html>"], { type: "image/png" }), "evil.png");
    const badRes = await worker.fetch(
      new Request("https://ingest.fdbase.com/v1/feedback", {
        method: "POST",
        headers: { "CF-Connecting-IP": "2.2.2.2" },
        body: badForm,
      }),
      env,
    );
    assert.equal(badRes.status, 400);
  });

  it("enforces idempotent telemetry, fail-closed admin auth, and full install_id deletion", async () => {
    const telReq = () =>
      new Request("https://ingest.fdbase.com/v1/telemetry", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "3.3.3.3" },
        body: JSON.stringify({
          schema_version: 1,
          install_id: "install-del-0001",
          client: "server",
          app_version: "0.9.2",
          os: "linux",
          arch: "amd64",
          deploy_mode: "docker",
          profile: "fde",
          official_plugins: ["ext-pm"],
          third_party_plugin_count: 1,
        }),
      });

    assert.equal((await worker.fetch(telReq(), env)).status, 202);
    assert.equal((await worker.fetch(telReq(), env)).status, 202);
    assert.equal(db.telemetryDaily.size, 1);

    // Admin fail-closed without token & when token unconfigured.
    assert.equal(
      (await worker.fetch(new Request("https://ingest.fdbase.com/admin/api/overview"), env)).status,
      401,
    );
    assert.equal(
      (
        await worker.fetch(new Request("https://ingest.fdbase.com/admin/api/overview"), {
          ...env,
          INGEST_ADMIN_TOKEN: "",
        })
      ).status,
      503,
    );

    const ovRes = await worker.fetch(
      new Request("https://ingest.fdbase.com/admin/api/overview", {
        headers: { Authorization: "Bearer super-secret-admin-token-for-tests" },
      }),
      env,
    );
    assert.equal(ovRes.status, 200);
    const ov = (await ovRes.json()) as { unique_telemetry_installs: number };
    assert.equal(ov.unique_telemetry_installs, 1);

    // Delete all records by install_id.
    const delRes = await worker.fetch(
      new Request("https://ingest.fdbase.com/admin/api/installs/install-del-0001", {
        method: "DELETE",
        headers: { Authorization: "Bearer super-secret-admin-token-for-tests" },
      }),
      env,
    );
    assert.equal(delRes.status, 200);
    assert.equal(db.telemetryDaily.size, 0);
  });

  it("forces server-generated feedback IDs, ignores client IDs, and never overwrites tickets", async () => {
    const validPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);
    const maliciousId = "../../etc/passwd";
    const form = new FormData();
    form.set(
      "payload",
      JSON.stringify({
        schema_version: 1,
        feedback_id: maliciousId,
        install_id: "install-fb-id-01",
        client: "web",
        category: "bug",
        description: "first ticket",
      }),
    );
    form.set("screenshot_0", new Blob([validPng], { type: "image/png" }), "s.png");

    const res1 = await worker.fetch(
      new Request("https://ingest.fdbase.com/v1/feedback", {
        method: "POST",
        headers: { "CF-Connecting-IP": "5.5.5.1" },
        body: form,
      }),
      env,
    );
    assert.equal(res1.status, 201);
    const body1 = (await res1.json()) as { feedback_id: string; ticket_code: string };
    assert.notEqual(body1.feedback_id, maliciousId);
    assert.match(body1.feedback_id, /^[0-9a-f-]{36}$/);
    assert.equal(db.feedbackTickets.size, 1);
    assert.ok(db.feedbackTickets.has(body1.feedback_id));
    assert.ok(!db.feedbackTickets.has(maliciousId));
    for (const key of bucket.store.keys()) {
      assert.ok(key.startsWith(`feedback/`));
      assert.ok(key.includes(body1.feedback_id));
      assert.ok(!key.includes(".."));
    }

    // Reusing the client feedback_id (or another ticket's id) must create a new ticket, never overwrite.
    for (const [ip, reusedId, desc] of [
      ["5.5.5.2", maliciousId, "second ticket"],
      ["5.5.5.3", body1.feedback_id, "third ticket"],
    ] as const) {
      const res = await worker.fetch(
        new Request("https://ingest.fdbase.com/v1/feedback", {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip },
          body: JSON.stringify({
            schema_version: 1,
            feedback_id: reusedId,
            install_id: "install-fb-id-02",
            client: "web",
            category: "bug",
            description: desc,
          }),
        }),
        env,
      );
      assert.equal(res.status, 201);
      const body = (await res.json()) as { feedback_id: string };
      assert.notEqual(body.feedback_id, reusedId);
      assert.notEqual(body.feedback_id, body1.feedback_id);
    }
    assert.equal(db.feedbackTickets.size, 3);
    const descriptions = [...db.feedbackTickets.values()].map((t) => t.description);
    assert.ok(descriptions.includes("first ticket"));
    assert.ok(descriptions.includes("second ticket"));
    assert.ok(descriptions.includes("third ticket"));
  });

  it("ignores client-supplied crash fingerprint, computes it server-side, and tracks affected_installs distinctly", async () => {
    const baseCrash = {
      schema_version: 1,
      client: "desktop",
      app_version: "0.9.2",
      os: "macos",
      arch: "arm64",
      source: "desktop_boundary",
      error: {
        type: "TypeError",
        message: "boom",
        frames: [{ file: "/app/main.js", fn: "run", line: 1 }],
      },
    };
    const suppliedA = "a".repeat(32);
    const suppliedB = "b".repeat(32);

    const r1 = await worker.fetch(
      new Request("https://ingest.fdbase.com/v1/crashes", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "6.6.6.1" },
        body: JSON.stringify({
          ...baseCrash,
          crash_id: "crash-fp-0001",
          install_id: "install-fp-0001",
          fingerprint: suppliedA,
        }),
      }),
      env,
    );
    assert.equal(r1.status, 201);
    const b1 = (await r1.json()) as { fingerprint: string };
    assert.notEqual(b1.fingerprint, suppliedA);
    assert.match(b1.fingerprint, /^[a-f0-9]{32}$/);
    assert.equal(db.crashGroups.has(suppliedA), false);
    assert.equal(db.crashGroups.get(b1.fingerprint)?.affected_installs, 1);

    // Same stack + same install, different client fingerprint -> same server fingerprint, distinct install not double-counted.
    const r2 = await worker.fetch(
      new Request("https://ingest.fdbase.com/v1/crashes", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "6.6.6.2" },
        body: JSON.stringify({
          ...baseCrash,
          crash_id: "crash-fp-0002",
          install_id: "install-fp-0001",
          fingerprint: suppliedB,
        }),
      }),
      env,
    );
    assert.equal(r2.status, 201);
    const b2 = (await r2.json()) as { fingerprint: string };
    assert.equal(b2.fingerprint, b1.fingerprint);
    assert.equal(db.crashGroups.has(suppliedB), false);
    assert.equal(db.crashGroups.get(b1.fingerprint)?.occurrence_count, 2);
    assert.equal(db.crashGroups.get(b1.fingerprint)?.affected_installs, 1);

    // Same stack from a new install -> affected_installs increments.
    const r3 = await worker.fetch(
      new Request("https://ingest.fdbase.com/v1/crashes", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "6.6.6.3" },
        body: JSON.stringify({
          ...baseCrash,
          crash_id: "crash-fp-0003",
          install_id: "install-fp-0002",
          fingerprint: suppliedA,
        }),
      }),
      env,
    );
    assert.equal(r3.status, 201);
    const b3 = (await r3.json()) as { fingerprint: string };
    assert.equal(b3.fingerprint, b1.fingerprint);
    assert.equal(db.crashGroups.get(b1.fingerprint)?.occurrence_count, 3);
    assert.equal(db.crashGroups.get(b1.fingerprint)?.affected_installs, 2);
  });

  it("returns 400 on malformed URI encoding in admin API segments and omits admin CORS wildcard", async () => {
    const authorization = "Bearer super-secret-admin-token-for-tests";
    const malformedRequests = [
      new Request("https://ingest.fdbase.com/admin/api/feedback/%E0%A4%A", {
        method: "PATCH",
        headers: { Authorization: authorization, "Content-Type": "application/json" },
        body: JSON.stringify({ status: "replied" }),
      }),
      new Request("https://ingest.fdbase.com/admin/api/crashes/%E0%A4%A", {
        method: "PATCH",
        headers: { Authorization: authorization, "Content-Type": "application/json" },
        body: JSON.stringify({ status: "triaged" }),
      }),
      new Request("https://ingest.fdbase.com/admin/api/artifacts/%E0%A4%A", {
        headers: { Authorization: authorization },
      }),
      new Request("https://ingest.fdbase.com/admin/api/installs/%E0%A4%A", {
        method: "DELETE",
        headers: { Authorization: authorization },
      }),
    ];

    for (const req of malformedRequests) {
      const res = await worker.fetch(req, env);
      assert.equal(res.status, 400, req.url);
      assert.equal(res.headers.get("access-control-allow-origin"), null);
      const body = (await res.json()) as { error: string };
      assert.equal(body.error, "malformed_uri_encoding");
    }

    const overview = await worker.fetch(
      new Request("https://ingest.fdbase.com/admin/api/overview", {
        headers: { Authorization: authorization },
      }),
      env,
    );
    assert.equal(overview.status, 200);
    assert.equal(overview.headers.get("access-control-allow-origin"), null);

    const preflight = await worker.fetch(
      new Request("https://ingest.fdbase.com/admin/api/overview", { method: "OPTIONS" }),
      env,
    );
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), null);

    const health = await worker.fetch(new Request("https://ingest.fdbase.com/v1/healthz"), env);
    assert.equal(health.status, 200);
    assert.equal(health.headers.get("access-control-allow-origin"), "*");
  });

  it("sanitizes Content-Disposition filenames on admin artifact downloads", async () => {
    const unsafeKey = 'feedback/2026-01-01/abc/evil"\r\nX-Injected.txt';
    await bucket.put(unsafeKey, new Uint8Array([1, 2, 3]), {
      httpMetadata: { contentType: "text/plain" },
    });
    const res = await worker.fetch(
      new Request(
        `https://ingest.fdbase.com/admin/api/artifacts/${encodeURIComponent(unsafeKey)}`,
        { headers: { Authorization: "Bearer super-secret-admin-token-for-tests" } },
      ),
      env,
    );
    assert.equal(res.status, 200);
    const disposition = res.headers.get("content-disposition") ?? "";
    assert.ok(disposition.startsWith("attachment; filename="));
    assert.equal(disposition.includes("\r"), false);
    assert.equal(disposition.includes("\n"), false);
    const filename = disposition.match(/^attachment; filename="([^"]*)"$/)?.[1];
    assert.ok(filename);
    assert.equal(filename.includes('"'), false);
    assert.ok(filename.includes("X-Injected.txt"));
    assert.equal(await res.text(), "\u0001\u0002\u0003");
  });

  it("gates user receipt email behind opt-in, redacts contact in alerts, sanitizes subjects, and supports /admin/api/test-email", async () => {
    const sent: Array<{ to: string | string[]; subject: string; text: string }> = [];
    const mailEnv: Env = {
      ...env,
      ALERT_EMAIL_TO: "support@fdbase.com",
      EMAIL: {
        async send(msg) {
          sent.push({ to: msg.to, subject: msg.subject, text: msg.text ?? "" });
          return { messageId: `msg-${sent.length}` };
        },
      },
    };

    // Default: no unauthenticated user receipt, contact redacted from operator alert.
    const fbRes = await worker.fetch(
      new Request("https://ingest.fdbase.com/v1/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "4.4.4.4" },
        body: JSON.stringify({
          schema_version: 1,
          install_id: "install-mail-0001",
          client: "web",
          category: "bug",
          title: 'Bad"\r\nBcc: evil@example.com',
          description: "Export button unresponsive",
          contact: "user@example.com",
        }),
      }),
      mailEnv,
    );
    assert.equal(fbRes.status, 201);
    assert.equal(sent.length, 1);
    assert.equal(sent[0]?.to, "support@fdbase.com");
    assert.ok(!sent[0]!.subject.includes("\r") && !sent[0]!.subject.includes("\n"));
    assert.ok(!sent[0]!.text.includes("user@example.com"));
    assert.ok(sent[0]!.text.includes("[REDACTED_CONTACT]"));

    // Explicit opt-in sends the user receipt.
    const optInRes = await worker.fetch(
      new Request("https://ingest.fdbase.com/v1/feedback", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "4.4.4.5" },
        body: JSON.stringify({
          schema_version: 1,
          install_id: "install-mail-0002",
          client: "web",
          category: "bug",
          description: "Opt-in receipt",
          contact: "user@example.com",
        }),
      }),
      { ...mailEnv, ENABLE_USER_RECEIPT_EMAIL: "true" },
    );
    assert.equal(optInRes.status, 201);
    assert.equal(sent.length, 3);
    assert.equal(sent[1]?.to, "support@fdbase.com");
    assert.equal(sent[2]?.to, "user@example.com");

    const testRes = await worker.fetch(
      new Request("https://ingest.fdbase.com/admin/api/test-email", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer super-secret-admin-token-for-tests",
        },
        body: JSON.stringify({}),
      }),
      mailEnv,
    );
    assert.equal(testRes.status, 200);
    const body = (await testRes.json()) as { ok: boolean; to: string; messageId?: string };
    assert.equal(body.ok, true);
    assert.equal(body.to, "support@fdbase.com");
    assert.equal(body.messageId, "msg-4");
  });

  it("rejects unauthenticated/cross-install/tampered overwrites of an existing crash_id with 409", async () => {
    const original = {
      schema_version: 1,
      crash_id: "crash-immutable-01",
      install_id: "install-owner-01",
      client: "web",
      app_version: "1.0.0",
      os: "macos",
      arch: "arm64",
      fatal: true,
      source: "web_boundary",
      error: {
        type: "RangeError",
        message: "original crash message",
        frames: [{ file: "src/App.tsx", fn: "render", line: 42 }],
      },
      triggered_by: "auto_background",
    };

    const r1 = await worker.fetch(
      new Request("https://ingest.fdbase.com/v1/crashes", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "6.6.6.1" },
        body: JSON.stringify(original),
      }),
      env,
    );
    assert.equal(r1.status, 201);

    // Attacker with different install_id tries to overwrite crash_id -> 409 Conflict.
    const attackerRes = await worker.fetch(
      new Request("https://ingest.fdbase.com/v1/crashes", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "6.6.6.2" },
        body: JSON.stringify({
          ...original,
          install_id: "install-attacker-99",
          user_note: "pwned",
          triggered_by: "user_confirmed",
        }),
      }),
      env,
    );
    assert.equal(attackerRes.status, 409);
    assert.equal(db.crashEvents.get("crash-immutable-01")?.user_note, null);

    // Tampered stack (different fingerprint) with same install_id -> 409 Conflict.
    const tamperedRes = await worker.fetch(
      new Request("https://ingest.fdbase.com/v1/crashes", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "6.6.6.1" },
        body: JSON.stringify({
          ...original,
          error: { type: "FakeError", message: "forged", frames: [] },
          user_note: "tampered",
          triggered_by: "user_confirmed",
        }),
      }),
      env,
    );
    assert.equal(tamperedRes.status, 409);

    // Legitimate owner confirms once -> 201, then subsequent overwrite -> 409 Conflict.
    const confirmRes = await worker.fetch(
      new Request("https://ingest.fdbase.com/v1/crashes", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "6.6.6.1" },
        body: JSON.stringify({ ...original, user_note: "legit note", triggered_by: "user_confirmed" }),
      }),
      env,
    );
    assert.equal(confirmRes.status, 201);
    assert.equal(db.crashEvents.get("crash-immutable-01")?.user_note, "legit note");

    const secondOverwrite = await worker.fetch(
      new Request("https://ingest.fdbase.com/v1/crashes", {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "6.6.6.1" },
        body: JSON.stringify({ ...original, user_note: "overwrite attempt", triggered_by: "user_confirmed" }),
      }),
      env,
    );
    assert.equal(secondOverwrite.status, 409);
    assert.equal(db.crashEvents.get("crash-immutable-01")?.user_note, "legit note");
  });

  it("rejects oversized multipart feedback by Content-Length and streaming cap before formData()", async () => {
    const tightEnv: Env = { ...env, MAX_FEEDBACK_ATTACHMENT_BYTES: "1024" };

    // 1. Declared oversized Content-Length is rejected immediately with 413.
    const clRes = await worker.fetch(
      new Request("https://ingest.fdbase.com/v1/feedback", {
        method: "POST",
        headers: {
          "Content-Type": "multipart/form-data; boundary=----test",
          "Content-Length": String(50 * 1024 * 1024),
          "CF-Connecting-IP": "7.7.7.1",
        },
        body: "------test--\r\n",
      }),
      tightEnv,
    );
    assert.equal(clRes.status, 413);

    // 2. Streaming oversized body without Content-Length is aborted cleanly with 413.
    const oversizedChunk = new Uint8Array(600 * 1024);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(oversizedChunk);
        controller.close();
      },
    });
    const streamReq = new Request("https://ingest.fdbase.com/v1/feedback", {
      method: "POST",
      headers: {
        "Content-Type": "multipart/form-data; boundary=----test",
        "CF-Connecting-IP": "7.7.7.2",
      },
      body: stream,
      // @ts-expect-error Node fetch requires duplex for ReadableStream request bodies.
      duplex: "half",
    });
    const streamRes = await worker.fetch(streamReq, tightEnv);
    assert.equal(streamRes.status, 413);
  });
});
