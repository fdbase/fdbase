import { validateIframeEntryUrl } from "../../shell/iframe-security.ts";
import { HOST_SDK_VERSION } from "../../shell/plugin-host-facade.ts";
import {
  type PluginRenderMode,
  checkHostSdkCompatibility,
  validateTrustedEsmEntryUrl,
} from "../../shell/trusted-esm-loader.ts";
import type {
  TableField,
  TableFieldType,
  TableRecord,
  TableSummary,
  TableViewKind,
} from "../../types/tables.ts";

/**
 * The 4 canonical in-table plugin extension slots defined by the FDBase 100x Bitable spec:
 *  - `table.fieldRenderer`: custom cell display / inline editor for a TableFieldType
 *  - `table.view`: custom table view renderer alongside Grid/Kanban/Calendar/Gallery/Gantt/Form/Dashboard
 *  - `table.recordSidebar`: contextual panel inside the record detail drawer
 *  - `table.dataSource`: external projection & controlled writeback connector binding
 */
export const TABLE_PLUGIN_SLOT_KINDS = Object.freeze([
  "table.fieldRenderer",
  "table.view",
  "table.recordSidebar",
  "table.dataSource",
] as const);

export type TablePluginSlotKind = (typeof TABLE_PLUGIN_SLOT_KINDS)[number];

export interface TableSlotBaseContribution {
  readonly id: string;
  readonly pluginId: string;
  readonly slot: TablePluginSlotKind;
  readonly label: string;
  readonly renderMode: PluginRenderMode;
  readonly order?: number;
  /** True only when the host control plane verified an official Ed25519 root signature. */
  readonly officialSigned?: boolean;
  /** Required for `trusted_esm` (same-origin `/api/v1/ext/trusted-esm/...`) and `sandboxed_iframe`. */
  readonly entryUrl?: string;
  /** Required for `trusted_esm`, checked against HOST_SDK_VERSION. */
  readonly hostSdkRange?: string;
  /** Declarative Tone Blocks IR descriptor kind for Tier 1 `tone_ir` slots. */
  readonly toneIrKind?: string;
  /** Allowed external iframe origins (empty by default, same-origin only). */
  readonly allowedIframeOrigins?: ReadonlyArray<string>;
  /** Optional mobile fallback mode identifier for `<768px` viewports (e.g. `tone_ir_compact`). */
  readonly mobileFallback?: string;
}

export interface TableFieldRendererContribution extends TableSlotBaseContribution {
  readonly slot: "table.fieldRenderer";
  readonly fieldTypes: ReadonlyArray<TableFieldType>;
  readonly supportsEditor?: boolean;
  readonly renderCell?: (ctx: {
    field: TableField;
    record: TableRecord;
    value: unknown;
  }) => unknown;
}

export interface TableViewSlotContribution extends TableSlotBaseContribution {
  readonly slot: "table.view";
  readonly viewKind: TableViewKind | string;
  readonly icon?: string;
  readonly supportsGroupBy?: boolean;
  readonly renderView?: (ctx: {
    tableId: string;
    spaceSlug: string;
    tableDetail: TableSummary | null;
    fields: TableField[];
    records: TableRecord[];
    onOpenRecordDetail?: (record: TableRecord) => void;
  }) => unknown;
}

export interface TableRecordSidebarContribution extends TableSlotBaseContribution {
  readonly slot: "table.recordSidebar";
  readonly title: string;
  readonly position?: "right" | "bottom";
  readonly requiresCellSources?: boolean;
  readonly renderSidebar?: (ctx: {
    tableId: string;
    spaceSlug: string;
    record: TableRecord;
    fields: TableField[];
  }) => unknown;
}

export interface TableDataSourceContribution extends TableSlotBaseContribution {
  readonly slot: "table.dataSource";
  readonly provider: string;
  readonly supportsDiscoverSchema?: boolean;
  readonly supportsWriteback?: boolean;
  readonly backingMode?: "external_projection" | "native_table";
  readonly renderDataSource?: (ctx: {
    tableId: string;
    spaceSlug: string;
    tableDetail: TableSummary | null;
    onRefreshTable?: () => void;
    onOpenTakeover?: () => void;
  }) => unknown;
}

export type TablePluginSlotContribution =
  | TableFieldRendererContribution
  | TableViewSlotContribution
  | TableRecordSidebarContribution
  | TableDataSourceContribution;

export interface TablePluginSlotQuery {
  readonly fieldType?: TableFieldType;
  readonly viewKind?: string;
  readonly provider?: string;
  readonly renderMode?: PluginRenderMode;
}

export interface TablePluginSlotSnapshot {
  readonly version: number;
  readonly count: number;
  readonly entries: ReadonlyArray<TablePluginSlotContribution>;
}

