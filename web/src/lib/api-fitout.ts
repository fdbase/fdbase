import { type ApiRequestOptions, requestJSON, unwrapItems } from "./http.ts";

// ============================================================================
// Layer 4 & Layer 5 Fit-Out Domain Types (mirroring Go ext/overlay & ext/fitout)
// ============================================================================

export interface FitoutLocalizedText {
  en?: string;
  "zh-CN"?: string;
}

export interface FitoutAssets {
  spaces?: string[];
  tables?: string[];
  workflows?: string[];
  skills?: string[];
  tone_blocks?: string[];
  brand?: Record<string, unknown>;
}

export interface FitoutAssetsSummary {
  spaces: string[];
  tables: string[];
  workflows: string[];
  skills: string[];
  tone_blocks: string[];
  has_brand: boolean;
  total_assets: number;
}

export interface FitoutSpec {
  schema_version: string;
  slug: string;
  version: string;
  name: FitoutLocalizedText;
  description?: FitoutLocalizedText;
  requires_core_version?: string;
  required_capabilities?: string[];
  storage_isolation?: "none" | "app_schema" | string;
  schema_name?: string;
  defaults_file?: string;
  defaults?: Record<string, unknown>;
  assets?: FitoutAssets;
}

export interface FitoutBundle {
  slug: string;
  version: string;
  display_name: string;
  base_defaults: Record<string, unknown>;
  bundle_config: Record<string, unknown>;
  schema_name?: string;
  installed_at: string;
  updated_at: string;
}

export interface FitoutTenantOverlay {
  id: string;
  org_id: string;
  space_id?: string;
  fitout_slug: string;
  patch: Record<string, unknown>;
  updated_by?: string;
  created_at: string;
  updated_at: string;
}

export interface FitoutEffectiveConfig {
  slug: string;
  version: string;
  display_name?: string;
  org_id: string;
  space_id?: string;
  schema_name?: string;
  effective: Record<string, unknown>;
  overlay_active: boolean;
  overridden_keys: string[];
  bundle_updated_at: string;
  overlay_updated_at?: string | null;
}

export interface FitoutUpsertOverlayResponse {
  overlay: FitoutTenantOverlay;
  effective: FitoutEffectiveConfig;
}

export interface FitoutResetOverlayResponse {
  reset: boolean;
  effective: FitoutEffectiveConfig;
}

export type FitoutTransitionAction =
  | "install"
  | "upgrade"
  | "downgrade"
  | "reinstall"
  | "rollback"
  | "uninstall"
  | "noop"
  | string;

export interface FitoutTransitionPlan {
  slug: string;
  action: FitoutTransitionAction;
  from_version?: string;
  to_version: string;
  added_keys: string[];
  updated_keys: string[];
  removed_keys: string[];
  preserved_tenant_overrides: string[];
  conflicting_tenant_overrides: string[];
  assets_summary: FitoutAssetsSummary;
}

export interface FitoutRelease {
  id: string;
  fitout_slug: string;
  revision: number;
  version: string;
  action: FitoutTransitionAction;
  bundle_sha256?: string;
  defaults: Record<string, unknown>;
  assets: Record<string, unknown>;
  manifest: Record<string, unknown>;
  signature_verified: boolean;
  signature_key_id?: string;
  schema_name?: string;
  actor?: string;
  created_at: string;
}

export interface ImportFitoutArchiveRequest {
  archive_b64: string;
  pubkey_b64?: string;
  require_signature?: boolean;
  dry_run?: boolean;
  provision_schema?: boolean;
  space_id?: string;
}

export interface ImportFitoutArchiveResponse {
  dry_run: boolean;
  sha256: string;
  signature_verified: boolean;
  signature_key_id?: string;
  spec: FitoutSpec;
  plan: FitoutTransitionPlan;
  bundle?: FitoutBundle;
  release?: FitoutRelease;
}

