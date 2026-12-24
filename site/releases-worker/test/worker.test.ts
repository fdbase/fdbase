import assert from "node:assert/strict";
import test from "node:test";
import worker, {
  cacheControlForKey,
  inferContentType,
  isMutableControlPlaneKey,
  normalizeObjectKey,
  type Env,
  type R2Bucket,
  type R2ObjectBody,
} from "../src/index.ts";

test("normalizeObjectKey maps /releases and /registry prefixes accurately", () => {
  assert.deepEqual(normalizeObjectKey("/releases"), { key: "manifest.json" });
  assert.deepEqual(normalizeObjectKey("/releases/"), { key: "manifest.json" });
  assert.deepEqual(normalizeObjectKey("/releases/manifest.json.sig"), {
    key: "manifest.json.sig",
  });
  assert.deepEqual(normalizeObjectKey("/releases/desktop/stable/latest-mac.yml"), {
    key: "desktop/stable/latest-mac.yml",
  });

  assert.deepEqual(normalizeObjectKey("/registry"), { key: "registry/index.json" });
  assert.deepEqual(normalizeObjectKey("/registry/"), { key: "registry/index.json" });
  assert.deepEqual(normalizeObjectKey("/registry/index.json"), {
    key: "registry/index.json",
  });
  assert.deepEqual(normalizeObjectKey("/registry/index.json.sig"), {
    key: "registry/index.json.sig",
  });
});

test("normalizeObjectKey rejects traversal, bad encoding, and unknown prefixes", () => {
  assert.ok("error" in normalizeObjectKey("/registry/../secret"));
  assert.ok("error" in normalizeObjectKey("/releases/%2e%2e/secret"));
  assert.ok("error" in normalizeObjectKey("/registry/%E0%A4%A"));
  assert.ok("error" in normalizeObjectKey("/other/index.json"));
});

test("inferContentType serves .sig as text/plain before .json", () => {
  assert.equal(inferContentType("registry/index.json"), "application/json; charset=utf-8");
  assert.equal(inferContentType("registry/index.json.sig"), "text/plain; charset=utf-8");
  assert.equal(inferContentType("manifest.json.sig"), "text/plain; charset=utf-8");
  assert.equal(inferContentType("desktop/stable/latest-mac.yml"), "text/yaml; charset=utf-8");
});

test("mutable control plane patterns cover registry/index.json(.sig) and manifest.json(.sig)", () => {
  assert.equal(isMutableControlPlaneKey("registry/index.json"), true);
  assert.equal(isMutableControlPlaneKey("registry/index.json.sig"), true);
  assert.equal(isMutableControlPlaneKey("manifest.json"), true);
  assert.equal(isMutableControlPlaneKey("v0.8.0/fdbase.tar.gz"), false);
  assert.match(cacheControlForKey("registry/index.json", 300), /max-age=300/);
  assert.match(cacheControlForKey("v0.8.0/fdbase.tar.gz", 300), /immutable/);
});

test("worker serves /registry/index.json from R2 and returns 404 JSON on missing keys", async () => {
  const payload = JSON.stringify({ schemaVersion: 1, entries: [] });
  const objects = new Map<string, { body: string; etag: string }>([
    ["registry/index.json", { body: payload, etag: '"etag-index-1"' }],
    ["registry/index.json.sig", { body: "BASE64SIG==", etag: '"etag-sig-1"' }],
  ]);

  const bucket: R2Bucket = {
    async head(key) {
      const hit = objects.get(key);
      if (!hit) return null;
      return {
        key,
        version: "1",
        size: Buffer.byteLength(hit.body),
        etag: hit.etag,
        httpEtag: hit.etag,
        uploaded: new Date(),
        writeHttpMetadata() {},
      };
    },
    async get(key) {
      const hit = objects.get(key);
      if (!hit) return null;
      const bytes = new TextEncoder().encode(hit.body);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      });
      const obj: R2ObjectBody = {
        key,
        version: "1",
        size: bytes.byteLength,
        etag: hit.etag,
        httpEtag: hit.etag,
        uploaded: new Date(),
        body: stream,
        bodyUsed: false,
        writeHttpMetadata() {},
        async arrayBuffer() {
          return bytes.buffer;
        },
        async text() {
          return hit.body;
        },
      };
      return obj;
    },
  };

  const env: Env = { RELEASES_BUCKET: bucket };

  const res = await worker.fetch(new Request("https://fdbase.com/registry/index.json"), env);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-type"), "application/json; charset=utf-8");
  assert.match(res.headers.get("cache-control") ?? "", /max-age=300/);
  assert.equal(await res.text(), payload);

  const sigRes = await worker.fetch(
    new Request("https://fdbase.com/registry/index.json.sig"),
    env,
  );
  assert.equal(sigRes.status, 200);
  assert.equal(sigRes.headers.get("content-type"), "text/plain; charset=utf-8");

  const missRes = await worker.fetch(new Request("https://fdbase.com/registry/missing.json"), env);
  assert.equal(missRes.status, 404);
  assert.equal(missRes.headers.get("content-type"), "application/json; charset=utf-8");

  const healthRes = await worker.fetch(new Request("https://fdbase.com/registry/healthz"), env);
  assert.equal(healthRes.status, 200);
});
