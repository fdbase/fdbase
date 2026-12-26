import {
  Component,
  type ErrorInfo,
  type ReactNode,
  Suspense,
  lazy,
  useMemo,
  useRef,
  useState,
} from "react";

import type { FdbNavigateHandler } from "@/lib/navigation";
import {
  IFRAME_SANDBOX_ATTR,
  type IframeRpcChannelHost,
  createIframeRpcChannelHost,
  resolveSafeBoundPluginSlug,
  validateIframeEntryUrl,
} from "@/shell/iframe-security";
import {
  type ShellSlotEntry,
  shellPluginRegistry,
  useShellCapabilities,
  useVisibleShellSlots,
} from "@/shell/plugin-registry";
import { SandboxedSlotIframe } from "@/shell/SandboxedSlotIframe";
import {
  type ResolvedHubContextProvider,
  matchHubToolRendererSlots,
  resolveHubContextProviders,
  resolveLocalizedSlotTitle,
} from "@/shell/slot-helpers";
import { hasToneIRPayload, validateToneIRProps } from "@/shell/tone-ir";

const LazyL1ToneBlockView = lazy(() =>
  import("@/shell/L1ToneBlockView").then((m) => ({ default: m.L1ToneBlockView })),
);

const HUB_SLOT_COPY = Object.freeze({
  zh: {
    rendererError: "扩展渲染器出现异常，已安全隔离。",
    invalidToneIr: "扩展工具渲染声明无效，已阻止渲染。",
    blockedIframe: "扩展工具渲染地址不在安全白名单内，已拦截。",
    contextSourcesHeading: "扩展上下文来源",
  },
  en: {
    rendererError: "Extension renderer ran into an error and was isolated safely.",
    invalidToneIr: "Extension tool renderer definition is invalid and was blocked.",
    blockedIframe: "Extension tool renderer entry URL is not allowlisted and was blocked.",
    contextSourcesHeading: "Plugin Context Sources",
  },
});

function getHubSlotCopy(locale: string) {
  return locale.toLowerCase().startsWith("zh") ? HUB_SLOT_COPY.zh : HUB_SLOT_COPY.en;
}

export interface HubToolRendererPayload {
  toolName: string;
  status: string;
  input?: unknown;
  output?: unknown;
  error?: string;
  locale: string;
  isZh: boolean;
  onNavigateUri?: FdbNavigateHandler;
}

interface HubSlotErrorBoundaryProps {
  slotKind: "hub.toolRenderer" | "hub.contextProvider";
  slotId: string;
  locale: string;
  children: ReactNode;
}

interface HubSlotErrorBoundaryState {
  hasError: boolean;
}

/**
 * Local fault-isolation boundary for third-party `hub.toolRenderer` and `hub.contextProvider`
 * renderers so a faulty plugin never disrupts the conversation card or context tray.
 */
export class HubSlotErrorBoundary extends Component<
  HubSlotErrorBoundaryProps,
  HubSlotErrorBoundaryState
> {
  override state: HubSlotErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): HubSlotErrorBoundaryState {
    return { hasError: true };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Fault intentionally isolated to this hub plugin slot.
  }

  override render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div
          data-shell-slot={this.props.slotKind}
          data-slot-id={this.props.slotId}
          data-slot-error="true"
          role="alert"
          className="rounded-[var(--tone-radius-md)] border border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] px-3 py-2 text-[length:var(--tone-text-xs)] text-[var(--tone-danger-ink)]"
        >
          {getHubSlotCopy(this.props.locale).rendererError}
        </div>
      );
    }
    return this.props.children;
  }
}

function ToolSlotRenderRunner({
  render,
  payload,
}: {
  render: (payload: HubToolRendererPayload) => ReactNode;
  payload: HubToolRendererPayload;
}) {
  return <>{render(payload)}</>;
}

function toToolOutputRecords(output: unknown): ReadonlyArray<Record<string, unknown>> | undefined {
  if (Array.isArray(output)) {
    const recs = output.filter(
      (item): item is Record<string, unknown> =>
        Boolean(item) && typeof item === "object" && !Array.isArray(item),
    );
    return recs.length > 0 ? recs : undefined;
  }
  if (output && typeof output === "object" && !Array.isArray(output)) {
    return [output as Record<string, unknown>];
  }
  return undefined;
}

