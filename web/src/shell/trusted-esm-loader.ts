import type { UIManifestTrustedEsmDescriptor } from "../api/shell.ts";
import { classifyHumanError } from "../lib/human-error.ts";
import { HOST_SDK_VERSION, type HostSDKFacade, getHostSDKFacade } from "./plugin-host-facade.ts";

export type PluginRenderMode = "builtin" | "tone_ir" | "sandboxed_iframe" | "trusted_esm";

export interface ParsedTrustedEsmUrl {
  readonly path: string;
  readonly pluginId: string;
  readonly sha256: string;
  readonly asset: string;
}

export interface HostSdkCompatibilityResult {
  readonly compatible: boolean;
  readonly hostVersion: string;
  readonly rangeExpr: string;
  readonly reason?: string;
}

export interface TrustedEsmPluginDescriptor {
  readonly pluginId: string;
  readonly version: string;
  readonly renderMode: PluginRenderMode;
  readonly entryUrl: string;
  readonly hostSdkRange: string;
  /** Must be true (or enterpriseSigned) as attested by the server control plane after Ed25519 verification. */
  readonly officialSigned: boolean;
  readonly enterpriseSigned?: boolean;
  readonly fallbackViewId?: string;
}

export interface TrustedEsmPluginModule {
  readonly default?: unknown;
  readonly activate?: (host: HostSDKFacade) => unknown;
  readonly mount?: (host: HostSDKFacade) => unknown;
  readonly [key: string]: unknown;
}

export type TrustedEsmFallbackReason =
  | "unsupported_render_mode"
  | "unsigned_or_third_party"
  | "invalid_entry_url"
  | "incompatible_host_sdk"
  | "invalid_module_exports"
  | "load_error";

export type TrustedEsmLoadResult<TModule extends TrustedEsmPluginModule = TrustedEsmPluginModule> =
  | {
      readonly status: "loaded";
      readonly pluginId: string;
      readonly sha256: string;
      readonly entryUrl: string;
      readonly module: TModule;
      readonly fromCache: boolean;
    }
  | {
      readonly status: "fallback";
      readonly pluginId: string;
      readonly fallbackViewId: string;
      readonly reason: TrustedEsmFallbackReason;
      readonly detail: string;
      readonly error?: unknown;
    };

export interface TrustedEsmLoadOptions<
  TModule extends TrustedEsmPluginModule = TrustedEsmPluginModule,
> {
  readonly hostSdkVersion?: string;
  readonly importer?: (entryUrl: string) => Promise<TModule>;
  readonly cache?: Map<string, TModule>;
  readonly hostFacade?: HostSDKFacade;
}

const TRUSTED_ESM_PREFIX = "/api/v1/ext/trusted-esm/";
const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const ESM_ASSET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(?:js|mjs)$/;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const ENCODED_TRAVERSAL_RE = /%(?:2e|2f|5c|00|0a|0d)/i;

interface ParsedSemVer {
  major: number;
  minor: number;
  patch: number;
  pre: string;
}

function parseSemVer(raw: string): ParsedSemVer | null {
  const match = SEMVER_RE.exec(raw.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }
  return { major, minor, patch, pre: match[4] ?? "" };
}

function compareSemVer(a: ParsedSemVer, b: ParsedSemVer): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  if (a.pre === b.pre) return 0;
  if (a.pre === "") return 1;
  if (b.pre === "") return -1;
  return a.pre < b.pre ? -1 : 1;
}

