import {
  Component,
  type ErrorInfo,
  type ReactNode,
  Suspense,
  lazy,
  useEffect,
  useMemo,
  useState,
} from "react";

import { useI18n } from "@/lib/i18n";
import type { FdbNavigateHandler } from "@/lib/navigation";
import {
  type ResourceDrawerTarget,
  type ShellSlotEntry,
  shellPluginRegistry,
  useResourceDrawerTarget,
  useVisibleShellSlots,
} from "@/shell/plugin-registry";
import { resolveLocalizedSlotTitle } from "@/shell/slot-helpers";
import { hasToneIRPayload, validateToneIRProps } from "@/shell/tone-ir";

const LazyCollabDrawer = lazy(() =>
  import("@/components/CollabDrawer").then((m) => ({ default: m.CollabDrawer })),
);
const LazyToneSheet = lazy(() =>
  import("@/components/ui/sheet").then((m) => ({ default: m.ToneSheet })),
);
const LazyL1ToneBlockView = lazy(() =>
  import("@/shell/L1ToneBlockView").then((m) => ({ default: m.L1ToneBlockView })),
);

export const BUILTIN_COLLAB_DRAWER_SLOT_ID = "shell.collab-drawer";

export interface ResourceDrawerSlotPayload {
  target: ResourceDrawerTarget;
  spaceSlug: string;
  locale: string;
  isZh: boolean;
  onNavigateUri?: FdbNavigateHandler;
  closeDrawer: () => void;
}

export interface ShellResourceDrawerHostProps {
  fallbackSpaceSlug: string;
  currentUserId?: string;
  onNavigateUri?: FdbNavigateHandler;
}

interface ResourceDrawerSlotErrorBoundaryProps {
  slotId: string;
  isZh: boolean;
  children: ReactNode;
}

interface ResourceDrawerSlotErrorBoundaryState {
  hasError: boolean;
}

/**
 * Local fault-isolation boundary so a crashing third-party plugin drawer renderer
 * (`slot.render` or `slot.component`) cannot take down the surrounding ResourceDrawerHost.
 */
export class ResourceDrawerSlotErrorBoundary extends Component<
  ResourceDrawerSlotErrorBoundaryProps,
  ResourceDrawerSlotErrorBoundaryState
> {
  override state: ResourceDrawerSlotErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): ResourceDrawerSlotErrorBoundaryState {
    return { hasError: true };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Error is intentionally isolated to this drawer plugin slot.
  }

  override render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div
          data-shell-slot="resource.drawer"
          data-slot-id={this.props.slotId}
          data-slot-error="true"
          role="alert"
          className="space-y-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] p-3 text-[length:var(--tone-text-sm)] text-[var(--tone-danger-ink)]"
        >
          <div>
            {this.props.isZh
              ? "扩展抽屉面板出现异常，已自动隔离，不影响主界面使用。"
              : "This extension drawer panel ran into an error and was isolated safely."}
          </div>
          <button
            type="button"
            onClick={() => this.setState({ hasError: false })}
            className="tone-focus inline-flex cursor-pointer items-center rounded-[var(--tone-radius-sm)] border border-[var(--tone-danger-border)] bg-[var(--tone-bg-surface)] px-2.5 py-1 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)] transition-colors duration-150 hover:bg-[var(--tone-bg-hover)]"
          >
            {this.props.isZh ? "重试加载" : "Retry"}
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

function SlotRenderRunner({
  render,
  payload,
}: {
  render: (payload: ResourceDrawerSlotPayload) => ReactNode;
  payload: ResourceDrawerSlotPayload;
}) {
  return <>{render(payload)}</>;
}

