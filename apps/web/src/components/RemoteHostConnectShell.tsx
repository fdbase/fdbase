/**
 * Static Remote Onboarding Shell (`app.fdbase.com` mode, ADR-0009 §3.1).
 * Strict anti-ClawJacked confirmation gate: NEVER auto-connects on paste/URL params;
 * verifies host fingerprint & 2-tier HTTPS route before switching active FdbTransport.
 */
import { useState, type FormEvent, type KeyboardEvent } from 'react';
import { AlertCircle, ShieldCheck } from 'lucide-react';
import { computeHostShortFingerprint, decodeKey32, parseFdbPairUriV2 } from '../api/connectApi';
import { E2eeWssTransport, type E2eeWssTransportConfig } from '../api/e2eeWssTransport';
import { UpgradeRequiredError } from '../api/noiseIk';
import { type FdbTransport, setActiveTransport } from '../api/transport';
import { formatWebRouteBadge, selectWebRoutes, type WebPageOrigin, type WebRouteCandidate } from '../api/webRouteSelector';
import { isImeComposingKeyEvent } from '../lib/ime';
import '../views/auth-views.css';

export interface StaticRemoteTarget {
  hostId: string; fingerprint: string; routeKind: 'direct_wss' | 'relay'; routeUrl: string;
  routeBadge: string; targetHostDisplay: string; hostStaticX25519Pub: Uint8Array;
}

export interface RemoteHostConnectShellProps {
  initialPairUri?: string;
  pageOrigin?: WebPageOrigin;
  createTransport?: (config: E2eeWssTransportConfig) => FdbTransport & { connect(): Promise<void> };
  onConnected?: (target: StaticRemoteTarget, transport: FdbTransport) => void;
  onCancel?: () => void;
}

type InputMode = 'pair_uri' | 'manual';
type ShellPhase =
  | { status: 'editing' }
  | { status: 'confirming'; target: StaticRemoteTarget }
  | { status: 'connecting'; target: StaticRemoteTarget };

