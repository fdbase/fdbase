import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Download, Eye, FileText, Lock, ShieldAlert } from 'lucide-react';
import { Select } from '../primitives/Select';
import {
  createUiBridgeHost,
  prepareSandboxCanvasDocument,
  resolveToneThemeTokens,
  SANDBOX_IFRAME_ATTRIBUTE,
  triggerSafeSandboxHtmlDownload,
  type FdbpkgUiBundle,
  type SandboxArtifactDocument,
  type SandboxArtifactFallback,
  type UiBridgeActionEvent,
  type UiBridgeAuditEntry,
  type UiBridgeContext,
  type UiBridgeHostHandle,
  type UiBridgeWriteProposal,
} from './uiBridge';
import './sandbox-canvas-frame.css';

export interface SandboxSafeExportPayload {
  title: string;
  html: string;
  csp: string;
  fallback?: SandboxArtifactFallback;
}

export interface SandboxCanvasFrameProps {
  title: string;
  srcDoc?: string;
  bundle?: FdbpkgUiBundle;
  artifact?: SandboxArtifactDocument;
  initialVersion?: number;
  context: UiBridgeContext;
  resolvedTheme?: 'light' | 'dark';
  onReadonlyQuery?: (
    params: Record<string, unknown>,
  ) => Promise<unknown> | unknown;
  onNavRequest?: (
    params: Record<string, unknown>,
  ) =>
    | Promise<{ accepted: boolean; target?: string }>
    | { accepted: boolean; target?: string };
  onActionEmit?: (event: UiBridgeActionEvent) => Promise<unknown> | unknown;
  onApproveWriteProposal?: (proposal: UiBridgeWriteProposal) => void;
  onOpenApprovals?: () => void;
  onExportSafeHtml?: (payload: SandboxSafeExportPayload) => void;
}

type ProposalResolution = 'pending' | 'submitted' | 'dismissed';
type CanvasViewMode = 'sandbox' | 'fallback';

interface TrackedProposal {
  proposal: UiBridgeWriteProposal;
  resolution: ProposalResolution;
}

const DEFAULT_FRAME_HEIGHT = 292;

