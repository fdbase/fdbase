import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from 'react';
import {
  Check,
  Copy,
  Flame,
  Globe,
  KeyRound,
  Laptop,
  Layers,
  MessageSquareShare,
  Pencil,
  Plug,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  createMcpServer,
  createSkill,
  deleteMcpServer,
  deleteSkill,
  humanizeApiError,
  listMcpServers,
  listSkills,
  listWirePlugins,
  scanSkill,
  syncMcpServer,
  updateMcpServer,
  updateSkill,
} from '../api/client';
import { desktopBridge } from '../api/desktopBridge';
import { listChannelBindings } from '../api/endpoints';
import type {
  ChannelBindingSummary,
  McpServerSummary,
  McpTransport,
  SkillFindingSeverity,
  SkillScanReport,
  SkillSummary,
  SpaceId,
  WirePluginInfo,
} from '../api/types';
import { LocalHarnessSection } from '../components/extensions/LocalHarnessSection';
import { UnifiedCatalogTab } from '../components/extensions/UnifiedCatalogTab';
import { BaseSwitch, Select } from '../primitives';
import { useAppState } from '../state/app-store';
import './extensions-view.css';

/* ==========================================================================
   Shared Types & Helpers
   ========================================================================== */

type ExtensionsTab = 'catalog' | 'local-harness' | 'mcp' | 'skills' | 'wire';

type AsyncStatus =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'busy'; targetId?: string }
  | { kind: 'error'; message: string }
  | { kind: 'notice'; message: string };

interface McpPrefillDraft {
  name: string;
  transport: McpTransport;
  endpointUrl: string;
  allowPrivate: boolean;
}

interface ManifestV2ReviewSpec {
  id: string;
  name: string;
  version: string;
  schemaVersion: string;
  grade: 'G0' | 'G1' | 'G2';
  driver: string;
  capabilitySlots: string[];
  uiSlots: string[];
  runtime: {
    tier: string;
    transport: string;
    healthcheck?: string;
    rpcTimeoutSec: number;
  };
  permissions: {
    requiredRole: string;
    scopes: string[];
    network: string;
    egressDomains: string[];
    read: string[];
    writeViaHitl: string[];
  };
  vaultSecrets: Array<{ key: string; required: boolean; purpose: string }>;
  resources: {
    cpuMillis: number;
    memoryMib: number;
    maxPids: number;
    idleTimeoutSec: number;
  };
}

const BUILTIN_EXTERNAL_MANIFESTS: Record<
  'ext-auth-browser' | 'ext-channel-im-bridge' | 'starter-plugin',
  ManifestV2ReviewSpec
> = {
  'ext-auth-browser': {
    id: 'ext.auth-browser',
    name: '已登录浏览器 MCP 桥接 (ext-auth-browser)',
    version: '1.0.0',
    schemaVersion: 'fdbase.ext/v2',
    grade: 'G1',
    driver: 'mcp',
    capabilitySlots: ['tools'],
    uiSlots: ['chat_artifact', 'inspector'],
    runtime: {
      tier: 'sidecar',
      transport: 'streamable_http',
      rpcTimeoutSec: 30,
    },
    permissions: {
      requiredRole: 'member',
      scopes: ['browser.read', 'browser.interact'],
      network: 'allowlist',
      egressDomains: ['docs.github.com', 'github.com'],
      read: ['fdb://<space>/page/*'],
      writeViaHitl: ['fdb://<space>/table/*'],
    },
    vaultSecrets: [
      {
        key: 'AUTH_BROWSER_BRIDGE_TOKEN',
        required: false,
        purpose: '本机浏览器桥接进程鉴权令牌（可选）',
      },
    ],
    resources: {
      cpuMillis: 1000,
      memoryMib: 512,
      maxPids: 64,
      idleTimeoutSec: 600,
    },
  },
  'ext-channel-im-bridge': {
    id: 'ext.channel-im-bridge',
    name: 'IM 审批通道外部桥接 (ext-channel-im-bridge)',
    version: '1.0.0',
    schemaVersion: 'fdbase.ext/v2',
    grade: 'G1',
    driver: 'sidecar',
    capabilitySlots: ['tools', 'ui'],
    uiSlots: ['chat_artifact', 'inspector'],
    runtime: {
      tier: 'sidecar',
      transport: 'reverse_ws',
      healthcheck: '/healthz',
      rpcTimeoutSec: 30,
    },
    permissions: {
      requiredRole: 'admin',
      scopes: ['channels.dispatch', 'approvals.callback'],
      network: 'allowlist',
      egressDomains: ['api.telegram.org', 'hooks.slack.com', 'slack.com'],
      read: ['fdb://<space>/approval/*'],
      writeViaHitl: [],
    },
    vaultSecrets: [
      {
        key: 'FDBASE_CALLBACK_SIGNING_SECRET',
        required: true,
        purpose: 'Telegram / Slack 审批回调 HMAC-SHA256 验签密钥',
      },
    ],
    resources: {
      cpuMillis: 500,
      memoryMib: 256,
      maxPids: 32,
      idleTimeoutSec: 600,
    },
  },
  'starter-plugin': {
    id: 'ext.starter-plugin',
    name: '本地开发模板插件 (starter-plugin)',
    version: '0.1.0',
    schemaVersion: 'fdbase.ext/v2',
    grade: 'G1',
    driver: 'sidecar',
    capabilitySlots: ['tools'],
    uiSlots: ['inspector'],
    runtime: {
      tier: 'sidecar',
      transport: 'reverse_ws',
      rpcTimeoutSec: 30,
    },
    permissions: {
      requiredRole: 'member',
      scopes: ['pages.read'],
      network: 'none',
      egressDomains: [],
      read: ['fdb://<space>/page/*'],
      writeViaHitl: ['fdb://<space>/table/*'],
    },
    vaultSecrets: [],
    resources: {
      cpuMillis: 500,
      memoryMib: 128,
      maxPids: 32,
      idleTimeoutSec: 300,
    },
  },
};

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function isCircuitOpen(server: McpServerSummary): boolean {
  if (!server.circuit_open_until) return false;
  const untilMs = new Date(server.circuit_open_until).getTime();
  return Number.isFinite(untilMs) && untilMs > Date.now();
}

function severityLabel(severity: SkillFindingSeverity): string {
  switch (severity) {
    case 'critical':
      return '严重';
    case 'high':
      return '高危';
    case 'medium':
      return '中危';
  }
}

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
    const helper = document.createElement('textarea');
    helper.value = text;
    helper.setAttribute('readonly', '');
    helper.className = 'ext-sr-copy-helper';
    document.body.appendChild(helper);
    helper.select();
    document.execCommand('copy');
    document.body.removeChild(helper);
    return true;
  } catch {
    return false;
  }
}

/* ==========================================================================
   Accessible Custom Modal & Confirm Dialog (Zero Native Dialog / Base UI)
   ========================================================================== */

interface ExtModalProps {
  open: boolean;
  title: string;
  compact?: boolean;
  onClose: () => void;
  children: ReactNode;
}