export function ResourceDrawerPluginContent({
  slot,
  payload,
}: {
  slot: ShellSlotEntry<ResourceDrawerSlotPayload>;
  payload: ResourceDrawerSlotPayload;
}) {
  const title = resolveLocalizedSlotTitle(slot, payload.isZh);

  if (typeof slot.render === "function") {
    return (
      <ResourceDrawerSlotErrorBoundary key={slot.id} slotId={slot.id} isZh={payload.isZh}>
        <div data-shell-slot="resource.drawer" data-slot-id={slot.id}>
          <SlotRenderRunner render={slot.render} payload={payload} />
        </div>
      </ResourceDrawerSlotErrorBoundary>
    );
  }

  if (slot.component) {
    const SlotComponent = slot.component;
    return (
      <ResourceDrawerSlotErrorBoundary key={slot.id} slotId={slot.id} isZh={payload.isZh}>
        <div data-shell-slot="resource.drawer" data-slot-id={slot.id}>
          <SlotComponent />
        </div>
      </ResourceDrawerSlotErrorBoundary>
    );
  }

  if (slot.renderTier === "l1_block" || hasToneIRPayload(slot.meta)) {
    const validated = validateToneIRProps(slot.meta);
    if (validated.ok && validated.doc) {
      return (
        <div data-shell-slot="resource.drawer" data-slot-id={slot.id}>
          <Suspense fallback={null}>
            <LazyL1ToneBlockView doc={validated.doc} title={title} locale={payload.locale} />
          </Suspense>
        </div>
      );
    }
    return (
      <div
        data-shell-slot="resource.drawer"
        data-slot-id={slot.id}
        role="alert"
        className="rounded-[var(--tone-radius-md)] border border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] p-3 text-[length:var(--tone-text-sm)] text-[var(--tone-danger-ink)]"
      >
        {payload.isZh
          ? "扩展抽屉面板声明内容无效，无法安全渲染。"
          : "Extension drawer panel definition is invalid and cannot be rendered."}
      </div>
    );
  }

  const description =
    (payload.isZh
      ? typeof slot.meta?.descriptionZh === "string"
        ? slot.meta.descriptionZh
        : undefined
      : typeof slot.meta?.description === "string"
        ? slot.meta.description
        : undefined) ?? (typeof slot.meta?.description === "string" ? slot.meta.description : "");

  return (
    <section
      data-shell-slot="resource.drawer"
      data-slot-id={slot.id}
      className="space-y-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4"
    >
      <div className="text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
        {title}
      </div>
      {description ? (
        <p className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)]">
          {description}
        </p>
      ) : null}
    </section>
  );
}

/**
 * Single global host for the `resource.drawer` slot.
 * Renders built-in `CollabDrawer` (`shell.collab-drawer`) by default and dynamically surfaces
 * any additional registered `resource.drawer` plugin slots (custom renderers or L1 Tone IR).
 */
