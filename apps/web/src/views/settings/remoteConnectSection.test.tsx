import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const NODE_FS_SPECIFIER = 'node:fs';
const { readFileSync } = (await import(NODE_FS_SPECIFIER)) as {
  readFileSync(path: URL, encoding: 'utf8'): string;
};
import type { AuthorizedDeviceView, ConnectStatusResponse } from '../../api/connectApi';
import { UpgradeRequiredError } from '../../api/noiseIk';
import { getActiveTransport, resetActiveTransport } from '../../api/transport';
import { installMiniDom, type MiniNode } from '../../test/miniDom';

const apiMocks = vi.hoisted(() => ({
  getConnectStatus: vi.fn(),
  updateConnectDriver: vi.fn(),
  listConnectDevices: vi.fn(),
  exitConnectDevice: vi.fn(),
  createConnectPair: vi.fn(),
  approveSasPairing: vi.fn(),
}));

vi.mock('../../api/connectApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/connectApi')>();
  return {
    ...actual,
    getConnectStatus: apiMocks.getConnectStatus,
    updateConnectDriver: apiMocks.updateConnectDriver,
    listConnectDevices: apiMocks.listConnectDevices,
    exitConnectDevice: apiMocks.exitConnectDevice,
    createConnectPair: apiMocks.createConnectPair,
    approveSasPairing: apiMocks.approveSasPairing,
  };
});

import { RemoteHostConnectShell } from '../../components/RemoteHostConnectShell';
import { RemoteConnectSection } from './RemoteConnectSection';

function textOf(node: MiniNode): string {
  if (node.nodeType === 3) return node.nodeValue ?? '';
  return node.childNodes.length === 0 ? node.textContent ?? '' : node.childNodes.map(textOf).join('');
}

function findAll(root: MiniNode, pred: (n: MiniNode) => boolean): MiniNode[] {
  const out: MiniNode[] = [];
  const walk = (n: MiniNode) => {
    if (pred(n)) out.push(n);
    for (const c of n.childNodes) walk(c);
  };
  walk(root);
  return out;
}

function reactProps(node: MiniNode): Record<string, unknown> {
  const rec = node as unknown as Record<string, unknown>;
  const k = Object.keys(rec).find((key) => key.startsWith('__reactProps$'));
  return k ? (rec[k] as Record<string, unknown>) : {};
}

function makeStatus(overrides?: Partial<ConnectStatusResponse>): ConnectStatusResponse {
  return {
    host_id: 'host-alpha',
    host_sign_pub_b64: 'C0eCPnEJXdWb54rCccV27zifh7ZFYasHz5pOvNAtIEE',
    identity_recovery_required: false,
    offline_only: false,
    dormant: true,
    parent_enabled: true,
    drivers: [
      {
        id: 'connect.lan', parent_id: 'core.connect', uninstallable: false, installed: true,
        self_enabled: true, effective_enabled: true, dormant: false, runtime_state: 'active',
        config: {}, advertised_routes: [{ driver_id: 'connect.lan', kind: 'lan', url: 'ws://192.168.1.10:8080/ws', priority: 2, direct: true }],
      },
      {
        id: 'connect.tailscale', parent_id: 'core.connect', uninstallable: false, installed: true,
        self_enabled: true, effective_enabled: true, dormant: false, runtime_state: 'active',
        config: {}, advertised_routes: [],
      },
      {
        id: 'connect.cloud', parent_id: 'core.connect', uninstallable: true, installed: true,
        self_enabled: false, effective_enabled: false, dormant: true, runtime_state: 'dormant',
        config: {}, advertised_routes: [],
      },
      {
        id: 'connect.self_relay', parent_id: 'core.connect', uninstallable: false, installed: true,
        self_enabled: false, effective_enabled: false, dormant: false, runtime_state: 'disabled',
        config: {}, advertised_routes: [],
      },
    ],
    outbound_endpoints: [],
    netcheck: { status: 'ready' },
    ...overrides,
  };
}

