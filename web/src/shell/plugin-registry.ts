import { useSyncExternalStore } from "react";
import type { ReactNode } from "react";

import type { UIManifestResponse, UIManifestSlotContribution } from "../api/shell.ts";
import type { FdbNavigateHandler } from "../lib/navigation.ts";

export type ShellSlotKind =
  | "nav.workspace"
  | "nav.operations"
  | "space.rightPanel"
  | "space.previewTab"
  | "space.fileBadge"
  | "space.fileAction"
  | "resource.drawer"
  | "hub.toolRenderer"
  | "settings.opsSection";

export interface ShellSlotEntry<TPayload = unknown> {
  id: string;
  slot: ShellSlotKind;
  pluginId: string;
  order: number;
  title?: string;
  titleZh?: string;
  icon?: string;
  navKey?: string;
  capability?: string;
  renderTier?: "builtin" | "l1_block" | "l2_iframe" | "l3_iframe" | string;
  entryUrl?: string;
  meta?: Record<string, unknown>;
  render?: (payload: TPayload) => ReactNode;
}

export interface ShellPluginContext {
  readonly pluginId: string;
  registerSlot<TPayload = unknown>(
    entry: Omit<ShellSlotEntry<TPayload>, "pluginId" | "order"> & { order?: number },
  ): () => void;
  onDispose(fn: () => void): void;
  dispose(): void;
}

export interface ResourceDrawerTarget {
  uri: string;
  title?: string;
  spaceSlug: string;
  currentUserId?: string;
  onOpenUri?: (uri: string) => void;
  onNavigateUri?: FdbNavigateHandler;
}

export interface ShellCapabilitiesSnapshot {
  /** True when `/api/v1/extensions/ui-manifest` succeeded and drives slot visibility. */
  manifestLoaded: boolean;
  /** Profile reported by backend (e.g. `minimal`, `workspace`, `enterprise`). */
  profile: string;
  /** Explicit capability booleans from ui-manifest / bootstrap / capabilities endpoint. */
  capabilities: Readonly<Record<string, boolean>>;
  /** Enabled extension slugs reported by ui-manifest. */
  enabledExtensions: ReadonlySet<string>;
  /** Whether document refinery (parsed markdown / reindex / Kreuzberg ops card) is active. */
  refineryEnabled: boolean;
  /** Whether vector chunks RAG (chunks preview tab / semantic chunks) is active. */
  ragChunksEnabled: boolean;
  /** Whether a given nav key is enabled (all built-ins enabled unless manifest explicitly narrows). */
  isNavEnabled: (navKey: string) => boolean;
}

const KNOWN_SLOT_KINDS = new Set<ShellSlotKind>([
  "nav.workspace",
  "nav.operations",
  "space.rightPanel",
  "space.previewTab",
  "space.fileBadge",
  "space.fileAction",
  "resource.drawer",
  "hub.toolRenderer",
  "settings.opsSection",
]);

function isShellSlotKind(value: string): value is ShellSlotKind {
  return KNOWN_SLOT_KINDS.has(value as ShellSlotKind);
}

function normalizeCapabilities(
  raw?: Record<string, boolean> | string[] | null,
): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (!raw) return out;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string" && item.trim()) {
        out[item.trim()] = true;
      }
    }
    return out;
  }
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "boolean") out[k] = v;
  }
  return out;
}

export class ShellPluginRegistry {
  private readonly slots = new Map<ShellSlotKind, ShellSlotEntry[]>();
  private readonly scopes = new Map<string, () => void>();
  private readonly listeners = new Set<() => void>();
  private readonly slotCache = new Map<ShellSlotKind, ReadonlyArray<ShellSlotEntry>>();
  private manifestScope: ShellPluginContext | null = null;

  private manifestLoaded = false;
  private profile = "";
  private capabilitiesMap: Record<string, boolean> = {};
  private enabledExtensions = new Set<string>();
  private manifestNavKeys: Set<string> | null = null;
  private capabilitiesSnapshot: ShellCapabilitiesSnapshot;

  private drawerTarget: ResourceDrawerTarget | null = null;
  private readonly drawerListeners = new Set<() => void>();

  constructor() {
    this.capabilitiesSnapshot = this.buildCapabilitiesSnapshot();
  }