function matchesComparator(host: ParsedSemVer, token: string): boolean | null {
  let op = "=";
  let verStr = token;
  if (token.startsWith(">=")) {
    op = ">=";
    verStr = token.slice(2);
  } else if (token.startsWith("<=")) {
    op = "<=";
    verStr = token.slice(2);
  } else if (token.startsWith(">")) {
    op = ">";
    verStr = token.slice(1);
  } else if (token.startsWith("<")) {
    op = "<";
    verStr = token.slice(1);
  } else if (token.startsWith("=")) {
    op = "=";
    verStr = token.slice(1);
  } else if (token.startsWith("^")) {
    op = "^";
    verStr = token.slice(1);
  } else if (token.startsWith("~")) {
    op = "~";
    verStr = token.slice(1);
  }

  const target = parseSemVer(verStr);
  if (!target) return null;
  const cmp = compareSemVer(host, target);

  switch (op) {
    case "=":
      return cmp === 0;
    case ">=":
      return cmp >= 0;
    case "<=":
      return cmp <= 0;
    case ">":
      return cmp > 0;
    case "<":
      return cmp < 0;
    case "^": {
      if (cmp < 0) return false;
      const upper: ParsedSemVer =
        target.major > 0
          ? { major: target.major + 1, minor: 0, patch: 0, pre: "" }
          : target.minor > 0
            ? { major: 0, minor: target.minor + 1, patch: 0, pre: "" }
            : { major: 0, minor: 0, patch: target.patch + 1, pre: "" };
      return compareSemVer(host, upper) < 0;
    }
    case "~": {
      if (cmp < 0) return false;
      const upper: ParsedSemVer = {
        major: target.major,
        minor: target.minor + 1,
        patch: 0,
        pre: "",
      };
      return compareSemVer(host, upper) < 0;
    }
    default:
      return null;
  }
}

/**
 * Checks whether hostVersion satisfies a SemVer range expression (exact parity with Go extsdk.ValidateHostSDKRange).
 */
export function checkHostSdkCompatibility(
  hostVersion: string,
  rangeExpr: string,
): HostSdkCompatibilityResult {
  const host = parseSemVer(hostVersion);
  if (!host) {
    return {
      compatible: false,
      hostVersion,
      rangeExpr,
      reason: "invalid host SDK semver",
    };
  }
  const trimmed = rangeExpr.trim();
  if (!trimmed) {
    return {
      compatible: false,
      hostVersion,
      rangeExpr,
      reason: "hostSdkRange is required",
    };
  }

  const orGroups = trimmed.split("||");
  let parsedAtLeastOneGroup = false;
  for (const rawGroup of orGroups) {
    const tokens = rawGroup
      .replace(/,/g, " ")
      .trim()
      .split(/\s+/)
      .filter((tok) => tok.length > 0);
    if (tokens.length === 0) {
      return {
        compatible: false,
        hostVersion,
        rangeExpr,
        reason: "empty clause in hostSdkRange",
      };
    }
    parsedAtLeastOneGroup = true;
    let groupMatches = true;
    for (const tok of tokens) {
      const matched = matchesComparator(host, tok);
      if (matched === null) {
        return {
          compatible: false,
          hostVersion,
          rangeExpr,
          reason: `invalid comparator ${tok}`,
        };
      }
      if (!matched) {
        groupMatches = false;
      }
    }
    if (groupMatches) {
      return { compatible: true, hostVersion, rangeExpr };
    }
  }

  return {
    compatible: false,
    hostVersion,
    rangeExpr,
    reason: parsedAtLeastOneGroup ? "host SDK version outside required range" : "invalid range",
  };
}

/**
 * Boolean helper returning whether hostVersion satisfies rangeExpr.
 */
export function satisfiesHostSdkRange(hostVersion: string, rangeExpr: string): boolean {
  return checkHostSdkCompatibility(hostVersion, rangeExpr).compatible;
}

/**
 * Validates that a Tier 1.5 Trusted ESM entry URL strictly matches same-origin
 * `/api/v1/ext/trusted-esm/{plugin_id}/{sha256}/{asset}` with zero traversal or external origin escape.
 */
export function validateTrustedEsmEntryUrl(raw?: string | null): ParsedTrustedEsmUrl | null {
  if (typeof raw !== "string") return null;
  if (!raw || raw.trim() !== raw) return null;
  if (raw.includes("\\") || raw.includes("..") || raw.includes("?") || raw.includes("#")) {
    return null;
  }
  if (ENCODED_TRAVERSAL_RE.test(raw)) return null;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return null;
  }
  if (!raw.startsWith(TRUSTED_ESM_PREFIX)) return null;

  const rest = raw.slice(TRUSTED_ESM_PREFIX.length);
  const parts = rest.split("/");
  if (parts.length !== 3) return null;

  const [pluginId, sha256, asset] = parts;
  if (!pluginId || !sha256 || !asset) return null;
  if (pluginId.includes("--") || !PLUGIN_ID_RE.test(pluginId)) return null;
  if (!SHA256_RE.test(sha256)) return null;
  if (!ESM_ASSET_RE.test(asset)) return null;

  return Object.freeze({ path: raw, pluginId, sha256, asset });
}

