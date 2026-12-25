import { AlertTriangle, Download, ExternalLink, RefreshCw } from "lucide-react";
import { Component, type ReactNode, useCallback, useEffect, useMemo, useState } from "react";

import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { ToneSegmentedControl } from "@/components/ui/segmented-control";
import { ToneSkeleton } from "@/components/ui/skeleton";
import {
  type CollabTicketRole,
  type ScopedFileTicketMode,
  issueCollabTicket,
  issueScopedFileTicket,
} from "@/lib/api-kb";
import { isAbortError, requestJSON } from "@/lib/http";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { validateSessionEndpoint } from "@/shell/iframe-security";
import { type ShellSlotEntry, useShellCapabilities } from "@/shell/plugin-registry";
import { SandboxedSlotIframe, type SandboxedSlotPostLaunch } from "@/shell/SandboxedSlotIframe";
import {
  getPreviewTabSlotTitle,
  isSafePreviewStreamUrl,
  parsePreviewTabMeta,
  resolvePreviewSlotPluginId,
} from "./preview-slot-utils";

export interface SpacesPluginPreviewPaneProps {
  slot: ShellSlotEntry;
  spaceSlug: string;
  relPath: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256?: string;
  fdbUri: string;
  canWrite?: boolean;
  downloadUrl: string;
  onNavigateUri?: FdbNavigateHandler;
  onFallbackToOriginal?: () => void;
}

interface SessionEndpointResponse {
  preview_stream_url?: string;
  action_url?: string;
  access_token?: string;
  access_token_ttl?: number | string;
  engine_origin?: string;
  entry_url?: string;
}

type ResolvedPreviewLaunch =
  | { kind: "stream_pdf"; streamUrl: string }
  | { kind: "iframe_post"; postLaunch: SandboxedSlotPostLaunch }
  | { kind: "iframe_direct"; entryUrl: string };

interface PreviewPaneErrorState {
  message: string;
  technicalDetail?: string;
}

class PluginPreviewErrorBoundary extends Component<
  { errorMessage: string; fallbackLabel: string; onFallback?: () => void; children: ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  render() {
    if (this.state.hasError) {
      return (
        <ToneCard
          variant="subtle"
          radius="md"
          role="alert"
          className="flex min-h-[260px] flex-1 flex-col items-center justify-center gap-3 border border-[var(--tone-danger-border)] p-6 text-center"
        >
          <AlertTriangle
            className="h-5 w-5 text-[var(--tone-danger)]"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
          <p className="text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
            {this.props.errorMessage}
          </p>
          {this.props.onFallback && (
            <ToneButton variant="secondary" size="sm" onClick={this.props.onFallback}>
              {this.props.fallbackLabel}
            </ToneButton>
          )}
        </ToneCard>
      );
    }
    return this.props.children;
  }
}

