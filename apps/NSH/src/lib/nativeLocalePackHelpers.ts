import enPackJson from "../../../../plugins/locales/en.json";
import zhCNPackJson from "../../../../plugins/locales/zh-CN.json";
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

const LOCALE_PACK_SCHEMA = "fdbase.locale.pack/v1";
const MAX_LOCALE_PACK_BYTES = 2 * 1024 * 1024;
const SAFE_PLUGIN_ID_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_LOCALE_SLUG_RE = /^[A-Za-z0-9_-]+$/;
const HEADLESS_LOCALES_DIR = "/tmp/fdbase-headless/plugins/locales";

function validateHeadlessPackJson(rawJson: string): { locale: string; pluginId: string } {
  if (!rawJson || rawJson.length > MAX_LOCALE_PACK_BYTES) {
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
    sizeBytes: rawJson.length,
    rawJson,
  };
}

/**
 * Stateful in-memory locale-pack defaults for headless unit tests (`createHeadlessNativeBridgeMock`).
 * Mirrors Rust `locale_packs.rs` semantics: first-run seed (`zh-CN` + `en`), non-resurrection
 * after uninstall, arbitrary third-party JSON installation, and `LAST_LOCALE_GUARD`.
 */
export function createLocalePackHeadlessDefaults(): Pick<
  NativeBridge,
  | "localePacksList"
  | "localePackInstallJson"
  | "localePackInstallFile"
  | "localePackUninstall"
> {
  const packs = new Map<string, InstalledLocalePackFile>();
  let seeded = false;

  const ensureSeeded = () => {
    if (seeded) return;
    seeded = true;
    if (packs.size > 0) return;
    const zhRaw = JSON.stringify(zhCNPackJson);
    const enRaw = JSON.stringify(enPackJson);
    packs.set("zh-CN", makeHeadlessRecord("zh-CN", "fdbase.locale.zh-cn", zhRaw));
    packs.set("en", makeHeadlessRecord("en", "fdbase.locale.en", enRaw));
  };

  return {
    localePacksList: async () => {
      ensureSeeded();
      return {
        dir: HEADLESS_LOCALES_DIR,
        packs: Array.from(packs.values()),
      };
    },
    localePackInstallJson: async (rawJson: string) => {
      const { locale, pluginId } = validateHeadlessPackJson(rawJson);
      seeded = true;
      const record = makeHeadlessRecord(locale, pluginId, rawJson);
      packs.set(locale, record);
      return record;
    },
    localePackInstallFile: async (sourcePath: string) => {
      throw new Error(
        `FILE_OPEN_FAILED: headless mock cannot read arbitrary file '${sourcePath}'; override localePackInstallFile in test`,
      );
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
