import assert from "node:assert/strict";
import test from "node:test";
import worker, {
  IMMUTABLE_CACHE_CONTROL,
  cacheControlForKey,
  inferContentType,
  isImmutableAllowlistedKey,
  isImmutableRegistrySnapshotKey,
  isMutableControlPlaneKey,
  normalizeObjectKey,
  parseSingleByteRange,
  type Env,
  type R2Bucket,
  type R2ObjectBody,
} from "../src/index.ts";

const SAMPLE_SHA256 = "a".repeat(64);
const SITE_ORIGIN = "https://fdbase.com";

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
  assert.deepEqual(normalizeObjectKey("/registry/public.key"), {
    key: "registry/public.key",
  });
});

test("normalizeObjectKey rejects traversal, bad encoding, and unknown prefixes", () => {
  assert.ok("error" in normalizeObjectKey("/registry/../secret"));
  assert.ok("error" in normalizeObjectKey("/releases/%2e%2e/secret"));
  assert.ok("error" in normalizeObjectKey("/registry/%E0%A4%A"));
  assert.ok("error" in normalizeObjectKey("/other/index.json"));
});

test("inferContentType serves .sig, .key, and .pem as text/plain before .json", () => {
  assert.equal(inferContentType("registry/index.json"), "application/json; charset=utf-8");
  assert.equal(inferContentType("registry/index.json.sig"), "text/plain; charset=utf-8");
  assert.equal(inferContentType("registry/public.key"), "text/plain; charset=utf-8");
  assert.equal(inferContentType("registry/registry-public-key.pem"), "text/plain; charset=utf-8");
  assert.equal(inferContentType("manifest.json.sig"), "text/plain; charset=utf-8");
  assert.equal(inferContentType("desktop/stable/latest-mac.yml"), "text/yaml; charset=utf-8");
});

test("mutable control plane patterns cover registry/index.json(.sig), public.key, and manifest.json(.sig)", () => {
  assert.equal(isMutableControlPlaneKey("registry/index.json"), true);
  assert.equal(isMutableControlPlaneKey("registry/index.json.sig"), true);
  assert.equal(isMutableControlPlaneKey("registry/public.key"), true);
  assert.equal(isMutableControlPlaneKey("registry/registry-public-key.pem"), true);
  assert.equal(isMutableControlPlaneKey("manifest.json"), true);
  assert.equal(isMutableControlPlaneKey("public.key"), true);
  assert.equal(isMutableControlPlaneKey("v0.8.0/fdbase.tar.gz"), false);
  assert.match(cacheControlForKey("registry/index.json", 300), /max-age=300/);
  assert.match(cacheControlForKey("registry/public.key", 300), /max-age=300/);
  assert.doesNotMatch(cacheControlForKey("registry/public.key", 300), /immutable/);
  assert.match(cacheControlForKey("v0.8.0/fdbase.tar.gz", 300), /immutable/);
});