export class TablePluginSlotError extends Error {
  readonly code:
    | "INVALID_SLOT"
    | "TRUSTED_ESM_REQUIRES_OFFICIAL_SIGNATURE"
    | "INVALID_TRUSTED_ESM_ENTRY"
    | "INCOMPATIBLE_HOST_SDK"
    | "INVALID_IFRAME_ENTRY"
    | "MISSING_TONE_IR_KIND"
    | "DUPLICATE_SLOT_ID";

  constructor(code: TablePluginSlotError["code"], message: string) {
    super(message);
    this.name = "TablePluginSlotError";
    this.code = code;
  }
}

function isTablePluginSlotKind(slot: string): slot is TablePluginSlotKind {
  return (TABLE_PLUGIN_SLOT_KINDS as ReadonlyArray<string>).includes(slot);
}

/**
 * Validates security & contract invariants for an in-table plugin slot contribution.
 * Enforces the Tier 1.5 security boundary: third-party/unsigned plugins may only use
 * Tier 1 (`tone_ir`) or Tier 2 (`sandboxed_iframe`) and can never claim `trusted_esm`.
 */
export function validateTablePluginSlotContribution(
  contribution: TablePluginSlotContribution,
  hostSdkVersion: string = HOST_SDK_VERSION,
): void {
  if (!contribution.id?.trim()) {
    throw new TablePluginSlotError("INVALID_SLOT", "table plugin slot id is required");
  }
  if (!contribution.pluginId?.trim()) {
    throw new TablePluginSlotError("INVALID_SLOT", "table plugin slot pluginId is required");
  }
  if (!isTablePluginSlotKind(contribution.slot)) {
    throw new TablePluginSlotError(
      "INVALID_SLOT",
      `unsupported table plugin slot ${String(contribution.slot)}`,
    );
  }

  switch (contribution.renderMode) {
    case "trusted_esm": {
      if (!contribution.officialSigned) {
        throw new TablePluginSlotError(
          "TRUSTED_ESM_REQUIRES_OFFICIAL_SIGNATURE",
          `slot ${contribution.id} declares trusted_esm without an official Ed25519 signature`,
        );
      }
      const parsed = validateTrustedEsmEntryUrl(contribution.entryUrl);
      if (!parsed || parsed.pluginId !== contribution.pluginId) {
        throw new TablePluginSlotError(
          "INVALID_TRUSTED_ESM_ENTRY",
          `slot ${contribution.id} entryUrl must target same-origin /api/v1/ext/trusted-esm/${contribution.pluginId}/<sha256>/<asset>`,
        );
      }
      const compat = checkHostSdkCompatibility(hostSdkVersion, contribution.hostSdkRange ?? "");
      if (!compat.compatible) {
        throw new TablePluginSlotError(
          "INCOMPATIBLE_HOST_SDK",
          `slot ${contribution.id} hostSdkRange ${contribution.hostSdkRange ?? "<empty>"} incompatible with host ${hostSdkVersion}`,
        );
      }
      break;
    }
    case "sandboxed_iframe": {
      const safeUrl = validateIframeEntryUrl(
        contribution.entryUrl,
        contribution.allowedIframeOrigins ?? [],
      );
      if (!safeUrl) {
        throw new TablePluginSlotError(
          "INVALID_IFRAME_ENTRY",
          `slot ${contribution.id} sandboxed_iframe entryUrl is invalid or disallowed`,
        );
      }
      break;
    }
    case "tone_ir": {
      if (!contribution.toneIrKind?.trim()) {
        throw new TablePluginSlotError(
          "MISSING_TONE_IR_KIND",
          `slot ${contribution.id} with renderMode tone_ir must declare toneIrKind`,
        );
      }
      break;
    }
    case "builtin":
      break;
    default:
      throw new TablePluginSlotError(
        "INVALID_SLOT",
        `unsupported renderMode ${String(contribution.renderMode)}`,
      );
  }

  if (contribution.slot === "table.fieldRenderer" && contribution.fieldTypes.length === 0) {
    throw new TablePluginSlotError(
      "INVALID_SLOT",
      `table.fieldRenderer slot ${contribution.id} requires at least one fieldType`,
    );
  }
  if (contribution.slot === "table.view" && !contribution.viewKind?.trim()) {
    throw new TablePluginSlotError(
      "INVALID_SLOT",
      `table.view slot ${contribution.id} requires viewKind`,
    );
  }
  if (contribution.slot === "table.recordSidebar" && !contribution.title?.trim()) {
    throw new TablePluginSlotError(
      "INVALID_SLOT",
      `table.recordSidebar slot ${contribution.id} requires title`,
    );
  }
  if (contribution.slot === "table.dataSource" && !contribution.provider?.trim()) {
    throw new TablePluginSlotError(
      "INVALID_SLOT",
      `table.dataSource slot ${contribution.id} requires provider`,
    );
  }
}