export interface HubToolRendererHostProps {
  toolName: string;
  status: string;
  input?: unknown;
  output?: unknown;
  error?: string;
  locale?: string;
  spaceSlug?: string;
  onNavigateUri?: FdbNavigateHandler;
  /** Optional explicit slots override for isolated SSR / unit testing. */
  slots?: ReadonlyArray<ShellSlotEntry<HubToolRendererPayload>>;
}

function HubToolRendererSlotItem({
  slot,
  payload,
  spaceSlug,
  allowedEntryOrigins,
}: {
  slot: ShellSlotEntry<HubToolRendererPayload>;
  payload: HubToolRendererPayload;
  spaceSlug: string;
  allowedEntryOrigins: ReadonlyArray<string>;
}) {
  const iframeHostsRef = useRef<WeakMap<HTMLIFrameElement, IframeRpcChannelHost>>(new WeakMap());
  const title = resolveLocalizedSlotTitle(slot, payload.isZh);
  const datasets = useMemo(() => {
    const records = toToolOutputRecords(payload.output);
    return records ? { tool_output: records } : undefined;
  }, [payload.output]);

  if (typeof slot.render === "function") {
    return (
      <HubSlotErrorBoundary slotKind="hub.toolRenderer" slotId={slot.id} locale={payload.locale}>
        <div
          data-shell-slot="hub.toolRenderer"
          data-slot-id={slot.id}
          className="rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-elevated)] p-2.5"
        >
          <ToolSlotRenderRunner render={slot.render} payload={payload} />
        </div>
      </HubSlotErrorBoundary>
    );
  }

  const copy = getHubSlotCopy(payload.locale);
  if (slot.renderTier === "l1_block" || hasToneIRPayload(slot.meta)) {
    const validated = validateToneIRProps(slot.meta);
    if (validated.ok && validated.doc) {
      return (
        <HubSlotErrorBoundary slotKind="hub.toolRenderer" slotId={slot.id} locale={payload.locale}>
          <div data-shell-slot="hub.toolRenderer" data-slot-id={slot.id}>
            <Suspense fallback={null}>
              <LazyL1ToneBlockView
                doc={validated.doc}
                title={title}
                locale={payload.locale}
                spaceSlug={spaceSlug}
                datasets={datasets}
                onNavigateUri={payload.onNavigateUri}
              />
            </Suspense>
          </div>
        </HubSlotErrorBoundary>
      );
    }
    return (
      <div
        data-shell-slot="hub.toolRenderer"
        data-slot-id={slot.id}
        role="alert"
        className="rounded-[var(--tone-radius-md)] border border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] px-3 py-2 text-[length:var(--tone-text-xs)] text-[var(--tone-danger-ink)]"
      >
        {copy.invalidToneIr}
      </div>
    );
  }

  if (slot.entryUrl && (slot.renderTier === "l2_iframe" || slot.renderTier === "l3_iframe")) {
    const safeUrl = validateIframeEntryUrl(slot.entryUrl, allowedEntryOrigins);
    if (!safeUrl) {
      return (
        <div
          data-shell-slot="hub.toolRenderer"
          data-slot-id={slot.id}
          role="alert"
          className="rounded-[var(--tone-radius-md)] border border-[var(--tone-danger-border)] bg-[var(--tone-danger-soft)] px-3 py-2 text-[length:var(--tone-text-xs)] text-[var(--tone-danger-ink)]"
        >
          {copy.blockedIframe}
        </div>
      );
    }
    const boundPluginSlug = resolveSafeBoundPluginSlug(slot.extensionSlug, safeUrl);
    return (
      <div data-shell-slot="hub.toolRenderer" data-slot-id={slot.id}>
        <SandboxedSlotIframe
          entryUrl={safeUrl}
          title={title}
          allowedOrigins={allowedEntryOrigins}
          sandboxPolicy="strict"
          strictSandbox={IFRAME_SANDBOX_ATTR}
          rpcContext={{
            locale: payload.locale,
            spaceSlug,
            navKey: "hub",
            routeTargetId: payload.toolName,
            routeQuery: { tool: payload.toolName, status: payload.status },
            ...(boundPluginSlug ? { boundPluginSlug } : {}),
            onNavigateUri: payload.onNavigateUri,
            onOpenResourceDrawer: (req) => {
              shellPluginRegistry.openResourceDrawer({
                uri: req.uri,
                spaceSlug: req.spaceSlug || spaceSlug,
                title: req.title,
                initialSlotId: req.initialSlotId,
                onNavigateUri: payload.onNavigateUri,
              });
            },
          }}
          iframeHostsRef={iframeHostsRef}
          createChannelHost={createIframeRpcChannelHost}
          onLoad={() => undefined}
          className="h-52 w-full overflow-hidden rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]"
          frameClassName="h-full w-full border-0"
        />
      </div>
    );
  }

  return null;
}

