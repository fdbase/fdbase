#!/usr/bin/env node
/**
 * FDBase Release Manifest & Atom Feed Generator + Ed25519 Signer/Verifier
 *
 * Zero external npm dependencies — uses Node 22 built-in `node:crypto` (Ed25519 & SHA-256).
 *
 * Subcommands:
 *   generate   Build/update manifest.json (+ optional manifest.json.sig, atom.xml, security-atom.xml)
 *   yank       Mark a release yanked=true, roll back affected channels, increment seq, re-sign
 *   heartbeat  Refresh generated_at & expires_at (+ttl-days), increment seq, re-sign
 *   verify     Verify manifest.json signature, schema_version, seq anti-rollback, and expiry
 *   sign-file  Sign any release file (e.g. SHA256SUMS) with Ed25519 -> <file>.sig
 *   --self-test Run end-to-end cryptographic & state-machine self-tests in a temp directory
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

// Standard ASN.1 DER prefixes for raw 32-byte Ed25519 keys (RFC 8410).
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function usage() {
  console.log(`FDBase Release Manifest & Ed25519 Signer (Node 22, zero deps)

Usage:
  node scripts/build-release-manifest.mjs generate [options]
  node scripts/build-release-manifest.mjs yank --existing <manifest.json> --version <ver> --reason <msg> [options]
  node scripts/build-release-manifest.mjs heartbeat --existing <manifest.json> [options]
  node scripts/build-release-manifest.mjs verify --manifest <manifest.json> --sig <manifest.json.sig> --public-key <key> [options]
  node scripts/build-release-manifest.mjs sign-file --file <path> [--out <path.sig>] [--private-key <key>]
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
  --public-key <val>      Ed25519 public key (file path, PEM, or raw base64/hex; fallback env FDBASE_RELEASE_ED25519_PUB)
  --key-cert <path>       Optional JSON release key certificate signed by offline Root key
  --dry-run               Generate and verify without writing files to --out-dir
  --self-test             Run built-in end-to-end cryptographic self-test
`);
}

function parseArgs(argv) {
  const args = { _: [] };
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
        args[key.slice(0, eq)] = key.slice(eq + 1);
      } else {
        const next = argv[i + 1];
        if (next === undefined || next.startsWith("--")) {
          args[key] = true;
        } else {
          args[key] = next;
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

function exportRawPublicKeyBase64(publicKeyObj) {
  const spki = publicKeyObj.export({ format: "der", type: "spki" });
  return Buffer.from(spki).subarray(spki.length - 32).toString("base64");
}

function signBytes(payloadBytes, privateKeyObj, keyId, signedAt, keyCert = null) {
  const sig = crypto.sign(null, payloadBytes, privateKeyObj);
  const pubObj = crypto.createPublicKey(privateKeyObj);
  const envelope = {
    schema_version: 1,
    algorithm: "ed25519",
    key_id: keyId,
    public_key: exportRawPublicKeyBase64(pubObj),
    signed_at: signedAt,
    payload_sha256: sha256Buffer(payloadBytes),
    signature: sig.toString("base64"),
  };
  if (keyCert) {
    envelope.key_cert = keyCert;
  }
  return envelope;
}

function verifySignatureBytes(payloadBytes, envelope, publicKeyObj) {
  if (!envelope || envelope.algorithm !== "ed25519") {
    throw new Error("Unsupported or missing signature algorithm (expected ed25519)");
  }
  const actualSha = sha256Buffer(payloadBytes);
  if (envelope.payload_sha256 && envelope.payload_sha256 !== actualSha) {
    throw new Error(`Payload SHA-256 mismatch: expected ${envelope.payload_sha256}, got ${actualSha}`);
  }
  const sigBytes = Buffer.from(envelope.signature || "", "base64");
  if (sigBytes.length !== 64) {
    throw new Error(`Invalid Ed25519 signature length: ${sigBytes.length}`);
  }
  const ok = crypto.verify(null, payloadBytes, publicKeyObj, sigBytes);
  if (!ok) {
    throw new Error("Ed25519 signature verification FAILED");
  }
  return true;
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
  if (!parsed || typeof parsed !== "object" || !parsed.key_id || !parsed.root_key_id || !parsed.root_signature) {
    throw new Error("Invalid release key certificate JSON (expected key_id, public_key, root_key_id, root_signature)");
  }
  return parsed;
}

function maybeSignManifest(manifest, args, signedAt) {
  const privKey = loadEd25519PrivateKey(args["private-key"] || process.env.FDBASE_RELEASE_ED25519_KEY);
  if (!privKey) {
    return null;
  }
  const keyCert = loadKeyCert(args["key-cert"] || process.env.FDBASE_RELEASE_KEY_CERT);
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
  const payloadBytes = fs.readFileSync(manifestPath);
  const manifest = JSON.parse(payloadBytes.toString("utf8"));

  if (manifest.schema_version !== 1) {
    throw new Error(`Unsupported schema_version: ${manifest.schema_version}`);
  }
  if (!Number.isInteger(manifest.seq) || manifest.seq < 1) {
    throw new Error(`Invalid seq: ${manifest.seq}`);
  }
  if (args["min-seq"] !== undefined) {
    const minSeq = Number.parseInt(String(args["min-seq"]), 10);
    if (manifest.seq < minSeq) {
      throw new Error(`Anti-rollback violation: seq=${manifest.seq} < min-seq=${minSeq}`);
    }
  }

  const nowDate = args.now ? new Date(args.now) : new Date();
  const expiresDate = new Date(manifest.expires_at);
  if (Number.isNaN(expiresDate.getTime())) {
    throw new Error(`Invalid expires_at: ${manifest.expires_at}`);
  }
  if (!args["ignore-expiry"] && expiresDate.getTime() <= nowDate.getTime()) {
    throw new Error(`Manifest expired at ${manifest.expires_at}`);
  }

  const sigPath = String(args.sig || `${manifestPath}.sig`);
  const pubKeyInput = args["public-key"] || process.env.FDBASE_RELEASE_ED25519_PUB;
  if (fs.existsSync(sigPath)) {
    const envelope = JSON.parse(fs.readFileSync(sigPath, "utf8"));
    const pubKey = loadEd25519PublicKey(pubKeyInput || envelope.public_key);
    if (!pubKey) {
      throw new Error("Public key required to verify signature");
    }
    if (Array.isArray(manifest.revoked_key_ids) && manifest.revoked_key_ids.includes(envelope.key_id)) {
      throw new Error(`Signing key ${envelope.key_id} is revoked`);
    }
    verifySignatureBytes(payloadBytes, envelope, pubKey);
    console.log(`VERIFY OK: schema=v1 seq=${manifest.seq} key_id=${envelope.key_id} expires_at=${manifest.expires_at}`);
  } else if (pubKeyInput) {
    throw new Error(`Fail-closed: signature file missing at ${sigPath}`);
  } else {
    console.log(`SCHEMA OK (unsigned): schema=v1 seq=${manifest.seq} expires_at=${manifest.expires_at}`);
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
  const payloadBytes = fs.readFileSync(filePath);
  const { generatedAt } = computeTimestamps(args);
  const keyId = String(args["key-id"] || DEFAULT_KEY_ID);
  const envelope = signBytes(payloadBytes, privKey, keyId, generatedAt);
  const outPath = String(args.out || `${filePath}.sig`);

  if (args.dryRun) {
    console.log(`[dry-run] Would write Ed25519 signature -> ${outPath} (sha256=${envelope.payload_sha256})`);
    return;
  }
  fs.writeFileSync(outPath, canonicalJson(envelope), "utf8");
  console.log(`Signed ${filePath} -> ${outPath} (key_id=${keyId})`);
}

function runSelfTest() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fdbase-manifest-test-"));
  try {
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
    const privPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const pubRawB64 = exportRawPublicKeyBase64(publicKey);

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
      "private-key": privPem,
      now: "2026-06-01T00:00:00Z",
    });

    // Verify 0.3.0
    cmdVerify({
      manifest: path.join(outDir, "manifest.json"),
      sig: path.join(outDir, "manifest.json.sig"),
      "public-key": pubRawB64,
      "min-seq": 1,
      now: "2026-06-05T00:00:00Z",
    });

    // 2. Add release 0.4.0 with 25% rollout
    cmdGenerate({
      existing: path.join(outDir, "manifest.json"),
      version: "0.4.0",
      channel: "stable",
      "rollout-percent": "25",
      "migration-risk": "backup_recommended",
      "out-dir": outDir,
      "private-key": privPem,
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
        "public-key": pubRawB64,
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
      "private-key": privPem,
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
      "private-key": privPem,
      now: "2026-06-20T00:00:00Z",
    });
    cmdVerify({
      manifest: path.join(outDir, "manifest.json"),
      sig: path.join(outDir, "manifest.json.sig"),
      "public-key": pubRawB64,
      "min-seq": 4,
      now: "2026-07-01T00:00:00Z",
    });

    // 6. Verify Atom feeds exist and contain expected tags
    const atom = fs.readFileSync(path.join(outDir, "atom.xml"), "utf8");
    const secAtom = fs.readFileSync(path.join(outDir, "security-atom.xml"), "utf8");
    if (!atom.includes("<feed ") || !secAtom.includes("[YANKED]")) {
      throw new Error("Self-test failed: Atom feeds malformed");
    }

    console.log("SELF-TEST PASSED: generate, Ed25519 sign/verify, 1-bit tamper rejection, yank rollback, heartbeat renewal, Atom feeds.");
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
    case "sign-file":
      cmdSignFile(args);
      break;
    default:
      throw new Error(`Unknown subcommand: ${subcmd}`);
  }
} catch (err) {
  console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
