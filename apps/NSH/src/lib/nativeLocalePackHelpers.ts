import { en } from "./i18n/locales/en";
import { zhCN } from "./i18n/locales/zh-CN";
import type { NativeBridge } from "./native";

/** Metadata and raw declarative JSON payload for an installed on-disk locale pack plugin. */
export interface InstalledLocalePackFile {
  locale: string;
  pluginId: string;
  filePath: string;
  sizeBytes: number;
  rawJson: string;
}

/** Response returned by `nativeBridge.localePacksList()`. */
export interface LocalePacksListResponse {
  dir: string;
  packs: InstalledLocalePackFile[];
}

/** Response returned by `nativeBridge.localePackUninstall(localeOrPluginId)`. */
export interface LocalePackUninstallResponse {
  removedLocale: string;
  removedPath: string;
  remainingCount: number;
}

/** Optional configuration for `createLocalePackHeadlessDefaults()`. */
export interface LocalePackHeadlessOptions {
  /** Additional URL -> raw JSON payloads available to `localePackInstallUrl()` in this mock. */
  remotePacks?: ReadonlyMap<string, string> | Record<string, string>;
}

const LOCALE_PACK_SCHEMA = "fdbase.locale.pack/v1";
const MAX_LOCALE_PACK_BYTES = 2 * 1024 * 1024;
const SAFE_PLUGIN_ID_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_LOCALE_SLUG_RE = /^[A-Za-z0-9_-]+$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const HEADLESS_LOCALES_DIR = "/tmp/fdbase-headless/plugins/locales";

const headlessRemoteLocaleRegistry = new Map<string, string>();

/**
 * Registers a mock remote locale pack payload for headless tests calling
 * `nativeBridge.localePackInstallUrl(url, expectedSha256)`.
 */
export function registerHeadlessRemoteLocalePack(url: string, rawJson: string): void {
  headlessRemoteLocaleRegistry.set(url.trim(), rawJson);
}

/** Clears all mock remote locale pack payloads registered via `registerHeadlessRemoteLocalePack`. */
export function clearHeadlessRemoteLocalePacks(): void {
  headlessRemoteLocaleRegistry.clear();
}

