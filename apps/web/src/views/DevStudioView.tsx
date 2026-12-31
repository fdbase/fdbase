import { useMemo, useState, type KeyboardEvent } from 'react';
import {
  Activity,
  CheckCircle2,
  Clock,
  KeyRound,
  Layers,
  MessageSquare,
  Play,
  Plug,
  Plus,
  RefreshCw,
  Shield,
  ShieldAlert,
  Terminal,
  X,
  XCircle,
} from 'lucide-react';
import type {
  ChannelCardStatus,
  ChannelProviderKind,
  ConnectorStatus,
  ConnectorSyncStatus,
  DevStudioProbeKind,
  FitoutAssetKind,
  FitoutInstallStatus,
} from '../api/devstudio';
import { useDevStudio } from '../hooks/useDevStudio';
import {
  ActionTooltip,
  BaseSwitch,
  ModalDialog,
  PageFrame,
  Select,
} from '../primitives';
import { useAppState } from '../state/app-store';
import './devstudio.css';

export interface DevStudioViewProps {
  rosterCollapsed?: boolean;
}

type DevStudioTab = 'connectors' | 'channels' | 'probes';

type DevStudioModalState =
  | { kind: 'none' }
  | {
      kind: 'create_connector';
      name: string;
      connectorKind: string;
      pluginId: string;
      rateLimitRpmText: string;
      requireWritebackApproval: boolean;
      configJsonText: string;
    }
  | {
      kind: 'create_binding';
      providerKind: ChannelProviderKind;
      displayName: string;
      externalChatId: string;
      signingSecret: string;
    };

const CONNECTOR_STATUS_LABELS: Record<ConnectorStatus, string> = {
  active: '运行中',
  paused: '已暂停',
  error: '异常',
};

const SYNC_STATUS_LABELS: Record<ConnectorSyncStatus, string> = {
  succeeded: '防回环正常',
  blocked_antiloop: '防回环已拦截',
  rate_limited: '限流保护中',
  pending_approval: '写回待审批',
  failed: '同步失败',
};

const PROVIDER_KIND_LABELS: Record<ChannelProviderKind, string> = {
  feishu: '飞书 (Feishu)',
  wecom: '企业微信 (WeCom)',
  email: '邮件 (Email)',
  webhook: 'Webhook',
  custom: '自定义',
};

const PROVIDER_KIND_OPTIONS = [
  { value: 'feishu', label: '飞书 (Feishu)' },
  { value: 'wecom', label: '企业微信 (WeCom)' },
  { value: 'email', label: '邮件 (Email)' },
  { value: 'webhook', label: 'Webhook' },
  { value: 'custom', label: '自定义 (Custom)' },
];

const CARD_STATUS_LABELS: Record<ChannelCardStatus, string> = {
  sent: '待响应',
  approved: '已批准',
  rejected: '已拒绝',
  expired: '已过期',
};

const FITOUT_KIND_LABELS: Record<FitoutAssetKind, string> = {
  template: '模板包',
  theme: '主题包',
  fitout: '精装包',
};

const FITOUT_STATUS_LABELS: Record<FitoutInstallStatus, string> = {
  installed: '已安装',
  upgraded: '已升级',
  rolled_back: '已回滚',
  failed: '失败',
};

const PROBE_KIND_OPTIONS = [
  { value: 'manifest', label: 'manifest · 扩展清单校验' },
  { value: 'webhook_signature', label: 'webhook_signature · 签名验真' },
  { value: 'wire_frame', label: 'wire_frame · Wire v2 帧校验' },
  { value: 'fitout_preview', label: 'fitout_preview · Fitout 合并预览' },
];