export interface PlanFitoutTransitionRequest {
  version: string;
  defaults?: Record<string, unknown>;
  assets?: FitoutAssets;
}

export interface FitoutRollbackResult {
  target_revision: number;
  bundle: FitoutBundle;
  release: FitoutRelease;
  plan: FitoutTransitionPlan;
}

export interface FitoutUninstallResult {
  slug: string;
  removed: boolean;
  overlays_purged: number;
  release?: FitoutRelease;
}

// ============================================================================
// Pure Client-Side Helpers (100% unit-testable under node --test)
// ============================================================================

/**
 * Encodes a Uint8Array (or ArrayBuffer) into standard Base64 without blowing the JS call stack
 * on multi-megabyte `.fdbpkg` archives.
 */
export function arrayBufferToBase64(input: Uint8Array | ArrayBuffer): string {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength === 0) return "";
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.byteLength));
    let chunk = "";
    for (let j = 0; j < slice.length; j += 1) {
      chunk += String.fromCharCode(slice[j]!);
    }
    parts.push(chunk);
  }
  const binary = parts.join("");
  if (typeof globalThis.btoa === "function") {
    return globalThis.btoa(binary);
  }
  // Fallback for non-browser runtimes lacking global btoa
  const bufCtor = (
    globalThis as { Buffer?: { from(b: Uint8Array): { toString(enc: string): string } } }
  ).Buffer;
  if (bufCtor) {
    return bufCtor.from(bytes).toString("base64");
  }
  throw new Error("Base64 encoding is unavailable in this runtime");
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

export function normalizeAssetsSummary(
  raw?: Partial<FitoutAssetsSummary> | null,
): FitoutAssetsSummary {
  const spaces = asStringArray(raw?.spaces);
  const tables = asStringArray(raw?.tables);
  const workflows = asStringArray(raw?.workflows);
  const skills = asStringArray(raw?.skills);
  const toneBlocks = asStringArray(raw?.tone_blocks);
  const hasBrand = Boolean(raw?.has_brand);
  const computedTotal =
    spaces.length +
    tables.length +
    workflows.length +
    skills.length +
    toneBlocks.length +
    (hasBrand ? 1 : 0);
  const totalAssets =
    typeof raw?.total_assets === "number" && Number.isFinite(raw.total_assets)
      ? raw.total_assets
      : computedTotal;
  return {
    spaces,
    tables,
    workflows,
    skills,
    tone_blocks: toneBlocks,
    has_brand: hasBrand,
    total_assets: totalAssets,
  };
}

export function normalizeTransitionPlan(
  raw: Partial<FitoutTransitionPlan> | null | undefined,
): FitoutTransitionPlan {
  return {
    slug: typeof raw?.slug === "string" ? raw.slug : "",
    action: typeof raw?.action === "string" ? raw.action : "noop",
    ...(typeof raw?.from_version === "string" && raw.from_version
      ? { from_version: raw.from_version }
      : {}),
    to_version: typeof raw?.to_version === "string" ? raw.to_version : "",
    added_keys: asStringArray(raw?.added_keys),
    updated_keys: asStringArray(raw?.updated_keys),
    removed_keys: asStringArray(raw?.removed_keys),
    preserved_tenant_overrides: asStringArray(raw?.preserved_tenant_overrides),
    conflicting_tenant_overrides: asStringArray(raw?.conflicting_tenant_overrides),
    assets_summary: normalizeAssetsSummary(raw?.assets_summary),
  };
}

export function normalizeEffectiveConfig(raw: FitoutEffectiveConfig): FitoutEffectiveConfig {
  return {
    ...raw,
    effective: asRecord(raw.effective),
    overlay_active: Boolean(raw.overlay_active),
    overridden_keys: asStringArray(raw.overridden_keys),
  };
}

export function normalizeFitoutBundle(raw: FitoutBundle): FitoutBundle {
  return {
    ...raw,
    base_defaults: asRecord(raw.base_defaults),
    bundle_config: asRecord(raw.bundle_config),
  };
}

