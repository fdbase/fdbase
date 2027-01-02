import { useCallback, useEffect, useMemo, useState } from 'react';
import { humanizeApiError } from '../../api/client';
import {
  approveSasPairing, type AuthorizedDeviceView, computeHostShortFingerprint,
  type ConnectDriverView, type ConnectPairResponse, type ConnectStatusResponse,
  createConnectPair, type DeviceExitMode, exitConnectDevice, getConnectStatus,
  listConnectDevices, updateConnectDriver,
} from '../../api/connectApi';
import { formatWebRouteBadge, selectWebRoutes, type WebRouteCandidate, type WebRouteDecision } from '../../api/webRouteSelector';
import type { SettingsFeedback } from './types';

export type RemoteConnectPhase = { status: 'idle' } | { status: 'loading' } | { status: 'busy'; target: string };
export interface PendingSasApproval { grantId: string; sasCode: string; expectedDevicePubkeyB64: string; }

export function useSettingsRemoteConnect(isAdmin: boolean) {
  const [status, setStatus] = useState<ConnectStatusResponse | null>(null);
  const [devices, setDevices] = useState<AuthorizedDeviceView[]>([]);
  const [hostFingerprint, setHostFingerprint] = useState('');
  const [phase, setPhase] = useState<RemoteConnectPhase>({ status: 'loading' });
  const [feedback, setFeedback] = useState<SettingsFeedback>({ kind: 'none' });
  const [cloudRelayDraft, setCloudRelayDraft] = useState('');
  const [selfRelayUrlDraft, setSelfRelayUrlDraft] = useState('');
  const [selfRelayTokenDraft, setSelfRelayTokenDraft] = useState('');
  const [pairResult, setPairResult] = useState<ConnectPairResponse | null>(null);
  const [sasDraft, setSasDraft] = useState<PendingSasApproval>({ grantId: '', sasCode: '', expectedDevicePubkeyB64: '' });

  const hydrateDrafts = useCallback((st: ConnectStatusResponse) => {
    const cloud = st.drivers.find((d) => d.id === 'connect.cloud');
    const selfRelay = st.drivers.find((d) => d.id === 'connect.self_relay');
    setCloudRelayDraft(typeof cloud?.config?.relay_url === 'string' ? cloud.config.relay_url : '');
    setSelfRelayUrlDraft(typeof selfRelay?.config?.relay_url === 'string' ? selfRelay.config.relay_url : '');
  }, []);

  const refresh = useCallback(async () => {
    setPhase({ status: 'loading' }); setFeedback({ kind: 'none' });
    try {
      const [st, devRes] = await Promise.all([getConnectStatus(), listConnectDevices()]);
      setStatus(st); setDevices(devRes.devices); hydrateDrafts(st);
      setHostFingerprint(await computeHostShortFingerprint(st.host_id, st.host_sign_pub_b64));
    } catch (err) { setFeedback({ kind: 'error', message: humanizeApiError(err) }); }
    finally { setPhase({ status: 'idle' }); }
  }, [hydrateDrafts]);

  useEffect(() => { void refresh(); }, [refresh]);

  const mutateDriver = useCallback(async (driverId: string, body: { enabled?: boolean; uninstall?: boolean; config?: Record<string, unknown> }, okMsg: string) => {
    if (!isAdmin) return;
    setPhase({ status: 'busy', target: driverId }); setFeedback({ kind: 'none' });
    try {
      await updateConnectDriver(driverId, body);
      const [st, devRes] = await Promise.all([getConnectStatus(), listConnectDevices()]);
      setStatus(st); setDevices(devRes.devices); hydrateDrafts(st);
      setFeedback({ kind: 'notice', message: okMsg });
    } catch (err) { setFeedback({ kind: 'error', message: humanizeApiError(err) }); }
    finally { setPhase({ status: 'idle' }); }
  }, [hydrateDrafts, isAdmin]);

  const handleDeviceExit = useCallback(async (deviceId: string, mode: DeviceExitMode) => {
    if (!isAdmin) return;
    setPhase({ status: 'busy', target: deviceId }); setFeedback({ kind: 'none' });
    try {
      await exitConnectDevice(deviceId, mode);
      setDevices((await listConnectDevices()).devices);
      setFeedback({ kind: 'notice', message: mode === 'full_revoke' ? '已彻底吊销该设备并切断活跃通道。' : '已执行日常登出，设备公钥已保留。' });
    } catch (err) { setFeedback({ kind: 'error', message: humanizeApiError(err) }); }
    finally { setPhase({ status: 'idle' }); }
  }, [isAdmin]);

  const handleGeneratePair = useCallback(async () => {
    if (!isAdmin) return;
    setPhase({ status: 'busy', target: 'pair' }); setFeedback({ kind: 'none' });
    try { setPairResult(await createConnectPair(180)); }
    catch (err) { setFeedback({ kind: 'error', message: humanizeApiError(err) }); }
    finally { setPhase({ status: 'idle' }); }
  }, [isAdmin]);

  const handleApproveSas = useCallback(async () => {
    if (!isAdmin || !sasDraft.grantId.trim() || !sasDraft.expectedDevicePubkeyB64.trim() || !/^\d{6}$/.test(sasDraft.sasCode.trim())) {
      setFeedback({ kind: 'error', message: '请核对授权 ID、设备公钥与 6 位数字 SAS 校验码后再确认。' });
      return false;
    }
    setPhase({ status: 'busy', target: 'sas' }); setFeedback({ kind: 'none' });
    try {
      await approveSasPairing(sasDraft.grantId.trim(), sasDraft.sasCode.trim(), sasDraft.expectedDevicePubkeyB64.trim());
      setSasDraft({ grantId: '', sasCode: '', expectedDevicePubkeyB64: '' });
      setDevices((await listConnectDevices()).devices);
      setFeedback({ kind: 'notice', message: '已确认 6 位 SAS 指纹并授权设备接入。' });
      return true;
    } catch (err) { setFeedback({ kind: 'error', message: humanizeApiError(err) }); return false; }
    finally { setPhase({ status: 'idle' }); }
  }, [isAdmin, sasDraft]);

  const routeDecision: WebRouteDecision = useMemo(() => {
    const candidates: WebRouteCandidate[] = [];
    if (status?.parent_enabled && !status.offline_only) {
      for (const drv of status.drivers) {
        if (!drv.effective_enabled) continue;
        for (const r of drv.advertised_routes) candidates.push({ id: `${drv.id}:${r.url}`, kind: r.kind, url: r.url });
      }
    }
    return selectWebRoutes(candidates);
  }, [status]);

  const routeBadge = useMemo(() => formatWebRouteBadge(routeDecision.selected), [routeDecision]);
  const getDriver = useCallback((id: string): ConnectDriverView | undefined => status?.drivers.find((d) => d.id === id), [status]);

  return {
    status, devices, hostFingerprint, phase, feedback, routeDecision, routeBadge,
    cloudRelayDraft, setCloudRelayDraft, selfRelayUrlDraft, setSelfRelayUrlDraft,
    selfRelayTokenDraft, setSelfRelayTokenDraft, pairResult, sasDraft, setSasDraft,
    refresh, mutateDriver, handleDeviceExit, handleGeneratePair, handleApproveSas, getDriver,
  };
}
