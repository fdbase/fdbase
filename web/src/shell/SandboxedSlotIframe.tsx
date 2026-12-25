import {
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
} from "react";

import {
  IFRAME_SANDBOX_ATTR,
  type IframeRpcChannelHost,
  type IframeRpcContextSnapshot,
  type IframeSyncRouteRequest,
  createIframeRpcChannelHost,
  dispatchIframeRpcMessage,
  readHostThemeState,
  resolveSafeBoundPluginSlug,
  resolveSlotIframeSecurity,
  validateTrustedPostActionUrl,
} from "@/shell/iframe-security";

export interface SandboxedSlotPostLaunch {
  readonly actionUrl: string;
  readonly fields: Readonly<Record<string, string>>;
  readonly engineOrigin?: string | null;
}

export interface SandboxedSlotIframeProps {
  /** Direct iframe entry URL (same-origin `/apps/...` or `/api/v1/ext/...`, or allowlisted HTTPS). */
  entryUrl?: string | null;
  /** Optional cross-origin trusted POST form launch (e.g. WOPI). `access_token` is never put in URL query. */
  postLaunch?: SandboxedSlotPostLaunch | null;
  title: string;
  allowedOrigins?: ReadonlyArray<string>;
  currentOrigin?: string;
  /**
   * Sandbox track policy:
   * - `"strict"` (default): always enforces `allow-scripts allow-forms` (used by `ShellViewHost` routes).
   * - `"auto"`: same-origin stays locked to `allow-scripts allow-forms`; cross-origin allowlisted HTTPS
   *   uses trusted cross-origin sandbox without `allow-top-navigation`.
   */
  sandboxPolicy?: "strict" | "auto";
  /** Explicit strict sandbox token override (defaults to `IFRAME_SANDBOX_ATTR`). */
  strictSandbox?: string;
  rpcContext?: IframeRpcContextSnapshot;
  /** Optional external WeakMap host registry for callers managing per-DOM-iframe RPC lifecycles. */
  iframeHostsRef?: RefObject<WeakMap<HTMLIFrameElement, IframeRpcChannelHost>>;
  createChannelHost?: typeof createIframeRpcChannelHost;
  onLoad?: (event: SyntheticEvent<HTMLIFrameElement>) => void;
  className?: string;
  frameClassName?: string;
  fallback?: ReactNode;
}