export function normalizeFitoutRelease(raw: FitoutRelease): FitoutRelease {
  return {
    ...raw,
    defaults: asRecord(raw.defaults),
    assets: asRecord(raw.assets),
    manifest: asRecord(raw.manifest),
    signature_verified: Boolean(raw.signature_verified),
  };
}

export type CanonicalPlanAction =
  | "install"
  | "upgrade"
  | "downgrade"
  | "reinstall"
  | "rollback"
  | "uninstall"
  | "noop";

export function classifyPlanAction(
  action: string | undefined,
  changeCount?: number,
): CanonicalPlanAction {
  const norm = (action ?? "").trim().toLowerCase();
  if (norm === "install") return "install";
  if (norm === "upgrade") return "upgrade";
  if (norm === "downgrade") return "downgrade";
  if (norm === "rollback") return "rollback";
  if (norm === "uninstall") return "uninstall";
  if (norm === "reinstall") {
    return changeCount === 0 ? "noop" : "reinstall";
  }
  return "noop";
}

export interface TransitionPlanSummary {
  action: CanonicalPlanAction;
  addedCount: number;
  updatedCount: number;
  removedCount: number;
  totalDefaultChanges: number;
  preservedCount: number;
  conflictCount: number;
  hasChanges: boolean;
  hasConflicts: boolean;
  hasTenantOverrides: boolean;
  totalAssets: number;
  assetCounts: {
    spaces: number;
    tables: number;
    workflows: number;
    skills: number;
    toneBlocks: number;
    hasBrand: boolean;
  };
  riskLevel: "none" | "low" | "caution";
}

export function summarizeTransitionPlan(plan: FitoutTransitionPlan): TransitionPlanSummary {
  const norm = normalizeTransitionPlan(plan);
  const addedCount = norm.added_keys.length;
  const updatedCount = norm.updated_keys.length;
  const removedCount = norm.removed_keys.length;
  const totalDefaultChanges = addedCount + updatedCount + removedCount;
  const preservedCount = norm.preserved_tenant_overrides.length;
  const conflictCount = norm.conflicting_tenant_overrides.length;
  const action = classifyPlanAction(norm.action, totalDefaultChanges);
  const hasChanges = totalDefaultChanges > 0 || action === "install" || action === "upgrade";
  const hasConflicts = conflictCount > 0;
  const hasTenantOverrides = preservedCount > 0;
  const riskLevel: TransitionPlanSummary["riskLevel"] =
    hasConflicts || removedCount > 0 || action === "downgrade"
      ? "caution"
      : totalDefaultChanges > 0 || action === "install"
        ? "low"
        : "none";

  return {
    action,
    addedCount,
    updatedCount,
    removedCount,
    totalDefaultChanges,
    preservedCount,
    conflictCount,
    hasChanges,
    hasConflicts,
    hasTenantOverrides,
    totalAssets: norm.assets_summary.total_assets,
    assetCounts: {
      spaces: norm.assets_summary.spaces.length,
      tables: norm.assets_summary.tables.length,
      workflows: norm.assets_summary.workflows.length,
      skills: norm.assets_summary.skills.length,
      toneBlocks: norm.assets_summary.tone_blocks.length,
      hasBrand: norm.assets_summary.has_brand,
    },
    riskLevel,
  };
}

export function getLocalizedFitoutText(
  text: FitoutLocalizedText | undefined,
  isZh: boolean,
  fallback: string,
): string {
  if (!text) return fallback;
  const primary = isZh ? text["zh-CN"] : text.en;
  const secondary = isZh ? text.en : text["zh-CN"];
  if (primary && primary.trim()) return primary.trim();
  if (secondary && secondary.trim()) return secondary.trim();
  return fallback;
}