export class TablePluginSlotRegistry {
  private readonly entries = new Map<string, TablePluginSlotContribution>();
  private readonly listeners = new Set<() => void>();
  private version = 0;
  private snapshot: TablePluginSlotSnapshot = Object.freeze({
    version: 0,
    count: 0,
    entries: Object.freeze([]),
  });
  private readonly hostSdkVersion: string;

  constructor(hostSdkVersion: string = HOST_SDK_VERSION) {
    this.hostSdkVersion = hostSdkVersion;
  }

  register(contribution: TablePluginSlotContribution): () => void {
    validateTablePluginSlotContribution(contribution, this.hostSdkVersion);
    if (this.entries.has(contribution.id)) {
      throw new TablePluginSlotError(
        "DUPLICATE_SLOT_ID",
        `table plugin slot ${contribution.id} is already registered`,
      );
    }
    this.entries.set(contribution.id, Object.freeze({ ...contribution }));
    this.bump();

    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      this.unregister(contribution.id);
    };
  }

  unregister(id: string): boolean {
    if (!this.entries.delete(id)) {
      return false;
    }
    this.bump();
    return true;
  }

  unregisterPlugin(pluginId: string): number {
    let removed = 0;
    for (const [id, entry] of this.entries) {
      if (entry.pluginId === pluginId) {
        this.entries.delete(id);
        removed++;
      }
    }
    if (removed > 0) {
      this.bump();
    }
    return removed;
  }

  getBySlot<K extends TablePluginSlotKind>(
    slot: K,
    query?: TablePluginSlotQuery,
  ): ReadonlyArray<Extract<TablePluginSlotContribution, { slot: K }>> {
    const matched: Array<Extract<TablePluginSlotContribution, { slot: K }>> = [];
    for (const entry of this.entries.values()) {
      if (entry.slot !== slot) continue;
      if (query?.renderMode && entry.renderMode !== query.renderMode) continue;
      if (query?.fieldType && entry.slot === "table.fieldRenderer") {
        if (!entry.fieldTypes.includes(query.fieldType)) continue;
      }
      if (query?.viewKind && entry.slot === "table.view") {
        if (entry.viewKind !== query.viewKind) continue;
      }
      if (query?.provider && entry.slot === "table.dataSource") {
        if (entry.provider !== query.provider) continue;
      }
      matched.push(entry as Extract<TablePluginSlotContribution, { slot: K }>);
    }
    matched.sort((a, b) => {
      const orderDiff = (a.order ?? 100) - (b.order ?? 100);
      return orderDiff !== 0 ? orderDiff : a.id.localeCompare(b.id);
    });
    return matched;
  }

  getSnapshot(): TablePluginSlotSnapshot {
    return this.snapshot;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  clear(): void {
    if (this.entries.size === 0) return;
    this.entries.clear();
    this.bump();
  }

  private bump(): void {
    this.version++;
    const sorted = Array.from(this.entries.values()).sort((a, b) => {
      const orderDiff = (a.order ?? 100) - (b.order ?? 100);
      return orderDiff !== 0 ? orderDiff : a.id.localeCompare(b.id);
    });
    this.snapshot = Object.freeze({
      version: this.version,
      count: sorted.length,
      entries: Object.freeze(sorted),
    });
    for (const listener of this.listeners) {
      listener();
    }
  }
}

export const tablePluginSlotRegistry = new TablePluginSlotRegistry();

export const HOST_TABLE_SLOTS_GLOBAL_KEY = "__FDBASE_TABLE_SLOTS__" as const;

/**
 * Exposes `tablePluginSlotRegistry` on a target global object as a non-writable property
 * so Tier 1.5 Trusted ESM plugins loaded via `@fdbase/shell-sdk` can register into the
 * 4 canonical in-table slots (`table.fieldRenderer`, `table.view`, `table.recordSidebar`,
 * `table.dataSource`) without circular imports.
 */
export function installTablePluginSlotsGlobal(
  target: Record<string, unknown> = globalThis,
): TablePluginSlotRegistry {
  if (!(HOST_TABLE_SLOTS_GLOBAL_KEY in target)) {
    Object.defineProperty(target, HOST_TABLE_SLOTS_GLOBAL_KEY, {
      value: tablePluginSlotRegistry,
      writable: false,
      enumerable: false,
      configurable: false,
    });
  }
  return tablePluginSlotRegistry;
}