export function ShellResourceDrawerHost({
  fallbackSpaceSlug,
  currentUserId,
  onNavigateUri,
}: ShellResourceDrawerHostProps) {
  const { locale, toneLocale } = useI18n();
  const isZh = locale.toLowerCase().startsWith("zh");
  const target = useResourceDrawerTarget();
  const visibleSlots = useVisibleShellSlots<ResourceDrawerSlotPayload>("resource.drawer");

  useEffect(() => {
    const scope = shellPluginRegistry.createPluginContext("shell:collab-drawer");
    scope.registerSlot({
      id: BUILTIN_COLLAB_DRAWER_SLOT_ID,
      slot: "resource.drawer",
      order: 10,
      title: "Collaboration & Backlinks",
      titleZh: "协作与关联",
      renderTier: "builtin",
    });
    return () => {
      scope.dispose();
    };
  }, []);

  const drawerSlots = useMemo(() => {
    const hasBuiltin = visibleSlots.some((s) => s.id === BUILTIN_COLLAB_DRAWER_SLOT_ID);
    if (hasBuiltin) return visibleSlots;
    const syntheticBuiltin: ShellSlotEntry<ResourceDrawerSlotPayload> = {
      id: BUILTIN_COLLAB_DRAWER_SLOT_ID,
      slot: "resource.drawer",
      pluginId: "shell:collab-drawer",
      order: 10,
      title: "Collaboration & Backlinks",
      titleZh: "协作与关联",
      renderTier: "builtin",
    };
    return [syntheticBuiltin, ...visibleSlots].sort(
      (a, b) => a.order - b.order || a.id.localeCompare(b.id),
    );
  }, [visibleSlots]);

  const extraSlots = useMemo(
    () => drawerSlots.filter((s) => s.id !== BUILTIN_COLLAB_DRAWER_SLOT_ID),
    [drawerSlots],
  );

  const targetKey = target ? `${target.spaceSlug}:${target.uri}:${target.initialSlotId ?? ""}` : "";
  const [slotSelection, setSlotSelection] = useState<{ targetKey: string; slotId: string }>({
    targetKey: "",
    slotId: BUILTIN_COLLAB_DRAWER_SLOT_ID,
  });

  if (!target) return null;

  const preferredSlotId =
    slotSelection.targetKey === targetKey
      ? slotSelection.slotId
      : target.initialSlotId && drawerSlots.some((s) => s.id === target.initialSlotId)
        ? target.initialSlotId
        : BUILTIN_COLLAB_DRAWER_SLOT_ID;

  const activeSlot =
    drawerSlots.find((s) => s.id === preferredSlotId) ??
    drawerSlots.find((s) => s.id === BUILTIN_COLLAB_DRAWER_SLOT_ID) ??
    drawerSlots[0];

  const effectiveSpaceSlug = target.spaceSlug || fallbackSpaceSlug;
  const closeDrawer = () => shellPluginRegistry.closeResourceDrawer();
  const handleNavigateUri: FdbNavigateHandler = (uri) => {
    closeDrawer();
    (target.onNavigateUri ?? onNavigateUri)?.(uri);
  };

  const slotSwitcher: ReactNode =
    extraSlots.length > 0 ? (
      <div
        role="tablist"
        aria-label={isZh ? "资源抽屉扩展面板" : "Resource drawer panels"}
        data-shell-slot="resource.drawer"
        className="flex flex-wrap gap-1.5 border-b border-[var(--tone-border-subtle)] pb-2.5"
      >
        {drawerSlots.map((slot) => {
          const isSelected = activeSlot?.id === slot.id;
          return (
            <button
              key={slot.id}
              type="button"
              role="tab"
              aria-selected={isSelected}
              data-slot-tab={slot.id}
              onClick={() => setSlotSelection({ targetKey, slotId: slot.id })}
              className={
                isSelected
                  ? "tone-focus inline-flex cursor-pointer items-center rounded-[var(--tone-radius-sm)] border border-[var(--tone-accent)] bg-[var(--tone-accent-soft)] px-2.5 py-1 text-xs font-medium text-[var(--tone-accent-ink)] transition-colors duration-150"
                  : "tone-focus inline-flex cursor-pointer items-center rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-elevated)] px-2.5 py-1 text-xs font-medium text-[var(--tone-ink-secondary)] transition-colors duration-150 hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
              }
            >
              {resolveLocalizedSlotTitle(slot, isZh)}
            </button>
          );
        })}
      </div>
    ) : null;

  if (!activeSlot || activeSlot.id === BUILTIN_COLLAB_DRAWER_SLOT_ID) {
    return (
      <Suspense fallback={null}>
        <LazyCollabDrawer
          open
          onClose={closeDrawer}
          spaceSlug={effectiveSpaceSlug}
          targetUri={target.uri}
          targetTitle={target.title}
          currentUserId={target.currentUserId ?? currentUserId}
          slotSwitcher={slotSwitcher}
          onOpenUri={
            target.onOpenUri ??
            ((uri) => {
              closeDrawer();
              (target.onNavigateUri ?? onNavigateUri)?.(uri);
            })
          }
          onNavigateUri={handleNavigateUri}
        />
      </Suspense>
    );
  }

  const pluginTitle = resolveLocalizedSlotTitle(activeSlot, isZh);
  const sheetTitle = target.title ? `${pluginTitle} · ${target.title}` : pluginTitle;

  return (
    <Suspense fallback={null}>
      <LazyToneSheet open onClose={closeDrawer} side="right" title={sheetTitle} locale={toneLocale}>
        <div className="space-y-4">
          {slotSwitcher}
          <ResourceDrawerPluginContent
            slot={activeSlot}
            payload={{
              target,
              spaceSlug: effectiveSpaceSlug,
              locale,
              isZh,
              onNavigateUri: handleNavigateUri,
              closeDrawer,
            }}
          />
        </div>
      </LazyToneSheet>
    </Suspense>
  );
}