const defaultModuleCache = new Map<string, TrustedEsmPluginModule>();

async function defaultDynamicImporter<TModule extends TrustedEsmPluginModule>(
  entryUrl: string,
): Promise<TModule> {
  return (await import(/* @vite-ignore */ entryUrl)) as TModule;
}

function hasValidPluginExport(mod: unknown): mod is TrustedEsmPluginModule {
  if (mod === null || typeof mod !== "object") return false;
  const record = mod as Record<string, unknown>;
  return (
    record.default !== undefined ||
    typeof record.activate === "function" ||
    typeof record.mount === "function"
  );
}

/**
 * Loads an official Ed25519-signed Tier 1.5 Trusted ESM bundle from same-origin
 * `/api/v1/ext/trusted-esm/...`. Any signature failure, invalid URL, host SDK mismatch,
 * or runtime load exception cleanly falls back to the built-in host view (never white-screens).
 */
export async function loadTrustedEsmPlugin<
  TModule extends TrustedEsmPluginModule = TrustedEsmPluginModule,
>(
  descriptor: TrustedEsmPluginDescriptor,
  options: TrustedEsmLoadOptions<TModule> = {},
): Promise<TrustedEsmLoadResult<TModule>> {
  const fallbackViewId = descriptor.fallbackViewId?.trim() || "builtin-tables-lite";

  if (descriptor.renderMode !== "trusted_esm") {
    return {
      status: "fallback",
      pluginId: descriptor.pluginId,
      fallbackViewId,
      reason: "unsupported_render_mode",
      detail: `renderMode ${descriptor.renderMode} is not handled by trusted ESM loader`,
    };
  }

  if (!descriptor.officialSigned && !descriptor.enterpriseSigned) {
    return {
      status: "fallback",
      pluginId: descriptor.pluginId,
      fallbackViewId,
      reason: "unsigned_or_third_party",
      detail: "trusted_esm is restricted to official or enterprise Ed25519-signed plugins",
    };
  }

  const parsed = validateTrustedEsmEntryUrl(descriptor.entryUrl);
  if (!parsed || parsed.pluginId !== descriptor.pluginId) {
    return {
      status: "fallback",
      pluginId: descriptor.pluginId,
      fallbackViewId,
      reason: "invalid_entry_url",
      detail: `entryUrl ${descriptor.entryUrl} failed same-origin trusted-esm validation`,
    };
  }

  const hostVersion = options.hostSdkVersion ?? HOST_SDK_VERSION;
  const compat = checkHostSdkCompatibility(hostVersion, descriptor.hostSdkRange);
  if (!compat.compatible) {
    return {
      status: "fallback",
      pluginId: descriptor.pluginId,
      fallbackViewId,
      reason: "incompatible_host_sdk",
      detail: `host SDK ${hostVersion} does not satisfy ${descriptor.hostSdkRange} (${compat.reason ?? "incompatible"})`,
    };
  }

  const cache = options.cache ?? (defaultModuleCache as Map<string, TModule>);
  const cacheKey = `${parsed.pluginId}@${parsed.sha256}:${parsed.asset}`;
  const cached = cache.get(cacheKey);
  if (cached) {
    return {
      status: "loaded",
      pluginId: parsed.pluginId,
      sha256: parsed.sha256,
      entryUrl: parsed.path,
      module: cached,
      fromCache: true,
    };
  }

  const importer = options.importer ?? defaultDynamicImporter<TModule>;
  const facade = options.hostFacade ?? getHostSDKFacade();

  try {
    const loaded = await importer(parsed.path);
    if (!hasValidPluginExport(loaded)) {
      return {
        status: "fallback",
        pluginId: descriptor.pluginId,
        fallbackViewId,
        reason: "invalid_module_exports",
        detail: "trusted ESM module must export default, activate(), or mount()",
      };
    }
    if (typeof loaded.activate === "function") {
      await Promise.resolve(loaded.activate(facade));
    }
    cache.set(cacheKey, loaded);
    return {
      status: "loaded",
      pluginId: parsed.pluginId,
      sha256: parsed.sha256,
      entryUrl: parsed.path,
      module: loaded,
      fromCache: false,
    };
  } catch (error) {
    const classified = classifyHumanError(error);
    return {
      status: "fallback",
      pluginId: descriptor.pluginId,
      fallbackViewId,
      reason: "load_error",
      detail: classified.technicalDetail ?? "failed to load trusted ESM bundle",
      error,
    };
  }
}