/**
 * Sandboxed host for `hub.toolRenderer` slots inside AI tool call cards.
 * Returns null (zero DOM overhead) when no matching plugin renderer is registered for `toolName`.
 */
export function HubToolRendererHost({
  toolName,
  status,
  input,
  output,
  error,
  locale = "en",
  spaceSlug = "default",
  onNavigateUri,
  slots,
}: HubToolRendererHostProps) {
  const registrySlots = useVisibleShellSlots<HubToolRendererPayload>("hub.toolRenderer");
  const capabilities = useShellCapabilities();
  const activeSlots = slots ?? registrySlots;
  const matchedSlots = useMemo(
    () => matchHubToolRendererSlots(activeSlots, toolName),
    [activeSlots, toolName],
  );

  if (matchedSlots.length === 0) return null;

  const isZh = locale.toLowerCase().startsWith("zh");
  const payload: HubToolRendererPayload = {
    toolName,
    status,
    input,
    output,
    error,
    locale,
    isZh,
    onNavigateUri,
  };

  return (
    <div className="space-y-2">
      {matchedSlots.map((slot) => (
        <HubToolRendererSlotItem
          key={slot.id}
          slot={slot}
          payload={payload}
          spaceSlug={spaceSlug}
          allowedEntryOrigins={capabilities.allowedEntryOrigins}
        />
      ))}
    </div>
  );
}

export interface HubContextProviderHostProps {
  locale?: string;
  includeBuiltin?: boolean;
  selectedIds?: ReadonlySet<string>;
  onToggleProvider?: (provider: ResolvedHubContextProvider, selected: boolean) => void;
  /** Optional explicit slots override for isolated SSR / unit testing. */
  slots?: ReadonlyArray<ShellSlotEntry>;
  className?: string;
}

/**
 * Host panel for `hub.contextProvider` slots, listing available plugin (and optional built-in)
 * context sources inside the AI context injection tray with toggleable selection.
 */
export function HubContextProviderHost({
  locale = "en",
  includeBuiltin = true,
  selectedIds,
  onToggleProvider,
  slots,
  className = "",
}: HubContextProviderHostProps) {
  const registrySlots = useVisibleShellSlots("hub.contextProvider");
  const isZh = locale.toLowerCase().startsWith("zh");
  const activeSlots = slots ?? registrySlots;
  const providers = useMemo(
    () => resolveHubContextProviders(activeSlots, isZh, { includeBuiltin }),
    [activeSlots, includeBuiltin, isZh],
  );
  const [internalSelected, setInternalSelected] = useState<Set<string>>(() => new Set());

  if (providers.length === 0) return null;

  const activeSelected = selectedIds ?? internalSelected;

  const handleToggle = (provider: ResolvedHubContextProvider) => {
    const nextSelected = !activeSelected.has(provider.id);
    if (!selectedIds) {
      setInternalSelected((prev) => {
        const next = new Set(prev);
        if (nextSelected) next.add(provider.id);
        else next.delete(provider.id);
        return next;
      });
    }
    onToggleProvider?.(provider, nextSelected);
  };

  return (
    <div
      data-shell-slot="hub.contextProvider"
      className={`space-y-2 border-t border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-4 py-2.5 ${className}`.trim()}
    >
      <div className="flex items-center justify-between gap-2 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
        <span>{getHubSlotCopy(locale).contextSourcesHeading}</span>
        <span className="tone-tabular text-[var(--tone-ink-muted)]">{providers.length}</span>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {providers.map((provider) => {
          const isSelected = activeSelected.has(provider.id);
          return (
            <button
              key={provider.id}
              type="button"
              data-shell-slot="hub.contextProvider"
              data-slot-id={provider.id}
              aria-pressed={isSelected}
              title={provider.description}
              onClick={() => handleToggle(provider)}
              className={
                isSelected
                  ? "tone-focus inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--tone-radius-sm)] border border-[var(--tone-accent)] bg-[var(--tone-accent-soft)] px-2 py-1 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-accent-ink)] transition-colors duration-[var(--tone-dur-micro)]"
                  : "tone-focus inline-flex cursor-pointer items-center gap-1.5 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-2 py-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
              }
            >
              <span>{provider.label}</span>
              {provider.badge ? (
                <span className="rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-elevated)] px-1 py-0.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                  {provider.badge}
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}
