import { useState, type KeyboardEvent } from 'react';
import { RefreshCw, ShieldCheck, X } from 'lucide-react';
import type { AuthorizedDeviceView, ConnectDriverView } from '../../api/connectApi';
import { useSettingsRemoteConnect } from '../../hooks/settings/useSettingsRemoteConnect';
import { isImeComposingKeyEvent } from '../../lib/ime';
import { BaseSwitch, Dialog } from '../../primitives';
import { ConfirmDialog } from './ConfirmDialog';
import { SettingsPageHeader } from './SettingsPageHeader';

type ConfirmAction = { kind: 'none' } | { kind: 'uninstall_cloud' } | { kind: 'full_revoke'; device: AuthorizedDeviceView };
type PairDialogMode = 'closed' | 'open';

function driverStateLabel(d: ConnectDriverView, masterOn: boolean): string {
  if (!masterOn) return '随总开关暂停';
  if (d.runtime_state === 'offline_locked') return '离线硬锁';
  if (d.dormant || d.runtime_state === 'dormant') return '休眠 · 0 出站';
  return d.effective_enabled ? '已启用' : '已停用';
}

export function RemoteConnectSection({ isAdmin }: { isAdmin: boolean }) {
  const rc = useSettingsRemoteConnect(isAdmin);
  const [confirmAction, setConfirmAction] = useState<ConfirmAction>({ kind: 'none' });
  const [pairDialog, setPairDialog] = useState<PairDialogMode>('closed');

  const st = rc.status;
  const busy = rc.phase.status !== 'idle';
  const masterOn = Boolean(st?.parent_enabled && !st.offline_only);
  const lan = rc.getDriver('connect.lan');
  const tailscale = rc.getDriver('connect.tailscale');
  const cloud = rc.getDriver('connect.cloud');
  const selfRelay = rc.getDriver('connect.self_relay');
  const showCloud = Boolean(cloud && cloud.installed && cloud.runtime_state !== 'uninstalled');

  const onEnterGuard = (e: KeyboardEvent<HTMLInputElement>, action: () => void) => {
    if (!isImeComposingKeyEvent(e) && e.key === 'Enter') { e.preventDefault(); action(); }
  };

  return (
    <>
      <SettingsPageHeader
        title="远程连接"
        actions={
          <>
            <span className="settings-pill" data-testid="rc-route-badge">{rc.routeBadge}</span>
            <button type="button" className="settings-action-btn" onClick={() => setPairDialog('open')} disabled={!isAdmin || !masterOn}>
              <ShieldCheck size={13} strokeWidth={1.75} />配对确认
            </button>
            <button type="button" className="settings-action-btn is-primary" onClick={() => void rc.refresh()} disabled={busy}>
              <RefreshCw size={13} strokeWidth={1.75} />{rc.phase.status === 'loading' ? '检测中…' : 'netcheck'}
            </button>
          </>
        }
      />

      {!isAdmin ? <div className="settings-notice">当前账号为只读权限，仅管理员可变更远程连接配置或吊销设备。</div> : null}
      {st?.offline_only ? <div className="settings-notice is-attention" role="status">进程处于 FDBASE_OFFLINE_ONLY=1 离线硬锁模式，所有外部连接已禁止。</div> : null}
      {st?.identity_recovery_required ? <div className="settings-notice is-error" role="alert">检测到主机身份绑定变更，当前处于受控恢复态，请核对主机密钥指纹。</div> : null}
      {rc.feedback.kind === 'error' ? <div className="settings-notice is-error" role="alert">{rc.feedback.message}</div> : null}
      {rc.feedback.kind === 'notice' ? <div className="settings-notice is-success" role="status">{rc.feedback.message}</div> : null}

      <div className="settings-card" data-settings-anchor="connect-drivers">
        <div className="settings-row">
          <div className="settings-row-info">
            <span className="settings-row-title">实例级远程连接总开关（core.connect）</span>
            <span className="settings-row-sub">
              {masterOn ? `主机 ${st?.host_id ?? '—'} · 指纹 ${rc.hostFingerprint || '计算中…'} · 关闭后所有子驱动级联停止` : '全部子驱动已级联停止，实例退回纯 127.0.0.1 回环模式。'}
            </span>
          </div>
          <BaseSwitch
            checked={Boolean(st?.parent_enabled)}
            ariaLabel="切换实例级远程连接总开关"
            onCheckedChange={(checked) => {
              if (!isAdmin || st?.offline_only) return;
              void rc.mutateDriver('core.connect', { enabled: checked }, checked ? '已开启 core.connect 远程连接总开关。' : '已关闭总开关，全部子驱动级联停止。');
            }}
          />
        </div>

        {lan ? (
          <div className="settings-row">
            <div className="settings-row-info">
              <span className="settings-row-title">connect.lan · {driverStateLabel(lan, masterOn)}</span>
              <span className="settings-row-sub">_fdbase._tcp 局域网发现（过滤容器网桥；HTTPS Web 按策略跳过 ws://）</span>
            </div>
            <BaseSwitch checked={lan.self_enabled} ariaLabel="切换 connect.lan" onCheckedChange={(c) => { if (isAdmin && masterOn) void rc.mutateDriver('connect.lan', { enabled: c }, c ? '已启用 connect.lan。' : '已关闭 connect.lan。'); }} />
          </div>
        ) : null}

        {tailscale ? (
          <div className="settings-row">
            <div className="settings-row-info">
              <span className="settings-row-title">connect.tailscale · {driverStateLabel(tailscale, masterOn)}</span>
              <span className="settings-row-sub">自动探测本机 Tailscale IP 与 MagicDNS 参与直连路由</span>
            </div>
            <BaseSwitch checked={tailscale.self_enabled} ariaLabel="切换 connect.tailscale" onCheckedChange={(c) => { if (isAdmin && masterOn) void rc.mutateDriver('connect.tailscale', { enabled: c }, c ? '已启用 connect.tailscale。' : '已关闭 connect.tailscale。'); }} />
          </div>
        ) : null}

        {showCloud && cloud ? (
          <div className="settings-row-stack" data-testid="rc-driver-cloud">
            <div className="settings-row-top">
              <div className="settings-row-info">
                <span className="settings-row-title">connect.cloud · {driverStateLabel(cloud, masterOn)}</span>
                <span className="settings-row-sub">安装即休眠（0 DNS、0 出站），支持自定义 relay_url 覆写或零残留彻底卸载。</span>
              </div>
              <div className="settings-row-actions">
                <button type="button" className="settings-action-btn" disabled={!isAdmin || !masterOn || busy} onClick={() => void rc.mutateDriver('connect.cloud', { enabled: !cloud.self_enabled }, cloud.self_enabled ? '已停用 connect.cloud。' : '已启用 connect.cloud。')}>
                  {cloud.self_enabled ? '停用' : '启用'}
                </button>
                <button type="button" className="settings-action-btn is-danger" disabled={!isAdmin || busy} onClick={() => setConfirmAction({ kind: 'uninstall_cloud' })}>卸载</button>
              </div>
            </div>
            <div className="settings-row-actions">
              <input
                type="url" className="settings-input" aria-label="自定义 relay_url 覆写" placeholder="wss://relay.fdbase.com（可填自建中继覆写）"
                value={rc.cloudRelayDraft} disabled={!isAdmin || !masterOn || busy} onChange={(e) => rc.setCloudRelayDraft(e.target.value)}
                onKeyDown={(e) => onEnterGuard(e, () => void rc.mutateDriver('connect.cloud', { config: { relay_url: rc.cloudRelayDraft.trim() } }, '已更新 connect.cloud relay_url。'))}
              />
              <button type="button" className="settings-action-btn" disabled={!isAdmin || !masterOn || busy} onClick={() => void rc.mutateDriver('connect.cloud', { config: { relay_url: rc.cloudRelayDraft.trim() } }, '已更新 connect.cloud relay_url。')}>保存中继</button>
            </div>
          </div>
        ) : null}

        {selfRelay ? (
          <div className="settings-row-stack" data-testid="rc-driver-self-relay">
            <div className="settings-row-top">
              <div className="settings-row-info">
                <span className="settings-row-title">connect.self_relay · {driverStateLabel(selfRelay, masterOn)}</span>
                <span className="settings-row-sub">零账号模式：直连自建 fdbase-relay 地址与一次性 Token。</span>
              </div>
              <BaseSwitch checked={selfRelay.self_enabled} ariaLabel="切换 connect.self_relay" onCheckedChange={(c) => { if (isAdmin && masterOn) void rc.mutateDriver('connect.self_relay', { enabled: c }, c ? '已启用自建中继驱动。' : '已关闭自建中继驱动。'); }} />
            </div>
            {selfRelay.self_enabled && masterOn ? (
              <div className="settings-row-actions">
                <input type="url" className="settings-input" aria-label="自建中继地址" placeholder="wss://relay.example.com" value={rc.selfRelayUrlDraft} disabled={!isAdmin || busy} onChange={(e) => rc.setSelfRelayUrlDraft(e.target.value)} />
                <input type="password" className="settings-input" aria-label="一次性中继 Token" placeholder="FDBase-Relay-Token" value={rc.selfRelayTokenDraft} disabled={!isAdmin || busy} onChange={(e) => rc.setSelfRelayTokenDraft(e.target.value)} />
                <button type="button" className="settings-action-btn" disabled={!isAdmin || busy} onClick={() => void rc.mutateDriver('connect.self_relay', { config: { relay_url: rc.selfRelayUrlDraft.trim(), relay_token: rc.selfRelayTokenDraft.trim() || undefined } }, '已保存自建中继配置。')}>应用</button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      <h3 className="settings-section-title">已授权设备（PG17 本地权威）</h3>
      <div className="settings-card" data-settings-anchor="connect-devices">
        {rc.devices.length === 0 ? (
          <div className="settings-empty-state">暂无已授权远程设备。</div>
        ) : rc.devices.map((dev) => (
          <div key={dev.device_id} className="settings-row">
            <div className="settings-row-info">
              <span className="settings-row-title">{dev.device_name} · {dev.platform}</span>
              <span className="settings-row-sub">指纹 {dev.device_key_fingerprint} · 作用域 {dev.scopes.join(', ')} · {dev.revoked_at ? '已彻底撤权' : dev.session_active ? '活跃会话' : '已登出（保留公钥）'}</span>
            </div>
            <div className="settings-row-actions">
              <button type="button" className="settings-action-btn" disabled={!isAdmin || busy || Boolean(dev.revoked_at)} onClick={() => void rc.handleDeviceExit(dev.device_id, 'daily_logout')}>日常登出</button>
              <button type="button" className="settings-action-btn is-danger" disabled={!isAdmin || busy || Boolean(dev.revoked_at)} onClick={() => setConfirmAction({ kind: 'full_revoke', device: dev })}>彻底撤权</button>
            </div>
          </div>
        ))}
      </div>

      <h3 className="settings-section-title">透明外联端点与 netcheck 诊断</h3>
      <div className="settings-card" data-settings-anchor="connect-audit">
        <div className="settings-row">
          <div className="settings-row-info">
            <span className="settings-row-title">HTTPS 2 档路由策略 · {rc.routeBadge}</span>
            <span className="settings-row-sub">{`策略 ${rc.routeDecision.policy} · 可用 ${rc.routeDecision.eligible.length} · 拦截/跳过 ${rc.routeDecision.skipped.length}`}</span>
          </div>
          <span className="settings-mono-badge">{typeof st?.netcheck?.status === 'string' ? st.netcheck.status : masterOn ? 'ready' : 'loopback'}</span>
        </div>
        <div className="settings-row-stack">
          <span className="settings-row-title">活跃出站端点清单</span>
          {!st || st.outbound_endpoints.length === 0 ? (
            <span className="settings-row-sub" data-testid="rc-outbound-empty">0 个出站端点（零外联 / 休眠态）</span>
          ) : st.outbound_endpoints.map((ep, idx) => (
            <span key={idx} className="settings-mono-badge">{typeof ep === 'string' ? ep : `${ep.driver_id ?? 'driver'} -> ${ep.url ?? ep.host ?? 'unknown'}`}</span>
          ))}
        </div>
      </div>

      <ConfirmDialog
        open={confirmAction.kind !== 'none'}
        title={confirmAction.kind === 'uninstall_cloud' ? '卸载官方云连接插件？' : '彻底撤权该设备？'}
        description={confirmAction.kind === 'uninstall_cloud'
          ? '卸载 connect.cloud 将清除认主缓存与全部云 UI 入口，并无损保留已授权设备与自建/直连驱动。'
          : `将立即由主机 L1 切断 ${confirmAction.kind === 'full_revoke' ? confirmAction.device.device_name : ''} 的加密通道并吊销设备公钥，再次接入需重新配对。`}
        confirmLabel={confirmAction.kind === 'uninstall_cloud' ? '确认卸载' : '确认撤权'}
        busy={busy}
        onOpenChange={(open) => { if (!open) setConfirmAction({ kind: 'none' }); }}
        onConfirm={() => {
          const action = confirmAction;
          setConfirmAction({ kind: 'none' });
          if (action.kind === 'uninstall_cloud') void rc.mutateDriver('connect.cloud', { uninstall: true }, '已彻底卸载 connect.cloud（零残留，已授权设备已保留）。');
          else if (action.kind === 'full_revoke') void rc.handleDeviceExit(action.device.device_id, 'full_revoke');
        }}
      />

      <Dialog.Root open={pairDialog === 'open'} onOpenChange={(open) => setPairDialog(open ? 'open' : 'closed')}>
        <Dialog.Portal>
          <Dialog.Backdrop className="settings-dialog-backdrop" />
          <Dialog.Popup className="settings-dialog-popup">
            <div className="settings-dialog-header">
              <Dialog.Title className="settings-dialog-title">防劫持配对确认（v=2 / 6 位 SAS）</Dialog.Title>
              <Dialog.Close className="sheet-close-btn" aria-label="关闭"><X size={16} strokeWidth={1.75} /></Dialog.Close>
            </div>
            <div className="settings-dialog-body">
              <p className="settings-dialog-desc">主机指纹 <strong>{rc.hostFingerprint || '—'}</strong>（{st?.host_id ?? '—'}）。绝不自动信任外部链接，请核对 6 位 SAS 校验码后再放行。</p>
              <div className="settings-row-actions">
                <button type="button" className="settings-action-btn" disabled={busy} onClick={() => void rc.handleGeneratePair()}>生成一次性 v=2 配对码</button>
                {rc.pairResult ? <span className="settings-mono-badge">{rc.pairResult.short_code}</span> : null}
              </div>
              {rc.pairResult ? <div className="settings-tip-box"><code className="truncate">{rc.pairResult.uri}</code></div> : null}
              <div className="settings-field">
                <label htmlFor="rc-sas-grant" className="settings-label">待审批授权 ID（grant_id）</label>
                <input id="rc-sas-grant" className="settings-input" value={rc.sasDraft.grantId} placeholder="grant-uuid" onChange={(e) => rc.setSasDraft((p) => ({ ...p, grantId: e.target.value }))} />
              </div>
              <div className="settings-field">
                <label htmlFor="rc-sas-pubkey" className="settings-label">设备公钥（expected_device_pubkey_b64）</label>
                <input id="rc-sas-pubkey" className="settings-input" value={rc.sasDraft.expectedDevicePubkeyB64} placeholder="32 字节 Base64URL 设备公钥" onChange={(e) => rc.setSasDraft((p) => ({ ...p, expectedDevicePubkeyB64: e.target.value }))} />
              </div>
              <div className="settings-field">
                <label htmlFor="rc-sas-code" className="settings-label">6 位 SAS 校验码</label>
                <input id="rc-sas-code" className="settings-input" value={rc.sasDraft.sasCode} placeholder="6 位数字，例如 178721" onChange={(e) => rc.setSasDraft((p) => ({ ...p, sasCode: e.target.value }))} onKeyDown={(e) => onEnterGuard(e, () => { void rc.handleApproveSas().then((ok) => { if (ok) setPairDialog('closed'); }); })} />
              </div>
            </div>
            <div className="settings-dialog-footer">
              <Dialog.Close className="settings-action-btn">取消</Dialog.Close>
              <button type="button" className="settings-action-btn is-primary" disabled={busy} onClick={() => void rc.handleApproveSas().then((ok) => { if (ok) setPairDialog('closed'); })}>核对无误并批准</button>
            </div>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </>
  );
}