export function clearTrustedEsmModuleCache(): void {
  defaultModuleCache.clear();
}

/**
 * Evicts all cached ESM module instances belonging to `pluginId` (e.g. on plugin uninstall or upgrade).
 * Returns the number of evicted cache entries.
 */
export function evictTrustedEsmPlugin(
  pluginId: string,
  cache: Map<string, TrustedEsmPluginModule> = defaultModuleCache,
): number {
  const prefix = `${pluginId.trim()}@`;
  if (prefix === "@") return 0;
  let removed = 0;
  for (const key of Array.from(cache.keys())) {
    if (key.startsWith(prefix)) {
      cache.delete(key);
      removed += 1;
    }
  }
  return removed;
}

/**
 * Evicts any cached Trusted ESM module entries that are no longer active in the latest `ui-manifest`
 * (either because the plugin was uninstalled or upgraded to a new `<sha256>` digest).
 */
export function pruneTrustedEsmCacheForManifest<
  TModule extends TrustedEsmPluginModule = TrustedEsmPluginModule,
>(
  items: ReadonlyArray<UIManifestTrustedEsmDescriptor>,
  cache: Map<string, TModule> = defaultModuleCache as Map<string, TModule>,
): number {
  const activeCacheKeys = new Set<string>();
  for (const item of items) {
    const parsed = validateTrustedEsmEntryUrl((item.entry_url ?? "").trim());
    if (parsed) {
      activeCacheKeys.add(`${parsed.pluginId}@${parsed.sha256}:${parsed.asset}`);
    }
  }
  let removed = 0;
  for (const key of Array.from(cache.keys())) {
    if (!activeCacheKeys.has(key)) {
      cache.delete(key);
      removed += 1;
    }
  }
  return removed;
}

/**
 * Normalizes a server `/api/v1/extensions/ui-manifest` `trusted_esm` item into a strict
 * `TrustedEsmPluginDescriptor` validated by `loadTrustedEsmPlugin`.
 */
export function toTrustedEsmPluginDescriptor(
  item: UIManifestTrustedEsmDescriptor,
): TrustedEsmPluginDescriptor {
  const renderModeRaw = (item.render_mode ?? "trusted_esm").trim();
  const renderMode: PluginRenderMode =
    renderModeRaw === "trusted_esm" ||
    renderModeRaw === "tone_ir" ||
    renderModeRaw === "sandboxed_iframe" ||
    renderModeRaw === "builtin"
      ? renderModeRaw
      : "trusted_esm";

  return {
    pluginId: (item.plugin_id ?? "").trim(),
    version: (item.version ?? "").trim(),
    renderMode,
    entryUrl: (item.entry_url ?? "").trim(),
    hostSdkRange: (item.host_sdk_range ?? item.sdk_version ?? "").trim(),
    officialSigned: item.official_signed === true,
    enterpriseSigned: item.enterprise_signed === true,
    fallbackViewId: item.fallback_view_id?.trim() || item.mobile_fallback?.trim() || undefined,
  };
}

/**
 * Loads all official Ed25519-signed Tier 1.5 Trusted ESM descriptors declared in `ui-manifest`,
 * evicting any previously cached modules that were uninstalled or superseded by a newer `<sha256>`.
 * Never throws; every invalid, unsigned, incompatible, or failing bundle cleanly resolves
 * to a `{ status: "fallback" }` entry.
 */
export async function hydrateTrustedEsmPluginsFromManifest<
  TModule extends TrustedEsmPluginModule = TrustedEsmPluginModule,
>(
  items: ReadonlyArray<UIManifestTrustedEsmDescriptor>,
  options: TrustedEsmLoadOptions<TModule> = {},
): Promise<ReadonlyArray<TrustedEsmLoadResult<TModule>>> {
  const cache = options.cache ?? (defaultModuleCache as Map<string, TModule>);
  const safeItems = Array.isArray(items) ? items : [];
  pruneTrustedEsmCacheForManifest(safeItems, cache);
  if (safeItems.length === 0) {
    return Object.freeze([]);
  }
  const results = await Promise.all(
    safeItems.map((item) =>
      loadTrustedEsmPlugin<TModule>(toTrustedEsmPluginDescriptor(item), options),
    ),
  );
  return Object.freeze(results);
}