function ExtModal({
  open,
  title,
  compact = false,
  onClose,
  children,
}: ExtModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="ext-dialog-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        className={`ext-dialog-popup${compact ? ' is-compact' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
      >
        <div className="ext-dialog-header">
          <h3 className="ext-dialog-title">{title}</h3>
          <button
            type="button"
            className="ext-dialog-close"
            aria-label="关闭弹窗"
            onClick={onClose}
          >
            <X size={16} strokeWidth={1.75} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

interface ExtConfirmModalProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

function ExtConfirmModal({
  open,
  title,
  description,
  confirmLabel,
  busy = false,
  onConfirm,
  onCancel,
}: ExtConfirmModalProps) {
  return (
    <ExtModal open={open} title={title} compact onClose={busy ? () => {} : onCancel}>
      <div className="ext-dialog-body">
        <p className="ext-dialog-desc">{description}</p>
      </div>
      <div className="ext-dialog-footer">
        <button
          type="button"
          className="ext-action-btn"
          disabled={busy}
          onClick={onCancel}
        >
          取消
        </button>
        <button
          type="button"
          className="ext-action-btn is-danger"
          disabled={busy}
          onClick={onConfirm}
        >
          {busy ? '处理中…' : confirmLabel}
        </button>
      </div>
    </ExtModal>
  );
}

interface ManifestPermissionModalProps {
  spec: ManifestV2ReviewSpec | null;
  onApprove: (spec: ManifestV2ReviewSpec) => void;
  onClose: () => void;
}

function ManifestPermissionModal({
  spec,
  onApprove,
  onClose,
}: ManifestPermissionModalProps) {
  const [acknowledged, setAcknowledged] = useState(false);

  useEffect(() => {
    setAcknowledged(false);
  }, [spec?.id]);

  if (!spec) return null;

  return (
    <ExtModal
      open={Boolean(spec)}
      title={`ManifestV2 沙箱权限审查 · ${spec.id}`}
      onClose={onClose}
    >
      <div className="ext-dialog-body">
        <div className="ext-badges">
          <span className="ext-mono-badge">{spec.schemaVersion}</span>
          <span className="ext-pill is-warn">安全分级 {spec.grade}</span>
          <span className="ext-pill">驱动 {spec.driver}</span>
          <span className="ext-pill">
            最低角色 {spec.permissions.requiredRole}
          </span>
          <span className="ext-mono-badge tabular-nums">v{spec.version}</span>
        </div>

        <p className="ext-dialog-desc">{spec.name}</p>

        <div className="ext-manifest-grid">
          <div className="ext-manifest-block">
            <span className="ext-manifest-block-title">声明作用域 (Scopes)</span>
            <div className="ext-tool-pills">
              {spec.permissions.scopes.map((scope) => (
                <span key={scope} className="ext-mono-badge">
                  {scope}
                </span>
              ))}
            </div>
          </div>

          <div className="ext-manifest-block">
            <span className="ext-manifest-block-title">
              网络与出站域名白名单 ({spec.permissions.network})
            </span>
            {spec.permissions.egressDomains.length === 0 ? (
              <span className="ext-row-sub">完全断网隔离（无出站权限）</span>
            ) : (
              <div className="ext-tool-pills">
                {spec.permissions.egressDomains.map((domain) => (
                  <span key={domain} className="ext-mono-badge">
                    {domain}
                  </span>
                ))}
              </div>
            )}
          </div>

          <div className="ext-manifest-block">
            <span className="ext-manifest-block-title">
              资源读取与 HITL 写入边界
            </span>
            <span className="ext-row-sub">
              只读：
              {spec.permissions.read.length > 0
                ? spec.permissions.read.join(', ')
                : '无'}
            </span>
            <span className="ext-row-sub">
              HITL 审批写入：
              {spec.permissions.writeViaHitl.length > 0
                ? spec.permissions.writeViaHitl.join(', ')
                : '无写权限'}
            </span>
          </div>

          <div className="ext-manifest-block">
            <span className="ext-manifest-block-title">
              沙箱资源配额与运行时
            </span>
            <span className="ext-row-sub tabular-nums">
              {spec.runtime.tier} / {spec.runtime.transport} · CPU{' '}
              {spec.resources.cpuMillis}m · 内存 {spec.resources.memoryMib} MiB
              · PIDs ≤ {spec.resources.maxPids} · RPC 超时{' '}
              {spec.runtime.rpcTimeoutSec}s
            </span>
          </div>
        </div>

        {spec.vaultSecrets.length > 0 ? (
          <div className="ext-manifest-block">
            <span className="ext-manifest-block-title">
              Vault 密钥依赖（仅注入沙箱进程环境变量）
            </span>
            {spec.vaultSecrets.map((secret) => (
              <div key={secret.key} className="ext-manifest-secret-row">
                <span className="ext-mono-badge">{secret.key}</span>
                <span className="ext-row-sub">{secret.purpose}</span>
                <span
                  className={`ext-pill${secret.required ? ' is-warn' : ''}`}
                >
                  {secret.required ? '必填' : '可选'}
                </span>
              </div>
            ))}
          </div>
        ) : null}

        <label
          className="ext-checkbox-row ext-manifest-confirm-box"
          htmlFor="manifest-review-ack"
        >
          <input
            id="manifest-review-ack"
            type="checkbox"
            checked={acknowledged}
            onChange={(e) => setAcknowledged(e.target.checked)}
          />
          <span>
            我已核对以上 ManifestV2 沙箱权限分级、网络出站白名单与 HITL
            写入范围，确认放行该扩展接入。
          </span>
        </label>
      </div>

      <div className="ext-dialog-footer">
        <button type="button" className="ext-action-btn" onClick={onClose}>
          取消
        </button>
        <button
          type="button"
          className="ext-action-btn is-primary"
          disabled={!acknowledged}
          onClick={() => onApprove(spec)}
        >
          <ShieldCheck size={13} strokeWidth={1.75} />
          <span>确认通过权限审查</span>
        </button>
      </div>
    </ExtModal>
  );
}

/* ==========================================================================
   Tab 1 — MCP Connectors
   ========================================================================== */

type McpModalMode =
  | { kind: 'closed' }
  | { kind: 'create' }
  | { kind: 'delete'; server: McpServerSummary };

function McpConnectorsTab({
  prefillDraft,
  onConsumePrefill,
}: {
  prefillDraft: McpPrefillDraft | null;
  onConsumePrefill: () => void;
}) {
  const { spaces } = useAppState();
  const [servers, setServers] = useState<McpServerSummary[]>([]);
  const [status, setStatus] = useState<AsyncStatus>({ kind: 'loading' });
  const [modal, setModal] = useState<McpModalMode>({ kind: 'closed' });

  // Create form fields
  const [name, setName] = useState('');
  const [transport, setTransport] = useState<McpTransport>('http');
  const [endpointUrl, setEndpointUrl] = useState('');
  const [command, setCommand] = useState('');
  const [argsText, setArgsText] = useState('');
  const [spaceId, setSpaceId] = useState<string>('');
  const [allowPrivate, setAllowPrivate] = useState(false);
  const isComposingRef = useRef(false);

  const spaceNameMap = useMemo(() => {
    const map = new Map<SpaceId, string>();
    for (const s of spaces) {
      map.set(s.id, s.name);
    }
    return map;
  }, [spaces]);

  const loadServers = useCallback(async (signal?: AbortSignal) => {
    setStatus({ kind: 'loading' });
    try {
      const list = await listMcpServers(undefined, signal);
      if (signal?.aborted) return;
      setServers(list);
      setStatus({ kind: 'idle' });
    } catch (err) {
      if (signal?.aborted) return;
      setStatus({ kind: 'error', message: humanizeApiError(err) });
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void loadServers(controller.signal);
    return () => controller.abort();
  }, [loadServers]);

  useEffect(() => {
    if (!prefillDraft) return;
    setName(prefillDraft.name);
    setTransport(prefillDraft.transport);
    setEndpointUrl(prefillDraft.endpointUrl);
    setCommand('');
    setArgsText('');
    setSpaceId('');
    setAllowPrivate(prefillDraft.allowPrivate);
    setModal({ kind: 'create' });
    onConsumePrefill();
  }, [prefillDraft, onConsumePrefill]);

  const handleFormKeyDown = (event: ReactKeyboardEvent<HTMLFormElement>) => {
    if (
      event.key === 'Enter' &&
      (isComposingRef.current ||
        event.nativeEvent.isComposing ||
        event.keyCode === 229)
    ) {
      event.preventDefault();
    }
  };

  const openCreateModal = () => {
    setName('');
    setTransport('http');
    setEndpointUrl('');
    setCommand('');
    setArgsText('');
    setSpaceId('');
    setAllowPrivate(false);
    setModal({ kind: 'create' });
  };

  const handleCreateServer = async (event: FormEvent) => {
    event.preventDefault();
    const trimmedName = name.trim();
    if (!trimmedName) return;

    if (transport === 'http' && !endpointUrl.trim()) return;
    if (transport === 'stdio' && !command.trim()) return;

    const parsedArgs = argsText
      .trim()
      .split(/\s+/)
      .filter(Boolean);

    setStatus({ kind: 'busy' });
    try {
      const created = await createMcpServer({
        name: trimmedName,
        transport,
        endpoint_url: transport === 'http' ? endpointUrl.trim() : null,
        command: transport === 'stdio' ? command.trim() : null,
        args: transport === 'stdio' ? parsedArgs : [],
        space_id: spaceId || null,
        allow_private: allowPrivate,
        enabled: true,
      });
      setModal({ kind: 'closed' });
      const list = await listMcpServers();
      setServers(list);
      setStatus({
        kind: 'notice',
        message: `已添加 MCP 服务「${created.name}」。`,
      });
    } catch (err) {
      setStatus({ kind: 'error', message: humanizeApiError(err) });
    }
  };

  const handleSyncServer = async (server: McpServerSummary) => {
    setStatus({ kind: 'busy', targetId: server.id });
    try {
      const res = await syncMcpServer(server.id);
      setServers((prev) =>
        prev.map((item) => (item.id === server.id ? res.server : item)),
      );
      if (res.ok === false) {
        setStatus({
          kind: 'error',
          message: res.error
            ? `同步「${server.name}」失败：${res.error}`
            : `同步「${server.name}」失败，请检查上游服务状态。`,
        });
      } else {
        setStatus({
          kind: 'notice',
          message: `已同步「${server.name}」，发现 ${res.tools_synced} 个工具。`,
        });
      }
    } catch (err) {
      try {
        const list = await listMcpServers();
        setServers(list);
      } catch {
        // Keep current list if refresh fails.
      }
      setStatus({ kind: 'error', message: humanizeApiError(err) });
    }
  };

  const handleResetCircuit = async (server: McpServerSummary) => {
    setStatus({ kind: 'busy', targetId: server.id });
    try {
      const updated = await updateMcpServer(server.id, { reset_circuit: true });
      setServers((prev) =>
        prev.map((item) => (item.id === server.id ? updated : item)),
      );
      setStatus({
        kind: 'notice',
        message: `已复位「${server.name}」的熔断状态。`,
      });
    } catch (err) {
      setStatus({ kind: 'error', message: humanizeApiError(err) });
    }
  };

  const handleToggleEnabled = async (
    server: McpServerSummary,
    nextEnabled: boolean,
  ) => {
    setStatus({ kind: 'busy', targetId: server.id });
    try {
      const updated = await updateMcpServer(server.id, {
        enabled: nextEnabled,
      });
      setServers((prev) =>
        prev.map((item) => (item.id === server.id ? updated : item)),
      );
      setStatus({
        kind: 'notice',
        message: `已${nextEnabled ? '启用' : '停用'} MCP 服务「${server.name}」。`,
      });
    } catch (err) {
      setStatus({ kind: 'error', message: humanizeApiError(err) });
    }
  };

  const handleConfirmDelete = async () => {
    if (modal.kind !== 'delete') return;
    const target = modal.server;
    setStatus({ kind: 'busy', targetId: target.id });
    try {
      await deleteMcpServer(target.id);
      setModal({ kind: 'closed' });
      setServers((prev) => prev.filter((item) => item.id !== target.id));
      setStatus({
        kind: 'notice',
        message: `已删除 MCP 服务「${target.name}」。`,
      });
    } catch (err) {
      setModal({ kind: 'closed' });
      setStatus({ kind: 'error', message: humanizeApiError(err) });
    }
  };

  const isLoading = status.kind === 'loading';
  const isBusy = status.kind === 'busy';

  return (
    <>
      <div className="ext-header">
        <div>
          <h2 className="ext-heading">MCP 连接器</h2>
          <p className="ext-desc">
            接入外部 HTTP 或 STDIO 协议 MCP 服务，同步工具目录并自动执行熔断保护。
          </p>
        </div>
        <div className="ext-header-actions">
          <button
            type="button"
            className="ext-action-btn"
            disabled={isLoading || isBusy}
            onClick={() => void loadServers()}
          >
            <RefreshCw size={13} strokeWidth={1.75} />
            <span>刷新列表</span>
          </button>
          <button
            type="button"
            className="ext-action-btn is-primary"
            disabled={isBusy}
            onClick={openCreateModal}
          >
            <Plus size={13} strokeWidth={2} />
            <span>添加 MCP 服务</span>
          </button>
        </div>
      </div>

      {status.kind === 'error' ? (
        <div className="ext-notice is-error" role="alert">
          {status.message}
        </div>
      ) : null}

      {status.kind === 'notice' ? (
        <div className="ext-notice is-success" role="status">
          {status.message}
        </div>
      ) : null}

      <div className="ext-card">
        {isLoading && servers.length === 0 ? (
          <div className="ext-empty-state">正在加载 MCP 服务列表…</div>
        ) : servers.length === 0 ? (
          <div className="ext-empty-state">
            尚未配置 MCP 服务。点击右上角「添加 MCP 服务」接入工具连接器。
          </div>
        ) : (
          servers.map((server) => {
            const circuitOpen = isCircuitOpen(server);
            const rowBusy = status.kind === 'busy' && status.targetId === server.id;
            const spaceLabel = server.space_id
              ? spaceNameMap.get(server.space_id) ?? '指定空间'
              : '全组织';
            const statusText = !server.enabled
              ? '已停用'
              : circuitOpen
                ? '熔断中'
                : '在线';
            const statusClass = !server.enabled
              ? 'ext-pill'
              : circuitOpen
                ? 'ext-pill is-danger'
                : 'ext-pill is-ok';

            return (
              <div key={server.id} className="ext-row-stack">
                <div className="ext-row-top">
                  <div className="ext-row-info">
                    <div className="ext-badges">
                      <span className="ext-row-title">{server.name}</span>
                      <span className="ext-mono-badge">
                        {server.transport.toUpperCase()}
                      </span>
                      <span className={statusClass}>{statusText}</span>
                      <span className="ext-pill">{spaceLabel}</span>
                      <span className="ext-pill tabular-nums">
                        {server.discovered_tools.length} 个工具
                      </span>
                      {server.consecutive_failures > 0 ? (
                        <span className="ext-pill is-warn tabular-nums">
                          连续失败 {server.consecutive_failures} 次
                        </span>
                      ) : null}
                    </div>
                    <span className="ext-row-sub">
                      {server.transport === 'http'
                        ? server.endpoint_url || '未配置 URL'
                        : `${server.command || ''}${server.args.length > 0 ? ` ${server.args.join(' ')}` : ''}`}
                    </span>
                    {server.last_error ? (
                      <span className="ext-row-error">
                        最近错误：{server.last_error}
                      </span>
                    ) : null}
                  </div>

                  <div className="ext-row-actions">
                    <button
                      type="button"
                      className="ext-action-btn"
                      disabled={isBusy}
                      onClick={() => void handleSyncServer(server)}
                    >
                      <RefreshCw size={13} strokeWidth={1.75} />
                      <span>{rowBusy ? '同步中…' : '同步工具'}</span>
                    </button>
                    {circuitOpen ? (
                      <button
                        type="button"
                        className="ext-action-btn"
                        disabled={isBusy}
                        onClick={() => void handleResetCircuit(server)}
                      >
                        <RotateCcw size={13} strokeWidth={1.75} />
                        <span>复位熔断</span>
                      </button>
                    ) : null}
                    <BaseSwitch
                      checked={server.enabled}
                      onCheckedChange={(checked) =>
                        void handleToggleEnabled(server, checked)
                      }
                      ariaLabel={`${server.enabled ? '停用' : '启用'} ${server.name}`}
                    />
                    <button
                      type="button"
                      className="ext-action-btn is-danger"
                      disabled={isBusy}
                      onClick={() => setModal({ kind: 'delete', server })}
                    >
                      <Trash2 size={13} strokeWidth={1.75} />
                      <span>删除服务</span>
                    </button>
                  </div>
                </div>

                {server.discovered_tools.length > 0 ? (
                  <div className="ext-tool-pills" aria-label="已发现工具">
                    {server.discovered_tools.slice(0, 12).map((tool) => (
                      <span
                        key={tool.name}
                        className="ext-mono-badge"
                        title={tool.description || tool.name}
                      >
                        {tool.name}
                      </span>
                    ))}
                    {server.discovered_tools.length > 12 ? (
                      <span className="ext-pill tabular-nums">
                        +{server.discovered_tools.length - 12}
                      </span>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </div>

      {/* Create MCP Server Modal */}
      <ExtModal
        open={modal.kind === 'create'}
        title="添加 MCP 服务"
        onClose={() => {
          if (!isBusy) setModal({ kind: 'closed' });
        }}
      >
        <form
          onSubmit={(e) => void handleCreateServer(e)}
          onKeyDown={handleFormKeyDown}
          onCompositionStart={() => {
            isComposingRef.current = true;
          }}
          onCompositionEnd={() => {
            isComposingRef.current = false;
          }}
        >
          <div className="ext-dialog-body">
            <div className="ext-form-grid">
              <div className="ext-field">
                <label className="ext-label" htmlFor="mcp-name-input">
                  服务名称
                </label>
                <input
                  id="mcp-name-input"
                  className="ext-input"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如：GitHub MCP / 本地数据库"
                  required
                />
              </div>

              <div className="ext-field">
                <label className="ext-label" htmlFor="mcp-transport-select">
                  传输协议
                </label>
                <Select
                  id="mcp-transport-select"
                  ariaLabel="传输协议"
                  value={transport}
                  onChange={(val) => setTransport(val as McpTransport)}
                  options={[
                    { value: 'http', label: 'HTTP (Streamable HTTP / SSE)' },
                    { value: 'stdio', label: 'STDIO (本地子进程)' },
                  ]}
                />
              </div>

              {transport === 'http' ? (
                <div className="ext-field is-full">
                  <label className="ext-label" htmlFor="mcp-url-input">
                    服务地址 (Endpoint URL)
                  </label>
                  <input
                    id="mcp-url-input"
                    type="url"
                    className="ext-input"
                    value={endpointUrl}
                    onChange={(e) => setEndpointUrl(e.target.value)}
                    placeholder="https://mcp.example.com/v1"
                    required
                  />
                </div>
              ) : (
                <>
                  <div className="ext-field">
                    <label className="ext-label" htmlFor="mcp-cmd-input">
                      启动命令 (Command)
                    </label>
                    <input
                      id="mcp-cmd-input"
                      className="ext-input"
                      value={command}
                      onChange={(e) => setCommand(e.target.value)}
                      placeholder="例如：npx / uvx"
                      required
                    />
                  </div>
                  <div className="ext-field">
                    <label className="ext-label" htmlFor="mcp-args-input">
                      命令参数（空格分隔）
                    </label>
                    <input
                      id="mcp-args-input"
                      className="ext-input"
                      value={argsText}
                      onChange={(e) => setArgsText(e.target.value)}
                      placeholder="例如：-y @modelcontextprotocol/server-filesystem"
                    />
                  </div>
                </>
              )}

              <div className="ext-field is-full">
                <label className="ext-label" htmlFor="mcp-space-select">
                  作用域空间（可选）
                </label>
                <Select
                  id="mcp-space-select"
                  ariaLabel="作用域空间"
                  value={spaceId}
                  onChange={(val) => setSpaceId(val)}
                  options={[
                    { value: '', label: '全组织共享' },
                    ...spaces.map((space) => ({
                      value: space.id,
                      label: space.name,
                    })),
                  ]}
                />
              </div>
            </div>

            <label className="ext-checkbox-row" htmlFor="mcp-allow-private">
              <input
                id="mcp-allow-private"
                type="checkbox"
                checked={allowPrivate}
                onChange={(e) => setAllowPrivate(e.target.checked)}
              />
              <span>允许访问内网或本机环回地址（跳过 SSRF 私有网段拦截）</span>
            </label>
          </div>

          <div className="ext-dialog-footer">
            <button
              type="button"
              className="ext-action-btn"
              disabled={isBusy}
              onClick={() => setModal({ kind: 'closed' })}
            >
              取消
            </button>
            <button
              type="submit"
              className="ext-action-btn is-primary"
              disabled={
                isBusy ||
                !name.trim() ||
                (transport === 'http' ? !endpointUrl.trim() : !command.trim())
              }
            >
              {isBusy ? '保存中…' : '添加 MCP 服务'}
            </button>
          </div>
        </form>
      </ExtModal>

      {/* Delete MCP Confirm Modal */}
      <ExtConfirmModal
        open={modal.kind === 'delete'}
        title="确认删除 MCP 服务"
        description={
          modal.kind === 'delete'
            ? `确定删除 MCP 服务「${modal.server.name}」吗？其已同步的工具目录与配置将被移除且无法恢复。`
            : ''
        }
        confirmLabel="删除服务"
        busy={isBusy}
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => setModal({ kind: 'closed' })}
      />
    </>
  );
}

/* ==========================================================================
   Tab 2 — Space Skills (SKILL.md)
   ========================================================================== */

type SkillModalMode =
  | { kind: 'closed' }
  | { kind: 'create' }
  | { kind: 'edit'; skill: SkillSummary }
  | { kind: 'delete'; skill: SkillSummary };

type ScanState =
  | { kind: 'idle' }
  | { kind: 'scanning' }
  | { kind: 'done'; report: SkillScanReport }
  | { kind: 'error'; message: string };

function SpaceSkillsTab() {
  const { spaces, activeSpaceId } = useAppState();
  const [selectedSpaceId, setSelectedSpaceId] = useState<SpaceId>(
    activeSpaceId ?? spaces[0]?.id ?? '',
  );
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [status, setStatus] = useState<AsyncStatus>({ kind: 'loading' });
  const [modal, setModal] = useState<SkillModalMode>({ kind: 'closed' });
  const [scanState, setScanState] = useState<ScanState>({ kind: 'idle' });

  // Skill form fields
  const [slug, setSlug] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [contentMd, setContentMd] = useState('');

  const effectiveSpaceId = useMemo<SpaceId>(() => {
    if (selectedSpaceId && spaces.some((s) => s.id === selectedSpaceId)) {
      return selectedSpaceId;
    }
    return activeSpaceId ?? spaces[0]?.id ?? '';
  }, [activeSpaceId, selectedSpaceId, spaces]);

  const loadSkills = useCallback(
    async (spaceId: SpaceId, signal?: AbortSignal) => {
      if (!spaceId) {
        setSkills([]);
        setStatus({ kind: 'idle' });
        return;
      }
      setStatus({ kind: 'loading' });
      try {
        const list = await listSkills(spaceId, signal);
        if (signal?.aborted) return;
        setSkills(list);
        setStatus({ kind: 'idle' });
      } catch (err) {
        if (signal?.aborted) return;
        setStatus({ kind: 'error', message: humanizeApiError(err) });
      }
    },
    [],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadSkills(effectiveSpaceId, controller.signal);
    return () => controller.abort();
  }, [effectiveSpaceId, loadSkills]);

  const openCreateModal = () => {
    setSlug('');
    setName('');
    setDescription('');
    setContentMd('');
    setScanState({ kind: 'idle' });
    setModal({ kind: 'create' });
  };

  const openEditModal = (skill: SkillSummary) => {
    setSlug(skill.slug);
    setName(skill.name);
    setDescription(skill.description);
    setContentMd(skill.content_md);
    setScanState({ kind: 'idle' });
    setModal({ kind: 'edit', skill });
  };

  const handleRunScan = async () => {
    if (!contentMd.trim()) return;
    setScanState({ kind: 'scanning' });
    try {
      const report = await scanSkill(contentMd);
      setScanState({ kind: 'done', report });
    } catch (err) {
      setScanState({ kind: 'error', message: humanizeApiError(err) });
    }
  };

  const handleSaveSkill = async (event: FormEvent) => {
    event.preventDefault();
    if (!effectiveSpaceId || !name.trim() || !contentMd.trim()) return;
    if (modal.kind === 'create' && !slug.trim()) return;

    setStatus({ kind: 'busy' });
    try {
      if (modal.kind === 'edit') {
        const updated = await updateSkill(modal.skill.id, {
          name: name.trim(),
          description: description.trim(),
          content_md: contentMd,
        });
        setSkills((prev) =>
          prev.map((item) => (item.id === updated.id ? updated : item)),
        );
        setModal({ kind: 'closed' });
        setStatus({
          kind: 'notice',
          message: `已更新技能「/${updated.slug}」。`,
        });
      } else if (modal.kind === 'create') {
        const created = await createSkill({
          space_id: effectiveSpaceId,
          slug: slug.trim().replace(/^\/+/, ''),
          name: name.trim(),
          description: description.trim(),
          content_md: contentMd,
          enabled: true,
        });
        setSkills((prev) => [created, ...prev]);
        setModal({ kind: 'closed' });
        setStatus({
          kind: 'notice',
          message: `已创建技能「/${created.slug}」。`,
        });
      }
    } catch (err) {
      setStatus({ kind: 'error', message: humanizeApiError(err) });
    }
  };

  const handleToggleSkill = async (
    skill: SkillSummary,
    nextEnabled: boolean,
  ) => {
    setStatus({ kind: 'busy', targetId: skill.id });
    try {
      const updated = await updateSkill(skill.id, { enabled: nextEnabled });
      setSkills((prev) =>
        prev.map((item) => (item.id === updated.id ? updated : item)),
      );
      setStatus({
        kind: 'notice',
        message: `已${nextEnabled ? '启用' : '停用'}技能「/${skill.slug}」。`,
      });
    } catch (err) {
      setStatus({ kind: 'error', message: humanizeApiError(err) });
    }
  };

  const handleConfirmDelete = async () => {
    if (modal.kind !== 'delete') return;
    const target = modal.skill;
    setStatus({ kind: 'busy', targetId: target.id });
    try {
      await deleteSkill(target.id);
      setModal({ kind: 'closed' });
      setSkills((prev) => prev.filter((item) => item.id !== target.id));
      setStatus({
        kind: 'notice',
        message: `已删除技能「/${target.slug}」。`,
      });
    } catch (err) {
      setModal({ kind: 'closed' });
      setStatus({ kind: 'error', message: humanizeApiError(err) });
    }
  };

  const isLoading = status.kind === 'loading';
  const isBusy = status.kind === 'busy';
  const isEditorOpen = modal.kind === 'create' || modal.kind === 'edit';

  return (
    <>
      <div className="ext-header">
        <div>
          <h2 className="ext-heading">空间技能 (SKILL.md)</h2>
          <p className="ext-desc">
            将团队规范与工作流沉淀为可复用的斜杠技能胶囊，在对话中通过 / 快速调用。
          </p>
        </div>
        <div className="ext-header-actions">
          {spaces.length > 0 ? (
            <div className="ext-select-compact-wrap">
              <Select
                className="ext-select-compact"
                ariaLabel="选择技能所属空间"
                value={effectiveSpaceId}
                onChange={(val) => setSelectedSpaceId(val)}
                options={spaces.map((space) => ({
                  value: space.id,
                  label: space.name,
                }))}
              />
            </div>
          ) : null}
          <button
            type="button"
            className="ext-action-btn"
            disabled={isLoading || isBusy || !effectiveSpaceId}
            onClick={() => void loadSkills(effectiveSpaceId)}
          >
            <RefreshCw size={13} strokeWidth={1.75} />
            <span>刷新技能</span>
          </button>
          <button
            type="button"
            className="ext-action-btn is-primary"
            disabled={isBusy || !effectiveSpaceId}
            onClick={openCreateModal}
          >
            <Plus size={13} strokeWidth={2} />
            <span>新建技能</span>
          </button>
        </div>
      </div>

      {status.kind === 'error' ? (
        <div className="ext-notice is-error" role="alert">
          {status.message}
        </div>
      ) : null}

      {status.kind === 'notice' ? (
        <div className="ext-notice is-success" role="status">
          {status.message}
        </div>
      ) : null}

      <div className="ext-card">
        {isLoading && skills.length === 0 ? (
          <div className="ext-empty-state">正在加载空间技能…</div>
        ) : skills.length === 0 ? (
          <div className="ext-empty-state">
            当前空间暂无技能胶囊。点击「新建技能」创建团队专属 SKILL.md。
          </div>
        ) : (
          skills.map((skill) => (
            <div key={skill.id} className="ext-row">
              <div className="ext-row-info">
                <div className="ext-badges">
                  <span className="ext-mono-badge">/{skill.slug}</span>
                  <span className="ext-row-title">{skill.name}</span>
                  <span
                    className={`ext-pill${
                      skill.scan_status === 'passed' || skill.scan_status === 'safe'
                        ? ' is-ok'
                        : skill.scan_status === 'blocked' ||
                            skill.scan_status === 'failed'
                          ? ' is-danger'
                          : ''
                    }`}
                  >
                    {skill.scan_status}
                  </span>
                </div>
                <span className="ext-row-sub">
                  {skill.description || '未填写技能简介'}
                </span>
              </div>

              <div className="ext-row-actions">
                <BaseSwitch
                  checked={skill.enabled}
                  onCheckedChange={(checked) =>
                    void handleToggleSkill(skill, checked)
                  }
                  ariaLabel={`${skill.enabled ? '停用' : '启用'}技能 ${skill.name}`}
                />
                <button
                  type="button"
                  className="ext-action-btn"
                  disabled={isBusy}
                  onClick={() => openEditModal(skill)}
                >
                  <Pencil size={13} strokeWidth={1.75} />
                  <span>编辑技能</span>
                </button>
                <button
                  type="button"
                  className="ext-action-btn is-danger"
                  disabled={isBusy}
                  onClick={() => setModal({ kind: 'delete', skill })}
                >
                  <Trash2 size={13} strokeWidth={1.75} />
                  <span>删除技能</span>
                </button>
              </div>
            </div>
          ))
        )}
      </div>

      {/* Create / Edit Skill Modal */}
      <ExtModal
        open={isEditorOpen}
        title={modal.kind === 'edit' ? '编辑空间技能' : '新建空间技能'}
        onClose={() => {
          if (!isBusy) setModal({ kind: 'closed' });
        }}
      >
        <form onSubmit={(e) => void handleSaveSkill(e)}>
          <div className="ext-dialog-body">
            <div className="ext-form-grid">
              <div className="ext-field">
                <label className="ext-label" htmlFor="skill-slug-input">
                  斜杠标识 (slug)
                </label>
                <input
                  id="skill-slug-input"
                  className="ext-input"
                  value={slug}
                  disabled={modal.kind === 'edit'}
                  onChange={(e) => setSlug(e.target.value)}
                  placeholder="例如：weekly-report"
                  required
                />
              </div>

              <div className="ext-field">
                <label className="ext-label" htmlFor="skill-name-input">
                  技能名称
                </label>
                <input
                  id="skill-name-input"
                  className="ext-input"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如：研发周报生成器"
                  required
                />
              </div>

              <div className="ext-field is-full">
                <label className="ext-label" htmlFor="skill-desc-input">
                  简介（可选）
                </label>
                <input
                  id="skill-desc-input"
                  className="ext-input"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="一句话说明适用场景与输出规范"
                />
              </div>

              <div className="ext-field is-full">
                <label className="ext-label" htmlFor="skill-content-input">
                  SKILL.md 提示词正文
                </label>
                <textarea
                  id="skill-content-input"
                  className="ext-textarea is-code"
                  value={contentMd}
                  onChange={(e) => {
                    setContentMd(e.target.value);
                    if (scanState.kind !== 'idle') {
                      setScanState({ kind: 'idle' });
                    }
                  }}
                  placeholder="# 目标&#10;请严格按照以下格式输出…"
                  required
                />
              </div>
            </div>

            <div className="ext-scan-bar">
              <button
                type="button"
                className="ext-action-btn"
                disabled={scanState.kind === 'scanning' || !contentMd.trim()}
                onClick={() => void handleRunScan()}
              >
                <ShieldCheck size={13} strokeWidth={1.75} />
                <span>
                  {scanState.kind === 'scanning' ? '预检中…' : '执行安全预检'}
                </span>
              </button>
              <span className="ext-row-sub">
                保存前建议先扫描潜在的提示词注入或越权指令
              </span>
            </div>

            {scanState.kind === 'error' ? (
              <div className="ext-notice is-error" role="alert">
                {scanState.message}
              </div>
            ) : null}

            {scanState.kind === 'done' ? (
              scanState.report.safe ? (
                <div className="ext-scan-banner is-safe" role="status">
                  <ShieldCheck size={15} strokeWidth={1.75} />
                  <span>安全预检通过，未检测到高危规则命中。</span>
                </div>
              ) : (
                <div className="ext-scan-findings" role="alert">
                  <div className="ext-scan-banner is-danger">
                    <ShieldAlert size={15} strokeWidth={1.75} />
                    <span>
                      发现 {scanState.report.findings.length} 项安全风险，请修复后再保存：
                    </span>
                  </div>
                  <div className="ext-finding-list">
                    {scanState.report.findings.map((finding, idx) => (
                      <div
                        key={`${finding.rule_id}-${finding.line}-${idx}`}
                        className="ext-finding-item"
                      >
                        <div className="ext-badges">
                          <span className="ext-pill is-danger">
                            {severityLabel(finding.severity)}
                          </span>
                          <span className="ext-mono-badge">
                            {finding.rule_id}
                          </span>
                          <span className="ext-row-sub tabular-nums">
                            第 {finding.line} 行 · {finding.category}
                          </span>
                        </div>
                        <p className="ext-finding-desc">{finding.description}</p>
                        {finding.snippet ? (
                          <code className="ext-finding-snippet">
                            {finding.snippet}
                          </code>
                        ) : null}
                        <p className="ext-finding-remediation">
                          修复建议：{finding.remediation}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
              )
            ) : null}
          </div>

          <div className="ext-dialog-footer">
            <button
              type="button"
              className="ext-action-btn"
              disabled={isBusy}
              onClick={() => setModal({ kind: 'closed' })}
            >
              取消
            </button>
            <button
              type="submit"
              className="ext-action-btn is-primary"
              disabled={
                isBusy ||
                !name.trim() ||
                !contentMd.trim() ||
                (modal.kind === 'create' && !slug.trim())
              }
            >
              {isBusy
                ? '保存中…'
                : modal.kind === 'edit'
                  ? '保存技能'
                  : '创建技能'}
            </button>
          </div>
        </form>
      </ExtModal>

      {/* Delete Skill Confirm Modal */}
      <ExtConfirmModal
        open={modal.kind === 'delete'}
        title="确认删除空间技能"
        description={
          modal.kind === 'delete'
            ? `确定删除技能「/${modal.skill.slug} · ${modal.skill.name}」吗？删除后对话中将无法再调用该技能。`
            : ''
        }
        confirmLabel="删除技能"
        busy={isBusy}
        onConfirm={() => void handleConfirmDelete()}
        onCancel={() => setModal({ kind: 'closed' })}
      />
    </>
  );
}

/* ==========================================================================
   Tab 3 — Wire v2 Plugins, Hot-Reload, ManifestV2 Review & External Bridges
   ========================================================================== */

function WirePluginsTab({
  onOpenManifestReview,
  approvedManifestIds,
  onPrefillMcpConnector,
}: {
  onOpenManifestReview: (spec: ManifestV2ReviewSpec) => void;
  approvedManifestIds: Record<string, string>;
  onPrefillMcpConnector: (draft: McpPrefillDraft) => void;
}) {
  const { activeSpaceId } = useAppState();
  const [plugins, setPlugins] = useState<WirePluginInfo[]>([]);
  const [channelBindings, setChannelBindings] = useState<
    ChannelBindingSummary[]
  >([]);
  const [status, setStatus] = useState<AsyncStatus>({ kind: 'loading' });
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [hotReloadBusy, setHotReloadBusy] = useState(false);
  const [lastHotReloadAt, setLastHotReloadAt] = useState<string | null>(null);

  const reverseMcpUrl = `${window.location.origin}/api/v1/mcp`;
  const imCallbackUrl = `${window.location.origin}/api/v1/channels/approvals/callback`;
  const devWatchCommand =
    'fdbase plugin dev --watch ./plugins/templates/starter-plugin';

  const loadPlugins = useCallback(
    async (signal?: AbortSignal) => {
      setStatus({ kind: 'loading' });
      try {
        const [list, bindings] = await Promise.all([
          listWirePlugins(signal),
          activeSpaceId
            ? listChannelBindings(activeSpaceId, signal).catch(() => [])
            : Promise.resolve([]),
        ]);
        if (signal?.aborted) return;
        setPlugins(list);
        setChannelBindings(bindings);
        setStatus({ kind: 'idle' });
      } catch (err) {
        if (signal?.aborted) return;
        setStatus({ kind: 'error', message: humanizeApiError(err) });
      }
    },
    [activeSpaceId],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadPlugins(controller.signal);
    return () => controller.abort();
  }, [loadPlugins]);

  const handleCopy = async (key: string, value: string) => {
    const ok = await copyTextToClipboard(value);
    if (ok) {
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1800);
    }
  };

  const handleTriggerHotReload = async () => {
    if (hotReloadBusy) return;
    setHotReloadBusy(true);
    try {
      const list = await listWirePlugins();
      setPlugins(list);
      setLastHotReloadAt(new Date().toISOString());
      setStatus({
        kind: 'notice',
        message: `已完成本地插件热重载探测，当前在线 ${list.length} 个 Wire v2 插件。`,
      });
    } catch (err) {
      setStatus({ kind: 'error', message: humanizeApiError(err) });
    } finally {
      setHotReloadBusy(false);
    }
  };

  const isLoading = status.kind === 'loading';

  return (
    <>
      <div className="ext-header">
        <div>
          <h2 className="ext-heading">Wire 插件、热重载与外部桥接</h2>
          <p className="ext-desc">
            管理在线 Wire v2 外部扩展进程、本地开发热重载、ManifestV2 沙箱权限审查及外部桥接指南。
          </p>
        </div>
        <div className="ext-header-actions">
          <button
            type="button"
            className="ext-action-btn"
            disabled={isLoading || hotReloadBusy}
            onClick={() => void loadPlugins()}
          >
            <RefreshCw size={13} strokeWidth={1.75} />
            <span>刷新插件列表</span>
          </button>
        </div>
      </div>

      {status.kind === 'error' ? (
        <div className="ext-notice is-error" role="alert">
          {status.message}
        </div>
      ) : null}

      {status.kind === 'notice' ? (
        <div className="ext-notice is-success" role="status">
          {status.message}
        </div>
      ) : null}

      {/* Local Dev Plugin Hot-Reload Control Panel */}
      <h3 className="ext-section-title">本地开发插件热重载</h3>
      <div className="ext-card">
        <div className="ext-row-stack">
          <div className="ext-row-top">
            <div className="ext-row-info">
              <div className="ext-badges">
                <Flame size={14} strokeWidth={1.75} />
                <span className="ext-row-title">Sidecar / Wire v2 热重载监听</span>
                <span
                  className={`ext-pill${
                    hotReloadBusy
                      ? ' is-warn'
                      : lastHotReloadAt
                        ? ' is-ok'
                        : ''
                  }`}
                >
                  {hotReloadBusy
                    ? '重载探测中'
                    : lastHotReloadAt
                      ? '已同步'
                      : '待命'}
                </span>
              </div>
              <span className="ext-row-sub tabular-nums">
                {lastHotReloadAt
                  ? `最近热重载同步：${formatDateTime(lastHotReloadAt)} · 在线插件 ${plugins.length} 个`
                  : '在本地终端启动监听后，点击右侧按钮立即刷新 Wire v2 工具目录与心跳状态。'}
              </span>
            </div>
            <div className="ext-row-actions">
              <button
                type="button"
                className="ext-action-btn"
                onClick={() =>
                  onOpenManifestReview(
                    BUILTIN_EXTERNAL_MANIFESTS['starter-plugin'],
                  )
                }
              >
                <ShieldCheck size={13} strokeWidth={1.75} />
                <span>审查 Starter 权限</span>
              </button>
              <button
                type="button"
                className="ext-action-btn is-primary"
                disabled={hotReloadBusy}
                onClick={() => void handleTriggerHotReload()}
              >
                <RefreshCw size={13} strokeWidth={1.75} />
                <span>{hotReloadBusy ? '重载中…' : '触发热重载'}</span>
              </button>
            </div>
          </div>

          <div className="ext-endpoint-box">
            <code className="ext-endpoint-code selectable">
              {devWatchCommand}
            </code>
            <button
              type="button"
              className="ext-action-btn"
              onClick={() => void handleCopy('dev-watch', devWatchCommand)}
            >
              {copiedKey === 'dev-watch' ? (
                <>
                  <Check size={13} strokeWidth={2} />
                  <span>已复制</span>
                </>
              ) : (
                <>
                  <Copy size={13} strokeWidth={1.75} />
                  <span>复制开发命令</span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>

      {/* External Bridges Quick Configuration Guides */}
      <h3 className="ext-section-title">外部扩展快捷配置指南（ManifestV2）</h3>
      <div className="ext-guide-grid">
        {/* Guide 1: Authenticated Browser MCP (ext-auth-browser) */}
        <div className="ext-card ext-guide-card">
          <div className="ext-row-stack">
            <div className="ext-badges">
              <Globe size={14} strokeWidth={1.75} />
              <span className="ext-row-title">已登录浏览器 MCP 桥接</span>
              <span className="ext-mono-badge">ext-auth-browser</span>
              <span className="ext-pill is-warn">G1</span>
              {approvedManifestIds['ext.auth-browser'] ? (
                <span className="ext-pill is-ok">已过审</span>
              ) : null}
            </div>
            <p className="ext-row-sub">
              复用本机已登录浏览器会话执行受控网页抓取与表单交互（Streamable HTTP，出站限定
              <code>docs.github.com</code> / <code>github.com</code>，写入经 HITL 审批）。
            </p>
            <div className="ext-tool-pills">
              <span className="ext-mono-badge">browser.read</span>
              <span className="ext-mono-badge">browser.interact</span>
              <span className="ext-pill">
                <KeyRound size={11} strokeWidth={1.75} />{' '}
                AUTH_BROWSER_BRIDGE_TOKEN
              </span>
            </div>
            <div className="ext-row-actions">
              <button
                type="button"
                className="ext-action-btn"
                onClick={() =>
                  onOpenManifestReview(
                    BUILTIN_EXTERNAL_MANIFESTS['ext-auth-browser'],
                  )
                }
              >
                <ShieldCheck size={13} strokeWidth={1.75} />
                <span>ManifestV2 权限审查</span>
              </button>
              <button
                type="button"
                className="ext-action-btn is-primary"
                onClick={() =>
                  onPrefillMcpConnector({
                    name: 'ext-auth-browser (本机认证浏览器)',
                    transport: 'http',
                    endpointUrl: '',
                    allowPrivate: true,
                  })
                }
              >
                <Plug size={13} strokeWidth={1.75} />
                <span>去 MCP 快捷预填</span>
              </button>
            </div>
          </div>
        </div>

        {/* Guide 2: IM Approval Channel Bridge (ext-channel-im-bridge) */}
        <div className="ext-card ext-guide-card">
          <div className="ext-row-stack">
            <div className="ext-badges">
              <MessageSquareShare size={14} strokeWidth={1.75} />
              <span className="ext-row-title">IM 审批通道外部桥接</span>
              <span className="ext-mono-badge">ext-channel-im-bridge</span>
              <span className="ext-pill is-warn">G1</span>
              <span className="ext-pill tabular-nums">
                已绑定 {channelBindings.length} 个通道
              </span>
              {approvedManifestIds['ext.channel-im-bridge'] ? (
                <span className="ext-pill is-ok">已过审</span>
              ) : null}
            </div>
            <p className="ext-row-sub">
              将 HITL 审批卡片双向同步至 Telegram / Slack / Webhook，审批按钮回调经
              <code>FDBASE_CALLBACK_SIGNING_SECRET</code> HMAC 验签后直接生效。
            </p>
            <div className="ext-endpoint-box">
              <code className="ext-endpoint-code selectable">
                {imCallbackUrl}
              </code>
              <button
                type="button"
                className="ext-action-btn"
                onClick={() => void handleCopy('im-callback', imCallbackUrl)}
              >
                {copiedKey === 'im-callback' ? (
                  <>
                    <Check size={13} strokeWidth={2} />
                    <span>已复制</span>
                  </>
                ) : (
                  <>
                    <Copy size={13} strokeWidth={1.75} />
                    <span>复制回调地址</span>
                  </>
                )}
              </button>
            </div>
            <div className="ext-row-actions">
              <button
                type="button"
                className="ext-action-btn"
                onClick={() =>
                  onOpenManifestReview(
                    BUILTIN_EXTERNAL_MANIFESTS['ext-channel-im-bridge'],
                  )
                }
              >
                <ShieldCheck size={13} strokeWidth={1.75} />
                <span>ManifestV2 权限审查</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Reverse MCP Server Connection Card */}
      <h3 className="ext-section-title">反向 MCP Server 接入点</h3>
      <div className="ext-card">
        <div className="ext-row-stack">
          <div className="ext-row-info">
            <span className="ext-row-title">Streamable HTTP MCP 端点</span>
            <span className="ext-row-sub">
              支持通过 Bearer Token 或「系统设置 → 安全与令牌」签发的 Scoped API Token 鉴权接入（Header：
              <code>Authorization: Bearer &lt;token&gt;</code>）。
            </span>
          </div>
          <div className="ext-endpoint-box">
            <code className="ext-endpoint-code selectable">{reverseMcpUrl}</code>
            <button
              type="button"
              className="ext-action-btn is-primary"
              onClick={() => void handleCopy('reverse-mcp', reverseMcpUrl)}
            >
              {copiedKey === 'reverse-mcp' ? (
                <>
                  <Check size={13} strokeWidth={2} />
                  <span>已复制</span>
                </>
              ) : (
                <>
                  <Copy size={13} strokeWidth={1.75} />
                  <span>复制连接地址</span>
                </>
              )}
            </button>
          </div>
        </div>
      </div>

      {/* Connected Wire v2 External Plugins */}
      <h3 className="ext-section-title">已连接的 Wire v2 外部插件</h3>
      <div className="ext-card">
        {isLoading && plugins.length === 0 ? (
          <div className="ext-empty-state">正在查询在线 Wire 插件…</div>
        ) : plugins.length === 0 ? (
          <div className="ext-empty-state">
            当前暂无在线的 Wire v2 外部插件连接。
          </div>
        ) : (
          plugins.map((plugin) => (
            <div key={plugin.plugin_id} className="ext-row-stack">
              <div className="ext-row-top">
                <div className="ext-row-info">
                  <div className="ext-badges">
                    <span className="ext-row-title">{plugin.plugin_id}</span>
                    <span className="ext-mono-badge">v{plugin.version}</span>
                    <span
                      className={`ext-pill${
                        plugin.healthy === false ? ' is-danger' : ' is-ok'
                      }`}
                    >
                      {plugin.healthy === false ? '心跳异常' : '在线'}
                    </span>
                    <span className="ext-pill tabular-nums">
                      {plugin.tools.length} 个工具
                    </span>
                  </div>
                  <span className="ext-row-sub tabular-nums">
                    连接时间：{formatDateTime(plugin.connected_at)}
                    {plugin.last_heartbeat_at
                      ? ` · 最近心跳：${formatDateTime(plugin.last_heartbeat_at)}`
                      : ''}
                  </span>
                </div>
              </div>

              {plugin.capabilities && plugin.capabilities.length > 0 ? (
                <div className="ext-tool-pills" aria-label="插件能力">
                  {plugin.capabilities.map((cap) => (
                    <span key={cap} className="ext-pill">
                      {cap}
                    </span>
                  ))}
                </div>
              ) : null}

              {plugin.tools.length > 0 ? (
                <div className="ext-tool-pills" aria-label="暴露工具列表">
                  {plugin.tools.map((tool) => (
                    <span key={tool} className="ext-mono-badge">
                      {tool}
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
          ))
        )}
      </div>
    </>
  );
}

/* ==========================================================================
   Main ExtensionsView Component
   ========================================================================== */

const EXT_NAV_ITEMS: Array<{
  id: ExtensionsTab;
  label: string;
  icon: typeof Plug;
  desktopOnly?: boolean;
}> = [
  { id: 'catalog', label: '统一插件目录', icon: Layers },
  {
    id: 'local-harness',
    label: '本机助手引擎',
    icon: Laptop,
    desktopOnly: true,
  },
  { id: 'mcp', label: 'MCP 连接器', icon: Plug },
  { id: 'skills', label: '空间技能', icon: Sparkles },
  { id: 'wire', label: 'Wire 插件与桥接', icon: Radio },
];

export interface ExtensionsViewProps {
  onOpenApprovals?: () => void;
}

export function ExtensionsView({ onOpenApprovals }: ExtensionsViewProps) {
  const [activeTab, setActiveTab] = useState<ExtensionsTab>('catalog');
  const [reviewingManifest, setReviewingManifest] =
    useState<ManifestV2ReviewSpec | null>(null);
  const [approvedManifestIds, setApprovedManifestIds] = useState<
    Record<string, string>
  >({});
  const [mcpPrefillDraft, setMcpPrefillDraft] =
    useState<McpPrefillDraft | null>(null);

  const isDesktop = desktopBridge.isDesktopRuntime();
  const visibleNavItems = useMemo(
    () => EXT_NAV_ITEMS.filter((item) => !item.desktopOnly || isDesktop),
    [isDesktop],
  );

  const handleApproveManifest = (spec: ManifestV2ReviewSpec) => {
    setApprovedManifestIds((prev) => ({
      ...prev,
      [spec.id]: new Date().toISOString(),
    }));
    setReviewingManifest(null);
  };

  const handlePrefillMcpConnector = (draft: McpPrefillDraft) => {
    setMcpPrefillDraft(draft);
    setActiveTab('mcp');
  };

  return (
    <div className="ext-shell">
      <nav className="ext-nav" aria-label="扩展中心分组">
        <span className="ext-nav-label">扩展中心</span>
        {visibleNavItems.map((item) => {
          const Icon = item.icon;
          const isActive = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              className={`ext-nav-btn${isActive ? ' is-active' : ''}`}
              aria-current={isActive ? 'page' : undefined}
              onClick={() => setActiveTab(item.id)}
            >
              <Icon size={15} strokeWidth={1.75} />
              <span>{item.label}</span>
            </button>
          );
        })}
      </nav>

      <div className="ext-content">
        <div className="ext-inner">
          {activeTab === 'catalog' ? (
            <UnifiedCatalogTab onOpenApprovals={onOpenApprovals} />
          ) : null}
          {activeTab === 'local-harness' && isDesktop ? (
            <LocalHarnessSection />
          ) : null}
          {activeTab === 'mcp' ? (
            <McpConnectorsTab
              prefillDraft={mcpPrefillDraft}
              onConsumePrefill={() => setMcpPrefillDraft(null)}
            />
          ) : null}
          {activeTab === 'skills' ? <SpaceSkillsTab /> : null}
          {activeTab === 'wire' ? (
            <WirePluginsTab
              onOpenManifestReview={setReviewingManifest}
              approvedManifestIds={approvedManifestIds}
              onPrefillMcpConnector={handlePrefillMcpConnector}
            />
          ) : null}
        </div>
      </div>

      <ManifestPermissionModal
        spec={reviewingManifest}
        onApprove={handleApproveManifest}
        onClose={() => setReviewingManifest(null)}
      />
    </div>
  );
}