export function SpacesPluginPreviewPane({
  slot,
  spaceSlug,
  relPath,
  fileName,
  mimeType,
  sizeBytes,
  sha256,
  fdbUri,
  canWrite = false,
  downloadUrl,
  onNavigateUri,
  onFallbackToOriginal,
}: SpacesPluginPreviewPaneProps) {
  const { locale, toneLocale, t } = useI18n();
  const isZh = toneLocale === "zh";
  const { allowedEntryOrigins } = useShellCapabilities();

  const meta = useMemo(() => parsePreviewTabMeta(slot), [slot]);
  const slotTitle = useMemo(() => getPreviewTabSlotTitle(slot, isZh), [isZh, slot]);
  const pluginId = useMemo(() => resolvePreviewSlotPluginId(slot), [slot]);

  const supportsView = meta.modes.length === 0 || meta.modes.includes("view");
  const supportsEdit = canWrite && meta.modes.includes("edit");
  const canToggleMode = supportsView && supportsEdit && meta.renderMode === "iframe";
  const defaultAccessMode: "view" | "edit" = !supportsView && supportsEdit ? "edit" : "view";

  const [accessModeState, setAccessModeState] = useState<{
    key: string;
    mode: "view" | "edit";
  }>({ key: `${slot.id}:${relPath}`, mode: defaultAccessMode });
  const modeScopeKey = `${slot.id}:${relPath}`;
  const activeMode: "view" | "edit" =
    accessModeState.key === modeScopeKey ? accessModeState.mode : defaultAccessMode;
  const ticketMode: ScopedFileTicketMode = activeMode === "edit" && canWrite ? "write" : "read";

  const [retryTick, setRetryTick] = useState(0);
  const [pdfFrameFailedKey, setPdfFrameFailedKey] = useState<string | null>(null);
  const [launchState, setLaunchState] = useState<{
    key: string;
    launch: ResolvedPreviewLaunch | null;
    error: PreviewPaneErrorState | null;
  }>({ key: "", launch: null, error: null });

  const isLocalCustomRenderer = Boolean(typeof slot.render === "function" || slot.component);
  const effectiveRenderMode =
    meta.renderMode ?? (slot.entryUrl || meta.sessionEndpoint ? "iframe" : ("stream_pdf" as const));

  const requestKey = `${spaceSlug}:${relPath}:${slot.id}:${effectiveRenderMode}:${ticketMode}:${retryTick}`;

  const handleRequestResourceSession = useCallback(
    async (params: { mode?: "read" | "write"; ttlSeconds?: number }) => {
      const requestedMode: ScopedFileTicketMode =
        params.mode === "write" && canWrite ? "write" : "read";
      return issueScopedFileTicket(spaceSlug, {
        rel_path: relPath,
        plugin_id: pluginId,
        mode: requestedMode,
        ...(typeof params.ttlSeconds === "number" ? { ttl_seconds: params.ttlSeconds } : {}),
      });
    },
    [canWrite, pluginId, relPath, spaceSlug],
  );

  const handleRequestCollabTicket = useCallback(
    async (params: { role?: CollabTicketRole; ttlSeconds?: number }) => {
      const requestedRole: CollabTicketRole =
        params.role === "viewer"
          ? "viewer"
          : params.role === "editor"
            ? canWrite
              ? "editor"
              : "viewer"
            : "auto";
      return issueCollabTicket(spaceSlug, {
        rel_path: relPath,
        plugin_id: pluginId,
        role: requestedRole,
        ...(typeof params.ttlSeconds === "number" ? { ttl_seconds: params.ttlSeconds } : {}),
      });
    },
    [canWrite, pluginId, relPath, spaceSlug],
  );

  const iframeRpcContext = useMemo(
    () => ({
      locale,
      spaceSlug,
      file: {
        spaceSlug,
        relPath,
        fdbUri,
        fileName,
        mimeType,
        sha256,
        canWrite,
      },
      onNavigateUri,
      onRequestResourceSession: handleRequestResourceSession,
      onRequestCollabTicket: handleRequestCollabTicket,
    }),
    [
      canWrite,
      fdbUri,
      fileName,
      handleRequestCollabTicket,
      handleRequestResourceSession,
      locale,
      mimeType,
      onNavigateUri,
      relPath,
      sha256,
      spaceSlug,
    ],
  );

  const isDirectIframe = Boolean(
    !isLocalCustomRenderer &&
    effectiveRenderMode === "iframe" &&
    !meta.sessionEndpoint &&
    slot.entryUrl,
  );
  const directIframeLaunch: ResolvedPreviewLaunch | null = useMemo(
    () =>
      isDirectIframe && slot.entryUrl ? { kind: "iframe_direct", entryUrl: slot.entryUrl } : null,
    [isDirectIframe, slot.entryUrl],
  );

  useEffect(() => {
    if (isLocalCustomRenderer || isDirectIframe) return;

    let active = true;
    const controller = new AbortController();

    async function preparePreview() {
      try {
        const ticketRes = await issueScopedFileTicket(
          spaceSlug,
          {
            rel_path: relPath,
            plugin_id: pluginId,
            mode: effectiveRenderMode === "stream_pdf" ? "read" : ticketMode,
          },
          { signal: controller.signal },
        );
        if (!active) return;

        let sessionRes: SessionEndpointResponse | null = null;
        if (meta.sessionEndpoint) {
          const safeEndpoint = validateSessionEndpoint(meta.sessionEndpoint);
          if (!safeEndpoint) {
            setLaunchState({
              key: requestKey,
              launch: null,
              error: {
                message: t("vault.preview.invalidEndpoint"),
              },
            });
            return;
          }
          sessionRes = await requestJSON<SessionEndpointResponse>(
            safeEndpoint,
            {
              method: "POST",
              body: JSON.stringify({
                ticket: ticketRes.ticket,
                mode: effectiveRenderMode === "stream_pdf" ? "view" : activeMode,
                space_slug: spaceSlug,
                rel_path: relPath,
                filename: fileName,
                mime_type: ticketRes.mime_type || mimeType,
                sha256: ticketRes.sha256 || sha256 || "",
                stream_url: ticketRes.stream_url,
                preview_upload_url: ticketRes.preview_upload_url,
                preview_stream_url: ticketRes.preview_stream_url,
              }),
            },
            { signal: controller.signal },
          );
          if (!active) return;
        }

        if (effectiveRenderMode === "stream_pdf") {
          const candidateUrl = sessionRes?.preview_stream_url || ticketRes.preview_stream_url;
          if (!isSafePreviewStreamUrl(candidateUrl)) {
            setLaunchState({
              key: requestKey,
              launch: null,
              error: {
                message: t("vault.preview.invalidStreamUrl"),
              },
            });
            return;
          }
          setLaunchState({
            key: requestKey,
            launch: { kind: "stream_pdf", streamUrl: candidateUrl },
            error: null,
          });
          return;
        }

        const actionUrl = typeof sessionRes?.action_url === "string" ? sessionRes.action_url : "";
        if (actionUrl) {
          const fields: Record<string, string> = {};
          if (typeof sessionRes?.access_token === "string" && sessionRes.access_token) {
            fields.access_token = sessionRes.access_token;
          }
          if (sessionRes?.access_token_ttl !== undefined && sessionRes.access_token_ttl !== null) {
            fields.access_token_ttl = String(sessionRes.access_token_ttl);
          }
          setLaunchState({
            key: requestKey,
            launch: {
              kind: "iframe_post",
              postLaunch: {
                actionUrl,
                fields,
                engineOrigin:
                  typeof sessionRes?.engine_origin === "string"
                    ? sessionRes.engine_origin
                    : undefined,
              },
            },
            error: null,
          });
          return;
        }

        const directUrl =
          (typeof sessionRes?.entry_url === "string" && sessionRes.entry_url.trim()) ||
          slot.entryUrl ||
          "";
        if (directUrl) {
          setLaunchState({
            key: requestKey,
            launch: { kind: "iframe_direct", entryUrl: directUrl },
            error: null,
          });
          return;
        }

        setLaunchState({
          key: requestKey,
          launch: null,
          error: {
            message: t("vault.preview.noSession"),
          },
        });
      } catch (err: unknown) {
        if (!active || isAbortError(err)) return;
        const formatted = formatHumanError(err, t, "humanError.unknown");
        setLaunchState({
          key: requestKey,
          launch: null,
          error: {
            message: formatted.message,
            technicalDetail: formatted.technicalDetail,
          },
        });
      }
    }

    void preparePreview();
    return () => {
      active = false;
      controller.abort();
    };
  }, [
    activeMode,
    effectiveRenderMode,
    fileName,
    isDirectIframe,
    isLocalCustomRenderer,
    meta.sessionEndpoint,
    mimeType,
    pluginId,
    relPath,
    requestKey,
    sha256,
    slot.entryUrl,
    spaceSlug,
    t,
    ticketMode,
  ]);

  if (isLocalCustomRenderer) {
    const SlotComponent = slot.component;
    return (
      <PluginPreviewErrorBoundary
        errorMessage={t("vault.preview.boundaryError")}
        fallbackLabel={t("vault.preview.backToOriginal")}
        onFallback={onFallbackToOriginal}
      >
        <div
          data-shell-slot="space.previewTab"
          data-slot-id={slot.id}
          className="flex min-h-[360px] flex-1 flex-col"
        >
          {typeof slot.render === "function" ? (
            slot.render({
              spaceSlug,
              relPath,
              fileName,
              mimeType,
              sizeBytes,
              sha256,
              fdbUri,
              canWrite,
              downloadUrl,
              isZh,
              onNavigateUri,
            })
          ) : SlotComponent ? (
            <SlotComponent />
          ) : null}
        </div>
      </PluginPreviewErrorBoundary>
    );
  }

  const isLoading = !directIframeLaunch && launchState.key !== requestKey;
  const activeLaunch = directIframeLaunch ?? (!isLoading ? launchState.launch : null);
  const activeError = directIframeLaunch ? null : !isLoading ? launchState.error : null;

  const renderUnavailableCard = (failure: PreviewPaneErrorState) => (
    <ToneCard
      variant="subtle"
      radius="md"
      role="alert"
      data-shell-slot="space.previewTab"
      data-slot-id={slot.id}
      className="flex min-h-[320px] flex-1 flex-col items-center justify-center gap-3 border border-[var(--tone-warning-border)] p-6 text-center"
    >
      <AlertTriangle
        className="h-5 w-5 text-[var(--tone-warning)]"
        strokeWidth={TONE_ICON_STROKE}
        absoluteStrokeWidth
      />
      <div className="space-y-1">
        <h4 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
          {t("vault.preview.unableToLoad")}
        </h4>
        <p className="max-w-md text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
          {failure.message}
        </p>
      </div>
      <div className="flex flex-wrap items-center justify-center gap-2">
        <ToneButton variant="secondary" size="sm" onClick={() => setRetryTick((n) => n + 1)}>
          <RefreshCw className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          {t("vault.preview.retry")}
        </ToneButton>
        {onFallbackToOriginal && (
          <ToneButton variant="ghost" size="sm" onClick={onFallbackToOriginal}>
            {t("vault.preview.backToOriginal")}
          </ToneButton>
        )}
        {downloadUrl && (
          <ToneButton
            variant="ghost"
            size="sm"
            render={<a href={downloadUrl} download={fileName} />}
          >
            <Download className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("vault.download")}
          </ToneButton>
        )}
      </div>
      {failure.technicalDetail && (
        <div className="w-full max-w-md text-left">
          <ToneL2Disclosure
            label={t("vault.preview.technicalDetails")}
            copyValue={failure.technicalDetail}
            locale={toneLocale}
          >
            <p className="break-words font-mono text-[length:var(--tone-text-caption)] text-[var(--tone-ink-secondary)]">
              {failure.technicalDetail}
            </p>
          </ToneL2Disclosure>
        </div>
      )}
    </ToneCard>
  );

  if (isLoading) {
    return (
      <div
        role="status"
        aria-busy="true"
        data-shell-slot="space.previewTab"
        data-slot-id={slot.id}
        className="flex min-h-[360px] flex-1 flex-col gap-3 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4"
      >
        <div className="flex items-center justify-between">
          <ToneSkeleton className="h-5 w-40" rounded="md" />
          <ToneSkeleton className="h-5 w-20" rounded="md" />
        </div>
        <ToneSkeleton className="min-h-[320px] w-full flex-1" rounded="md" />
      </div>
    );
  }

  if (activeError || !activeLaunch) {
    return renderUnavailableCard(
      activeError ?? {
        message: t("vault.preview.unavailable"),
      },
    );
  }

  if (activeLaunch.kind === "stream_pdf") {
    const streamUrl = activeLaunch.streamUrl;
    if (pdfFrameFailedKey === requestKey) {
      return renderUnavailableCard({
        message: t("vault.preview.browserNoEmbed"),
      });
    }
    return (
      <div
        data-shell-slot="space.previewTab"
        data-slot-id={slot.id}
        data-preview-render-mode="stream_pdf"
        className="flex flex-1 flex-col gap-2"
      >
        <div className="overflow-hidden rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]/50">
          <iframe
            key={streamUrl}
            src={streamUrl}
            title={`${slotTitle} - ${fileName}`}
            referrerPolicy="no-referrer"
            onError={() => setPdfFrameFailedKey(requestKey)}
            className="h-[560px] w-full border-0 bg-[var(--tone-bg-surface)]"
          />
        </div>
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          <ToneButton variant="ghost" size="xs" onClick={() => setRetryTick((n) => n + 1)}>
            <RefreshCw className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("vault.preview.refresh")}
          </ToneButton>
          <ToneButton
            variant="ghost"
            size="xs"
            render={<a href={streamUrl} target="_blank" rel="noopener noreferrer" />}
          >
            <ExternalLink
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            {t("vault.ext.openInNewTab")}
          </ToneButton>
        </div>
      </div>
    );
  }

  const securityBlockedFallback = renderUnavailableCard({
    message: t("vault.preview.originBlocked"),
  });

  return (
    <div
      data-shell-slot="space.previewTab"
      data-slot-id={slot.id}
      data-preview-render-mode="iframe"
      className="flex flex-1 flex-col gap-2"
    >
      {canToggleMode && (
        <div className="flex items-center justify-end">
          <ToneSegmentedControl
            size="sm"
            aria-label={t("vault.preview.switchModeAria")}
            value={activeMode}
            onChange={(nextMode) => setAccessModeState({ key: modeScopeKey, mode: nextMode })}
            options={[
              { value: "view", label: t("vault.preview.modeView") },
              { value: "edit", label: t("vault.preview.modeEdit") },
            ]}
          />
        </div>
      )}
      <SandboxedSlotIframe
        entryUrl={activeLaunch.kind === "iframe_direct" ? activeLaunch.entryUrl : undefined}
        postLaunch={activeLaunch.kind === "iframe_post" ? activeLaunch.postLaunch : undefined}
        title={`${slotTitle} - ${fileName}`}
        allowedOrigins={allowedEntryOrigins}
        sandboxPolicy="auto"
        rpcContext={iframeRpcContext}
        className="flex min-h-[560px] flex-1 flex-col overflow-hidden rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]"
        frameClassName="min-h-[560px] w-full flex-1 border-0"
        fallback={securityBlockedFallback}
      />
    </div>
  );
}
