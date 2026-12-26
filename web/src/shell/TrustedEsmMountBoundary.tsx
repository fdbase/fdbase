import {
  Component,
  createElement,
  isValidElement,
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type ErrorInfo,
  type ReactNode,
} from "react";

import {
  getHostSDKFacade,
  type HostSDKFacade,
} from "@/shell/plugin-host-facade";
import type {
  TrustedEsmLoadResult,
  TrustedEsmPluginModule,
} from "@/shell/trusted-esm-loader";

export interface TrustedEsmMountProps {
  readonly pluginId: string;
  readonly slotId?: string;
  readonly slotKind?: string;
  readonly spaceSlug?: string;
  readonly locale?: string;
  readonly context?: Record<string, unknown>;
}

export interface TrustedEsmMountBoundaryProps {
  readonly loadResult?: TrustedEsmLoadResult | null;
  readonly pluginId: string;
  readonly mountProps?: Omit<TrustedEsmMountProps, "pluginId">;
  readonly hostFacade?: HostSDKFacade;
  readonly fallback?: ReactNode;
  readonly className?: string;
}

interface BoundaryState {
  hasError: boolean;
  prevKey: string;
}

type ImperativeCleanup = void | (() => void) | { unmount?: () => void };

function isReactComponentExport(val: unknown): val is ComponentType<Record<string, unknown>> {
  return typeof val === "function";
}

function TrustedEsmImperativeHost({
  module,
  hostFacade,
  mountProps,
  onError,
  className,
}: {
  module: TrustedEsmPluginModule;
  hostFacade: HostSDKFacade;
  mountProps: TrustedEsmMountProps;
  onError: (err: unknown) => void;
  className?: string;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [renderedNode, setRenderedNode] = useState<ReactNode>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let disposed = false;
    let cleanup: ImperativeCleanup;

    try {
      const mountFn = typeof module.mount === "function" ? module.mount : undefined;
      const activateFn = typeof module.activate === "function" ? module.activate : undefined;

      if (mountFn) {
        const result = (
          mountFn as (
            host: HostSDKFacade,
            container: HTMLElement,
            props: TrustedEsmMountProps,
          ) => unknown
        )(hostFacade, container, mountProps);

        if (!disposed) {
          if (isValidElement(result)) {
            setRenderedNode(result);
          } else if (typeof result === "function") {
            cleanup = result as () => void;
          } else if (
            result &&
            typeof result === "object" &&
            "unmount" in result &&
            typeof (result as { unmount?: unknown }).unmount === "function"
          ) {
            cleanup = result as { unmount: () => void };
          }
        }
      } else if (activateFn) {
        const result = (
          activateFn as (
            host: HostSDKFacade,
            props?: TrustedEsmMountProps,
          ) => unknown
        )(hostFacade, mountProps);
        if (!disposed) {
          if (isValidElement(result)) {
            setRenderedNode(result);
          } else if (typeof result === "function") {
            cleanup = result as () => void;
          } else if (
            result &&
            typeof result === "object" &&
            "unmount" in result &&
            typeof (result as { unmount?: unknown }).unmount === "function"
          ) {
            cleanup = result as { unmount: () => void };
          }
        }
      }
    } catch (err) {
      if (!disposed) {
        onError(err);
      }
    }

    return () => {
      disposed = true;
      try {
        if (typeof cleanup === "function") {
          cleanup();
        } else if (cleanup && typeof cleanup.unmount === "function") {
          cleanup.unmount();
        }
      } catch {
        // Ignore cleanup errors during unmount to avoid cascading host crashes.
      }
      if (container) {
        container.replaceChildren();
      }
    };
  }, [hostFacade, module, mountProps, onError]);

  return (
    <div
      ref={containerRef}
      data-trusted-esm-plugin={mountProps.pluginId}
      data-trusted-esm-slot={mountProps.slotId ?? ""}
      className={className ?? "flex min-h-0 flex-1 flex-col"}
    >
      {renderedNode}
    </div>
  );
}

/**
 * Isolated React ErrorBoundary + mount host for official Tier 1.5 Trusted ESM plugins.
 * Supports both React component exports (`default` / `Component`) and imperative
 * `mount(host, container, props)` / `activate(host)` entrypoints, degrading cleanly
 * to `fallback` (e.g. Tone IR compact or native host view) on any load or runtime error.
 */
export class TrustedEsmMountBoundary extends Component<
  TrustedEsmMountBoundaryProps,
  BoundaryState
> {
  state: BoundaryState = {
    hasError: false,
    prevKey: `${this.props.pluginId}:${this.props.loadResult?.status === "loaded" ? this.props.loadResult.sha256 : "fallback"}`,
  };

  static getDerivedStateFromError(): Partial<BoundaryState> {
    return { hasError: true };
  }

  static getDerivedStateFromProps(
    props: TrustedEsmMountBoundaryProps,
    state: BoundaryState,
  ): Partial<BoundaryState> | null {
    const nextKey = `${props.pluginId}:${props.loadResult?.status === "loaded" ? props.loadResult.sha256 : "fallback"}`;
    if (nextKey !== state.prevKey) {
      return { hasError: false, prevKey: nextKey };
    }
    return null;
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.warn(
      `[FDBase TrustedEsmMountBoundary] Isolated runtime fault in ${this.props.pluginId}:`,
      error,
      info.componentStack,
    );
  }

  private handleImperativeError = (err: unknown) => {
    console.warn(
      `[FDBase TrustedEsmMountBoundary] Isolated imperative mount fault in ${this.props.pluginId}:`,
      err,
    );
    this.setState({ hasError: true });
  };

  render() {
    const { loadResult, pluginId, mountProps, hostFacade, fallback, className } = this.props;
    if (this.state.hasError || !loadResult || loadResult.status !== "loaded") {
      return fallback ?? null;
    }

    const facade = hostFacade ?? getHostSDKFacade();
    const resolvedMountProps: TrustedEsmMountProps = {
      pluginId,
      ...mountProps,
    };
    const mod = loadResult.module;

    // 1. Prefer imperative mount(host, container, props) when exported (e.g. Canvas / VTable plugins).
    if (typeof mod.mount === "function") {
      return (
        <TrustedEsmImperativeHost
          module={mod}
          hostFacade={facade}
          mountProps={resolvedMountProps}
          onError={this.handleImperativeError}
          className={className}
        />
      );
    }

    // 2. React component export (`default` or `Component`).
    const Comp = isReactComponentExport(mod.default)
      ? mod.default
      : isReactComponentExport(mod.Component)
        ? mod.Component
        : null;
    if (Comp) {
      return (
        <div
          data-trusted-esm-plugin={pluginId}
          data-trusted-esm-slot={mountProps?.slotId ?? ""}
          className={className ?? "flex min-h-0 flex-1 flex-col"}
        >
          {createElement(Comp, {
            host: facade,
            ...resolvedMountProps,
          })}
        </div>
      );
    }

    // 3. Fallback to `activate(host)` entrypoint.
    if (typeof mod.activate === "function") {
      return (
        <TrustedEsmImperativeHost
          module={mod}
          hostFacade={facade}
          mountProps={resolvedMountProps}
          onError={this.handleImperativeError}
          className={className}
        />
      );
    }

    return fallback ?? null;
  }
}
