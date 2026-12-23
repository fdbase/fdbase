#!/usr/bin/env node
/**
 * FDBase Release Manifest & Atom Feed Generator + Ed25519 Signer/Verifier
 *
 * Zero external npm dependencies — uses Node 22 built-in `node:crypto` (Ed25519 & SHA-256).
 *
 * Subcommands:
 *   generate       Build/update manifest.json (+ manifest.json.sig, atom.xml, security-atom.xml)
 *   yank           Mark a release yanked=true, roll back affected channels, increment seq, re-sign
 *   heartbeat      Refresh generated_at & expires_at (+ttl-days), increment seq, re-sign
 *   verify         Fail-closed two-tier Ed25519 verification of manifest.json + manifest.json.sig
 *   sign-file      Sign any release file (e.g. SHA256SUMS) with Ed25519 + key_cert -> <file>.sig
 *   verify-file    Fail-closed two-tier Ed25519 verification of a signed file + <file>.sig
 *   sign-key-cert  Mint a Root-signed ReleaseKeyCert JSON delegating a short-lived CI release key
 *   --self-test    Run end-to-end cryptographic & state-machine self-tests in a temp directory
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

const DEFAULT_KEY_ID = "fdbase-rel-2026-q1";
const DEFAULT_TTL_DAYS = 30;
const DEFAULT_MIRRORS = {
  global: "https://fdbase.com/releases",
  cn: "https://cn-releases.fdbase.com/releases",
  github: "https://github.com/realchendahuang/fdbase/releases/download",
};

// Pinned offline Ed25519 Root public keys — MUST stay byte-for-byte identical to
// server/internal/platform/updater/verify.go DefaultRootKeys().
const DEFAULT_ROOT_KEYS = Object.freeze({
  "fdbase-root-2026-primary": "3f3ca1221b09df4f3fff51bc1aeee9de6e1c2ba4ac955f0571778e15fc43adc4",
  "fdbase-root-2026-backup": "7c7875767cc310245dfc9188404cdbae62d8e2594bc021626d27c51a4f2d9812",
});

// Standard ASN.1 DER prefixes for raw 32-byte Ed25519 keys (RFC 8410).
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function usage() {
  console.log(`FDBase Release Manifest & Ed25519 Signer (Node 22, zero deps)

Usage:
  node scripts/build-release-manifest.mjs generate [options]
  node scripts/build-release-manifest.mjs yank --existing <manifest.json> --version <ver> --reason <msg> [options]
  node scripts/build-release-manifest.mjs heartbeat --existing <manifest.json> [options]
  node scripts/build-release-manifest.mjs verify --manifest <manifest.json> --sig <manifest.json.sig> [options]
  node scripts/build-release-manifest.mjs sign-file --file <path> --key-cert <cert.json> [--out <path.sig>] [--private-key <key>]
  node scripts/build-release-manifest.mjs verify-file --file <path> --sig <path.sig> [options]
  node scripts/build-release-manifest.mjs sign-key-cert --root-key-id <id> --root-private-key <key> --key-id <id> --public-key <key> --not-before <iso> --not-after <iso> [--out <cert.json>]
  node scripts/build-release-manifest.mjs --self-test

Common Options:
  --existing <path>       Existing manifest.json to merge/increment seq from
  --out-dir <dir>         Output directory (default: dist/manifest)
  --version <semver>      Target release version (without leading v)
  --channel <name>        Release channel: stable | beta | lts (default: stable)
  --dist-dir <dir>        Directory containing tarballs, .fdbpkg, SHA256SUMS
  --docker-full-digest    GHCR full image sha256 digest (sha256:...)
  --docker-slim-digest    GHCR slim image sha256 digest (sha256:...)
  --helm-digest           GHCR OCI Helm chart digest (sha256:...)
  --migration-risk        safe | backup_recommended | breaking (default: safe)
  --min-upgrade-from      Minimum SemVer allowed for direct upgrade (default: 0.3.0)
  --rollback-safe-to      Safe rollback target version
  --min-desktop-version   Minimum compatible desktop version (default: 0.2.0)
  --hard-block-below      Hard-blocked desktop version threshold (default: 0.1.0)
  --rollout-percent <n>   Optional gradual rollout percentage (1-100)
  --fallback-version <v>  Fallback version during partial rollout
  --highlights-zh <str>   Semicolon-separated Chinese highlights
  --highlights-en <str>   Semicolon-separated English highlights
  --advisory-json <path>  Optional JSON file with security_advisories array
  --ttl-days <n>          Manifest validity window in days (default: 30)
  --seq <n>               Override monotonic sequence number
  --now <iso8601>         Deterministic UTC timestamp override
  --key-id <id>           Signing key ID (default: ${DEFAULT_KEY_ID})
  --private-key <val>     Ed25519 private key (file path, PEM, or raw base64/hex; fallback env FDBASE_RELEASE_ED25519_KEY)
  --public-key <val>      Optional release public key pin (file path, PEM, or raw base64/hex)
  --key-cert <path>       Root-signed ReleaseKeyCert JSON (required when signing; fallback env FDBASE_RELEASE_KEY_CERT)
  --root-key <id=hex>     Pinned root key override (repeatable; defaults to compiled-in FDBase production root keys)
  --root-keys-json <path> JSON map/array of pinned root keys (fallback env FDBASE_ROOT_KEYS_JSON)
  --dry-run               Generate and verify without writing files to --out-dir
  --self-test             Run built-in end-to-end cryptographic self-test
`);
}

function parseArgs(argv) {
  const args = { _: [], "root-key": [] };
  const assign = (key, val) => {
    if (key === "root-key") {
      args["root-key"].push(val);
    } else {
      args[key] = val;
    }
  };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "-h" || token === "--help") {
      args.help = true;
    } else if (token === "--dry-run") {
      args.dryRun = true;
    } else if (token === "--self-test") {
      args.selfTest = true;
    } else if (token.startsWith("--")) {
      const key = token.slice(2);
      const eq = key.indexOf("=");
      if (eq >= 0) {
        assign(key.slice(0, eq), key.slice(eq + 1));
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
          assign(key, true);
        } else {
          assign(key, next);
          i += 1;
        }
      }
    } else {
      args._.push(token);
    }
  }
  return args;
}

function isValidSemVer(v) {
  return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(v);
}

function parseSemVer(v) {
  const clean = v.replace(/^v/, "");
  const [core, pre = ""] = clean.split("-", 2);
  const [major, minor, patch] = core.split(".").map((n) => Number.parseInt(n, 10));
  return { major, minor, patch, pre };
}

function compareSemVer(a, b) {
  const pa = parseSemVer(a);
  const pb = parseSemVer(b);
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre);
}

function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function sha256File(filePath) {
  const data = fs.readFileSync(filePath);
  return {
    size: data.length,
    sha256: sha256Buffer(data),
  };
}

function resolveKeyInput(raw) {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!trimmed.includes("\n") && !trimmed.includes("-----BEGIN") && fs.existsSync(trimmed)) {
    return fs.readFileSync(trimmed, "utf8").trim();
  }
  return trimmed;
}

function loadEd25519PrivateKey(rawInput) {
  const input = resolveKeyInput(rawInput);
  if (!input) return null;
  if (input.includes("-----BEGIN")) {
    return crypto.createPrivateKey(input);
  }
  const normalized = input.replace(/\s+/g, "");
  const buf = /^[0-9a-fA-F]{64}$/.test(normalized)
    ? Buffer.from(normalized, "hex")
    : Buffer.from(normalized, "base64");

  if (buf.length === 32) {
    return crypto.createPrivateKey({
      key: Buffer.concat([ED25519_PKCS8_PREFIX, buf]),
      format: "der",
      type: "pkcs8",
    });
  }
  if (buf.length === 64) {
    // 64-byte NaCl/Go ed25519.PrivateKey = 32-byte seed || 32-byte pubkey.
    return crypto.createPrivateKey({
      key: Buffer.concat([ED25519_PKCS8_PREFIX, buf.subarray(0, 32)]),
      format: "der",
      type: "pkcs8",
    });
  }
  return crypto.createPrivateKey({ key: buf, format: "der", type: "pkcs8" });
}

function loadEd25519PublicKey(rawInput) {
  const input = resolveKeyInput(rawInput);
  if (!input) return null;
  if (input.includes("-----BEGIN")) {
    return crypto.createPublicKey(input);
  }
  const normalized = input.replace(/\s+/g, "");
  const buf = /^[0-9a-fA-F]{64}$/.test(normalized)
    ? Buffer.from(normalized, "hex")
    : Buffer.from(normalized, "base64");

  if (buf.length === 32) {
    return crypto.createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, buf]),
      format: "der",
      type: "spki",
    });
  }
  return crypto.createPublicKey({ key: buf, format: "der", type: "spki" });
}

function exportRawPublicKeyBuffer(publicKeyObj) {
  const spki = publicKeyObj.export({ format: "der", type: "spki" });
  return Buffer.from(spki).subarray(spki.length - 32);
}

function exportRawPublicKeyHex(publicKeyObj) {
  return exportRawPublicKeyBuffer(publicKeyObj).toString("hex");
}

function decodeHexOrBase64(raw, expectedLen) {
  const s = String(raw || "").trim();
  if (!s) {
    throw new Error(`Empty value (expected ${expectedLen} bytes)`);
  }
  if (/^[0-9a-fA-F]+$/.test(s) && s.length === expectedLen * 2) {
    return Buffer.from(s, "hex");
  }
  const b = Buffer.from(s, "base64");
  if (b.length === expectedLen) {
    return b;
  }
  throw new Error(`Invalid encoding: expected ${expectedLen}-byte hex or base64`);
}

function formatRFC3339UTC(raw) {
  const d = raw instanceof Date ? raw : new Date(String(raw || ""));
  if (Number.isNaN(d.getTime())) {
    throw new Error(`Invalid RFC3339 timestamp: ${raw}`);
  }
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

// MUST match Go's updater.CanonicalKeyCertPayload(cert) byte-for-byte (struct field order, compact JSON).
function canonicalKeyCertPayload(cert) {
  const payload = {
    domain: "fdbase-release-key-cert-v1",
    key_id: String(cert.key_id || "").trim(),
    public_key: String(cert.public_key || "").trim().toLowerCase(),
    not_before: formatRFC3339UTC(cert.not_before),
    not_after: formatRFC3339UTC(cert.not_after),
    root_key_id: String(cert.root_key_id || "").trim(),
  };
  return Buffer.from(JSON.stringify(payload), "utf8");
}

function signKeyCert(rootKeyId, rootPrivObj, certInput) {
  const cert = {
    key_id: String(certInput.key_id || "").trim(),
    public_key: String(certInput.public_key || "").trim().toLowerCase(),
    not_before: formatRFC3339UTC(certInput.not_before),
    not_after: formatRFC3339UTC(certInput.not_after),
    root_key_id: String(rootKeyId || "").trim(),
  };
  if (!cert.key_id || !cert.root_key_id || !/^[0-9a-f]{64}$/.test(cert.public_key)) {
    throw new Error("signKeyCert requires non-empty key_id, root_key_id, and 32-byte hex public_key");
  }
  const sig = crypto.sign(null, canonicalKeyCertPayload(cert), rootPrivObj);
  return {
    ...cert,
    root_signature: sig.toString("hex"),
  };
}

function loadPinnedRootKeys(args) {
  const roots = new Map();
  const addEntry = (id, rawKey) => {
    const cleanId = String(id || "").trim();
    if (!cleanId) throw new Error("Pinned root key id must be non-empty");
    const pubObj = loadEd25519PublicKey(rawKey);
    if (!pubObj) throw new Error(`Invalid pinned root public key for ${cleanId}`);
    roots.set(cleanId, pubObj);
  };

  const cliRoots = Array.isArray(args["root-key"]) ? args["root-key"] : args["root-key"] ? [args["root-key"]] : [];
  const jsonInput = args["root-keys-json"] || process.env.FDBASE_ROOT_KEYS_JSON;

  if (cliRoots.length > 0 || jsonInput) {
    for (const entry of cliRoots) {
      for (const part of String(entry).split(",")) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const eq = trimmed.indexOf("=");
        if (eq <= 0) {
          throw new Error(`Invalid --root-key format (expected <id>=<hex|base64|path>): ${trimmed}`);
        }
        addEntry(trimmed.slice(0, eq), trimmed.slice(eq + 1));
      }
    }
    if (jsonInput) {
      const raw = resolveKeyInput(jsonInput);
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          addEntry(item.id || item.root_key_id, item.public_key || item.key);
        }
      } else if (parsed && typeof parsed === "object") {
        for (const [id, val] of Object.entries(parsed)) {
          addEntry(id, val);
        }
      } else {
        throw new Error("Invalid --root-keys-json format");
      }
    }
    return roots;
  }

  for (const [id, hexPub] of Object.entries(DEFAULT_ROOT_KEYS)) {
    addEntry(id, hexPub);
  }
  return roots;
}

function signBytes(payloadBytes, privateKeyObj, keyId, signedAt, keyCert) {
  if (!keyCert || typeof keyCert !== "object") {
    throw new Error("Fail-closed: --key-cert (or FDBASE_RELEASE_KEY_CERT) is required when signing with Ed25519");
  }
  const pubObj = crypto.createPublicKey(privateKeyObj);
  const derivedPubHex = exportRawPublicKeyHex(pubObj);
  const certPubHex = decodeHexOrBase64(keyCert.public_key, 32).toString("hex");
  if (derivedPubHex !== certPubHex) {
    throw new Error(`Key mismatch: private key public key (${derivedPubHex}) != key_cert.public_key (${certPubHex})`);
  }
  if (String(keyCert.key_id || "").trim() !== String(keyId || "").trim()) {
    throw new Error(`Key ID mismatch: --key-id (${keyId}) != key_cert.key_id (${keyCert.key_id})`);
  }
  const sig = crypto.sign(null, payloadBytes, privateKeyObj);
  return {
    schema_version: 1,
    algorithm: "ed25519",
    key_id: String(keyId).trim(),
    signed_at: formatRFC3339UTC(signedAt),
    payload_sha256: sha256Buffer(payloadBytes),
    key_cert: {
      key_id: String(keyCert.key_id).trim(),
      public_key: certPubHex,
      not_before: formatRFC3339UTC(keyCert.not_before),
      not_after: formatRFC3339UTC(keyCert.not_after),
      root_key_id: String(keyCert.root_key_id).trim(),
      root_signature: decodeHexOrBase64(keyCert.root_signature, 64).toString("hex"),
    },
    signature: sig.toString("hex"),
  };
}

function verifyEnvelopeChain(payloadBytes, envelope, { rootKeys, nowDate, ignoreExpiry = false, revokedKeyIds = [], pinnedReleasePub = null }) {
  if (!envelope || typeof envelope !== "object") {
    throw new Error("Invalid or empty signature envelope");
  }
  if (envelope.schema_version && envelope.schema_version !== 1) {
    throw new Error(`Unsupported signature schema_version: ${envelope.schema_version}`);
  }
  if (envelope.algorithm && envelope.algorithm !== "ed25519") {
    throw new Error(`Unsupported signature algorithm: ${envelope.algorithm}`);
  }
  if (!envelope.key_cert || typeof envelope.key_cert !== "object") {
    throw new Error("Fail-closed: signature envelope missing required Root-signed key_cert");
  }
  const keyId = String(envelope.key_id || "").trim();
  const certKeyId = String(envelope.key_cert.key_id || "").trim();
  if (!keyId || !certKeyId || keyId !== certKeyId) {
    throw new Error(`Signature key_id mismatch (${keyId} vs ${certKeyId})`);
  }

  const revokedSet = new Set((revokedKeyIds || []).map((k) => String(k || "").trim()).filter(Boolean));
  if (revokedSet.has(keyId)) {
    throw new Error(`Signing key ${keyId} is revoked`);
  }

  // Tier 1: Verify Root -> Release key_cert against pinned Root keys (NEVER trust envelope.public_key!).
  const rootKeyId = String(envelope.key_cert.root_key_id || "").trim();
  const rootPubObj = rootKeys.get(rootKeyId);
  if (!rootPubObj) {
    throw new Error(`Fail-closed: untrusted or unknown root_key_id ${JSON.stringify(rootKeyId)}`);
  }
  if (revokedSet.has(rootKeyId)) {
    throw new Error(`Root key ${rootKeyId} is revoked`);
  }
  const releasePubRaw = decodeHexOrBase64(envelope.key_cert.public_key, 32);
  const rootSigRaw = decodeHexOrBase64(envelope.key_cert.root_signature, 64);
  const certPayload = canonicalKeyCertPayload(envelope.key_cert);
  if (!crypto.verify(null, certPayload, rootPubObj, rootSigRaw)) {
    throw new Error("Fail-closed: key_cert root_signature verification FAILED");
  }

  // Enforce key_cert validity window.
  const notBefore = new Date(String(envelope.key_cert.not_before || ""));
  const notAfter = new Date(String(envelope.key_cert.not_after || ""));
  if (Number.isNaN(notBefore.getTime()) || Number.isNaN(notAfter.getTime()) || notAfter.getTime() < notBefore.getTime()) {
    throw new Error("Fail-closed: key_cert has invalid or inverted not_before/not_after window");
  }
  if (nowDate.getTime() < notBefore.getTime()) {
    throw new Error(`Fail-closed: key_cert not valid before ${envelope.key_cert.not_before}`);
  }
  if (!ignoreExpiry) {
    if (nowDate.getTime() > notAfter.getTime()) {
      throw new Error(`Fail-closed: key_cert expired at ${envelope.key_cert.not_after}`);
    }
    if (envelope.signed_at) {
      const signedAt = new Date(String(envelope.signed_at));
      if (Number.isNaN(signedAt.getTime()) || signedAt.getTime() < notBefore.getTime() || signedAt.getTime() > notAfter.getTime()) {
        throw new Error(`Fail-closed: signed_at ${envelope.signed_at} outside key_cert validity window`);
      }
    }
  } else {
    if (!envelope.signed_at) {
      throw new Error("Fail-closed: signed_at is required in --ignore-expiry mode");
    }
    const signedAt = new Date(String(envelope.signed_at));
    if (Number.isNaN(signedAt.getTime()) || signedAt.getTime() < notBefore.getTime() || signedAt.getTime() > notAfter.getTime()) {
      throw new Error(`Fail-closed: signed_at ${envelope.signed_at} outside key_cert validity window`);
    }
  }

  // Optional extra pin on release public key (never bypasses key_cert chain).
  if (pinnedReleasePub) {
    const pinnedHex = exportRawPublicKeyHex(pinnedReleasePub);
    if (pinnedHex !== releasePubRaw.toString("hex")) {
      throw new Error("Fail-closed: key_cert.public_key does not match --public-key pin");
    }
  }

  // Tier 2: Verify Release key signature over raw payload bytes.
  const actualSha = sha256Buffer(payloadBytes);
  if (envelope.payload_sha256 && envelope.payload_sha256 !== actualSha) {
    throw new Error(`Payload SHA-256 mismatch: expected ${envelope.payload_sha256}, got ${actualSha}`);
  }
  const sigBytes = decodeHexOrBase64(envelope.signature, 64);
  const releasePubObj = crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, releasePubRaw]),
    format: "der",
    type: "spki",
  });
  if (!crypto.verify(null, payloadBytes, releasePubObj, sigBytes)) {
    throw new Error("Fail-closed: Ed25519 payload signature verification FAILED");
  }
  return { keyId, rootKeyId, releasePubHex: releasePubRaw.toString("hex") };
}

function sortKeysDeep(value) {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (value && typeof value === "object") {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = sortKeysDeep(value[key]);
    }
    return sorted;
  }
  return value;
}

function canonicalJson(obj) {
  return `${JSON.stringify(sortKeysDeep(obj), null, 2)}\n`;
}

function xmlEscape(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function buildAtomFeed(manifest, { securityOnly = false } = {}) {
  const feedId = securityOnly
    ? "https://fdbase.com/releases/security-atom.xml"
    : "https://fdbase.com/releases/atom.xml";
  const title = securityOnly ? "FDBase Security Advisories & Release Alerts" : "FDBase Releases";
  const releases = Object.values(manifest.releases || {}).sort((a, b) =>
    compareSemVer(b.version, a.version),
  );

  const entries = [];
  for (const rel of releases) {
    const advisories = Array.isArray(rel.security_advisories) ? rel.security_advisories : [];
    const isSecurityRelevant = rel.yanked || advisories.length > 0;
    if (securityOnly && !isSecurityRelevant) continue;

    const url =
      rel.release_notes?.url ||
      `https://github.com/realchendahuang/fdbase/releases/tag/v${rel.version}`;
    const updated = rel.released_at || manifest.generated_at;
    const summaryParts = [];
    if (rel.yanked) {
      summaryParts.push(`[YANKED] ${rel.yank_reason || "Release yanked"}`);
    }
    for (const adv of advisories) {
      summaryParts.push(
        `[${(adv.severity || "high").toUpperCase()}] ${adv.cve || adv.id}: ${adv.summary_en || adv.summary_zh || ""}`,
      );
    }
    if (Array.isArray(rel.release_notes?.highlights_en) && rel.release_notes.highlights_en.length > 0) {
      summaryParts.push(rel.release_notes.highlights_en.join(" | "));
    }
    const summary = summaryParts.join(" — ") || `FDBase v${rel.version} (${rel.channel})`;

    entries.push(`  <entry>
    <id>urn:fdbase:release:${xmlEscape(rel.version)}${rel.yanked ? ":yanked" : ""}</id>
    <title>FDBase v${xmlEscape(rel.version)}${rel.yanked ? " [YANKED]" : ""}</title>
    <link href="${xmlEscape(url)}" />
    <updated>${xmlEscape(updated)}</updated>
    <summary>${xmlEscape(summary)}</summary>
  </entry>`);
  }

  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>${xmlEscape(feedId)}</id>
  <title>${xmlEscape(title)}</title>
  <updated>${xmlEscape(manifest.generated_at)}</updated>
  <link href="${xmlEscape(feedId)}" rel="self" />
  <link href="https://fdbase.com" />
${entries.join("\n")}
</feed>
`;
}

function loadExistingManifest(existingPath) {
  if (!existingPath || !fs.existsSync(existingPath)) {
    return null;
  }
  const raw = fs.readFileSync(existingPath, "utf8");
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object") {
    throw new Error(`Invalid existing manifest JSON: ${existingPath}`);
  }
  return parsed;
}

function collectDistArtifacts(distDir, version) {
  const linuxTarball = {};
  const offlineBundle = {};
  if (!distDir || !fs.existsSync(distDir)) {
    return { linuxTarball, offlineBundle };
  }

  for (const arch of ["amd64", "arm64"]) {
    const tarName = `fdbase_${version}_linux_${arch}.tar.gz`;
    const tarPath = path.join(distDir, tarName);
    if (fs.existsSync(tarPath)) {
      const info = sha256File(tarPath);
      linuxTarball[arch] = { filename: tarName, size: info.size, sha256: info.sha256 };
    }

    const pkgName = `fdbase_${version}_offline_linux_${arch}.fdbpkg`;
    const pkgPath = path.join(distDir, pkgName);
    if (fs.existsSync(pkgPath)) {
      const info = sha256File(pkgPath);
      offlineBundle[arch] = { filename: pkgName, size: info.size, sha256: info.sha256 };
    }
  }
  return { linuxTarball, offlineBundle };
}

function computeTimestamps(args) {
  const nowDate = args.now ? new Date(args.now) : new Date();
  if (Number.isNaN(nowDate.getTime())) {
    throw new Error(`Invalid --now timestamp: ${args.now}`);
  }
  const ttlDays = Math.max(1, Number.parseInt(String(args["ttl-days"] ?? DEFAULT_TTL_DAYS), 10) || DEFAULT_TTL_DAYS);
  const expiresDate = new Date(nowDate.getTime() + ttlDays * 24 * 60 * 60 * 1000);
  return {
    generatedAt: nowDate.toISOString().replace(/\.\d{3}Z$/, "Z"),
    expiresAt: expiresDate.toISOString().replace(/\.\d{3}Z$/, "Z"),
  };
}

function splitHighlights(raw, fallback) {
  if (!raw || typeof raw !== "string") return fallback;
  const items = raw
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? items : fallback;
}

function writeOutputs(outDir, manifest, sigEnvelope, dryRun) {
  const manifestJson = canonicalJson(manifest);
  const atomXml = buildAtomFeed(manifest, { securityOnly: false });
  const securityAtomXml = buildAtomFeed(manifest, { securityOnly: true });
  const sigJson = sigEnvelope ? canonicalJson(sigEnvelope) : null;

  if (dryRun) {
    console.log(`[dry-run] Would write to ${outDir}:`);
    console.log(`  - manifest.json (${manifestJson.length} bytes, seq=${manifest.seq}, expires_at=${manifest.expires_at})`);
    if (sigJson) {
      console.log(`  - manifest.json.sig (${sigJson.length} bytes, key_id=${sigEnvelope.key_id})`);
    } else {
      console.log("  - manifest.json.sig (skipped: no Ed25519 private key provided)");
    }
    console.log(`  - atom.xml (${atomXml.length} bytes)`);
    console.log(`  - security-atom.xml (${securityAtomXml.length} bytes)`);
    return { manifestJson, sigJson, atomXml, securityAtomXml };
  }

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "manifest.json"), manifestJson, "utf8");
  if (sigJson) {
    fs.writeFileSync(path.join(outDir, "manifest.json.sig"), sigJson, "utf8");
  }
  fs.writeFileSync(path.join(outDir, "atom.xml"), atomXml, "utf8");
  fs.writeFileSync(path.join(outDir, "security-atom.xml"), securityAtomXml, "utf8");
  console.log(`Wrote manifest.json (seq=${manifest.seq}), atom.xml, security-atom.xml${sigJson ? ", manifest.json.sig" : ""} -> ${outDir}`);
  return { manifestJson, sigJson, atomXml, securityAtomXml };
}

function loadKeyCert(rawInput) {
  const input = resolveKeyInput(rawInput);
  if (!input) return null;
  const parsed = JSON.parse(input);
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !parsed.key_id ||
    !parsed.public_key ||
    !parsed.not_before ||
    !parsed.not_after ||
    !parsed.root_key_id ||
    !parsed.root_signature
  ) {
    throw new Error(
      "Invalid release key certificate JSON (expected key_id, public_key, not_before, not_after, root_key_id, root_signature)",
    );
  }
  return parsed;
}

function maybeSignManifest(manifest, args, signedAt) {
  const privKey = loadEd25519PrivateKey(args["private-key"] || process.env.FDBASE_RELEASE_ED25519_KEY);
  if (!privKey) {
    return null;
  }
  const keyCert = loadKeyCert(args["key-cert"] || process.env.FDBASE_RELEASE_KEY_CERT);
  if (!keyCert) {
    throw new Error("Fail-closed: FDBASE_RELEASE_KEY_CERT / --key-cert is required when signing manifest");
  }
  const manifestBytes = Buffer.from(canonicalJson(manifest), "utf8");
  return signBytes(manifestBytes, privKey, manifest.signing_key_id, signedAt, keyCert);
}

function cmdGenerate(args) {
  const version = String(args.version || "").replace(/^v/, "").trim();
  if (!isValidSemVer(version)) {
    throw new Error(`--version must be a valid SemVer (got: ${version || "<empty>"})`);
  }

  const channel = String(args.channel || (version.includes("-") ? "beta" : "stable")).trim();
  if (!["stable", "beta", "lts"].includes(channel)) {
    throw new Error(`Unsupported --channel: ${channel}`);
  }

  const existing = loadExistingManifest(args.existing);
  const { generatedAt, expiresAt } = computeTimestamps(args);
  const keyId = String(args["key-id"] || existing?.signing_key_id || DEFAULT_KEY_ID);
  const nextSeq = args.seq
    ? Number.parseInt(String(args.seq), 10)
    : Math.max(1, Number(existing?.seq || 0) + 1);

  const { linuxTarball, offlineBundle } = collectDistArtifacts(args["dist-dir"], version);

  let advisories = [];
  if (args["advisory-json"] && fs.existsSync(args["advisory-json"])) {
    const parsed = JSON.parse(fs.readFileSync(args["advisory-json"], "utf8"));
    advisories = Array.isArray(parsed) ? parsed : [parsed];
  }

  const migrationRisk = String(args["migration-risk"] || "safe");
  if (!["safe", "backup_recommended", "breaking"].includes(migrationRisk)) {
    throw new Error(`Invalid --migration-risk: ${migrationRisk}`);
  }

  const prevLatest = existing?.channels?.[channel]?.latest || "";
  const rollbackSafeTo = String(args["rollback-safe-to"] || (migrationRisk === "breaking" ? "" : prevLatest || version));

  const releaseEntry = {
    version,
    channel,
    released_at: generatedAt,
    yanked: false,
    yank_reason: "",
    superseded_by: "",
    upgrade_graph: {
      min_upgrade_from: String(args["min-upgrade-from"] || "0.3.0"),
      mandatory_hops: [],
    },
    database: {
      min_pg_major: 17,
      required_extensions: ["vector"],
      migration_risk: migrationRisk,
      rollback_safe_to: rollbackSafeTo,
      schema_contract: {
        backward_compatible_until: String(args["min-upgrade-from"] || "0.3.0"),
        destructive_ddl: migrationRisk === "breaking",
      },
    },
    desktop_compat: {
      min_desktop_version: String(args["min-desktop-version"] || "0.2.0"),
      recommended_desktop_version: version,
      hard_block_below: String(args["hard-block-below"] || "0.1.0"),
    },
    security_advisories: advisories,
    release_notes: {
      url: `https://github.com/realchendahuang/fdbase/releases/tag/v${version}`,
      highlights_zh: splitHighlights(args["highlights-zh"], [`FDBase v${version} 正式发布`]),
      highlights_en: splitHighlights(args["highlights-en"], [`FDBase v${version} release`]),
    },
    artifacts: {
      docker: {
        full: {
          ref: `ghcr.io/realchendahuang/fdbase:${version}`,
          digest: String(args["docker-full-digest"] || ""),
          platforms: ["linux/amd64", "linux/arm64"],
        },
        slim: {
          ref: `ghcr.io/realchendahuang/fdbase:${version}-slim`,
          digest: String(args["docker-slim-digest"] || ""),
          platforms: ["linux/amd64", "linux/arm64"],
        },
      },
      helm: {
        chart_ref: "oci://ghcr.io/realchendahuang/charts/fdbase",
        version,
        digest: String(args["helm-digest"] || ""),
      },
      linux_tarball: linuxTarball,
      offline_bundle: offlineBundle,
    },
  };

  const channels = structuredClone(existing?.channels || {});
  const channelEntry = {
    ...(channels[channel] || {}),
    latest: version,
    recommended: version,
  };

  if (args["rollout-percent"] !== undefined) {
    const pct = Math.min(100, Math.max(1, Number.parseInt(String(args["rollout-percent"]), 10) || 100));
    if (pct < 100) {
      channelEntry.rollout = {
        target_version: version,
        fallback_version: String(args["fallback-version"] || prevLatest || version),
        percentage: pct,
        bucket_salt: `rel-${version}-p${pct}`,
      };
    } else {
      delete channelEntry.rollout;
    }
  } else {
    delete channelEntry.rollout;
  }
  channels[channel] = channelEntry;

  const revokedKeyIds = Array.from(
    new Set([
      ...(Array.isArray(existing?.revoked_key_ids) ? existing.revoked_key_ids : []),
      ...(args["revoke-key"] ? [String(args["revoke-key"]).trim()] : []),
    ]),
  ).filter(Boolean);

  const manifest = {
    schema_version: 1,
    seq: nextSeq,
    generated_at: generatedAt,
    expires_at: expiresAt,
    signing_key_id: keyId,
    revoked_key_ids: revokedKeyIds,
    mirrors: existing?.mirrors || DEFAULT_MIRRORS,
    channels,
    releases: {
      ...(existing?.releases || {}),
      [version]: releaseEntry,
    },
    desktop: existing?.desktop || {
      stable: {
        version,
        staging_percentage: 100,
        feed_urls: {
          global: "https://fdbase.com/releases/desktop/stable/",
          cn: "https://cn-releases.fdbase.com/releases/desktop/stable/",
        },
        min_server_version: "0.3.0",
      },
    },
  };

  const sigEnvelope = maybeSignManifest(manifest, args, generatedAt);
  const outDir = String(args["out-dir"] || "dist/manifest");
  return writeOutputs(outDir, manifest, sigEnvelope, Boolean(args.dryRun));
}

function cmdYank(args) {
  if (!args.existing) {
    throw new Error("yank requires --existing <manifest.json>");
  }
  const existing = loadExistingManifest(args.existing);
  if (!existing) {
    throw new Error(`Existing manifest not found: ${args.existing}`);
  }
  const version = String(args.version || "").replace(/^v/, "").trim();
  if (!isValidSemVer(version)) {
    throw new Error(`yank requires a valid SemVer --version (got: ${version || "<empty>"})`);
  }
  const reason = String(args.reason || "").trim();
  if (!reason) {
    throw new Error("yank requires a non-empty --reason");
  }

  const manifest = structuredClone(existing);
  if (!manifest.releases || !manifest.releases[version]) {
    throw new Error(`Release ${version} not found in ${args.existing}`);
  }

  // Pick fallback version: explicit --superseded-by, else highest non-yanked release in same channel.
  const targetChannel = manifest.releases[version].channel || "stable";
  let fallback = String(args["superseded-by"] || "").replace(/^v/, "").trim();
  if (!fallback) {
    const candidates = Object.values(manifest.releases)
      .filter((r) => r.version !== version && !r.yanked && (r.channel || "stable") === targetChannel)
      .sort((a, b) => compareSemVer(b.version, a.version));
    fallback = candidates[0]?.version || "";
  }

  manifest.releases[version].yanked = true;
  manifest.releases[version].yank_reason = reason;
  manifest.releases[version].superseded_by = fallback;

  for (const [chName, ch] of Object.entries(manifest.channels || {})) {
    if (ch.latest === version && fallback) {
      manifest.channels[chName].latest = fallback;
    }
    if (ch.recommended === version && fallback) {
      manifest.channels[chName].recommended = fallback;
    }
    if (ch.rollout?.target_version === version) {
      delete manifest.channels[chName].rollout;
    }
  }

  const { generatedAt, expiresAt } = computeTimestamps(args);
  manifest.seq = Math.max(1, Number(manifest.seq || 0) + 1);
  manifest.generated_at = generatedAt;
  manifest.expires_at = expiresAt;

  const sigEnvelope = maybeSignManifest(manifest, args, generatedAt);
  const outDir = String(args["out-dir"] || path.dirname(args.existing));
  return writeOutputs(outDir, manifest, sigEnvelope, Boolean(args.dryRun));
}

function cmdHeartbeat(args) {
  if (!args.existing) {
    throw new Error("heartbeat requires --existing <manifest.json>");
  }
  const existing = loadExistingManifest(args.existing);
  if (!existing) {
    throw new Error(`Existing manifest not found: ${args.existing}`);
  }
  const manifest = structuredClone(existing);
  const { generatedAt, expiresAt } = computeTimestamps(args);
  manifest.seq = Math.max(1, Number(manifest.seq || 0) + 1);
  manifest.generated_at = generatedAt;
  manifest.expires_at = expiresAt;

  const sigEnvelope = maybeSignManifest(manifest, args, generatedAt);
  const outDir = String(args["out-dir"] || path.dirname(args.existing));
  return writeOutputs(outDir, manifest, sigEnvelope, Boolean(args.dryRun));
}

function cmdVerify(args) {
  const manifestPath = String(args.manifest || "");
  if (!manifestPath || !fs.existsSync(manifestPath)) {
    throw new Error(`Manifest file not found: ${manifestPath}`);
  }
  const sigPath = String(args.sig || `${manifestPath}.sig`);
  if (!fs.existsSync(sigPath)) {
    throw new Error(`Fail-closed: signature file missing at ${sigPath}`);
  }

  const payloadBytes = fs.readFileSync(manifestPath);
  const envelope = JSON.parse(fs.readFileSync(sigPath, "utf8"));
  const nowDate = args.now ? new Date(args.now) : new Date();
  if (Number.isNaN(nowDate.getTime())) {
    throw new Error(`Invalid --now timestamp: ${args.now}`);
  }

  const rootKeys = loadPinnedRootKeys(args);
  const pinnedReleasePub = args["public-key"] ? loadEd25519PublicKey(args["public-key"]) : null;
  const extraRevoked = args["revoked-key-ids"]
    ? String(args["revoked-key-ids"]).split(",").map((s) => s.trim()).filter(Boolean)
    : [];

  // Verify Ed25519 two-tier trust chain BEFORE trusting manifest JSON contents!
  const verified = verifyEnvelopeChain(payloadBytes, envelope, {
    rootKeys,
    nowDate,
    ignoreExpiry: Boolean(args["ignore-expiry"]),
    revokedKeyIds: extraRevoked,
    pinnedReleasePub,
  });

  const manifest = JSON.parse(payloadBytes.toString("utf8"));
  if (manifest.schema_version !== 1) {
    throw new Error(`Unsupported schema_version: ${manifest.schema_version}`);
  }
  if (!Number.isInteger(manifest.seq) || manifest.seq < 1) {
    throw new Error(`Invalid seq: ${manifest.seq}`);
  }
  if (manifest.signing_key_id && String(manifest.signing_key_id).trim() !== verified.keyId) {
    throw new Error(`Manifest signing_key_id (${manifest.signing_key_id}) != envelope key_id (${verified.keyId})`);
  }
  if (Array.isArray(manifest.revoked_key_ids)) {
    if (manifest.revoked_key_ids.includes(verified.keyId) || manifest.revoked_key_ids.includes(verified.rootKeyId)) {
      throw new Error(`Signing key ${verified.keyId} (or root ${verified.rootKeyId}) is listed in manifest revoked_key_ids`);
    }
  }
  if (args["min-seq"] !== undefined) {
    const minSeq = Number.parseInt(String(args["min-seq"]), 10);
    if (manifest.seq < minSeq) {
      throw new Error(`Anti-rollback violation: seq=${manifest.seq} < min-seq=${minSeq}`);
    }
  }

  const expiresDate = new Date(manifest.expires_at);
  if (Number.isNaN(expiresDate.getTime())) {
    throw new Error(`Invalid expires_at: ${manifest.expires_at}`);
  }
  if (!args["ignore-expiry"] && expiresDate.getTime() <= nowDate.getTime()) {
    throw new Error(`Manifest expired at ${manifest.expires_at}`);
  }

  console.log(
    `VERIFY OK: schema=v1 seq=${manifest.seq} key_id=${verified.keyId} root_key_id=${verified.rootKeyId} expires_at=${manifest.expires_at}`,
  );
}

function cmdVerifyFile(args) {
  const filePath = String(args.file || "");
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`File not found: ${filePath}`);
  }
  const sigPath = String(args.sig || `${filePath}.sig`);
  if (!fs.existsSync(sigPath)) {
    throw new Error(`Fail-closed: signature file missing at ${sigPath}`);
  }
  const payloadBytes = fs.readFileSync(filePath);
  const envelope = JSON.parse(fs.readFileSync(sigPath, "utf8"));
  const nowDate = args.now ? new Date(args.now) : new Date();
  if (Number.isNaN(nowDate.getTime())) {
    throw new Error(`Invalid --now timestamp: ${args.now}`);
  }
  const rootKeys = loadPinnedRootKeys(args);
  const pinnedReleasePub = args["public-key"] ? loadEd25519PublicKey(args["public-key"]) : null;
  const extraRevoked = args["revoked-key-ids"]
    ? String(args["revoked-key-ids"]).split(",").map((s) => s.trim()).filter(Boolean)
    : [];

  const verified = verifyEnvelopeChain(payloadBytes, envelope, {
    rootKeys,
    nowDate,
    ignoreExpiry: Boolean(args["ignore-expiry"]),
    revokedKeyIds: extraRevoked,
    pinnedReleasePub,
  });
  console.log(`VERIFY-FILE OK: file=${path.basename(filePath)} key_id=${verified.keyId} root_key_id=${verified.rootKeyId}`);
}

function cmdSignKeyCert(args) {
  const rootKeyId = String(args["root-key-id"] || "").trim();
  const keyId = String(args["key-id"] || "").trim();
  const rootPriv = loadEd25519PrivateKey(args["root-private-key"] || process.env.FDBASE_ROOT_ED25519_KEY);
  const relPub = loadEd25519PublicKey(args["public-key"]);
  if (!rootKeyId || !keyId || !rootPriv || !relPub) {
    throw new Error("sign-key-cert requires --root-key-id, --root-private-key, --key-id, and --public-key");
  }
  const nowDate = args.now ? new Date(args.now) : new Date();
  const notBefore = args["not-before"] || nowDate.toISOString();
  const notAfter = args["not-after"] || new Date(nowDate.getTime() + 180 * 24 * 60 * 60 * 1000).toISOString();
  const cert = signKeyCert(rootKeyId, rootPriv, {
    key_id: keyId,
    public_key: exportRawPublicKeyHex(relPub),
    not_before: notBefore,
    not_after: notAfter,
  });
  const jsonText = `${JSON.stringify(cert, null, 2)}\n`;
  if (args.out) {
    fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
    fs.writeFileSync(args.out, jsonText, "utf8");
    console.log(`Signed ReleaseKeyCert key_id=${keyId} root_key_id=${rootKeyId} -> ${args.out}`);
  } else {
    process.stdout.write(jsonText);
  }
}

function cmdSignFile(args) {
  const filePath = String(args.file || "");
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`File not found: ${filePath}`);
  }
  const privKey = loadEd25519PrivateKey(args["private-key"] || process.env.FDBASE_RELEASE_ED25519_KEY);
  if (!privKey) {
    throw new Error("Ed25519 private key not provided (--private-key or FDBASE_RELEASE_ED25519_KEY)");
  }
  const keyCert = loadKeyCert(args["key-cert"] || process.env.FDBASE_RELEASE_KEY_CERT);
  if (!keyCert) {
    throw new Error("Fail-closed: --key-cert (or FDBASE_RELEASE_KEY_CERT) is required for sign-file");
  }
  const payloadBytes = fs.readFileSync(filePath);
  const { generatedAt } = computeTimestamps(args);
  const keyId = String(args["key-id"] || keyCert.key_id || DEFAULT_KEY_ID);
  const envelope = signBytes(payloadBytes, privKey, keyId, generatedAt, keyCert);
  const outPath = String(args.out || `${filePath}.sig`);

  if (args.dryRun) {
    console.log(`[dry-run] Would write Ed25519 signature -> ${outPath} (sha256=${envelope.payload_sha256})`);
    return;
  }
  fs.writeFileSync(outPath, canonicalJson(envelope), "utf8");
  console.log(`Signed ${filePath} -> ${outPath} (key_id=${keyId}, root_key_id=${keyCert.root_key_id})`);
}

function runSelfTest() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdbase-manifest-test-"));
  try {
    const rootKP = crypto.generateKeyPairSync("ed25519");
    const relKP = crypto.generateKeyPairSync("ed25519");
    const rootPubHex = exportRawPublicKeyHex(rootKP.publicKey);
    const relPrivPem = relKP.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const relPubHex = exportRawPublicKeyHex(relKP.publicKey);

    const keyCert = signKeyCert("fdbase-root-selftest", rootKP.privateKey, {
      key_id: DEFAULT_KEY_ID,
      public_key: relPubHex,
      not_before: "2026-05-01T00:00:00Z",
      not_after: "2026-12-01T00:00:00Z",
    });
    const keyCertPath = path.join(tmpDir, "key-cert.json");
    fs.writeFileSync(keyCertPath, JSON.stringify(keyCert, null, 2));
    const rootPin = [`fdbase-root-selftest=${rootPubHex}`];

    // 1. Seed release 0.3.0
    const distDir = path.join(tmpDir, "dist");
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, "fdbase_0.3.0_linux_amd64.tar.gz"), "fake-tar-amd64");
    fs.writeFileSync(path.join(distDir, "fdbase_0.3.0_offline_linux_amd64.fdbpkg"), "fake-pkg-amd64");

    const outDir = path.join(tmpDir, "out");
    cmdGenerate({
      version: "0.3.0",
      channel: "stable",
      "dist-dir": distDir,
      "out-dir": outDir,
      "private-key": relPrivPem,
      "key-cert": keyCertPath,
      now: "2026-06-01T00:00:00Z",
    });

    // Verify 0.3.0 against pinned root key
    cmdVerify({
      manifest: path.join(outDir, "manifest.json"),
      sig: path.join(outDir, "manifest.json.sig"),
      "root-key": rootPin,
      "min-seq": 1,
      now: "2026-06-05T00:00:00Z",
    });

    // Verify fail-closed on missing .sig
    const unsignedPath = path.join(tmpDir, "unsigned-manifest.json");
    fs.copyFileSync(path.join(outDir, "manifest.json"), unsignedPath);
    let unsignedCaught = false;
    try {
      cmdVerify({ manifest: unsignedPath, "root-key": rootPin, now: "2026-06-05T00:00:00Z" });
    } catch {
      unsignedCaught = true;
    }
    if (!unsignedCaught) {
      throw new Error("Self-test failed: missing .sig was NOT rejected!");
    }

    // Verify fail-closed on untrusted root key (default production root keys must reject selftest root)
    let untrustedRootCaught = false;
    try {
      cmdVerify({
        manifest: path.join(outDir, "manifest.json"),
        sig: path.join(outDir, "manifest.json.sig"),
        "root-key": [],
        now: "2026-06-05T00:00:00Z",
      });
    } catch {
      untrustedRootCaught = true;
    }
    if (!untrustedRootCaught) {
      throw new Error("Self-test failed: untrusted root key was NOT rejected!");
    }

    // 2. Add release 0.4.0 with 25% rollout
    cmdGenerate({
      existing: path.join(outDir, "manifest.json"),
      version: "0.4.0",
      channel: "stable",
      "rollout-percent": "25",
      "migration-risk": "backup_recommended",
      "out-dir": outDir,
      "private-key": relPrivPem,
      "key-cert": keyCertPath,
      now: "2026-06-10T00:00:00Z",
    });

    const m2 = JSON.parse(fs.readFileSync(path.join(outDir, "manifest.json"), "utf8"));
    if (m2.seq !== 2 || m2.channels.stable.rollout?.percentage !== 25) {
      throw new Error("Expected seq=2 and rollout=25%");
    }

    // 3. Test 1-bit tamper rejection
    const tamperedPath = path.join(tmpDir, "tampered.json");
    const origBytes = fs.readFileSync(path.join(outDir, "manifest.json"));
    const tampered = Buffer.from(origBytes);
    tampered[tampered.length - 3] ^= 0x01;
    fs.writeFileSync(tamperedPath, tampered);
    let tamperCaught = false;
    try {
      cmdVerify({
        manifest: tamperedPath,
        sig: path.join(outDir, "manifest.json.sig"),
        "root-key": rootPin,
        now: "2026-06-11T00:00:00Z",
      });
    } catch {
      tamperCaught = true;
    }
    if (!tamperCaught) {
      throw new Error("Self-test failed: 1-bit manifest tamper was NOT rejected!");
    }

    // 4. Test yank (rolls stable back to 0.3.0 and increments seq=3)
    cmdYank({
      existing: path.join(outDir, "manifest.json"),
      version: "0.4.0",
      reason: "Regression in test",
      "out-dir": outDir,
      "private-key": relPrivPem,
      "key-cert": keyCertPath,
      now: "2026-06-12T00:00:00Z",
    });
    const m3 = JSON.parse(fs.readFileSync(path.join(outDir, "manifest.json"), "utf8"));
    if (m3.seq !== 3 || !m3.releases["0.4.0"].yanked || m3.channels.stable.latest !== "0.3.0") {
      throw new Error("Self-test failed: yank did not roll back stable channel or increment seq");
    }

    // 5. Test heartbeat (seq=4, refreshes expires_at)
    cmdHeartbeat({
      existing: path.join(outDir, "manifest.json"),
      "ttl-days": "30",
      "out-dir": outDir,
      "private-key": relPrivPem,
      "key-cert": keyCertPath,
      now: "2026-06-20T00:00:00Z",
    });
    cmdVerify({
      manifest: path.join(outDir, "manifest.json"),
      sig: path.join(outDir, "manifest.json.sig"),
      "root-key": rootPin,
      "min-seq": 4,
      now: "2026-07-01T00:00:00Z",
    });

    // 6. Test sign-file & verify-file with key_cert
    const sumsPath = path.join(tmpDir, "SHA256SUMS");
    fs.writeFileSync(sumsPath, `${"a".repeat(64)}  fdbase_0.4.0_linux_amd64.tar.gz\n`);
    cmdSignFile({
      file: sumsPath,
      "private-key": relPrivPem,
      "key-cert": keyCertPath,
      "key-id": DEFAULT_KEY_ID,
      now: "2026-06-20T00:00:00Z",
    });
    cmdVerifyFile({
      file: sumsPath,
      sig: `${sumsPath}.sig`,
      "root-key": rootPin,
      now: "2026-07-01T00:00:00Z",
    });

    // 7. Verify Atom feeds exist and contain expected tags
    const atom = fs.readFileSync(path.join(outDir, "atom.xml"), "utf8");
    const secAtom = fs.readFileSync(path.join(outDir, "security-atom.xml"), "utf8");
    if (!atom.includes("<feed ") || !secAtom.includes("[YANKED]")) {
      throw new Error("Self-test failed: Atom feeds malformed");
    }

    console.log(
      "SELF-TEST PASSED: two-tier Root->KeyCert->Release Ed25519 sign/verify, fail-closed missing-sig/untrusted-root, 1-bit tamper rejection, sign-file/verify-file, yank rollback, heartbeat renewal, Atom feeds.",
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

try {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    usage();
    process.exit(0);
  }
  if (args.selfTest) {
    runSelfTest();
    process.exit(0);
  }

  const subcmd = args._[0] || "generate";
  switch (subcmd) {
    case "generate":
      cmdGenerate(args);
      break;
    case "yank":
      cmdYank(args);
      break;
    case "heartbeat":
      cmdHeartbeat(args);
      break;
    case "verify":
      cmdVerify(args);
      break;
    case "verify-file":
      cmdVerifyFile(args);
      break;
    case "sign-file":
      cmdSignFile(args);
      break;
    case "sign-key-cert":
      cmdSignKeyCert(args);
      break;
    default:
      throw new Error(`Unknown subcommand: ${subcmd}`);
  }
} catch (err) {
  console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