export function SandboxCanvasFrame({
  title,
  srcDoc,
  bundle,
  artifact,
  initialVersion,
  context,
  resolvedTheme,
  onReadonlyQuery,
  onNavRequest,
  onActionEmit,
  onApproveWriteProposal,
  onOpenApprovals,
  onExportSafeHtml,
}: SandboxCanvasFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const hostRef = useRef<UiBridgeHostHandle | null>(null);
  const [selectedVersion, setSelectedVersion] = useState<number | undefined>(
    initialVersion ?? artifact?.activeVersion,
  );
  const [viewMode, setViewMode] = useState<CanvasViewMode>('sandbox');
  const [frameHeight, setFrameHeight] = useState<number>(DEFAULT_FRAME_HEIGHT);
  const [trackedProposal, setTrackedProposal] =
    useState<TrackedProposal | null>(null);
  const [auditLog, setAuditLog] = useState<UiBridgeAuditEntry[]>([]);

  const queryRef = useRef(onReadonlyQuery);
  const navRef = useRef(onNavRequest);
  const actionRef = useRef(onActionEmit);
  queryRef.current = onReadonlyQuery;
  navRef.current = onNavRequest;
  actionRef.current = onActionEmit;

  const { spaceId, sourceUri, pluginId, slot } = context;

  useEffect(() => {
    setSelectedVersion(initialVersion ?? artifact?.activeVersion);
  }, [artifact?.artifactId, artifact?.activeVersion, initialVersion]);

  const prepared = useMemo(() => {
    const initialTheme =
      typeof window !== 'undefined' && typeof document !== 'undefined'
        ? resolveToneThemeTokens()
        : undefined;
    return prepareSandboxCanvasDocument({
      title,
      srcDoc,
      bundle,
      artifact,
      selectedVersion,
      initialTheme,
    });
  }, [artifact, bundle, selectedVersion, srcDoc, title]);

  useEffect(() => {
    if (viewMode !== 'sandbox') return;
    const iframe = iframeRef.current;
    if (!iframe) return;

    const host = createUiBridgeHost({
      iframe,
      context: { spaceId, sourceUri, pluginId, slot },
      onReadonlyQuery: (params) => queryRef.current?.(params),
      onNavRequest: (params) =>
        navRef.current
          ? navRef.current(params)
          : { accepted: true, target: String(params.target ?? '') },
      onActionEmit: (event) => actionRef.current?.(event),
      onProposeWrite: (proposal) => {
        setTrackedProposal({ proposal, resolution: 'pending' });
      },
      onResize: ({ height }) => {
        setFrameHeight(height);
      },
      onAuditEvent: (entry) => {
        setAuditLog((prev) => [entry, ...prev].slice(0, 6));
      },
    });
    hostRef.current = host;

    const observer = new MutationObserver(() => {
      host.pushThemeUpdate();
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-theme-pack', 'data-accent'],
    });

    const mq =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)')
        : null;
    const handleSchemeChange = () => {
      host.pushThemeUpdate();
    };
    mq?.addEventListener('change', handleSchemeChange);

    return () => {
      mq?.removeEventListener('change', handleSchemeChange);
      observer.disconnect();
      host.destroy();
      hostRef.current = null;
    };
  }, [pluginId, slot, sourceUri, spaceId, viewMode]);

  useEffect(() => {
    hostRef.current?.pushThemeUpdate();
  }, [resolvedTheme]);

  const versionOptions = useMemo(() => {
    if (!artifact) return [];
    return artifact.versions.map((ver) => ({
      value: String(ver.version),
      label: ver.label?.trim() || `v${ver.version} (${ver.kind.toUpperCase()})`,
    }));
  }, [artifact]);

  const handleSubmitHitl = () => {
    if (!trackedProposal) return;
    onApproveWriteProposal?.(trackedProposal.proposal);
    setTrackedProposal({ proposal: trackedProposal.proposal, resolution: 'submitted' });
  };

  const handleDismissHitl = () => {
    if (!trackedProposal) return;
    setTrackedProposal({ proposal: trackedProposal.proposal, resolution: 'dismissed' });
  };

  const handleExportSafePreview = () => {
    const payload: SandboxSafeExportPayload = {
      title,
      html: prepared.srcDoc,
      csp: prepared.csp,
      fallback: prepared.fallback,
    };
    if (onExportSafeHtml) {
      onExportSafeHtml(payload);
      return;
    }
    triggerSafeSandboxHtmlDownload(title, prepared.srcDoc);
  };

  const frameStyle = { '--sbox-frame-height': `${frameHeight}px` } as CSSProperties;

  return (
    <div className="sbox-shell">
      <div className="sbox-chrome">
        <div className="sbox-meta">
          <span className="sbox-badge">
            <Lock size={11} strokeWidth={1.75} />
            <span>sandbox=&quot;{SANDBOX_IFRAME_ATTRIBUTE}&quot;</span>
          </span>
          <span className="sbox-badge">@fdbase/ui-bridge</span>
          <span className="sbox-badge">{pluginId}</span>
          <span className="sbox-badge">{prepared.modeLabel}</span>
        </div>

        <div className="sbox-controls">
          {artifact && versionOptions.length > 1 ? (
            <Select
              ariaLabel="选择 Artifact 版本"
              className="sbox-version-select"
              value={String(prepared.activeVersion?.version ?? '')}
              onChange={(nextVal) => {
                const parsed = Number(nextVal);
                if (Number.isFinite(parsed)) setSelectedVersion(parsed);
              }}
              options={versionOptions}
            />
          ) : null}

          {prepared.fallback ? (
            <button
              type="button"
              className="sbox-ctrl-btn"
              onClick={() => setViewMode((p) => (p === 'sandbox' ? 'fallback' : 'sandbox'))}
            >
              {viewMode === 'sandbox' ? (
                <><FileText size={13} strokeWidth={1.75} /><span>降级摘要</span></>
              ) : (
                <><Eye size={13} strokeWidth={1.75} /><span>沙箱画布</span></>
              )}
            </button>
          ) : null}

          <button
            type="button"
            className="sbox-ctrl-btn"
            onClick={handleExportSafePreview}
            aria-label="导出安全预览 HTML"
          >
            <Download size={13} strokeWidth={1.75} />
            <span>安全导出</span>
          </button>
        </div>
      </div>

      {prepared.activeVersion?.changeNote ? (
        <div className="sbox-version-note">
          <span>{prepared.activeVersion.changeNote}</span>
          {prepared.fallback ? (
            <span className="sbox-version-meta">
              {prepared.fallback.versionLabel} / 共 {prepared.fallback.totalVersions} 版
            </span>
          ) : null}
        </div>
      ) : null}

      {viewMode === 'fallback' && prepared.fallback ? (
        <div className="sbox-fallback-card" role="region" aria-label="零 WebView 降级元数据">
          <div className="sbox-fallback-head">
            <span className="sbox-fallback-title">{prepared.fallback.title}</span>
            <span className="sbox-badge">{prepared.fallback.previewPolicy}</span>
          </div>
          <p className="sbox-fallback-summary">{prepared.fallback.summary}</p>
          <pre className="sbox-fallback-md selectable">
            {prepared.fallback.markdown}
          </pre>
        </div>
      ) : (
        <div className="sbox-frame-wrap">
          <iframe
            ref={iframeRef}
            className="sbox-iframe"
            style={frameStyle}
            title={title}
            sandbox={SANDBOX_IFRAME_ATTRIBUTE}
            referrerPolicy="no-referrer"
            srcDoc={prepared.srcDoc}
            onLoad={() => {
              hostRef.current?.pushThemeUpdate();
            }}
          />
        </div>
      )}

      {trackedProposal ? (
        <div className="sbox-hitl-banner" role="status">
          <div className="sbox-hitl-head">
            <span className="sbox-hitl-title">
              <ShieldAlert size={14} strokeWidth={1.75} />
              <span>宿主 HITL 写审批拦截</span>
            </span>
            <span className="sbox-badge">
              {trackedProposal.proposal.proposalId}
            </span>
          </div>
          <p className="sbox-hitl-summary">
            {trackedProposal.proposal.summary}（目标：
            <code>{trackedProposal.proposal.targetUri}</code>）
          </p>
          <pre className="sbox-hitl-payload selectable">
            {JSON.stringify(trackedProposal.proposal.payload, null, 2)}
          </pre>
          <div className="sbox-hitl-actions">
            {trackedProposal.resolution === 'pending' ? (
              <>
                <button
                  type="button"
                  className="ext-action-btn"
                  onClick={handleDismissHitl}
                >
                  驳回提案
                </button>
                <button
                  type="button"
                  className="ext-action-btn is-primary"
                  onClick={handleSubmitHitl}
                >
                  转入 HITL 审批队列
                </button>
                {onOpenApprovals ? (
                  <button
                    type="button"
                    className="ext-action-btn"
                    onClick={onOpenApprovals}
                  >
                    前往审批中心
                  </button>
                ) : null}
              </>
            ) : trackedProposal.resolution === 'submitted' ? (
              <>
                <span className="sbox-hitl-status">
                  已登记至宿主 HITL 审批队列（插件未直接执行写入）
                </span>
                {onOpenApprovals ? (
                  <button
                    type="button"
                    className="ext-action-btn is-primary"
                    onClick={onOpenApprovals}
                  >
                    前往审批中心
                  </button>
                ) : null}
              </>
            ) : (
              <span className="sbox-hitl-status is-rejected">
                已由宿主驳回该写提案
              </span>
            )}
          </div>
        </div>
      ) : null}

      {auditLog.length > 0 ? (
        <div className="sbox-audit-list" aria-label="UI Bridge RPC 审计记录">
          <span className="sbox-audit-title">
            @fdbase/ui-bridge 宿主审计流（最新 {auditLog.length} 条）
          </span>
          {auditLog.map((item) => (
            <div key={item.id} className="sbox-audit-row">
              <div className="sbox-audit-left">
                <span className="sbox-audit-method">{item.method}</span>
                <span
                  className={`sbox-audit-detail${
                    item.status === 'forbidden' || item.status === 'error'
                      ? ' is-forbidden'
                      : item.status === 'pending_hitl'
                        ? ' is-pending'
                        : ''
                  }`}
                >
                  {item.code !== undefined ? `[${item.code}] ` : ''}
                  {item.detail}
                </span>
              </div>
              <span className="sbox-audit-time">{item.timestamp}</span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}