const sampleDevice: AuthorizedDeviceView = {
  device_id: 'dev-1', org_id: 'org-1', owner_user_id: 'u-1', device_name: 'iPhone 17', platform: 'ios',
  device_pubkey: 'pk-1', device_key_fingerprint: 'ABCD-1234', source: 'sas', grant_id: null,
  scopes: ['read', 'chat', 'approve'], lease_until: null, session_active: true, device_key_retained: true,
  revoked_at: null, created_at: '2027-01-01T00:00:00Z', updated_at: '2027-01-01T00:00:00Z',
};

describe('RemoteConnectSection & Static RemoteHostConnectShell', () => {
  let root: Root | null = null;
  let container: MiniNode | null = null;
  let teardown: (() => void) | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    resetActiveTransport();
    const dom = installMiniDom();
    teardown = dom.teardown;
    container = dom.container as unknown as MiniNode;
    root = createRoot(dom.container);
  });

  afterEach(async () => {
    if (root) {
      await act(async () => { root?.unmount(); });
      root = null;
    }
    teardown?.();
    resetActiveTransport();
  });

  it('renders dormant connect.cloud with 0 outbound endpoints, supports uninstall zero-residue & DailyLogout vs FullRevoke', async () => {
    let currentStatus = makeStatus();
    apiMocks.getConnectStatus.mockImplementation(async () => currentStatus);
    apiMocks.listConnectDevices.mockResolvedValue({ devices: [sampleDevice] });
    apiMocks.updateConnectDriver.mockImplementation(async (id: string, body: { uninstall?: boolean; enabled?: boolean }) => {
      if (id === 'connect.cloud' && body.uninstall) {
        currentStatus = makeStatus({
          drivers: currentStatus.drivers.map((d) =>
            d.id === 'connect.cloud' ? { ...d, installed: false, runtime_state: 'uninstalled', self_enabled: false, effective_enabled: false } : d,
          ),
        });
      }
      return currentStatus.drivers[0];
    });
    apiMocks.exitConnectDevice.mockResolvedValue({
      device_id: 'dev-1', mode: 'daily_logout', session_cleared: true,
      device_key_retained: true, sse_disconnected: true, requires_re_pair: false,
    });

    await act(async () => { root!.render(<RemoteConnectSection isAdmin />); });
    const txt = textOf(container!);
    expect(txt).toContain('connect.cloud · 休眠 · 0 出站');
    expect(txt).toContain('0 个出站端点（零外联 / 休眠态）');
    expect(txt).toContain('iPhone 17');

    // DailyLogout dispatches daily_logout
    const dailyBtn = findAll(container!, (n) => n.tagName === 'BUTTON' && textOf(n) === '日常登出')[0];
    await act(async () => { (reactProps(dailyBtn).onClick as () => void)(); });
    expect(apiMocks.exitConnectDevice).toHaveBeenCalledWith('dev-1', 'daily_logout');

    // Zero-residue uninstall removes connect.cloud row completely while keeping authorized devices
    currentStatus = makeStatus({
      drivers: currentStatus.drivers.map((d) =>
        d.id === 'connect.cloud' ? { ...d, installed: false, runtime_state: 'uninstalled' } : d,
      ),
    });
    const refreshBtn = findAll(container!, (n) => n.tagName === 'BUTTON' && textOf(n).includes('netcheck'))[0];
    await act(async () => { (reactProps(refreshBtn).onClick as () => void)(); });
    expect(findAll(container!, (n) => n.getAttribute('data-testid') === 'rc-driver-cloud')).toHaveLength(0);
    expect(textOf(container!)).not.toContain('connect.cloud');
    expect(textOf(container!)).toContain('iPhone 17');

    // Verify ZERO new left sidebar main nav item in NavRail
    const navRailSrc = readFileSync(new URL('../../shell/NavRail.tsx', import.meta.url), 'utf8');
    expect(navRailSrc).not.toContain('RemoteConnect');
    expect(navRailSrc).not.toContain('core.connect');
  });

  it('enforces anti-ClawJacked confirmation gate on RemoteHostConnectShell before switching FdbTransport', async () => {
    const connectSpy = vi.fn(async () => {});
    const createTransport = vi.fn(() => ({
      mode: 'e2ee-wss' as const,
      connect: connectSpy,
      request: vi.fn(async () => new Response('ok')),
      subscribeEvents: vi.fn(() => () => {}),
    }));
    const validUri = 'fdb://pair?v=2&id=host-alpha&sk=C0eCPnEJXdWb54rCccV27zifh7ZFYasHz5pOvNAtIEE&code=PAIR-8899&relay=wss://relay.fdbase.com';

    await act(async () => {
      root!.render(
        <RemoteHostConnectShell
          initialPairUri={validUri}
          pageOrigin={{ protocol: 'https:', hostname: 'app.fdbase.com' }}
          createTransport={createTransport}
        />,
      );
    });

    // Must NEVER auto-connect on mount/paste
    expect(createTransport).not.toHaveBeenCalled();
    expect(getActiveTransport().mode).toBe('same-origin');

    // Submit inspection -> enters fingerprint confirmation card, STILL zero network calls
    const form = findAll(container!, (n) => n.tagName === 'FORM')[0];
    await act(async () => {
      (reactProps(form).onSubmit as (e: { preventDefault(): void }) => void)({ preventDefault: () => {} });
    });
    await vi.waitFor(() => {
      expect(findAll(container!, (n) => n.tagName === 'BUTTON' && textOf(n).includes('确认指纹并建立 E2EE 连接'))).toHaveLength(1);
    });
    expect(createTransport).not.toHaveBeenCalled();
    expect(textOf(container!)).toContain('host-alpha');
    expect(textOf(container!)).toContain('E2EE 中继 · relay.fdbase.com');

    // Explicit user click confirms fingerprint and switches active FdbTransport to e2ee-wss
    const confirmBtn = findAll(container!, (n) => n.tagName === 'BUTTON' && textOf(n).includes('确认指纹并建立 E2EE 连接'))[0];
    await act(async () => {
      (reactProps(confirmBtn).onClick as () => void)();
    });
    await vi.waitFor(() => expect(getActiveTransport().mode).toBe('e2ee-wss'));
    expect(createTransport).toHaveBeenCalledTimes(1);
    expect(connectSpy).toHaveBeenCalledTimes(1);
  });

  it('surfaces readable UpgradeRequiredError in RemoteHostConnectShell on protocol mismatch', async () => {
    const createTransport = vi.fn(() => ({
      mode: 'e2ee-wss' as const,
      connect: vi.fn(async () => {
        throw new UpgradeRequiredError({
          peerRole: 'client', currentProtocolVersion: 1, minProtocolVersion: 2, currentVersion: '1.0.0', minVersion: '2.0.0',
        });
      }),
      request: vi.fn(async () => new Response('ok')),
      subscribeEvents: vi.fn(() => () => {}),
    }));

    await act(async () => {
      root!.render(
        <RemoteHostConnectShell
          initialPairUri="fdb://pair?v=2&id=host-alpha&sk=C0eCPnEJXdWb54rCccV27zifh7ZFYasHz5pOvNAtIEE&code=PAIR-8899&relay=wss://relay.fdbase.com"
          pageOrigin={{ protocol: 'https:', hostname: 'app.fdbase.com' }}
          createTransport={createTransport}
        />,
      );
    });

    const form = findAll(container!, (n) => n.tagName === 'FORM')[0];
    await act(async () => {
      (reactProps(form).onSubmit as (e: { preventDefault(): void }) => void)({ preventDefault: () => {} });
    });
    await vi.waitFor(() => {
      expect(findAll(container!, (n) => n.tagName === 'BUTTON' && textOf(n).includes('确认指纹并建立 E2EE 连接'))).toHaveLength(1);
    });
    const confirmBtn = findAll(container!, (n) => n.tagName === 'BUTTON' && textOf(n).includes('确认指纹并建立 E2EE 连接'))[0];
    await act(async () => {
      (reactProps(confirmBtn).onClick as () => void)();
    });
    await vi.waitFor(() => expect(textOf(container!)).toContain('版本过旧'));
    expect(getActiveTransport().mode).toBe('same-origin');
  });
});