export function RemoteHostConnectShell({ initialPairUri = '', pageOrigin, createTransport, onConnected, onCancel }: RemoteHostConnectShellProps) {
  const [inputMode, setInputMode] = useState<InputMode>('pair_uri');
  const [pairUri, setPairUri] = useState(initialPairUri);
  const [relayUrl, setRelayUrl] = useState('');
  const [hostIdInput, setHostIdInput] = useState('');
  const [hostKeyInput, setHostKeyInput] = useState('');
  const [phase, setPhase] = useState<ShellPhase>({ status: 'editing' });
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleKeyDown = (e: KeyboardEvent<HTMLFormElement>) => {
    if (e.key === 'Enter' && isImeComposingKeyEvent(e)) e.preventDefault();
  };

  const handleInspect = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setErrorMsg(null);
    let hostId = '';
    let signingKey = '';
    let x25519Raw: Uint8Array | null = null;
    const candidates: WebRouteCandidate[] = [];

    if (inputMode === 'pair_uri') {
      const res = parseFdbPairUriV2(pairUri);
      if (!res.ok) { setErrorMsg(res.error); return; }
      hostId = res.parsed.hostId;
      signingKey = res.parsed.hostSigningKey;
      x25519Raw = decodeKey32(res.parsed.hostStaticX25519Key ?? res.parsed.hostSigningKey);
      res.parsed.directUrls.forEach((u, i) => candidates.push({ id: `direct-${i}`, kind: u.startsWith('wss:') ? 'direct_wss' : 'lan', url: u }));
      if (res.parsed.relayUrl) candidates.push({ id: 'relay', kind: 'relay', url: `${res.parsed.relayUrl.replace(/\/+$/, '')}/v1/relay/device/${encodeURIComponent(hostId)}` });
    } else {
      hostId = hostIdInput.trim();
      const relay = relayUrl.trim();
      x25519Raw = decodeKey32(hostKeyInput);
      signingKey = hostKeyInput.trim();
      if (!hostId || !relay || !x25519Raw) { setErrorMsg('请填写完整的 Relay URL、宿主 ID 以及 32 字节宿主公钥。'); return; }
      const fullRelay = relay.includes('/v1/relay/device/') ? relay : `${relay.replace(/\/+$/, '')}/v1/relay/device/${encodeURIComponent(hostId)}`;
      candidates.push({ id: 'manual-relay', kind: 'relay', url: fullRelay });
    }

    if (!x25519Raw) { setErrorMsg('无法解析 32 字节宿主加密公钥。'); return; }
    const decision = selectWebRoutes(candidates, pageOrigin);
    if (!decision.selected || (decision.selected.kind !== 'direct_wss' && decision.selected.kind !== 'relay')) {
      setErrorMsg('当前浏览器环境（HTTPS 2 档策略）无可用加密路由，已拦截不安全的明文 ws:// 地址。');
      return;
    }

    const fingerprint = await computeHostShortFingerprint(hostId, signingKey);
    const parsedSelected = new URL(decision.selected.url);
    setPhase({
      status: 'confirming',
      target: {
        hostId, fingerprint, routeKind: decision.selected.kind, routeUrl: decision.selected.url,
        routeBadge: formatWebRouteBadge(decision.selected), targetHostDisplay: parsedSelected.host,
        hostStaticX25519Pub: x25519Raw,
      },
    });
  };

  const handleConfirmConnect = async () => {
    if (phase.status !== 'confirming') return;
    const { target } = phase;
    setErrorMsg(null);
    setPhase({ status: 'connecting', target });
    try {
      const cfg: E2eeWssTransportConfig = { routeKind: target.routeKind, url: target.routeUrl, hostId: target.hostId, hostStaticX25519Pub: target.hostStaticX25519Pub };
      const transport = createTransport ? createTransport(cfg) : new E2eeWssTransport(cfg);
      await transport.connect();
      setActiveTransport(transport);
      onConnected?.(target, transport);
    } catch (err) {
      setErrorMsg(err instanceof UpgradeRequiredError ? err.message : err instanceof Error ? err.message : 'E2EE 建连失败，请检查中继或宿主状态。');
      setPhase({ status: 'confirming', target });
    }
  };

  return (
    <div className="auth-viewport" data-testid="remote-host-connect-shell">
      <main className="auth-card auth-card-setup" aria-labelledby="remote-shell-title">
        <header className="auth-header">
          <span className="auth-badge"><ShieldCheck size={13} strokeWidth={1.75} />静态零知识远程壳 · E2EE</span>
          <h1 id="remote-shell-title" className="auth-title">连接远端 FDBase 实例</h1>
          <p className="auth-subtitle">所有流量经浏览器原生 WebCrypto 端到端加密，核对宿主指纹前绝不自动建连。</p>
        </header>

        {errorMsg ? (
          <div className="auth-banner auth-banner-error" role="alert"><AlertCircle size={15} strokeWidth={1.75} className="auth-banner-icon" /><span>{errorMsg}</span></div>
        ) : null}

        {phase.status === 'editing' ? (
          <form className="auth-form" onSubmit={(e) => void handleInspect(e)} onKeyDown={handleKeyDown} noValidate>
            <div className="settings-row-actions">
              <button type="button" className={`settings-action-btn${inputMode === 'pair_uri' ? ' is-primary' : ''}`} onClick={() => setInputMode('pair_uri')}>粘贴 fdb://pair 链接</button>
              <button type="button" className={`settings-action-btn${inputMode === 'manual' ? ' is-primary' : ''}`} onClick={() => setInputMode('manual')}>手动填写中继</button>
            </div>
            {inputMode === 'pair_uri' ? (
              <div className="auth-field">
                <label htmlFor="remote-pair-uri" className="auth-label">配对链接（v=2）</label>
                <input id="remote-pair-uri" className="auth-input" value={pairUri} placeholder="fdb://pair?v=2&id=host-alpha&sk=...&code=...&relay=wss://relay.fdbase.com" onChange={(e) => setPairUri(e.target.value)} />
              </div>
            ) : (
              <>
                <div className="auth-field"><label htmlFor="remote-relay-url" className="auth-label">中继地址（wss://）</label><input id="remote-relay-url" className="auth-input" value={relayUrl} placeholder="wss://relay.fdbase.com" onChange={(e) => setRelayUrl(e.target.value)} /></div>
                <div className="auth-field"><label htmlFor="remote-host-id" className="auth-label">宿主 ID（host_id）</label><input id="remote-host-id" className="auth-input" value={hostIdInput} placeholder="host-alpha" onChange={(e) => setHostIdInput(e.target.value)} /></div>
                <div className="auth-field"><label htmlFor="remote-host-key" className="auth-label">宿主公钥（32 字节 Base64URL / Hex）</label><input id="remote-host-key" className="auth-input" value={hostKeyInput} placeholder="宿主 X25519 公钥" onChange={(e) => setHostKeyInput(e.target.value)} /></div>
              </>
            )}
            <button type="submit" className="auth-submit">校验配对信息</button>
            {onCancel ? <button type="button" className="settings-action-btn" onClick={onCancel}>返回常规登录</button> : null}
          </form>
        ) : (
          <div className="auth-form" data-testid="remote-shell-confirm-card">
            <div className="settings-card">
              <div className="settings-row"><span className="settings-row-sub">目标宿主</span><span className="settings-mono-badge">{phase.target.hostId}</span></div>
              <div className="settings-row"><span className="settings-row-sub">安全指纹</span><span className="settings-mono-badge" data-testid="remote-shell-fingerprint">{phase.target.fingerprint}</span></div>
              <div className="settings-row"><span className="settings-row-sub">加密路由</span><span className="settings-pill">{phase.target.routeBadge} · {phase.target.targetHostDisplay}</span></div>
            </div>
            <button type="button" className="auth-submit" disabled={phase.status === 'connecting'} onClick={() => void handleConfirmConnect()}>
              {phase.status === 'connecting' ? '正在执行 Noise_IK 握手…' : '确认指纹并建立 E2EE 连接'}
            </button>
            <button type="button" className="settings-action-btn" disabled={phase.status === 'connecting'} onClick={() => setPhase({ status: 'editing' })}>返回修改</button>
          </div>
        )}
      </main>
    </div>
  );
}