function utf8Bytes(text: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < text.length; i++) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    if (code <= 0x7f) {
      out.push(code);
    } else if (code <= 0x7ff) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code <= 0xffff) {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return new Uint8Array(out);
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** Pure-JS SHA-256 hex digest for headless runtime verification without Node/WebCrypto globals. */
export function sha256HexUtf8(text: string): string {
  const bytes = utf8Bytes(text);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(paddedLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((v) => v.toString(16).padStart(8, "0"))
    .join("");
}

function validateHeadlessDownloadUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || /[\u0000-\u001f\u007f]/.test(trimmed)) {
    throw new Error("INSECURE_URL: invalid locale pack download URL");
  }
  const match = /^(https?):\/\/([^/?#]+)(?:[/?#].*)?$/i.exec(trimmed);
  if (!match) {
    throw new Error(`INSECURE_URL: only https:// or loopback http:// URLs are allowed, got '${trimmed}'`);
  }
  const scheme = match[1].toLowerCase();
  const authority = match[2];
  if (authority.includes("@")) {
    throw new Error("INSECURE_URL: locale pack URL must not embed credentials");
  }
  if (scheme === "http") {
    const hostOnly = authority.startsWith("[")
      ? authority.slice(0, authority.indexOf("]") + 1).toLowerCase()
      : authority.split(":")[0].toLowerCase();
    if (hostOnly !== "127.0.0.1" && hostOnly !== "localhost" && hostOnly !== "[::1]") {
      throw new Error(`INSECURE_URL: non-loopback http:// URL '${trimmed}' is forbidden; use https://`);
    }
  }
  return trimmed;
}

function validateHeadlessPackJson(rawJson: string): { locale: string; pluginId: string } {
  const byteLen = utf8Bytes(rawJson).length;
  if (!rawJson || byteLen > MAX_LOCALE_PACK_BYTES) {
    throw new Error("INVALID_LOCALE_PACK: payload empty or exceeds 2 MiB limit");
  }
  const parsed = JSON.parse(rawJson) as Record<string, unknown>;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("INVALID_LOCALE_PACK: root must be a JSON object");
  }
  if (parsed.schema_version !== LOCALE_PACK_SCHEMA) {
    throw new Error(`INVALID_LOCALE_PACK: expected schema_version '${LOCALE_PACK_SCHEMA}'`);
  }
  const id = typeof parsed.id === "string" ? parsed.id : "";
  const locale = typeof parsed.locale === "string" ? parsed.locale : "";
  if (!SAFE_PLUGIN_ID_RE.test(id) || id.includes("..")) {
    throw new Error(`INVALID_LOCALE_PACK: invalid plugin id '${id}'`);
  }
  if (!SAFE_LOCALE_SLUG_RE.test(locale)) {
    throw new Error(`INVALID_LOCALE_PACK: invalid locale slug '${locale}'`);
  }
  for (const field of ["nativeName", "englishName", "scriptGlyph", "specimen", "bcp47"] as const) {
    if (typeof parsed[field] !== "string" || (parsed[field] as string).trim().length === 0) {
      throw new Error(`INVALID_LOCALE_PACK: missing '${field}'`);
    }
  }
  if (
    !Array.isArray(parsed.matchPrefixes) ||
    !parsed.matchPrefixes.every((p) => typeof p === "string" && p.trim().length > 0)
  ) {
    throw new Error("INVALID_LOCALE_PACK: invalid 'matchPrefixes'");
  }
  const messages = parsed.messages;
  if (!messages || typeof messages !== "object" || Array.isArray(messages)) {
    throw new Error("INVALID_LOCALE_PACK: 'messages' must be a string map");
  }
  for (const value of Object.values(messages as Record<string, unknown>)) {
    if (typeof value !== "string") {
      throw new Error("INVALID_LOCALE_PACK: all 'messages' values must be strings");
    }
  }
  return { locale, pluginId: id };
}

function makeHeadlessRecord(locale: string, pluginId: string, rawJson: string): InstalledLocalePackFile {
  return {
    locale,
    pluginId,
    filePath: `${HEADLESS_LOCALES_DIR}/${locale}.json`,
    sizeBytes: utf8Bytes(rawJson).length,
    rawJson,
  };
}

function buildDefaultSeedPayloads(): { zhRaw: string; enRaw: string } {
  const zhRaw = JSON.stringify({
    schema_version: LOCALE_PACK_SCHEMA,
    id: "fdbase.locale.zh-cn",
    locale: "zh-CN",
    version: "1.0.0",
    nativeName: "简体中文",
    englishName: "Simplified Chinese",
    scriptGlyph: "简",
    specimen: "你好，世界",
    bcp47: "zh-CN",
    matchPrefixes: ["zh-hans", "zh-cn", "zh-sg", "zh"],
    searchAliases: ["chinese", "zhongwen", "jianti", "mandarin", "china", "中文", "汉语"],
    messages: zhCN,
  });
  const enRaw = JSON.stringify({
    schema_version: LOCALE_PACK_SCHEMA,
    id: "fdbase.locale.en",
    locale: "en",
    version: "1.0.0",
    nativeName: "English",
    englishName: "English",
    scriptGlyph: "En",
    specimen: "Hello, world",
    bcp47: "en-US",
    matchPrefixes: ["en"],
    searchAliases: ["yingwen", "yingyu", "英语", "英文", "us", "uk"],
    messages: en,
  });
  return { zhRaw, enRaw };
}

/**
 * Stateful in-memory locale-pack defaults for headless unit tests (`createHeadlessNativeBridgeMock`).
 * Mirrors Rust `locale_packs.rs` semantics: first-run seed (`zh-CN` + `en`), non-resurrection
 * after uninstall, remote HTTPS/loopback URL install with SHA-256 + 2 MiB guards, arbitrary
 * third-party JSON installation, and `LAST_LOCALE_GUARD`.
 */
export function createLocalePackHeadlessDefaults(
  options?: LocalePackHeadlessOptions,
): Pick<
  NativeBridge,
  | "localePacksList"
  | "localePackInstallJson"
  | "localePackInstallFile"
  | "localePackInstallUrl"
  | "localePackUninstall"
> {
  const packs = new Map<string, InstalledLocalePackFile>();
  const localRemotes = new Map<string, string>();
  if (options?.remotePacks instanceof Map) {
    for (const [k, v] of options.remotePacks.entries()) {
      localRemotes.set(k.trim(), v);
    }
  } else if (options?.remotePacks) {
    for (const [k, v] of Object.entries(options.remotePacks)) {
      localRemotes.set(k.trim(), v);
    }
  }
  let seeded = false;

  const ensureSeeded = () => {
    if (seeded) return;
    seeded = true;
    if (packs.size > 0) return;
    const { zhRaw, enRaw } = buildDefaultSeedPayloads();
    packs.set("zh-CN", makeHeadlessRecord("zh-CN", "fdbase.locale.zh-cn", zhRaw));
    packs.set("en", makeHeadlessRecord("en", "fdbase.locale.en", enRaw));
  };

  const installJson = (rawJson: string): InstalledLocalePackFile => {
    const { locale, pluginId } = validateHeadlessPackJson(rawJson);
    seeded = true;
    const record = makeHeadlessRecord(locale, pluginId, rawJson);
    packs.set(locale, record);
    return record;
  };

  return {
    localePacksList: async () => {
      ensureSeeded();
      return {
        dir: HEADLESS_LOCALES_DIR,
        packs: Array.from(packs.values()),
      };
    },
    localePackInstallJson: async (rawJson: string) => installJson(rawJson),
    localePackInstallFile: async (sourcePath: string) => {
      throw new Error(
        `FILE_OPEN_FAILED: headless mock cannot read arbitrary file '${sourcePath}'; override localePackInstallFile in test`,
      );
    },
    localePackInstallUrl: async (url: string, expectedSha256?: string | null) => {
      const normalizedUrl = validateHeadlessDownloadUrl(url);
      const expected = expectedSha256?.trim() ?? "";
      if (expected.length > 0 && !SHA256_HEX_RE.test(expected)) {
        throw new Error(`SHA256_MISMATCH: expected 64-char hex digest, got '${expected}'`);
      }
      let payload =
        localRemotes.get(normalizedUrl) ?? headlessRemoteLocaleRegistry.get(normalizedUrl);
      let stubSha256Header: string | null = null;
      if (payload === undefined && typeof fetch === "function") {
        let resp: Response;
        try {
          resp = await fetch(normalizedUrl, { headers: { accept: "application/json" } });
        } catch (err) {
          throw new Error(
            `DOWNLOAD_FAILED: failed to fetch '${normalizedUrl}': ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        if (!resp.ok) {
          throw new Error(`DOWNLOAD_FAILED: HTTP ${resp.status} fetching '${normalizedUrl}'`);
        }
        const rawHeader = resp.headers?.get?.("x-fdbase-headless-sha256");
        stubSha256Header = typeof rawHeader === "string" ? rawHeader.trim().toLowerCase() : null;
        try {
          payload = await resp.text();
        } catch (err) {
          throw new Error(
            `DOWNLOAD_FAILED: failed reading response from '${normalizedUrl}': ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      if (payload === undefined) {
        throw new Error(
          `DOWNLOAD_FAILED: headless mock has no remote payload registered for '${normalizedUrl}'; register via registerHeadlessRemoteLocalePack() or override localePackInstallUrl in test`,
        );
      }
      if (utf8Bytes(payload).length > MAX_LOCALE_PACK_BYTES) {
        throw new Error(
          `PACK_TOO_LARGE: locale pack exceeds ${MAX_LOCALE_PACK_BYTES} byte limit`,
        );
      }
      if (expected.length > 0) {
        const expectedLower = expected.toLowerCase();
        const stubMatched = stubSha256Header !== null && stubSha256Header === expectedLower;
        if (!stubMatched) {
          const actual = sha256HexUtf8(payload);
          if (actual !== expectedLower) {
            throw new Error(`SHA256_MISMATCH: expected ${expectedLower}, got ${actual}`);
          }
        }
      }
      return installJson(payload);
    },
    localePackUninstall: async (localeOrPluginId: string) => {
      ensureSeeded();
      const query = localeOrPluginId.trim().toLowerCase();
      const found = Array.from(packs.values()).find(
        (p) => p.locale.toLowerCase() === query || p.pluginId.toLowerCase() === query,
      );
      if (!found) {
        throw new Error(`LOCALE_PACK_NOT_FOUND: installed locale pack '${localeOrPluginId}' not found`);
      }
      if (packs.size <= 1) {
        throw new Error(
          "LAST_LOCALE_GUARD: at least one interface language pack must remain installed",
        );
      }
      packs.delete(found.locale);
      return {
        removedLocale: found.locale,
        removedPath: found.filePath,
        remainingCount: packs.size,
      };
    },
  };
}
