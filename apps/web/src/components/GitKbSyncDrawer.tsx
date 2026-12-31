import { useEffect, useState, type FormEvent, type KeyboardEvent } from 'react';
import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowUpFromLine,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  GitBranch,
  GitCommitHorizontal,
  KeyRound,
  RefreshCw,
  Settings2,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import type { GitKbAuthKind, GitKbSyncStatus } from '../api/gitkb';
import { useGitKb } from '../hooks/useGitKb';
import { BaseSwitch, Select, Sheet, type SelectOption } from '../primitives';
import './gitkb-drawer.css';

export interface GitKbSyncDrawerProps {
  open: boolean;
  spaceId: string | null;
  onClose: () => void;
  onSynced?: () => void;
}

type DrawerPanel = 'default' | 'config' | 'confirm_unbind';

const AUTH_OPTIONS: SelectOption[] = [
  { value: 'none', label: '无凭据（公开仓库）' },
  { value: 'pat', label: 'Personal Access Token (HTTPS)' },
  { value: 'ssh_key', label: 'SSH 私钥' },
];

function shortSha(sha: string | null | undefined): string {
  if (!sha || sha.trim().length === 0) return '未同步';
  return sha.trim().slice(0, 7);
}

function formatSyncTime(iso: string | null | undefined): string {
  if (!iso) return '尚未同步';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  if (sameDay) return `${hh}:${mm}`;
  const mo = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${mo}-${dd} ${hh}:${mm}`;
}

function syncStatusLabel(status: GitKbSyncStatus): string {
  switch (status) {
    case 'idle':
      return '空闲';
    case 'succeeded':
      return '已同步';
    case 'conflict':
      return '存在冲突';
    case 'failed':
      return '失败';
    case 'pending_approval':
      return '待审批';
  }
}

function isImeComposing(event: KeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229;
}

export function GitKbSyncDrawer({
  open,
  spaceId,
  onClose,
  onSynced,
}: GitKbSyncDrawerProps) {
  const gitkb = useGitKb({ open, spaceId, onSynced });
  const [panel, setPanel] = useState<DrawerPanel>('default');
  const [commitMessage, setCommitMessage] = useState('');

  useEffect(() => {
    if (open) {
      setPanel('default');
      setCommitMessage('');
    }
  }, [open, spaceId]);

  const isBusy = gitkb.phase !== 'idle';
  const isConfigured = gitkb.config !== null;

  const latestConflictRun = gitkb.runs.find(
    (run) => run.status === 'conflict' && run.conflict_paths.length > 0,
  );
  const hasConflict =
    gitkb.config?.last_sync_status === 'conflict' ||
    Boolean(gitkb.lastResult?.conflict_detected);
  const conflictPaths =
    gitkb.lastResult?.run.conflict_paths.length
      ? gitkb.lastResult.run.conflict_paths
      : (latestConflictRun?.conflict_paths ?? []);

  const approvalId =
    gitkb.lastResult?.requires_approval
      ? gitkb.lastResult.approval_id ?? gitkb.lastResult.run.approval_id
      : gitkb.config?.last_sync_status === 'pending_approval'
        ? (gitkb.runs.find((run) => run.approval_id)?.approval_id ?? null)
        : null;
  const hasPendingApproval =
    Boolean(gitkb.lastResult?.requires_approval) ||
    gitkb.config?.last_sync_status === 'pending_approval';

  const handleSaveSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (isBusy) return;
    const ok = await gitkb.saveConfig();
    if (ok) {
      setPanel('default');
    }
  };

  const handleFormKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      if (!isBusy) {
        void gitkb.saveConfig().then((ok) => {
          if (ok) setPanel('default');
        });
      }
    }
  };

  const handlePush = async () => {
    if (isBusy || !isConfigured) return;
    const result = await gitkb.push(commitMessage);
    if (result && !result.conflict_detected) {
      setCommitMessage('');
    }
  };

  const handleCommitKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      void handlePush();
    }
  };

  const handleConfirmUnbind = async () => {
    if (isBusy) return;
    const ok = await gitkb.removeBinding();
    if (ok) {
      setPanel('default');
    }
  };

  const drawerDescription = isConfigured
    ? `${gitkb.config?.remote_url ?? ''} · ${gitkb.config?.branch ?? 'main'}`
    : '将当前知识空间与远端 Git 仓库双向同步 Markdown 文档';

  const renderConfigForm = () => (
    <form className="gitkb-form" onSubmit={(e) => void handleSaveSubmit(e)}>
      <div className="gitkb-field">
        <label className="gitkb-label" htmlFor="gitkb-remote-url">
          远端仓库地址
        </label>
        <input
          id="gitkb-remote-url"
          type="text"
          className="gitkb-input"
          value={gitkb.remoteUrl}
          onChange={(e) => gitkb.setRemoteUrl(e.target.value)}
          onKeyDown={handleFormKeyDown}
          placeholder="https://github.com/org/knowledge-base.git"
          disabled={isBusy || !spaceId}
          required
        />
      </div>

      <div className="gitkb-field-grid">
        <div className="gitkb-field">
          <label className="gitkb-label" htmlFor="gitkb-branch">
            分支
          </label>
          <input
            id="gitkb-branch"
            type="text"
            className="gitkb-input"
            value={gitkb.branch}
            onChange={(e) => gitkb.setBranch(e.target.value)}
            onKeyDown={handleFormKeyDown}
            placeholder="main"
            disabled={isBusy || !spaceId}
          />
        </div>

        <div className="gitkb-field">
          <label className="gitkb-label" htmlFor="gitkb-path-prefix">
            子目录前缀（可选）
          </label>
          <input
            id="gitkb-path-prefix"
            type="text"
            className="gitkb-input"
            value={gitkb.pathPrefix}
            onChange={(e) => gitkb.setPathPrefix(e.target.value)}
            onKeyDown={handleFormKeyDown}
            placeholder="docs/"
            disabled={isBusy || !spaceId}
          />
        </div>
      </div>

      <div className="gitkb-field">
        <label className="gitkb-label" htmlFor="gitkb-auth-kind">
          认证方式
        </label>
        <Select
          id="gitkb-auth-kind"
          ariaLabel="选择 Git 仓库认证方式"
          value={gitkb.authKind}
          onChange={(val) => gitkb.setAuthKind(val as GitKbAuthKind)}
          options={AUTH_OPTIONS}
          disabled={isBusy || !spaceId}
        />
      </div>

      {gitkb.authKind !== 'none' ? (
        <div className="gitkb-field">
          <div className="gitkb-label-row">
            <label className="gitkb-label" htmlFor="gitkb-credential-secret">
              {gitkb.authKind === 'ssh_key' ? 'SSH 私钥凭据' : '访问令牌 (PAT)'}
            </label>
            {gitkb.config?.has_credential ? (
              <button
                type="button"
                className="gitkb-inline-link-btn"
                disabled={isBusy}
                onClick={() => void gitkb.clearCredential()}
              >
                清除凭据
              </button>
            ) : null}
          </div>
          <input
            id="gitkb-credential-secret"
            type="password"
            autoComplete="new-password"
            className="gitkb-input"
            value={gitkb.credentialSecret}
            onChange={(e) => gitkb.setCredentialSecret(e.target.value)}
            onKeyDown={handleFormKeyDown}
            placeholder={
              gitkb.config?.has_credential
                ? '已保存凭据（留空保持不变）'
                : gitkb.authKind === 'ssh_key'
                  ? '粘贴私钥内容（仅写入加密保险箱，不回显）'
                  : '输入 Personal Access Token（仅写入，不回显）'
            }
            disabled={isBusy || !spaceId}
          />
          {gitkb.config?.has_credential ? (
            <div className="gitkb-credential-hint">
              <KeyRound size={12} strokeWidth={1.75} aria-hidden="true" />
              <span className="gitkb-mono tabular-nums">
                {gitkb.config.credential_fingerprint ?? '已加密保存凭据'}
              </span>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="gitkb-switch-group">
        <div className="gitkb-switch-row">
          <div className="gitkb-switch-copy">
            <span className="gitkb-switch-title">允许 SSH 协议地址</span>
            <span className="gitkb-switch-desc">
              启用 git@host:org/repo.git 与 ssh:// 协议
            </span>
          </div>
          <BaseSwitch
            checked={gitkb.allowSsh}
            onCheckedChange={gitkb.setAllowSsh}
            ariaLabel="允许 SSH 协议地址"
          />
        </div>

        <div className="gitkb-switch-row">
          <div className="gitkb-switch-copy">
            <span className="gitkb-switch-title">推送前需人工审批 (HITL)</span>
            <span className="gitkb-switch-desc">
              每次推送先进入审批队列，批准后再写入远端分支
            </span>
          </div>
          <BaseSwitch
            checked={gitkb.requirePushApproval}
            onCheckedChange={gitkb.setRequirePushApproval}
            ariaLabel="推送前需人工审批"
          />
        </div>

        <div className="gitkb-switch-row">
          <div className="gitkb-switch-copy">
            <span className="gitkb-switch-title">拉取后自动触发 RAG 索引</span>
            <span className="gitkb-switch-desc">
              同步 Markdown 文档后自动更新语义检索索引
            </span>
          </div>
          <BaseSwitch
            checked={gitkb.autoRagSync}
            onCheckedChange={gitkb.setAutoRagSync}
            ariaLabel="拉取后自动触发 RAG 索引"
          />
        </div>
      </div>

      <div className="gitkb-form-actions">
        {isConfigured ? (
          <button
            type="button"
            className="gitkb-secondary-btn"
            disabled={isBusy}
            onClick={() => {
              gitkb.resetDraft();
              setPanel('default');
            }}
          >
            取消
          </button>
        ) : null}
        <button
          type="submit"
          className="gitkb-primary-btn"
          disabled={isBusy || !spaceId || !gitkb.remoteUrl.trim()}
        >
          {gitkb.phase === 'saving'
            ? '保存中…'
            : isConfigured
              ? '保存配置'
              : '绑定仓库'}
        </button>
      </div>
    </form>
  );

  return (
    <Sheet
      side="right"
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
      title="Git 知识库同步"
      description={drawerDescription}
    >
      <div className="gitkb-drawer-root">
        {gitkb.error ? (
          <div className="gitkb-callout is-danger" role="alert">
            <div className="gitkb-callout-body">
              <AlertTriangle size={14} strokeWidth={1.85} aria-hidden="true" />
              <span>{gitkb.error}</span>
            </div>
            <button
              type="button"
              className="gitkb-callout-dismiss"
              aria-label="关闭错误提示"
              onClick={gitkb.clearFeedback}
            >
              <X size={13} strokeWidth={1.75} />
            </button>
          </div>
        ) : null}

        {gitkb.notice ? (
          <div className="gitkb-callout is-notice" role="status">
            <div className="gitkb-callout-body">
              <CheckCircle2 size={14} strokeWidth={1.85} aria-hidden="true" />
              <span>{gitkb.notice}</span>
            </div>
            <button
              type="button"
              className="gitkb-callout-dismiss"
              aria-label="关闭状态提示"
              onClick={gitkb.clearFeedback}
            >
              <X size={13} strokeWidth={1.75} />
            </button>
          </div>
        ) : null}

        {hasConflict ? (
          <div className="gitkb-callout is-warning" role="alert">
            <div className="gitkb-callout-stack">
              <div className="gitkb-callout-title">
                <AlertTriangle size={14} strokeWidth={1.85} aria-hidden="true" />
                <span>检测到远端冲突</span>
              </div>
              <p className="gitkb-callout-text">
                远端分支已领先，已中止推送以防覆盖。请先执行「拉取同步」合并变更后再推送。
              </p>
              {conflictPaths.length > 0 ? (
                <ul className="gitkb-conflict-list">
                  {conflictPaths.map((path) => (
                    <li key={path} className="gitkb-mono">
                      {path}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          </div>
        ) : null}

        {hasPendingApproval ? (
          <div className="gitkb-callout is-info" role="status">
            <div className="gitkb-callout-stack">
              <div className="gitkb-callout-title">
                <ShieldCheck size={14} strokeWidth={1.85} aria-hidden="true" />
                <span>推送请求已提交人工审批 (HITL)</span>
              </div>
              <p className="gitkb-callout-text">
                当前空间开启了推送审批，审批通过后将自动写入远端仓库。
                {approvalId ? (
                  <>
                    {' '}
                    审批单号：
                    <code className="gitkb-mono tabular-nums">
                      {approvalId}
                    </code>
                  </>
                ) : null}
              </p>
            </div>
          </div>
        ) : null}

        {gitkb.phase === 'loading' && !gitkb.config ? (
          <div className="gitkb-empty-state" role="status">
            正在读取 Git 同步配置…
          </div>
        ) : !gitkb.config ? (
          <section className="gitkb-section">
            <div className="gitkb-section-head">
              <h3 className="gitkb-section-title">绑定远端 Git 仓库</h3>
            </div>
            {renderConfigForm()}
          </section>
        ) : (
          <>
            {/* Concise Top Status Strip */}
            <section className="gitkb-status-card" aria-label="同步状态概览">
              <div className="gitkb-status-top">
                <div className="gitkb-status-chips">
                  <span className="gitkb-meta-pill">
                    <GitBranch size={12} strokeWidth={1.8} aria-hidden="true" />
                    <span>{gitkb.config.branch}</span>
                  </span>
                  <span className="gitkb-meta-pill gitkb-mono tabular-nums">
                    <GitCommitHorizontal
                      size={12}
                      strokeWidth={1.8}
                      aria-hidden="true"
                    />
                    <span>{shortSha(gitkb.config.last_synced_commit)}</span>
                  </span>
                </div>
                <span
                  className={`gitkb-status-badge is-${gitkb.config.last_sync_status}`}
                >
                  <span className="gitkb-status-dot" aria-hidden="true" />
                  <span>{syncStatusLabel(gitkb.config.last_sync_status)}</span>
                </span>
              </div>

              <div className="gitkb-status-meta">
                <span className="gitkb-remote-url truncate">
                  {gitkb.config.remote_url}
                  {gitkb.config.path_prefix
                    ? ` (${gitkb.config.path_prefix})`
                    : ''}
                </span>
                <span className="gitkb-sync-time tabular-nums">
                  <Clock size={11} strokeWidth={1.8} aria-hidden="true" />
                  <span>{formatSyncTime(gitkb.config.last_synced_at)}</span>
                </span>
              </div>

              {gitkb.remoteCheck ? (
                <div className="gitkb-remote-probe">
                  <span className="gitkb-mono tabular-nums">
                    远端 HEAD：{shortSha(gitkb.remoteCheck.remote_head)}
                  </span>
                  <span>
                    {gitkb.remoteCheck.diverged ? '远端有新提交' : '与远端一致'}
                  </span>
                </div>
              ) : null}
            </section>

            {/* Primary Daily Action Bar */}
            <section className="gitkb-section" aria-label="同步操作">
              <div className="gitkb-action-bar">
                <button
                  type="button"
                  className="gitkb-primary-btn"
                  disabled={isBusy}
                  onClick={() => void gitkb.pull()}
                >
                  <ArrowDownToLine size={13} strokeWidth={1.9} />
                  <span>
                    {gitkb.phase === 'pulling' ? '拉取中…' : '拉取同步'}
                  </span>
                </button>
                <button
                  type="button"
                  className="gitkb-secondary-btn"
                  disabled={isBusy}
                  onClick={() => void handlePush()}
                >
                  <ArrowUpFromLine size={13} strokeWidth={1.9} />
                  <span>
                    {gitkb.phase === 'pushing' ? '推送中…' : '推送变更'}
                  </span>
                </button>
                <button
                  type="button"
                  className="gitkb-secondary-btn"
                  disabled={isBusy}
                  onClick={() => void gitkb.checkRemote()}
                >
                  <RefreshCw size={13} strokeWidth={1.85} />
                  <span>
                    {gitkb.phase === 'checking' ? '检查中…' : '检查远端'}
                  </span>
                </button>
              </div>

              <div className="gitkb-commit-row">
                <input
                  type="text"
                  className="gitkb-input"
                  value={commitMessage}
                  onChange={(e) => setCommitMessage(e.target.value)}
                  onKeyDown={handleCommitKeyDown}
                  placeholder="可选：自定义推送提交说明（Enter 推送）"
                  aria-label="推送提交说明"
                  disabled={isBusy}
                />
              </div>
            </section>

            {/* Progressive Disclosure: Configuration Panel */}
            <section className="gitkb-section">
              <button
                type="button"
                className="gitkb-collapse-trigger"
                aria-expanded={panel === 'config'}
                onClick={() =>
                  setPanel((prev) => (prev === 'config' ? 'default' : 'config'))
                }
              >
                <span className="gitkb-collapse-label">
                  <Settings2 size={13} strokeWidth={1.8} aria-hidden="true" />
                  <span>仓库配置与安全策略</span>
                </span>
                {panel === 'config' ? (
                  <ChevronUp size={14} strokeWidth={1.8} aria-hidden="true" />
                ) : (
                  <ChevronDown size={14} strokeWidth={1.8} aria-hidden="true" />
                )}
              </button>

              {panel === 'config' ? (
                <div className="gitkb-collapse-body">
                  {renderConfigForm()}

                  <div className="gitkb-danger-zone">
                    <button
                      type="button"
                      className="gitkb-danger-outline-btn"
                      disabled={isBusy}
                      onClick={() => setPanel('confirm_unbind')}
                    >
                      <Trash2 size={13} strokeWidth={1.85} />
                      <span>解除仓库绑定</span>
                    </button>
                  </div>
                </div>
              ) : null}

              {panel === 'confirm_unbind' ? (
                <div className="gitkb-confirm-bar" role="alert">
                  <p className="gitkb-confirm-text">
                    解除绑定会清除仓库配置与已存凭据，但不会删除当前空间已有文档。确认解除？
                  </p>
                  <div className="gitkb-confirm-actions">
                    <button
                      type="button"
                      className="gitkb-secondary-btn"
                      disabled={isBusy}
                      onClick={() => setPanel('config')}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="gitkb-danger-btn"
                      disabled={isBusy}
                      onClick={() => void handleConfirmUnbind()}
                    >
                      {gitkb.phase === 'deleting' ? '解除中…' : '确认解除'}
                    </button>
                  </div>
                </div>
              ) : null}
            </section>

            {/* Sync History Ledger */}
            <section className="gitkb-section" aria-label="同步历史记录">
              <div className="gitkb-section-head">
                <h3 className="gitkb-section-title">同步历史</h3>
                <span className="gitkb-section-count tabular-nums">
                  {gitkb.runs.length}
                </span>
              </div>

              {gitkb.runs.length === 0 ? (
                <div className="gitkb-empty-state">
                  暂无同步记录，点击「拉取同步」开始首次同步。
                </div>
              ) : (
                <ul className="gitkb-ledger">
                  {gitkb.runs.map((run) => (
                    <li key={run.id} className="gitkb-ledger-item">
                      <div className="gitkb-ledger-row">
                        <div className="gitkb-ledger-left">
                          <span className="gitkb-direction-pill">
                            {run.direction === 'pull' ? 'Pull' : 'Push'}
                          </span>
                          <span
                            className={`gitkb-status-badge is-${run.status}`}
                          >
                            <span
                              className="gitkb-status-dot"
                              aria-hidden="true"
                            />
                            <span>{syncStatusLabel(run.status)}</span>
                          </span>
                        </div>
                        <span className="gitkb-ledger-time tabular-nums">
                          {formatSyncTime(run.created_at)}
                        </span>
                      </div>

                      <div className="gitkb-ledger-metrics">
                        <span className="gitkb-diff-counts tabular-nums">
                          <span className="gitkb-diff-added">
                            +{run.files_added}
                          </span>
                          <span className="gitkb-diff-sep">/</span>
                          <span className="gitkb-diff-updated">
                            ~{run.files_updated}
                          </span>
                          <span className="gitkb-diff-sep">/</span>
                          <span className="gitkb-diff-deleted">
                            -{run.files_deleted}
                          </span>
                        </span>
                        <span className="gitkb-ledger-sha gitkb-mono tabular-nums">
                          {shortSha(run.commit_after)}
                        </span>
                      </div>

                      {run.message ? (
                        <p className="gitkb-ledger-msg">{run.message}</p>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </>
        )}

        <div className="gitkb-drawer-footer">
          <button
            type="button"
            className="gitkb-secondary-btn"
            aria-label="关闭 Git 同步抽屉"
            onClick={onClose}
          >
            关闭
          </button>
        </div>
      </div>
    </Sheet>
  );
}