  private emit(): void {
    this.slotCache.clear();
    this.capabilitiesSnapshot = this.buildCapabilitiesSnapshot();
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Ignore subscriber errors during teardown
      }
    }
  }

  private emitDrawer(): void {
    for (const listener of this.drawerListeners) {
      try {
        listener();
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  subscribeDrawer = (listener: () => void): (() => void) => {
    this.drawerListeners.add(listener);
    return () => {
      this.drawerListeners.delete(listener);
    };
  };

  openResourceDrawer(target: ResourceDrawerTarget): void {
    this.drawerTarget = target;
    this.emitDrawer();
  }

  closeResourceDrawer(): void {
    if (this.drawerTarget === null) return;
    this.drawerTarget = null;
    this.emitDrawer();
  }

  getResourceDrawerTarget = (): ResourceDrawerTarget | null => {
    return this.drawerTarget;
  };

  registerSlot<TPayload = unknown>(entry: ShellSlotEntry<TPayload>): () => void {
    const list = this.slots.get(entry.slot) ?? [];
    const filtered = list.filter((item) => item.id !== entry.id);
    filtered.push(entry as ShellSlotEntry);
    filtered.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    this.slots.set(entry.slot, filtered);
    this.emit();

    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      const curr = this.slots.get(entry.slot);
      if (!curr) return;
      const next = curr.filter((item) => item.id !== entry.id);
      if (next.length === 0) {
        this.slots.delete(entry.slot);
      } else {
        this.slots.set(entry.slot, next);
      }
      this.emit();
    };
  }

  createPluginContext(pluginId: string): ShellPluginContext {
    // Dispose previous scope with the same pluginId to guarantee idempotent hot-reload
    this.scopes.get(pluginId)?.();

    const disposers: Array<() => void> = [];
    let disposed = false;

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      this.scopes.delete(pluginId);
      // LIFO rollback matching Cordis Scope semantics
      for (let i = disposers.length - 1; i >= 0; i--) {
        try {
          disposers[i]();
        } catch {
          // Continue rolling back remaining resources
        }
      }
      disposers.length = 0;
    };

    this.scopes.set(pluginId, dispose);

    return {
      pluginId,
      registerSlot: (entry) => {
        if (disposed) return () => {};
        const unregister = this.registerSlot({
          ...entry,
          pluginId,
          order: entry.order ?? 100,
        });
        disposers.push(unregister);
        return unregister;
      },
      onDispose: (fn) => {
        if (disposed) {
          fn();
          return;
        }
        disposers.push(fn);
      },
      dispose,
    };
  }

  disposePlugin(pluginId: string): void {
    this.scopes.get(pluginId)?.();
  }

  getSlots<TPayload = unknown>(slot: ShellSlotKind): ReadonlyArray<ShellSlotEntry<TPayload>> {
    const cached = this.slotCache.get(slot);
    if (cached) return cached as ReadonlyArray<ShellSlotEntry<TPayload>>;
    const list = Object.freeze([...(this.slots.get(slot) ?? [])]);
    this.slotCache.set(slot, list);
    return list as ReadonlyArray<ShellSlotEntry<TPayload>>;
  }

  getCapabilitiesSnapshot = (): ShellCapabilitiesSnapshot => {
    return this.capabilitiesSnapshot;
  };

  applyCapabilities(raw?: Record<string, boolean> | string[] | null): void {
    const normalized = normalizeCapabilities(raw);
    this.capabilitiesMap = { ...this.capabilitiesMap, ...normalized };
    this.emit();
  }

  applyUIManifest(manifest: UIManifestResponse | null): void {
    // Cleanly dispose previously mounted manifest slots first
    if (this.manifestScope) {
      this.manifestScope.dispose();
      this.manifestScope = null;
    }

    if (!manifest) {
      this.manifestLoaded = false;
      this.manifestNavKeys = null;
      this.emit();
      return;
    }

    this.manifestLoaded = true;
    this.profile = typeof manifest.profile === "string" ? manifest.profile.trim() : "";
    this.capabilitiesMap = {
      ...this.capabilitiesMap,
      ...normalizeCapabilities(manifest.capabilities),
    };

    const nextExtensions = new Set<string>();
    if (Array.isArray(manifest.extensions)) {
      for (const ext of manifest.extensions) {
        if (ext && typeof ext.slug === "string" && ext.enabled !== false) {
          nextExtensions.add(ext.slug.trim());
          if (Array.isArray(ext.capabilities)) {
            for (const cap of ext.capabilities) {
              if (typeof cap === "string" && cap.trim()) {
                this.capabilitiesMap[cap.trim()] = true;
              }
            }
          }
        }
      }
    }
    this.enabledExtensions = nextExtensions;

    const scope = this.createPluginContext("manifest:remote");
    this.manifestScope = scope;

    const navKeys = new Set<string>();
    let hasNavDeclaration = false;

    const rawSlots: UIManifestSlotContribution[] = Array.isArray(manifest.slots)
      ? manifest.slots
      : [];
    for (let i = 0; i < rawSlots.length; i++) {
      const s = rawSlots[i];
      if (!s || typeof s.slot !== "string" || !isShellSlotKind(s.slot)) continue;
      if (s.slot === "nav.workspace" || s.slot === "nav.operations") {
        hasNavDeclaration = true;
        if (typeof s.nav_key === "string" && s.nav_key.trim()) {
          navKeys.add(s.nav_key.trim());
        } else if (typeof s.id === "string" && s.id.trim()) {
          navKeys.add(s.id.trim());
        }
      }
      scope.registerSlot({
        id: s.id || `${s.slot}:${s.extension ?? "ext"}:${i}`,
        slot: s.slot,
        order: typeof s.order === "number" ? s.order : 100 + i,
        title: s.title,
        titleZh: s.title_zh,
        icon: s.icon,
        navKey: s.nav_key,
        capability: s.capability,
        renderTier: s.render_tier,
        entryUrl: s.entry_url,
        meta: s.meta,
      });
    }

    this.manifestNavKeys = hasNavDeclaration ? navKeys : null;
    this.emit();
  }

  private hasSlot(slot: ShellSlotKind, predicate?: (entry: ShellSlotEntry) => boolean): boolean {
    const entries = this.slots.get(slot);
    if (!entries || entries.length === 0) return false;
    return predicate ? entries.some(predicate) : true;
  }

  private buildCapabilitiesSnapshot(): ShellCapabilitiesSnapshot {
    const caps = Object.freeze({ ...this.capabilitiesMap });
    const exts = new Set(this.enabledExtensions);

    const explicitRefineryCap =
      caps["ext-refinery"] ??
      caps.refinery ??
      caps.kb_refinery ??
      caps.document_refinery ??
      undefined;
    const explicitRagCap =
      caps["ext-rag-pgvector"] ??
      caps.rag_pgvector ??
      caps.rag ??
      caps.semantic_chunks ??
      caps.pgvector ??
      undefined;

    const hasRefinerySlot =
      this.hasSlot(
        "space.previewTab",
        (e) =>
          e.id.includes("parsed") ||
          e.id.includes("refinery") ||
          e.capability === "refinery" ||
          e.capability === "ext-refinery",
      ) ||
      this.hasSlot(
        "settings.opsSection",
        (e) =>
          e.id.includes("refinery") ||
          e.id.includes("kreuzberg") ||
          e.capability === "refinery" ||
          e.capability === "ext-refinery",
      );

    const hasRagSlot = this.hasSlot(
      "space.previewTab",
      (e) =>
        e.id.includes("chunks") ||
        e.id.includes("rag") ||
        e.capability === "rag" ||
        e.capability === "ext-rag-pgvector",
    );

    const hasRefineryExt = exts.has("ext-refinery") || exts.has("refinery");
    const hasRagExt = exts.has("ext-rag-pgvector") || exts.has("rag-pgvector");

    // Strict zero-coupling rule:
    // - When ui-manifest is loaded, Refinery / RAG are ONLY enabled if explicitly declared by extension/capability/slot.
    // - When ui-manifest is absent (legacy pre-v2 backend returning 404), default to false if explicitly disabled,
    //   or true only if legacy capabilities endpoint did not disable it.
    let refineryEnabled: boolean;
    let ragChunksEnabled: boolean;

    if (this.manifestLoaded) {
      refineryEnabled = Boolean(explicitRefineryCap === true || hasRefineryExt || hasRefinerySlot);
      ragChunksEnabled = Boolean(explicitRagCap === true || hasRagExt || hasRagSlot);
    } else {
      refineryEnabled =
        explicitRefineryCap !== undefined ? explicitRefineryCap : hasRefineryExt || hasRefinerySlot;
      ragChunksEnabled = explicitRagCap !== undefined ? explicitRagCap : hasRagExt || hasRagSlot;
    }

    const navKeys = this.manifestNavKeys;
    const isNavEnabled = (navKey: string): boolean => {
      if (navKey === "hub" || navKey === "settings") return true;
      if (!navKeys) return true;
      return navKeys.has(navKey);
    };

    return Object.freeze({
      manifestLoaded: this.manifestLoaded,
      profile: this.profile,
      capabilities: caps,
      enabledExtensions: exts,
      refineryEnabled,
      ragChunksEnabled,
      isNavEnabled,
    });
  }

  reset(): void {
    for (const dispose of Array.from(this.scopes.values())) {
      dispose();
    }
    this.scopes.clear();
    this.slots.clear();
    this.manifestScope = null;
    this.manifestLoaded = false;
    this.profile = "";
    this.capabilitiesMap = {};
    this.enabledExtensions = new Set();
    this.manifestNavKeys = null;
    this.drawerTarget = null;
    this.emit();
    this.emitDrawer();
  }
}

export const shellPluginRegistry = new ShellPluginRegistry();

export function useShellSlots<TPayload = unknown>(
  slot: ShellSlotKind,
): ReadonlyArray<ShellSlotEntry<TPayload>> {
  return useSyncExternalStore(
    shellPluginRegistry.subscribe,
    () => shellPluginRegistry.getSlots<TPayload>(slot),
    () => shellPluginRegistry.getSlots<TPayload>(slot),
  );
}

export function useShellCapabilities(): ShellCapabilitiesSnapshot {
  return useSyncExternalStore(
    shellPluginRegistry.subscribe,
    shellPluginRegistry.getCapabilitiesSnapshot,
    shellPluginRegistry.getCapabilitiesSnapshot,
  );
}

export function useResourceDrawerTarget(): ResourceDrawerTarget | null {
  return useSyncExternalStore(
    shellPluginRegistry.subscribeDrawer,
    shellPluginRegistry.getResourceDrawerTarget,
    shellPluginRegistry.getResourceDrawerTarget,
  );
}