const PROBE_DEFAULT_PAYLOADS: Record<DevStudioProbeKind, string> = {
  manifest: JSON.stringify(
    {
      schema_version: 'fdbase.ext/v2',
      id: 'com.fdbase.sample-connector',
      slug: 'sample-connector',
      version: '1.0.0',
      name: { 'zh-CN': '示例连接器' },
      license: 'Apache-2.0',
      runtime: { tier: 'sidecar', transport: 'reverse_ws' },
    },
    null,
    2,
  ),
  webhook_signature: JSON.stringify(
    {
      event_id: 'evt_probe_001',
      timestamp: 1735600000,
      action: 'approve',
    },
    null,
    2,
  ),
  wire_frame: JSON.stringify(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'plugin.health',
      params: {},
    },
    null,
    2,
  ),
  fitout_preview: JSON.stringify(
    {
      pack_id: 'fitout-demo',
      name: '示例精装包',
      version: '1.1.0',
      asset_kind: 'fitout',
      theme_tokens: { '--accent': 'oklch(0.62 0.14 250)' },
      config_json: { locale: 'zh-CN' },
    },
    null,
    2,
  ),
};

function isImeComposing(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${m}-${d} ${hh}:${mm}:${ss}`;
}

function parseJsonSafe(raw: string, fallback: unknown): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return fallback;
  }
}

export function DevStudioView({ rosterCollapsed }: DevStudioViewProps) {
  const { spaces, activeSpaceId, setActiveSpaceId } = useAppState();
  const [activeTab, setActiveTab] = useState<DevStudioTab>('connectors');
  const [modal, setModal] = useState<DevStudioModalState>({ kind: 'none' });

  const [probeKind, setProbeKind] = useState<DevStudioProbeKind>('manifest');
  const [probePayloadText, setProbePayloadText] = useState<string>(
    PROBE_DEFAULT_PAYLOADS.manifest,
  );
  const [signatureHeader, setSignatureHeader] = useState<string>('');
  const [testSecret, setTestSecret] = useState<string>('');

  const ds = useDevStudio(activeSpaceId);
  const busy = ds.phase !== 'idle';

  const spaceOptions = useMemo(
    () => spaces.map((s) => ({ value: s.id, label: s.name })),
    [spaces],
  );

  const handleEnterSubmit = (
    event: KeyboardEvent<HTMLInputElement>,
    submit: () => void,
  ) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      submit();
    }
  };

  const openCreateConnectorModal = () => {
    setModal({
      kind: 'create_connector',
      name: '',
      connectorKind: 'crm_sync',
      pluginId: 'core.connectors',
      rateLimitRpmText: '60',
      requireWritebackApproval: true,
      configJsonText: '{}',
    });
  };

  const openCreateBindingModal = () => {
    setModal({
      kind: 'create_binding',
      providerKind: 'feishu',
      displayName: '',
      externalChatId: '',
      signingSecret: '',
    });
  };

  const handleCreateConnectorSubmit = async () => {
    if (modal.kind !== 'create_connector' || !activeSpaceId) return;
    const name = modal.name.trim();
    const connectorKind = modal.connectorKind.trim();
    const pluginId = modal.pluginId.trim();
    if (!name || !connectorKind || !pluginId) return;

    const parsedRpm = Number.parseInt(modal.rateLimitRpmText.trim(), 10);
    const rateLimitRpm =
      Number.isFinite(parsedRpm) && parsedRpm > 0 ? parsedRpm : 60;

    await ds.createConnector({
      space_id: activeSpaceId,
      name,
      connector_kind: connectorKind,
      plugin_id: pluginId,
      rate_limit_rpm: rateLimitRpm,
      require_writeback_approval: modal.requireWritebackApproval,
      config_json: parseJsonSafe(modal.configJsonText, {}),
    });
    setModal({ kind: 'none' });
  };

  const handleCreateBindingSubmit = async () => {
    if (modal.kind !== 'create_binding' || !activeSpaceId) return;
    const displayName = modal.displayName.trim();
    const externalChatId = modal.externalChatId.trim();
    if (!displayName || !externalChatId) return;

    await ds.createBinding({
      space_id: activeSpaceId,
      provider_kind: modal.providerKind,
      display_name: displayName,
      external_chat_id: externalChatId,
      signing_secret: modal.signingSecret.trim() || null,
    });
    setModal({ kind: 'none' });
  };

  const handleProbeKindChange = (nextVal: string) => {
    const nextKind = nextVal as DevStudioProbeKind;
    setProbeKind(nextKind);
    setProbePayloadText(PROBE_DEFAULT_PAYLOADS[nextKind]);
  };

  const handleRunProbeSubmit = async () => {
    if (!activeSpaceId) return;
    await ds.runProbe({
      space_id: activeSpaceId,
      probe_kind: probeKind,
      payload_json: parseJsonSafe(probePayloadText, {}),
      signature_header: signatureHeader.trim() || null,
      test_secret: testSecret.trim() || null,
    });
  };

  return (
    <PageFrame
      className={`ds-page${rosterCollapsed ? ' is-wide' : ''}`}
      title={
        <div className="ds-toolbar-left">
          {spaceOptions.length > 0 && activeSpaceId ? (
            <Select
              ariaLabel="选择空间"
              className="ds-space-select"
              value={activeSpaceId}
              onChange={(val) => setActiveSpaceId(val)}
              options={spaceOptions}
            />
          ) : null}

          <div
            className="ds-segmented"
            role="tablist"
            aria-label="开发者工作台分区"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'connectors'}
              className={`ds-segmented-btn${activeTab === 'connectors' ? ' is-active' : ''}`}
              onClick={() => setActiveTab('connectors')}
            >
              <Plug size={13} strokeWidth={1.75} />
              <span>连接器与防回环</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'channels'}
              className={`ds-segmented-btn${activeTab === 'channels' ? ' is-active' : ''}`}
              onClick={() => setActiveTab('channels')}
            >
              <MessageSquare size={13} strokeWidth={1.75} />
              <span>渠道与审批卡</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'probes'}
              className={`ds-segmented-btn${activeTab === 'probes' ? ' is-active' : ''}`}
              onClick={() => setActiveTab('probes')}
            >
              <Terminal size={13} strokeWidth={1.75} />
              <span>契约调试台</span>
            </button>
          </div>
        </div>
      }
      actions={
        <div className="ds-toolbar-right">
          <ActionTooltip label="刷新数据">
            <button
              type="button"
              className="ds-icon-btn"
              aria-label="刷新数据"
              disabled={busy || !activeSpaceId}
              onClick={() => void ds.refresh()}
            >
              <RefreshCw size={14} strokeWidth={1.75} />
            </button>
          </ActionTooltip>

          {activeTab === 'connectors' ? (
            <button
              type="button"
              className="ds-btn-primary"
              disabled={!activeSpaceId || busy}
              onClick={openCreateConnectorModal}
            >
              <Plus size={14} strokeWidth={2} />
              <span>新建连接器</span>
            </button>
          ) : activeTab === 'channels' ? (
            <button
              type="button"
              className="ds-btn-primary"
              disabled={!activeSpaceId || busy}
              onClick={openCreateBindingModal}
            >
              <Plus size={14} strokeWidth={2} />
              <span>新建渠道绑定</span>
            </button>
          ) : (
            <button
              type="button"
              className="ds-btn-primary"
              disabled={!activeSpaceId || busy}
              onClick={() => void handleRunProbeSubmit()}
            >
              <Play size={14} strokeWidth={2} />
              <span>{ds.phase === 'running' ? '探测中…' : '运行契约探测'}</span>
            </button>
          )}
        </div>
      }
    >
      <div className="ds-content">
        {ds.error ? (
          <div className="ds-banner-error" role="alert">
            <span>{ds.error}</span>
            <button
              type="button"
              className="ds-btn-secondary"
              onClick={ds.clearError}
            >
              关闭
            </button>
          </div>
        ) : null}

        {ds.notice ? (
          <div className="ds-banner-notice" role="status">
            <span>{ds.notice}</span>
            <button
              type="button"
              className="ds-icon-btn"
              aria-label="关闭提示"
              onClick={ds.clearNotice}
            >
              <X size={13} strokeWidth={1.75} />
            </button>
          </div>
        ) : null}

        {!activeSpaceId ? (
          <div className="ds-empty-state">
            <Terminal size={28} strokeWidth={1.5} />
            <p className="ds-empty-title">请先选择一个工作空间</p>
          </div>
        ) : activeTab === 'connectors' ? (
          /* Tab 1: Connectors & Anti-Loop */
          <section className="ds-section" aria-label="连接器与防回环列表">
            <header className="ds-section-header">
              <div className="ds-section-heading">
                <h2 className="ds-section-title">
                  外部连接器（
                  <span className="tabular-nums">{ds.connectors.length}</span>）
                </h2>
                <p className="ds-section-desc">
                  管理双向同步游标、RPM 限流阈值、写回 HITL 审批门控与防回环回声令牌。
                </p>
              </div>
            </header>

            {ds.connectors.length === 0 ? (
              <div className="ds-empty-state">
                <Plug size={28} strokeWidth={1.5} />
                <p className="ds-empty-title">暂无外部连接器</p>
                <p className="ds-empty-desc">
                  点击右上角「新建连接器」接入外部业务系统，并启用防回环与写回审批护栏。
                </p>
              </div>
            ) : (
              <div className="ds-card-grid" role="list">
                {ds.connectors.map((conn) => {
                  const syncStatus = conn.last_sync_status;
                  const antiloopLabel = syncStatus
                    ? SYNC_STATUS_LABELS[syncStatus]
                    : '防回环守护就绪';
                  const antiloopTone =
                    syncStatus === 'blocked_antiloop' ||
                    syncStatus === 'rate_limited' ||
                    syncStatus === 'pending_approval'
                      ? 'is-attention'
                      : syncStatus === 'failed'
                        ? 'is-danger'
                        : 'is-ok';

                  return (
                    <article
                      key={conn.id}
                      className="ds-card"
                      role="listitem"
                    >
                      <div className="ds-card-top">
                        <div className="ds-card-identity">
                          <span className="ds-card-title">{conn.name}</span>
                          <span className="ds-mono-chip">
                            {conn.connector_kind}
                          </span>
                        </div>
                        <span className={`ds-status-pill is-${conn.status}`}>
                          {CONNECTOR_STATUS_LABELS[conn.status]}
                        </span>
                      </div>

                      <div className="ds-meta-row">
                        <span className="ds-meta-pill">
                          插件：{conn.plugin_id}
                        </span>
                        <span className="ds-meta-pill tabular-nums">
                          <Activity size={11} strokeWidth={1.75} />
                          <span>{conn.rate_limit_rpm} RPM</span>
                        </span>
                        {conn.require_writeback_approval ? (
                          <span className="ds-hitl-pill">
                            <Shield size={11} strokeWidth={2} />
                            <span>HITL 写回审批</span>
                          </span>
                        ) : (
                          <span className="ds-meta-pill">直写模式</span>
                        )}
                        <span className={`ds-status-pill ${antiloopTone}`}>
                          <ShieldAlert size={11} strokeWidth={1.75} />
                          <span>{antiloopLabel}</span>
                        </span>
                      </div>

                      <div className="ds-card-footer">
                        <span className="ds-time-label tabular-nums">
                          <Clock size={11} strokeWidth={1.75} />
                          <span>
                            最近同步：{formatDateTime(conn.last_synced_at)}
                          </span>
                        </span>
                        <span className="ds-mono-inline">
                          {conn.id.slice(0, 8)}
                        </span>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        ) : activeTab === 'channels' ? (
          /* Tab 2: Channel Bindings & Interactive Approval Cards (imcard) */
          <div className="ds-two-col">
            <section className="ds-panel" aria-label="渠道绑定列表">
              <header className="ds-section-header">
                <div className="ds-section-heading">
                  <h2 className="ds-section-title">
                    渠道绑定（
                    <span className="tabular-nums">{ds.bindings.length}</span>）
                  </h2>
                  <p className="ds-section-desc">
                    支持 Feishu、WeCom、Email 与 Webhook；签名密钥仅写不回显。
                  </p>
                </div>
              </header>

              {ds.bindings.length === 0 ? (
                <div className="ds-empty-state">
                  <MessageSquare size={26} strokeWidth={1.5} />
                  <p className="ds-empty-title">暂无渠道绑定</p>
                  <p className="ds-empty-desc">
                    点击右上角「新建渠道绑定」关联群聊或回调端点，用于推送交互审批卡。
                  </p>
                </div>
              ) : (
                <div className="ds-list" role="list">
                  {ds.bindings.map((binding) => (
                    <article
                      key={binding.id}
                      className="ds-list-item"
                      role="listitem"
                    >
                      <div className="ds-card-top">
                        <div className="ds-card-identity">
                          <span className="ds-card-title">
                            {binding.display_name}
                          </span>
                          <span className="ds-meta-pill">
                            {PROVIDER_KIND_LABELS[binding.provider_kind]}
                          </span>
                        </div>
                        <span
                          className={`ds-status-pill ${binding.enabled ? 'is-ok' : 'is-muted'}`}
                        >
                          {binding.enabled ? '已启用' : '已停用'}
                        </span>
                      </div>

                      <div className="ds-meta-row">
                        <span className="ds-mono-chip">
                          chat: {binding.external_chat_id}
                        </span>
                        <span
                          className={`ds-status-pill ${binding.has_signing_secret ? 'is-ok' : 'is-attention'}`}
                        >
                          <KeyRound size={11} strokeWidth={1.75} />
                          <span>
                            {binding.has_signing_secret
                              ? '已配置签名密钥'
                              : '未配置签名密钥'}
                          </span>
                        </span>
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </section>

            <section className="ds-panel" aria-label="交互审批卡状态列表">
              <header className="ds-section-header">
                <div className="ds-section-heading">
                  <h2 className="ds-section-title">
                    交互审批卡 imcard（
                    <span className="tabular-nums">{ds.cards.length}</span>）
                  </h2>
                  <p className="ds-section-desc">
                    追踪外发至 IM 渠道的 HITL 签名回调卡片与到期状态。
                  </p>
                </div>
              </header>

              {ds.cards.length === 0 ? (
                <div className="ds-empty-state">
                  <Shield size={26} strokeWidth={1.5} />
                  <p className="ds-empty-title">暂无审批卡片记录</p>
                  <p className="ds-empty-desc">
                    当工作流或连接器写回触发审批并推送至渠道时，将在此展示卡片状态。
                  </p>
                </div>
              ) : (
                <div className="ds-list" role="list">
                  {ds.cards.map((card) => (
                    <article
                      key={card.id}
                      className="ds-list-item"
                      role="listitem"
                    >
                      <div className="ds-card-top">
                        <span className="ds-card-title">{card.title}</span>
                        <span className={`ds-status-pill is-${card.status}`}>
                          {CARD_STATUS_LABELS[card.status]}
                        </span>
                      </div>
                      <p className="ds-item-summary">{card.summary}</p>
                      <div className="ds-card-footer">
                        <span className="ds-mono-inline">
                          approval:{card.approval_id.slice(0, 8)}
                        </span>
                        <span className="ds-time-label tabular-nums">
                          到期：{formatDateTime(card.expires_at)}
                        </span>
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </section>
          </div>
        ) : (
          /* Tab 3: Live Contract Probe Runner + Fitout L5 Summary + Probe Ledger */
          <div className="ds-probes-layout">
            <div className="ds-two-col">
              {/* Live Contract Probe Runner */}
              <section className="ds-panel" aria-label="契约实时探测台">
                <header className="ds-section-header">
                  <div className="ds-section-heading">
                    <h2 className="ds-section-title">契约实时探测</h2>
                    <p className="ds-section-desc">
                      验证扩展清单、Webhook 签名、Wire v2 协议帧与 Fitout 合并预览。
                    </p>
                  </div>
                </header>

                <div className="ds-form">
                  <label className="ds-field">
                    <span className="ds-label">探测类型 (probe_kind)</span>
                    <Select
                      ariaLabel="探测类型"
                      value={probeKind}
                      onChange={handleProbeKindChange}
                      options={PROBE_KIND_OPTIONS}
                    />
                  </label>

                  {probeKind === 'webhook_signature' ? (
                    <div className="ds-form-row">
                      <label className="ds-field">
                        <span className="ds-label">
                          签名请求头 (signature_header)
                        </span>
                        <input
                          type="text"
                          className="ds-input ds-mono-input"
                          placeholder="sha256=..."
                          value={signatureHeader}
                          onChange={(e) => setSignatureHeader(e.target.value)}
                          onKeyDown={(e) =>
                            handleEnterSubmit(
                              e,
                              () => void handleRunProbeSubmit(),
                            )
                          }
                        />
                      </label>
                      <label className="ds-field">
                        <span className="ds-label">
                          测试密钥（只写不落明文）
                        </span>
                        <input
                          type="password"
                          autoComplete="new-password"
                          className="ds-input ds-mono-input"
                          placeholder="仅用于本次 HMAC 校验"
                          value={testSecret}
                          onChange={(e) => setTestSecret(e.target.value)}
                          onKeyDown={(e) =>
                            handleEnterSubmit(
                              e,
                              () => void handleRunProbeSubmit(),
                            )
                          }
                        />
                      </label>
                    </div>
                  ) : null}

                  <label className="ds-field">
                    <span className="ds-label">负载 JSON (payload_json)</span>
                    <textarea
                      className="ds-textarea ds-mono-input"
                      value={probePayloadText}
                      onChange={(e) => setProbePayloadText(e.target.value)}
                    />
                  </label>

                  <div className="ds-form-actions">
                    <button
                      type="button"
                      className="ds-btn-primary"
                      disabled={busy}
                      onClick={() => void handleRunProbeSubmit()}
                    >
                      <Play size={14} strokeWidth={2} />
                      <span>
                        {ds.phase === 'running' ? '正在执行…' : '执行契约探测'}
                      </span>
                    </button>
                  </div>
                </div>
              </section>

              {/* Fitout Installs & L5 Custom Keys */}
              <section className="ds-panel" aria-label="精装包与 L5 定制摘要">
                <header className="ds-section-header">
                  <div className="ds-section-heading">
                    <h2 className="ds-section-title">
                      已装 Fitout 与 L5 定制键（
                      <span className="tabular-nums">
                        {ds.fitoutInstalls.length}
                      </span>
                      ）
                    </h2>
                    <p className="ds-section-desc">
                      展示空间已导入的声明式资产包及 RFC 7396 叠加保护的 L5 租户定制键。
                    </p>
                  </div>
                </header>

                {ds.fitoutInstalls.length === 0 ? (
                  <div className="ds-empty-state">
                    <Layers size={26} strokeWidth={1.5} />
                    <p className="ds-empty-title">暂无已安装的 Fitout 资产包</p>
                    <p className="ds-empty-desc">
                      导入模板、主题或商业精装包后，将在此展示版本号与受保护的 L5 定制字段。
                    </p>
                  </div>
                ) : (
                  <div className="ds-list" role="list">
                    {ds.fitoutInstalls.map((install) => (
                      <article
                        key={install.id}
                        className="ds-list-item"
                        role="listitem"
                      >
                        <div className="ds-card-top">
                          <div className="ds-card-identity">
                            <span className="ds-card-title">
                              {install.pack_name}
                            </span>
                            <span className="ds-mono-chip">
                              {install.pack_id}@{install.version}
                            </span>
                          </div>
                          <span
                            className={`ds-status-pill is-${install.status}`}
                          >
                            {FITOUT_STATUS_LABELS[install.status]}
                          </span>
                        </div>

                        <div className="ds-meta-row">
                          <span className="ds-meta-pill">
                            {FITOUT_KIND_LABELS[install.asset_kind]}
                          </span>
                          <span className="ds-meta-pill tabular-nums">
                            L5 保留键：{install.l5_custom_keys.length}
                          </span>
                        </div>

                        {install.l5_custom_keys.length > 0 ? (
                          <div className="ds-chip-group">
                            {install.l5_custom_keys.map((key) => (
                              <span key={key} className="ds-mono-chip">
                                {key}
                              </span>
                            ))}
                          </div>
                        ) : null}
                      </article>
                    ))}
                  </div>
                )}
              </section>
            </div>

            {/* Probe History Ledger */}
            <section className="ds-panel" aria-label="契约探测历史账本">
              <header className="ds-section-header">
                <div className="ds-section-heading">
                  <h2 className="ds-section-title">
                    探测历史账本（
                    <span className="tabular-nums">{ds.probes.length}</span>）
                  </h2>
                  <p className="ds-section-desc">
                    所有探测记录均按空间留痕，敏感测试密钥不会写入账本。
                  </p>
                </div>
              </header>

              {ds.probes.length === 0 ? (
                <div className="ds-empty-state">
                  <Terminal size={24} strokeWidth={1.5} />
                  <p className="ds-empty-title">暂无探测记录</p>
                </div>
              ) : (
                <div className="ds-list" role="list">
                  {ds.probes.map((probe) => (
                    <article
                      key={probe.id}
                      className="ds-list-item"
                      role="listitem"
                    >
                      <div className="ds-card-top">
                        <div className="ds-card-identity">
                          <span
                            className={`ds-status-pill ${probe.ok ? 'is-ok' : 'is-danger'}`}
                          >
                            {probe.ok ? (
                              <CheckCircle2 size={11} strokeWidth={2} />
                            ) : (
                              <XCircle size={11} strokeWidth={2} />
                            )}
                            <span>{probe.ok ? '通过' : '失败'}</span>
                          </span>
                          <span className="ds-mono-chip">
                            {probe.probe_kind}
                          </span>
                          <span className="ds-card-title">{probe.summary}</span>
                        </div>
                        <span className="ds-time-label tabular-nums">
                          {formatDateTime(probe.created_at)}
                        </span>
                      </div>

                      {probe.diagnostics.length > 0 ? (
                        <ul className="ds-diag-list">
                          {probe.diagnostics.map((diag, idx) => (
                            <li key={idx} className="ds-diag-item">
                              {diag}
                            </li>
                          ))}
                        </ul>
                      ) : null}
                    </article>
                  ))}
                </div>
              )}
            </section>
          </div>
        )}
      </div>

      {/* Create Connector Dialog */}
      <ModalDialog
        open={modal.kind === 'create_connector'}
        onOpenChange={(open) => {
          if (!open) setModal({ kind: 'none' });
        }}
        title="新建连接器"
        description="配置连接器类型、限流阈值与写回 HITL 审批门控。"
        footer={
          modal.kind === 'create_connector' ? (
            <div className="ds-dialog-footer-actions">
              <button
                type="button"
                className="ds-btn-secondary"
                onClick={() => setModal({ kind: 'none' })}
              >
                取消
              </button>
              <button
                type="button"
                className="ds-btn-primary"
                disabled={
                  busy ||
                  !modal.name.trim() ||
                  !modal.connectorKind.trim() ||
                  !modal.pluginId.trim()
                }
                onClick={() => void handleCreateConnectorSubmit()}
              >
                {ds.phase === 'saving' ? '创建中…' : '创建连接器'}
              </button>
            </div>
          ) : null
        }
      >
        {modal.kind === 'create_connector' ? (
          <div className="ds-form">
            <label className="ds-field">
              <span className="ds-label">连接器名称</span>
              <input
                type="text"
                className="ds-input"
                placeholder="例如：ERP 订单双向同步"
                value={modal.name}
                onChange={(e) => setModal({ ...modal, name: e.target.value })}
                onKeyDown={(e) =>
                  handleEnterSubmit(e, () => void handleCreateConnectorSubmit())
                }
              />
            </label>

            <div className="ds-form-row">
              <label className="ds-field">
                <span className="ds-label">连接器类型 (connector_kind)</span>
                <input
                  type="text"
                  className="ds-input ds-mono-input"
                  placeholder="crm_sync"
                  value={modal.connectorKind}
                  onChange={(e) =>
                    setModal({ ...modal, connectorKind: e.target.value })
                  }
                />
              </label>

              <label className="ds-field">
                <span className="ds-label">所属插件 ID (plugin_id)</span>
                <input
                  type="text"
                  className="ds-input ds-mono-input"
                  placeholder="core.connectors"
                  value={modal.pluginId}
                  onChange={(e) =>
                    setModal({ ...modal, pluginId: e.target.value })
                  }
                />
              </label>
            </div>

            <div className="ds-form-row">
              <label className="ds-field">
                <span className="ds-label">速率限制 (RPM)</span>
                <input
                  type="number"
                  min={1}
                  max={10000}
                  className="ds-input ds-mono-input"
                  value={modal.rateLimitRpmText}
                  onChange={(e) =>
                    setModal({ ...modal, rateLimitRpmText: e.target.value })
                  }
                />
              </label>

              <div className="ds-field">
                <span className="ds-label">写回 HITL 审批门控</span>
                <div className="ds-switch-inline">
                  <BaseSwitch
                    ariaLabel="开启写回 HITL 审批"
                    checked={modal.requireWritebackApproval}
                    onCheckedChange={(checked) =>
                      setModal({ ...modal, requireWritebackApproval: checked })
                    }
                  />
                  <span className="ds-switch-hint">
                    {modal.requireWritebackApproval
                      ? '必须人工审批后写回'
                      : '允许直接写回'}
                  </span>
                </div>
              </div>
            </div>

            <label className="ds-field">
              <span className="ds-label">配置 JSON（可选，勿填明文密钥）</span>
              <textarea
                className="ds-textarea ds-mono-input"
                value={modal.configJsonText}
                onChange={(e) =>
                  setModal({ ...modal, configJsonText: e.target.value })
                }
              />
            </label>
          </div>
        ) : null}
      </ModalDialog>

      {/* Create Channel Binding Dialog */}
      <ModalDialog
        open={modal.kind === 'create_binding'}
        onOpenChange={(open) => {
          if (!open) setModal({ kind: 'none' });
        }}
        title="新建渠道绑定"
        description="绑定外部 IM 群聊或 Webhook 通道，签名密钥以只写方式安全入库。"
        footer={
          modal.kind === 'create_binding' ? (
            <div className="ds-dialog-footer-actions">
              <button
                type="button"
                className="ds-btn-secondary"
                onClick={() => setModal({ kind: 'none' })}
              >
                取消
              </button>
              <button
                type="button"
                className="ds-btn-primary"
                disabled={
                  busy ||
                  !modal.displayName.trim() ||
                  !modal.externalChatId.trim()
                }
                onClick={() => void handleCreateBindingSubmit()}
              >
                {ds.phase === 'saving' ? '保存中…' : '保存绑定'}
              </button>
            </div>
          ) : null
        }
      >
        {modal.kind === 'create_binding' ? (
          <div className="ds-form">
            <label className="ds-field">
              <span className="ds-label">渠道提供商</span>
              <Select
                ariaLabel="渠道提供商"
                value={modal.providerKind}
                onChange={(val) =>
                  setModal({
                    ...modal,
                    providerKind: val as ChannelProviderKind,
                  })
                }
                options={PROVIDER_KIND_OPTIONS}
              />
            </label>

            <label className="ds-field">
              <span className="ds-label">显示名称</span>
              <input
                type="text"
                className="ds-input"
                placeholder="例如：华东销售审批群"
                value={modal.displayName}
                onChange={(e) =>
                  setModal({ ...modal, displayName: e.target.value })
                }
                onKeyDown={(e) =>
                  handleEnterSubmit(e, () => void handleCreateBindingSubmit())
                }
              />
            </label>

            <label className="ds-field">
              <span className="ds-label">外部会话标识 (external_chat_id)</span>
              <input
                type="text"
                className="ds-input ds-mono-input"
                placeholder="oc_xxxxxxxxxxxxxxxx"
                value={modal.externalChatId}
                onChange={(e) =>
                  setModal({ ...modal, externalChatId: e.target.value })
                }
                onKeyDown={(e) =>
                  handleEnterSubmit(e, () => void handleCreateBindingSubmit())
                }
              />
            </label>

            <label className="ds-field">
              <span className="ds-label">
                回调签名密钥（只写字段，保存后永不回显）
              </span>
              <input
                type="password"
                autoComplete="new-password"
                className="ds-input ds-mono-input"
                placeholder="留空表示暂不配置"
                value={modal.signingSecret}
                onChange={(e) =>
                  setModal({ ...modal, signingSecret: e.target.value })
                }
                onKeyDown={(e) =>
                  handleEnterSubmit(e, () => void handleCreateBindingSubmit())
                }
              />
            </label>
          </div>
        ) : null}
      </ModalDialog>
    </PageFrame>
  );
}