export function resolveStorageIsolation(
  schemaName?: string,
  storageIsolation?: string,
): { isolated: boolean; mode: "app_schema" | "shared_rls"; schemaName?: string } {
  const trimmed = (schemaName ?? "").trim();
  if (trimmed || storageIsolation === "app_schema") {
    return {
      isolated: true,
      mode: "app_schema",
      ...(trimmed ? { schemaName: trimmed } : {}),
    };
  }
  return {
    isolated: false,
    mode: "shared_rls",
  };
}

// ============================================================================
// URL Builders & Typed API Client
// ============================================================================

function withSpaceQuery(path: string, spaceId?: string): string {
  const trimmed = spaceId?.trim();
  if (!trimmed) return path;
  const qs = new URLSearchParams({ space_id: trimmed });
  return `${path}?${qs.toString()}`;
}

export async function listFitouts(options?: ApiRequestOptions): Promise<FitoutBundle[]> {
  const res = await requestJSON<{ items?: FitoutBundle[] }>(
    "/api/v1/extensions/fitouts",
    undefined,
    options,
  );
  return unwrapItems(res).map(normalizeFitoutBundle);
}

export async function getFitoutEffective(
  slug: string,
  spaceId?: string,
  options?: ApiRequestOptions,
): Promise<FitoutEffectiveConfig> {
  const url = withSpaceQuery(
    `/api/v1/extensions/fitouts/${encodeURIComponent(slug)}/effective`,
    spaceId,
  );
  const res = await requestJSON<FitoutEffectiveConfig>(url, undefined, options);
  return normalizeEffectiveConfig(res);
}

export async function putFitoutOverlay(
  slug: string,
  patch: Record<string, unknown>,
  spaceId?: string,
  options?: ApiRequestOptions,
): Promise<FitoutUpsertOverlayResponse> {
  const url = withSpaceQuery(
    `/api/v1/extensions/fitouts/${encodeURIComponent(slug)}/overlay`,
    spaceId,
  );
  const res = await requestJSON<FitoutUpsertOverlayResponse>(
    url,
    {
      method: "PUT",
      body: JSON.stringify({ patch }),
    },
    options,
  );
  return {
    overlay: res.overlay,
    effective: normalizeEffectiveConfig(res.effective),
  };
}

export async function patchFitoutOverlay(
  slug: string,
  patch: Record<string, unknown>,
  spaceId?: string,
  options?: ApiRequestOptions,
): Promise<FitoutUpsertOverlayResponse> {
  const url = withSpaceQuery(
    `/api/v1/extensions/fitouts/${encodeURIComponent(slug)}/overlay`,
    spaceId,
  );
  const res = await requestJSON<FitoutUpsertOverlayResponse>(
    url,
    {
      method: "PATCH",
      body: JSON.stringify({ patch }),
    },
    options,
  );
  return {
    overlay: res.overlay,
    effective: normalizeEffectiveConfig(res.effective),
  };
}

export async function resetFitoutOverlay(
  slug: string,
  spaceId?: string,
  options?: ApiRequestOptions,
): Promise<FitoutResetOverlayResponse> {
  const url = withSpaceQuery(
    `/api/v1/extensions/fitouts/${encodeURIComponent(slug)}/overlay`,
    spaceId,
  );
  const res = await requestJSON<FitoutResetOverlayResponse>(url, { method: "DELETE" }, options);
  return {
    reset: Boolean(res.reset),
    effective: normalizeEffectiveConfig(res.effective),
  };
}