export function SandboxedSlotIframe({
  entryUrl,
  postLaunch,
  title,
  allowedOrigins = [],
  currentOrigin,
  sandboxPolicy = "strict",
  strictSandbox = IFRAME_SANDBOX_ATTR,
  rpcContext,
  iframeHostsRef,
  createChannelHost = createIframeRpcChannelHost,
  onLoad,
  className = "flex min-h-[640px] flex-1 flex-col overflow-hidden rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]",
  frameClassName = "min-h-[640px] w-full flex-1 border-0",
  fallback = null,
}: SandboxedSlotIframeProps) {
  const reactId = useId();
  const iframeName = useMemo(
    () => `fdbase_slot_${reactId.replace(/[^a-zA-Z0-9_]/g, "_")}`,
    [reactId],
  );
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);
  const internalHostsRef = useRef<WeakMap<HTMLIFrameElement, IframeRpcChannelHost>>(new WeakMap());
  const activeHostsRef = iframeHostsRef ?? internalHostsRef;

  const effectiveCurrentOrigin =
    currentOrigin ?? (typeof window !== "undefined" ? window.location.origin : undefined);

  const postSecurity = useMemo(
    () =>
      postLaunch
        ? validateTrustedPostActionUrl(
            postLaunch.actionUrl,
            allowedOrigins,
            effectiveCurrentOrigin,
            postLaunch.engineOrigin,
          )
        : null,
    [allowedOrigins, effectiveCurrentOrigin, postLaunch],
  );

  const directSecurity = useMemo(
    () =>
      !postLaunch && entryUrl
        ? resolveSlotIframeSecurity(entryUrl, allowedOrigins, effectiveCurrentOrigin)
        : null,
    [allowedOrigins, effectiveCurrentOrigin, entryUrl, postLaunch],
  );

  const resolved = postLaunch ? postSecurity : directSecurity;
  // Same-origin plugin iframes are permanently locked to `allow-scripts allow-forms`
  // (NEVER `allow-same-origin`), even if a caller passes a relaxed strictSandbox prop.
  const effectiveSandbox = !resolved
    ? IFRAME_SANDBOX_ATTR
    : resolved.isSameOrigin
      ? IFRAME_SANDBOX_ATTR
      : postLaunch
        ? resolved.sandbox
        : sandboxPolicy === "auto"
          ? resolved.sandbox
          : strictSandbox;

  const derivedBoundSlug = useMemo(
    () =>
      resolved?.isSameOrigin
        ? resolveSafeBoundPluginSlug(rpcContext?.boundPluginSlug, resolved.entryUrl)
        : undefined,
    [resolved, rpcContext?.boundPluginSlug],
  );

  const routeStateSignature = useMemo(() => {
    const hasRouteFields =
      rpcContext?.navKey !== undefined ||
      rpcContext?.routeTargetId !== undefined ||
      rpcContext?.routeSubTarget !== undefined ||
      rpcContext?.routeQuery !== undefined;
    if (!hasRouteFields) return "";
    return JSON.stringify({
      navKey: rpcContext?.navKey ?? "",
      spaceSlug: rpcContext?.spaceSlug ?? "",
      routeTargetId: rpcContext?.routeTargetId ?? null,
      routeSubTarget: rpcContext?.routeSubTarget ?? null,
      routeQuery: rpcContext?.routeQuery ?? null,
    });
  }, [
    rpcContext?.navKey,
    rpcContext?.routeQuery,
    rpcContext?.routeSubTarget,
    rpcContext?.routeTargetId,
    rpcContext?.spaceSlug,
  ]);
  const lastRouteSigRef = useRef<string>(routeStateSignature);
  const rpcContextRef = useRef<IframeRpcContextSnapshot>({});
  const upstreamOnSyncRouteRef = useRef<((req: IframeSyncRouteRequest) => void) | undefined>(
    undefined,
  );
  useEffect(() => {
    upstreamOnSyncRouteRef.current = rpcContext?.onSyncRoute;
  }, [rpcContext?.onSyncRoute]);

  const handleRpcSyncRoute = useCallback((req: IframeSyncRouteRequest) => {
    const upstream = upstreamOnSyncRouteRef.current;
    if (!upstream) return;
    const latest = rpcContextRef.current;
    const nextTarget = req.target ?? null;
    const nextSubTarget = req.subTarget ?? null;
    const nextQuery = req.query ? { ...req.query } : null;
    lastRouteSigRef.current = JSON.stringify({
      navKey: latest.navKey ?? "",
      spaceSlug: latest.spaceSlug ?? "",
      routeTargetId: nextTarget,
      routeSubTarget: nextSubTarget,
      routeQuery: nextQuery,
    });
    rpcContextRef.current = {
      ...latest,
      routeTargetId: nextTarget,
      routeSubTarget: nextSubTarget,
      routeQuery: nextQuery,
    };
    upstream(req);
  }, []);

  const hasSyncRouteHandler = Boolean(rpcContext?.onSyncRoute);
  const enrichedRpcContext = useMemo<IframeRpcContextSnapshot>(
    () => ({
      ...rpcContext,
      ...(hasSyncRouteHandler ? { onSyncRoute: handleRpcSyncRoute } : {}),
      boundPluginSlug: derivedBoundSlug,
      getThemeState: rpcContext?.getThemeState ?? readHostThemeState,
    }),
    [derivedBoundSlug, handleRpcSyncRoute, hasSyncRouteHandler, rpcContext],
  );

  useEffect(() => {
    rpcContextRef.current = enrichedRpcContext;
  }, [enrichedRpcContext]);

  useEffect(() => {
    if (!routeStateSignature || routeStateSignature === lastRouteSigRef.current) {
      lastRouteSigRef.current = routeStateSignature;
      return;
    }
    lastRouteSigRef.current = routeStateSignature;
    const el = iframeRef.current;
    const host = el ? activeHostsRef.current.get(el) : undefined;
    if (!host || host.getState() !== "bound") return;
    host.pushRouteState({
      ...(rpcContext?.navKey !== undefined ? { navKey: rpcContext.navKey } : {}),
      ...(rpcContext?.spaceSlug !== undefined ? { spaceSlug: rpcContext.spaceSlug } : {}),
      routeTargetId: rpcContext?.routeTargetId ?? null,
      routeSubTarget: rpcContext?.routeSubTarget ?? null,
      routeQuery: rpcContext?.routeQuery ? { ...rpcContext.routeQuery } : null,
    });
  }, [
    activeHostsRef,
    routeStateSignature,
    rpcContext?.navKey,
    rpcContext?.routeQuery,
    rpcContext?.routeSubTarget,
    rpcContext?.routeTargetId,
    rpcContext?.spaceSlug,
  ]);

  // Push live theme_state_changed updates over the bound MessagePort whenever the host toggles
  // light/dark mode or reloads Tone/brand CSS variables on documentElement.
  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
      return;
    }
    const root = document.documentElement;
    if (!root) return;
    let lastSig = JSON.stringify(
      rpcContextRef.current.getThemeState?.() ?? readHostThemeState(document),
    );
    const observer = new MutationObserver(() => {
      const el = iframeRef.current;
      const host = el ? activeHostsRef.current.get(el) : undefined;
      if (!host || host.getState() !== "bound") return;
      const nextTheme = rpcContextRef.current.getThemeState?.() ?? readHostThemeState(document);
      const nextSig = JSON.stringify(nextTheme);
      if (nextSig === lastSig) return;
      lastSig = nextSig;
      host.pushThemeState(nextTheme);
    });
    observer.observe(root, {
      attributes: true,
      attributeFilter: ["class", "data-theme", "data-tone-mode", "data-tn-mode", "style"],
    });
    return () => observer.disconnect();
  }, [activeHostsRef]);

  const setIframeElement = useCallback(
    (el: HTMLIFrameElement | null) => {
      const prev = iframeRef.current;
      if (prev && prev !== el) {
        activeHostsRef.current.get(prev)?.dispose();
        activeHostsRef.current.delete(prev);
      }
      iframeRef.current = el;
      if (el && !activeHostsRef.current.has(el)) {
        activeHostsRef.current.set(
          el,
          createChannelHost({
            getContext: () => rpcContextRef.current,
          }),
        );
      }
    },
    [activeHostsRef, createChannelHost],
  );

  const handleIframeLoad = useCallback(
    (event: SyntheticEvent<HTMLIFrameElement>) => {
      const el = event.currentTarget;
      const host = activeHostsRef.current.get(el);
      if (host) {
        host.handleIframeLoad(el.contentWindow ?? null);
      }
      onLoad?.(event);
    },
    [activeHostsRef, onLoad],
  );

  const expectedIframeOrigin = resolved?.expectedOrigin ?? null;
  const isExplicitHttpsEntry = Boolean(
    resolved && !resolved.entryUrl.startsWith("/") && expectedIframeOrigin?.startsWith("https://"),
  );

  useEffect(() => {
    if (!isExplicitHttpsEntry || !expectedIframeOrigin || typeof window === "undefined") {
      return;
    }
    const onMessage = (event: MessageEvent) => {
      const latest = rpcContextRef.current;
      dispatchIframeRpcMessage(event, {
        ...latest,
        iframeWindow: iframeRef.current?.contentWindow ?? null,
        expectedOrigin: expectedIframeOrigin,
      });
    };
    window.addEventListener("message", onMessage);
    return () => {
      window.removeEventListener("message", onMessage);
    };
  }, [expectedIframeOrigin, isExplicitHttpsEntry]);

  const postFieldEntries = useMemo(
    () => (postLaunch ? Object.entries(postLaunch.fields) : []),
    [postLaunch],
  );
  const postLaunchSignature = useMemo(
    () =>
      postSecurity
        ? `${postSecurity.entryUrl}|${postFieldEntries.map(([k, v]) => `${k}=${v}`).join("&")}`
        : "",
    [postFieldEntries, postSecurity],
  );

  useEffect(() => {
    if (!postLaunchSignature || !formRef.current) return;
    formRef.current.submit();
  }, [iframeName, postLaunchSignature]);

  if (!resolved) {
    return <>{fallback}</>;
  }

  if (postLaunch && postSecurity) {
    return (
      <div className={className} data-iframe-track="cross-origin-post">
        <form
          ref={formRef}
          method="POST"
          action={postSecurity.entryUrl}
          target={iframeName}
          className="hidden"
          aria-hidden="true"
        >
          {postFieldEntries.map(([name, value]) => (
            <input key={name} type="hidden" name={name} value={value} />
          ))}
        </form>
        <iframe
          key={`${iframeName}:${postSecurity.entryUrl}`}
          ref={setIframeElement}
          name={iframeName}
          src="about:blank"
          title={title}
          sandbox={effectiveSandbox}
          referrerPolicy="no-referrer"
          onLoad={handleIframeLoad}
          className={frameClassName}
        />
      </div>
    );
  }

  return (
    <div
      className={className}
      data-iframe-track={resolved.isSameOrigin ? "same-origin-strict" : "cross-origin-direct"}
    >
      <iframe
        key={resolved.entryUrl}
        ref={setIframeElement}
        src={resolved.entryUrl}
        title={title}
        sandbox={effectiveSandbox}
        referrerPolicy="no-referrer"
        onLoad={handleIframeLoad}
        className={frameClassName}
      />
    </div>
  );
}
