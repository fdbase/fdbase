import { useEffect, useRef, useState } from 'react';
import { Lock, ShieldAlert } from 'lucide-react';
import type {
  UiBridgeAuditEntry,
  UiBridgeContext,
  UiBridgeWriteProposal,
} from './types';
import { createUiBridgeHost, type UiBridgeHostHandle } from './uiBridge';
import './sandbox-canvas-frame.css';

export interface SandboxCanvasFrameProps {
  title: string;
  srcDoc: string;
  context: UiBridgeContext;
  resolvedTheme?: 'light' | 'dark';
  onReadonlyQuery?: (
    params: Record<string, unknown>,
  ) => Promise<unknown> | unknown;
  onNavRequest?: (
    params: Record<string, unknown>,
  ) => Promise<{ accepted: boolean; target?: string }> | { accepted: boolean; target?: string };
  onApproveWriteProposal?: (proposal: UiBridgeWriteProposal) => void;
  onOpenApprovals?: () => void;
}

type ProposalResolution = 'pending' | 'submitted' | 'dismissed';

interface TrackedProposal {
  proposal: UiBridgeWriteProposal;
  resolution: ProposalResolution;
}

export function SandboxCanvasFrame({
  title,
  srcDoc,
  context,
  resolvedTheme,
  onReadonlyQuery,
  onNavRequest,
  onApproveWriteProposal,
  onOpenApprovals,
}: SandboxCanvasFrameProps) {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const hostRef = useRef<UiBridgeHostHandle | null>(null);
  const [trackedProposal, setTrackedProposal] =
    useState<TrackedProposal | null>(null);
  const [auditLog, setAuditLog] = useState<UiBridgeAuditEntry[]>([]);

  const queryRef = useRef(onReadonlyQuery);
  const navRef = useRef(onNavRequest);
  queryRef.current = onReadonlyQuery;
  navRef.current = onNavRequest;

  const { spaceId, sourceUri, pluginId, slot } = context;

  useEffect(() => {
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
      onProposeWrite: (proposal) => {
        setTrackedProposal({ proposal, resolution: 'pending' });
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
      attributeFilter: ['data-theme'],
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
  }, [pluginId, slot, sourceUri, spaceId]);

  useEffect(() => {
    hostRef.current?.pushThemeUpdate();
  }, [resolvedTheme]);

  const handleSubmitHitl = () => {
    if (!trackedProposal) return;
    onApproveWriteProposal?.(trackedProposal.proposal);
    setTrackedProposal({
      proposal: trackedProposal.proposal,
      resolution: 'submitted',
    });
  };

  const handleDismissHitl = () => {
    if (!trackedProposal) return;
    setTrackedProposal({
      proposal: trackedProposal.proposal,
      resolution: 'dismissed',
    });
  };

  return (
    <div className="sbox-shell">
      <div className="sbox-chrome">
        <div className="sbox-meta">
          <span className="sbox-badge">
            <Lock size={11} strokeWidth={1.75} />
            <span>sandbox=&quot;allow-scripts&quot;</span>
          </span>
          <span className="sbox-badge">@fdbase/ui-bridge</span>
          <span className="sbox-badge">{pluginId}</span>
        </div>
      </div>

      <div className="sbox-frame-wrap">
        <iframe
          ref={iframeRef}
          className="sbox-iframe"
          title={title}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          srcDoc={srcDoc}
          onLoad={() => {
            hostRef.current?.pushThemeUpdate();
          }}
        />
      </div>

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