test("worker serves /registry/index.json, .sig, and public.key with CORS, Cache-Control, ETag/304, and 404 JSON on misses", async () => {
  const payload = JSON.stringify({ schemaVersion: 1, entries: [] });
  const pubKeyPem = "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA==\n-----END PUBLIC KEY-----\n";
  const objects = new Map<string, { body: string; etag: string }>([
    ["registry/index.json", { body: payload, etag: '"etag-index-1"' }],
    ["registry/index.json.sig", { body: "BASE64SIG==\n", etag: '"etag-sig-1"' }],
    ["registry/public.key", { body: pubKeyPem, etag: '"etag-pub-1"' }],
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
  assert.equal(res.headers.get("etag"), '"etag-index-1"');
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  assert.match(res.headers.get("access-control-expose-headers") ?? "", /\bETag\b/);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(await res.text(), payload);

  const notModRes = await worker.fetch(
    new Request("https://fdbase.com/registry/index.json", {
      headers: { "If-None-Match": '"etag-index-1"' },
    }),
    env,
  );
  assert.equal(notModRes.status, 304);
  assert.equal(notModRes.headers.get("etag"), '"etag-index-1"');

  const sigRes = await worker.fetch(
    new Request("https://fdbase.com/registry/index.json.sig"),
    env,
  );
  assert.equal(sigRes.status, 200);
  assert.equal(sigRes.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.match(sigRes.headers.get("cache-control") ?? "", /max-age=300/);
  assert.equal(sigRes.headers.get("etag"), '"etag-sig-1"');
  assert.equal(sigRes.headers.get("access-control-allow-origin"), "*");

  const pubRes = await worker.fetch(new Request("https://fdbase.com/registry/public.key"), env);
  assert.equal(pubRes.status, 200);
  assert.equal(pubRes.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.match(pubRes.headers.get("cache-control") ?? "", /max-age=300/);
  assert.doesNotMatch(pubRes.headers.get("cache-control") ?? "", /immutable/);
  assert.equal(pubRes.headers.get("etag"), '"etag-pub-1"');
  assert.equal(pubRes.headers.get("access-control-allow-origin"), "*");
  assert.match(pubRes.headers.get("access-control-expose-headers") ?? "", /\bETag\b/);
  assert.equal(await pubRes.text(), pubKeyPem);

  const pubHead304 = await worker.fetch(
    new Request("https://fdbase.com/registry/public.key", {
      method: "HEAD",
      headers: { "If-None-Match": '"etag-pub-1"' },
    }),
    env,
  );
  assert.equal(pubHead304.status, 304);
  assert.equal(pubHead304.headers.get("content-type"), "text/plain; charset=utf-8");

  const optionsRes = await worker.fetch(
    new Request("https://fdbase.com/registry/public.key", { method: "OPTIONS" }),
    env,
  );
  assert.equal(optionsRes.status, 204);
  assert.equal(optionsRes.headers.get("access-control-allow-origin"), "*");
  assert.match(optionsRes.headers.get("access-control-allow-methods") ?? "", /GET/);

  const missRes = await worker.fetch(new Request("https://fdbase.com/registry/missing.json"), env);
  assert.equal(missRes.status, 404);
  assert.equal(missRes.headers.get("content-type"), "application/json; charset=utf-8");

  const healthRes = await worker.fetch(new Request("https://fdbase.com/registry/healthz"), env);
  assert.equal(healthRes.status, 200);
});

test("normalizeObjectKey maps immutable content-addressed registry snapshot routes and rejects invalid/traversal paths", () => {
  assert.deepEqual(
    normalizeObjectKey(`/registry/snapshots/${SAMPLE_SHA256}/index.json`),
    { key: `registry/snapshots/${SAMPLE_SHA256}/index.json` },
  );
  assert.deepEqual(
    normalizeObjectKey(`/registry/snapshots/${SAMPLE_SHA256}/index.json.sig`),
    { key: `registry/snapshots/${SAMPLE_SHA256}/index.json.sig` },
  );
  assert.deepEqual(
    normalizeObjectKey(`/registry/snapshots/${SAMPLE_SHA256}/envelope.json`),
    { key: `registry/snapshots/${SAMPLE_SHA256}/envelope.json` },
  );
  assert.deepEqual(
    normalizeObjectKey(`/registry/snapshots/${SAMPLE_SHA256}/envelope.json.sig`),
    { key: `registry/snapshots/${SAMPLE_SHA256}/envelope.json.sig` },
  );
  assert.deepEqual(
    normalizeObjectKey(`/registry/snapshots/${SAMPLE_SHA256}/index.envelope.json`),
    { key: `registry/snapshots/${SAMPLE_SHA256}/index.envelope.json` },
  );
  assert.deepEqual(
    normalizeObjectKey(`/registry/snapshots/${SAMPLE_SHA256}/index.json.envelope`),
    { key: `registry/snapshots/${SAMPLE_SHA256}/index.json.envelope` },
  );

  // Reject invalid sha256 digests, unknown filenames, and extra nesting
  assert.deepEqual(normalizeObjectKey("/registry/snapshots"), { error: "invalid_snapshot_path" });
  assert.deepEqual(normalizeObjectKey("/registry/snapshots/latest/index.json"), { error: "invalid_snapshot_path" });
  assert.deepEqual(normalizeObjectKey(`/registry/snapshots/${"A".repeat(64)}/index.json`), { error: "invalid_snapshot_path" });
  assert.deepEqual(normalizeObjectKey(`/registry/snapshots/${"a".repeat(63)}/index.json`), { error: "invalid_snapshot_path" });
  assert.deepEqual(normalizeObjectKey(`/registry/snapshots/${SAMPLE_SHA256}/secret.json`), { error: "invalid_snapshot_path" });
  assert.deepEqual(normalizeObjectKey(`/registry/snapshots/${SAMPLE_SHA256}/sub/index.json`), { error: "invalid_snapshot_path" });

  // Reject path traversal and encoded path separator smuggling
  assert.deepEqual(normalizeObjectKey("/registry/snapshots/../../secret"), { error: "path_traversal_rejected" });
  assert.deepEqual(normalizeObjectKey(`/registry/snapshots/${SAMPLE_SHA256}/../index.json`), { error: "path_traversal_rejected" });
  assert.deepEqual(normalizeObjectKey("/registry/snapshots/%2e%2e/index.json"), { error: "path_traversal_rejected" });
  assert.deepEqual(normalizeObjectKey(`/registry/snapshots/${SAMPLE_SHA256}%2f..%2findex.json`), { error: "path_traversal_rejected" });
  assert.deepEqual(normalizeObjectKey(`/registry/snapshots/${SAMPLE_SHA256}%5cindex.json`), { error: "path_traversal_rejected" });
});

test("immutable registry snapshot keys get 1-year immutable Cache-Control while registry/index.json(.sig) stays short-cached", () => {
  const snapshotKeys = [
    `registry/snapshots/${SAMPLE_SHA256}/index.json`,
    `registry/snapshots/${SAMPLE_SHA256}/index.json.sig`,
    `registry/snapshots/${SAMPLE_SHA256}/envelope.json`,
    `registry/snapshots/${SAMPLE_SHA256}/envelope.json.sig`,
    `registry/snapshots/${SAMPLE_SHA256}/index.envelope.json`,
    `registry/snapshots/${SAMPLE_SHA256}/index.json.envelope`,
  ];

  for (const key of snapshotKeys) {
    assert.equal(isImmutableRegistrySnapshotKey(key), true);
    assert.equal(isMutableControlPlaneKey(key), false);
    assert.equal(cacheControlForKey(key, 300), IMMUTABLE_CACHE_CONTROL);
    assert.equal(cacheControlForKey(key, 300), "public, max-age=31536000, immutable");
  }

  assert.equal(inferContentType(`registry/snapshots/${SAMPLE_SHA256}/index.json`), "application/json; charset=utf-8");
  assert.equal(inferContentType(`registry/snapshots/${SAMPLE_SHA256}/index.json.sig`), "text/plain; charset=utf-8");
  assert.equal(inferContentType(`registry/snapshots/${SAMPLE_SHA256}/envelope.json`), "application/json; charset=utf-8");
  assert.equal(inferContentType(`registry/snapshots/${SAMPLE_SHA256}/envelope.json.sig`), "text/plain; charset=utf-8");
  assert.equal(inferContentType(`registry/snapshots/${SAMPLE_SHA256}/index.json.envelope`), "application/json; charset=utf-8");

  assert.equal(isImmutableRegistrySnapshotKey("registry/index.json"), false);
  assert.equal(isImmutableRegistrySnapshotKey("registry/index.json.sig"), false);
  assert.equal(cacheControlForKey("registry/index.json", 300), "public, max-age=300, stale-while-revalidate=86400");
  assert.equal(cacheControlForKey("registry/index.json.sig", 300), "public, max-age=300, stale-while-revalidate=86400");
});

test("worker serves immutable registry snapshot routes with long-lived immutable Cache-Control and rejects invalid/traversal snapshot requests", async () => {
  const snapshotIndex = JSON.stringify({ schemaVersion: 1, sha256: SAMPLE_SHA256, entries: [] });
  const snapshotEnvelope = JSON.stringify({ payloadType: "application/vnd.fdbase.registry+json", sha256: SAMPLE_SHA256 });
  const objects = new Map<string, { body: string; etag: string }>([
    [`registry/snapshots/${SAMPLE_SHA256}/index.json`, { body: snapshotIndex, etag: '"snap-idx-1"' }],
    [`registry/snapshots/${SAMPLE_SHA256}/index.json.sig`, { body: "SNAPSIG==\n", etag: '"snap-sig-1"' }],
    [`registry/snapshots/${SAMPLE_SHA256}/envelope.json`, { body: snapshotEnvelope, etag: '"snap-env-1"' }],
    [`registry/snapshots/${SAMPLE_SHA256}/envelope.json.sig`, { body: "ENVSIG==\n", etag: '"snap-env-sig-1"' }],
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

  const idxRes = await worker.fetch(
    new Request(`${SITE_ORIGIN}/registry/snapshots/${SAMPLE_SHA256}/index.json`),
    env,
  );
  assert.equal(idxRes.status, 200);
  assert.equal(idxRes.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(idxRes.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal(idxRes.headers.get("etag"), '"snap-idx-1"');
  assert.equal(idxRes.headers.get("access-control-allow-origin"), "*");
  assert.equal(await idxRes.text(), snapshotIndex);

  const sigRes = await worker.fetch(
    new Request(`${SITE_ORIGIN}/registry/snapshots/${SAMPLE_SHA256}/index.json.sig`),
    env,
  );
  assert.equal(sigRes.status, 200);
  assert.equal(sigRes.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(sigRes.headers.get("cache-control"), "public, max-age=31536000, immutable");

  const envRes = await worker.fetch(
    new Request(`${SITE_ORIGIN}/registry/snapshots/${SAMPLE_SHA256}/envelope.json`),
    env,
  );
  assert.equal(envRes.status, 200);
  assert.equal(envRes.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(envRes.headers.get("cache-control"), "public, max-age=31536000, immutable");
  assert.equal(await envRes.text(), snapshotEnvelope);

  const headRes = await worker.fetch(
    new Request(`${SITE_ORIGIN}/registry/snapshots/${SAMPLE_SHA256}/envelope.json.sig`, { method: "HEAD" }),
    env,
  );
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get("content-type"), "text/plain; charset=utf-8");
  assert.equal(headRes.headers.get("cache-control"), "public, max-age=31536000, immutable");

  const doubleEncodedTraversalRes = await worker.fetch(
    new Request(`${SITE_ORIGIN}/registry/snapshots/%252e%252e/index.json`),
    env,
  );
  assert.equal(doubleEncodedTraversalRes.status, 400);
  assert.equal(doubleEncodedTraversalRes.headers.get("cache-control"), "no-store");

  const backslashTraversalRes = await worker.fetch(
    new Request(`${SITE_ORIGIN}/registry/snapshots/${SAMPLE_SHA256}%5c..%5cindex.json`),
    env,
  );
  assert.equal(backslashTraversalRes.status, 400);
  assert.equal(backslashTraversalRes.headers.get("cache-control"), "no-store");

  const smuggleRes = await worker.fetch(
    new Request(`${SITE_ORIGIN}/registry/snapshots/${SAMPLE_SHA256}%2f..%2findex.json`),
    env,
  );
  assert.equal(smuggleRes.status, 400);
  assert.equal(smuggleRes.headers.get("cache-control"), "no-store");

  const badHashRes = await worker.fetch(
    new Request(`${SITE_ORIGIN}/registry/snapshots/not-a-valid-sha256/index.json`),
    env,
  );
  assert.equal(badHashRes.status, 400);
  assert.equal(badHashRes.headers.get("cache-control"), "no-store");

  const missSnapshotRes = await worker.fetch(
    new Request(`${SITE_ORIGIN}/registry/snapshots/${"b".repeat(64)}/index.json`),
    env,
  );
  assert.equal(missSnapshotRes.status, 404);
  assert.equal(missSnapshotRes.headers.get("cache-control"), "no-store");
});

test("immutable cache allowlist covers versioned releases, blockmaps, and snapshots while mutable/new control files fall back safely", () => {
  assert.equal(isImmutableAllowlistedKey("v0.8.0/fdbase.tar.gz"), true);
  assert.equal(isImmutableAllowlistedKey("v0.8.0/fdbase-0.8.0-mac.zip.blockmap"), true);
  assert.equal(isImmutableAllowlistedKey("releases/v1.2.3/linux/fdbase.AppImage"), true);
  assert.equal(isImmutableAllowlistedKey("desktop/stable/fdbase-0.8.0.blockmap"), true);
  assert.equal(isImmutableAllowlistedKey(`registry/snapshots/${SAMPLE_SHA256}/index.json`), true);

  // New mutable manifest/channel files and control-plane manifests must not default to immutable.
  for (const key of ["channel.json", "manifest.json", "registry/index.json", "manifest-new.json", "desktop/stable/latest.yml"]) {
    assert.equal(isImmutableAllowlistedKey(key), false, key);
    const cc = cacheControlForKey(key, 120);
    assert.ok(!cc.includes("immutable"), `${key} unexpectedly immutable`);
    assert.match(cc, /max-age=120/);
    assert.match(cc, /stale-while-revalidate=86400/);
  }
  assert.equal(cacheControlForKey("v0.8.0/fdbase.tar.gz", 120), IMMUTABLE_CACHE_CONTROL);
});

test("parseSingleByteRange validates strict decimal digits and rejects malformed specs", () => {
  assert.deepEqual(parseSingleByteRange("bytes=0-4", 10), { start: 0, end: 4 });
  assert.deepEqual(parseSingleByteRange("bytes=5-", 10), { start: 5, end: 9 });
  assert.deepEqual(parseSingleByteRange("bytes=-3", 10), { start: 7, end: 9 });
  assert.equal(parseSingleByteRange("bytes=0abc-1", 10), "invalid");
  assert.equal(parseSingleByteRange("bytes=0-1abc", 10), "invalid");
  assert.equal(parseSingleByteRange("bytes=-1abc", 10), "invalid");
  assert.equal(parseSingleByteRange("bytes=10-", 10), "invalid");
  assert.equal(parseSingleByteRange("bytes=4-2", 10), "invalid");
  assert.equal(parseSingleByteRange("items=0-4", 10), null);
});

function createRangeBucket(data: Uint8Array, etag: string, uploaded: Date): R2Bucket {
  return {
    async head(key) {
      return {
        key,
        version: "1",
        size: data.byteLength,
        etag,
        httpEtag: etag,
        uploaded,
        writeHttpMetadata() {},
      };
    },
    async get(key, options) {
      const range =
        options && "range" in options && options.range && !(options.range instanceof Headers)
          ? (options.range as { offset?: number; length?: number })
          : undefined;
      const offset = range?.offset ?? 0;
      const length = range?.length ?? data.byteLength - offset;
      const slice = data.slice(offset, offset + length);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(slice);
          controller.close();
        },
      });
      return {
        key,
        version: "1",
        size: data.byteLength,
        etag,
        httpEtag: etag,
        uploaded,
        body,
        bodyUsed: false,
        writeHttpMetadata() {},
        async arrayBuffer() {
          return slice.buffer;
        },
        async text() {
          return new TextDecoder().decode(slice);
        },
      };
    },
  };
}

test("worker Range requests return 206 with Last-Modified and 416 for unsatisfiable or malformed ranges", async () => {
  const data = new TextEncoder().encode("0123456789");
  const etag = '"range-etag-1"';
  const uploaded = new Date("2026-01-02T03:04:05.000Z");
  const env = { RELEASES_BUCKET: createRangeBucket(data, etag, uploaded) };

  const partial = await worker.fetch(
    new Request("https://fdbase.com/releases/v0.8.0/fdbase.tar.gz", {
      headers: { Range: "bytes=2-5" },
    }),
    env,
  );
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get("content-range"), "bytes 2-5/10");
  assert.equal(partial.headers.get("content-length"), "4");
  assert.equal(partial.headers.get("last-modified"), uploaded.toUTCString());
  assert.equal(partial.headers.get("accept-ranges"), "bytes");
  assert.equal(partial.headers.get("cache-control"), IMMUTABLE_CACHE_CONTROL);
  assert.equal(await partial.text(), "2345");

  for (const badRange of ["bytes=20-25", "bytes=0abc-1", "bytes=-1abc"]) {
    const unsatisfiable = await worker.fetch(
      new Request("https://fdbase.com/releases/v0.8.0/fdbase.tar.gz", {
        headers: { Range: badRange },
      }),
      env,
    );
    assert.equal(unsatisfiable.status, 416, badRange);
    assert.equal(unsatisfiable.headers.get("content-range"), "bytes */10");
    assert.equal(unsatisfiable.headers.get("cache-control"), "no-store");
  }

  const head = await worker.fetch(
    new Request("https://fdbase.com/releases/v0.8.0/fdbase.tar.gz", { method: "HEAD" }),
    env,
  );
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("last-modified"), uploaded.toUTCString());
  assert.equal(head.headers.get("etag"), etag);
});

test("worker honors If-Range: matching ETag serves 206, mismatched or weak validator serves full 200", async () => {
  const data = new TextEncoder().encode("0123456789");
  const etag = '"if-range-etag-1"';
  const uploaded = new Date("2026-01-02T03:04:05.000Z");
  const env = { RELEASES_BUCKET: createRangeBucket(data, etag, uploaded) };

  const matchRes = await worker.fetch(
    new Request("https://fdbase.com/releases/v0.8.0/fdbase.tar.gz", {
      headers: { Range: "bytes=0-3", "If-Range": etag },
    }),
    env,
  );
  assert.equal(matchRes.status, 206);
  assert.equal(await matchRes.text(), "0123");

  for (const staleValidator of ['"stale-etag"', `W/${etag}`]) {
    const staleRes = await worker.fetch(
      new Request("https://fdbase.com/releases/v0.8.0/fdbase.tar.gz", {
        headers: { Range: "bytes=0-3", "If-Range": staleValidator },
      }),
      env,
    );
    assert.equal(staleRes.status, 200, staleValidator);
    assert.equal(staleRes.headers.get("content-range"), null);
    assert.equal(await staleRes.text(), "0123456789");
  }

  const dateMatchRes = await worker.fetch(
    new Request("https://fdbase.com/releases/v0.8.0/fdbase.tar.gz", {
      headers: { Range: "bytes=0-3", "If-Range": uploaded.toUTCString() },
    }),
    env,
  );
  assert.equal(dateMatchRes.status, 206);
  assert.equal(await dateMatchRes.text(), "0123");
});

test("worker rejects non-GET/HEAD methods with 405 and Allow header while serving mutable control files with short cache", async () => {
  const data = new TextEncoder().encode('{"ok":true}');
  const uploaded = new Date("2026-01-02T03:04:05.000Z");
  const env = { RELEASES_BUCKET: createRangeBucket(data, '"mutable-etag"', uploaded) };

  for (const method of ["PUT", "POST", "DELETE", "PATCH"]) {
    const res = await worker.fetch(
      new Request("https://fdbase.com/releases/channel.json", { method }),
      env,
    );
    assert.equal(res.status, 405, method);
    assert.equal(res.headers.get("allow"), "GET, HEAD, OPTIONS");
    const body = (await res.json()) as { error: string };
    assert.equal(body.error, "method_not_allowed");
  }

  const mutableRes = await worker.fetch(
    new Request("https://fdbase.com/releases/channel.json"),
    env,
  );
  assert.equal(mutableRes.status, 200);
  assert.match(mutableRes.headers.get("cache-control") ?? "", /max-age=300/);
  assert.doesNotMatch(mutableRes.headers.get("cache-control") ?? "", /immutable/);
  assert.equal(mutableRes.headers.get("last-modified"), uploaded.toUTCString());
  assert.equal(await mutableRes.text(), '{"ok":true}');
});

test("v1.0.0 missing release key strictly returns 404 JSON (never SPA HTML), while existing key supports 206 Range and 304 ETag", async () => {
  const payload = new TextEncoder().encode("FDBASE-CORE-1.0.0-ARCHIVE");
  const etag = '"v1-0-0-etag"';
  const uploaded = new Date("2026-12-31T00:00:00.000Z");
  const presentKey = "v1.0.0/fdbase-linux-amd64.tar.gz";

  const bucket: R2Bucket = {
    async head(key) {
      if (key !== presentKey) return null;
      return {
        key,
        version: "1",
        size: payload.byteLength,
        etag,
        httpEtag: etag,
        uploaded,
        writeHttpMetadata() {},
      };
    },
    async get(key, options) {
      if (key !== presentKey) return null;
      const range =
        options && "range" in options && options.range && !(options.range instanceof Headers)
          ? (options.range as { offset?: number; length?: number })
          : undefined;
      const offset = range?.offset ?? 0;
      const length = range?.length ?? payload.byteLength - offset;
      const slice = payload.slice(offset, offset + length);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(slice);
          controller.close();
        },
      });
      return {
        key,
        version: "1",
        size: payload.byteLength,
        etag,
        httpEtag: etag,
        uploaded,
        body,
        bodyUsed: false,
        writeHttpMetadata() {},
        async arrayBuffer() {
          return slice.buffer;
        },
        async text() {
          return new TextDecoder().decode(slice);
        },
      };
    },
  };

  const env: Env = { RELEASES_BUCKET: bucket };

  // Missing key under /releases/ must return strict 404 JSON and never SPA HTML
  const missingGet = await worker.fetch(
    new Request("https://fdbase.com/releases/v1.0.0/nonexistent.tar.gz"),
    env,
  );
  assert.equal(missingGet.status, 404);
  assert.equal(missingGet.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(missingGet.headers.get("cache-control"), "no-store");
  const missingText = await missingGet.text();
  assert.doesNotMatch(missingText, /<!doctype|<html/i);
  assert.deepEqual(JSON.parse(missingText), {
    error: "not_found",
    key: "v1.0.0/nonexistent.tar.gz",
  });

  // Existing v1.0.0 archive supports 206 Range and 304 ETag
  const rangeRes = await worker.fetch(
    new Request(`https://fdbase.com/releases/${presentKey}`, {
      headers: { Range: "bytes=0-10" },
    }),
    env,
  );
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get("content-range"), `bytes 0-10/${payload.byteLength}`);
  assert.equal(rangeRes.headers.get("cache-control"), IMMUTABLE_CACHE_CONTROL);
  assert.equal(await rangeRes.text(), "FDBASE-CORE");

  const etag304 = await worker.fetch(
    new Request(`https://fdbase.com/releases/${presentKey}`, {
      headers: { "If-None-Match": etag },
    }),
    env,
  );
  assert.equal(etag304.status, 304);
  assert.equal(etag304.headers.get("etag"), etag);
});