export async function importFitoutArchive(
  req: ImportFitoutArchiveRequest,
  options?: ApiRequestOptions,
): Promise<ImportFitoutArchiveResponse> {
  const payload: Record<string, unknown> = {
    archive_b64: req.archive_b64,
  };
  if (req.pubkey_b64?.trim()) payload.pubkey_b64 = req.pubkey_b64.trim();
  if (typeof req.require_signature === "boolean") {
    payload.require_signature = req.require_signature;
  }
  if (typeof req.dry_run === "boolean") payload.dry_run = req.dry_run;
  if (typeof req.provision_schema === "boolean") {
    payload.provision_schema = req.provision_schema;
  }
  if (req.space_id?.trim()) payload.space_id = req.space_id.trim();

  const res = await requestJSON<ImportFitoutArchiveResponse>(
    "/api/v1/extensions/fitouts/import",
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
    options,
  );
  return {
    ...res,
    dry_run: Boolean(res.dry_run),
    signature_verified: Boolean(res.signature_verified),
    plan: normalizeTransitionPlan(res.plan),
    ...(res.bundle ? { bundle: normalizeFitoutBundle(res.bundle) } : {}),
    ...(res.release ? { release: normalizeFitoutRelease(res.release) } : {}),
  };
}

export async function planFitoutTransition(
  slug: string,
  body: PlanFitoutTransitionRequest,
  spaceId?: string,
  options?: ApiRequestOptions,
): Promise<FitoutTransitionPlan> {
  const url = withSpaceQuery(
    `/api/v1/extensions/fitouts/${encodeURIComponent(slug)}/plan`,
    spaceId,
  );
  const res = await requestJSON<FitoutTransitionPlan>(
    url,
    {
      method: "POST",
      body: JSON.stringify(body),
    },
    options,
  );
  return normalizeTransitionPlan(res);
}

export async function listFitoutReleases(
  slug: string,
  options?: ApiRequestOptions,
): Promise<FitoutRelease[]> {
  const res = await requestJSON<{ items?: FitoutRelease[] }>(
    `/api/v1/extensions/fitouts/${encodeURIComponent(slug)}/releases`,
    undefined,
    options,
  );
  return unwrapItems(res).map(normalizeFitoutRelease);
}

export async function rollbackFitoutRelease(
  slug: string,
  targetRevision?: number,
  spaceId?: string,
  options?: ApiRequestOptions,
): Promise<FitoutRollbackResult> {
  const url = withSpaceQuery(
    `/api/v1/extensions/fitouts/${encodeURIComponent(slug)}/rollback`,
    spaceId,
  );
  const payload =
    typeof targetRevision === "number" && targetRevision > 0
      ? { target_revision: targetRevision }
      : {};
  const res = await requestJSON<FitoutRollbackResult>(
    url,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
    options,
  );
  return {
    target_revision: res.target_revision,
    bundle: normalizeFitoutBundle(res.bundle),
    release: normalizeFitoutRelease(res.release),
    plan: normalizeTransitionPlan(res.plan),
  };
}

export async function uninstallFitoutBundle(
  slug: string,
  purgeOverlays = false,
  options?: ApiRequestOptions,
): Promise<FitoutUninstallResult> {
  const qs = new URLSearchParams({ purge_overlays: purgeOverlays ? "true" : "false" });
  const res = await requestJSON<FitoutUninstallResult>(
    `/api/v1/extensions/fitouts/${encodeURIComponent(slug)}?${qs.toString()}`,
    { method: "DELETE" },
    options,
  );
  return {
    slug: res.slug,
    removed: Boolean(res.removed),
    overlays_purged: typeof res.overlays_purged === "number" ? res.overlays_purged : 0,
    ...(res.release ? { release: normalizeFitoutRelease(res.release) } : {}),
  };
}

export function formatFitoutTimestamp(iso: string | null | undefined, isZh: boolean): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat(isZh ? "zh-CN" : "en-US", {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(d);
  } catch {
    return iso.slice(0, 16).replace("T", " ");
  }
}

export const apiFitout = {
  listFitouts,
  getFitoutEffective,
  putFitoutOverlay,
  patchFitoutOverlay,
  resetFitoutOverlay,
  importFitoutArchive,
  planFitoutTransition,
  listFitoutReleases,
  rollbackFitoutRelease,
  uninstallFitoutBundle,
};
