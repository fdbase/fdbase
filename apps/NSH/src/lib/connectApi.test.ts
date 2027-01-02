/**
 * Unit tests for ADR-0009 NSH live backend API wiring (`connectApi.ts`) and SSH tunnel supervisor
 * (`connectSshSupervisor.ts`):
 * 1. Live `/api/v1/connect/*` endpoint mapping (status, drivers, devices, exit, pair, SAS commit/reveal/approve)
 * 2. DTO-to-state hydration (`host_id`, drivers, outbound endpoints, netcheck, offline_only)
 * 3. `DailyLogout` vs `FullRevoke` dispatch semantics
 * 4. SSH tunnel supervisor lifecycle (config listing, 0700 dir check, PID + host_id verification, teardown)
 */
import { describe, expect, test } from "nsh/test";
import {
  type AuthorizedDeviceView,
  type ConnectStatusResponse,
  createConnectApi,
  createFetchConnectApi,
  hydrateRemoteConnectStateFromServer,
  mapServerDevicesToRecords,
} from "./connectApi";
import type { SshTunnelSystemAdapter } from "./connectSsh";
import {
  createAdapterSshTunnelSupervisor,
  createNativeSshTunnelSupervisor,
  createSshTunnelHeadlessDefaults,
} from "./connectSshSupervisor";
import { createDefaultRemoteConnectState } from "./remoteConnectState";

const SAMPLE_STATUS: ConnectStatusResponse = {
  host_id: "fdb_host_0123456789abcdef",
  host_sign_pub_b64: "C0eCPnEJXdWb54rCccV27zifh7ZFYasHz5pOvNAtIEE",
  identity_recovery_required: false,
  offline_only: false,
  dormant: false,
  parent_enabled: true,
  drivers: [
    {
      id: "core.connect",
      parent_id: null,
      uninstallable: false,
      installed: true,
      self_enabled: true,
      effective_enabled: true,
      dormant: false,
      runtime_state: "active",
      config: {},
      advertised_routes: [],
    },
    {
      id: "connect.lan",
      parent_id: "core.connect",
      uninstallable: false,
      installed: true,
      self_enabled: true,
      effective_enabled: true,
      dormant: false,
      runtime_state: "active",
      config: {},
      advertised_routes: [
        {
          driver_id: "connect.lan",
          kind: "lan",
          url: "ws://192.168.1.42:8080",
          priority: 20,
          direct: true,
        },
      ],
    },
    {
      id: "connect.tailscale",
      parent_id: "core.connect",
      uninstallable: false,
      installed: true,
      self_enabled: true,
      effective_enabled: true,
      dormant: false,
      runtime_state: "active",
      config: {},
      advertised_routes: [
        {
          driver_id: "connect.tailscale",
          kind: "tailscale",
          url: "ws://100.88.1.9:8080",
          priority: 12,
          direct: true,
        },
      ],
    },
    {
      id: "connect.cloud",
      parent_id: "core.connect",
      uninstallable: true,
      installed: true,
      self_enabled: true,
      effective_enabled: true,
      dormant: false,
      runtime_state: "active",
      config: {
        claimed: true,
        account_email: "ops@fdbase.dev",
        relay_url: "wss://hk.relay.fdbase.com",
      },
      advertised_routes: [
        {
          driver_id: "connect.cloud",
          kind: "relay",
          url: "wss://hk.relay.fdbase.com",
          priority: 40,
          direct: false,
        },
      ],
    },
    {
      id: "connect.self_relay",
      parent_id: "core.connect",
      uninstallable: false,
      installed: true,
      self_enabled: false,
      effective_enabled: false,
      dormant: true,
      runtime_state: "dormant",
      config: {},
      advertised_routes: [],
    },
  ],
  outbound_endpoints: [
    {
      driver_id: "connect.cloud",
      endpoint: "https://connect.fdbase.com",
      purpose: "oidc_directory",
    },
    {
      driver_id: "connect.cloud",
      endpoint: "wss://hk.relay.fdbase.com",
      purpose: "e2ee_relay",
    },
  ],
  netcheck: {
    identity_state: "bound",
    lan_addresses: ["192.168.1.42"],
    tailscale_ip: "100.88.1.9",
    tailscale_dns: "studio.tail123.ts.net",
    recommended_path: "direct_tailscale",
    warnings: [],
  },
};

const SAMPLE_DEVICES: AuthorizedDeviceView[] = [
  {
    device_id: "11111111-1111-4111-8111-111111111111",
    org_id: "org-1",
    owner_user_id: "user-1",
    device_name: "iPhone 16 Pro",
    platform: "mobile",
    device_pubkey: "pk_ios",
    device_key_fingerprint: "9a3fc1e200112233",
    source: "sas",
    grant_id: "22222222-2222-4222-8222-222222222222",
    scopes: ["read", "chat", "approve"],
    lease_until: null,
    session_active: true,
    device_key_retained: true,
    revoked_at: null,
    created_at: "2027-01-02T00:00:00Z",
    updated_at: "2027-01-02T01:00:00Z",
  },
  {
    device_id: "33333333-3333-4333-8333-333333333333",
    org_id: "org-1",
    owner_user_id: "user-1",
    device_name: "Safari Web",
    platform: "web",
    device_pubkey: "pk_web",
    device_key_fingerprint: "4b1088aa44556677",
    source: "connect.cloud",
    grant_id: null,
    scopes: ["read", "chat"],
    lease_until: "2027-01-09T00:00:00Z",
    session_active: false,
    device_key_retained: true,
    revoked_at: null,
    created_at: "2027-01-02T00:00:00Z",
    updated_at: "2027-01-02T02:00:00Z",
  },
];

describe("ADR-0009 NSH connectApi client & DTO hydrator", () => {
  test("dispatches exact /api/v1/connect/* routes for status, drivers, devices, DailyLogout vs FullRevoke, pair, and SAS", async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const api = createConnectApi({
      request: async <T>(method: string, path: string, body?: unknown): Promise<T> => {
        calls.push({ method, path, body });
        if (path === "/api/v1/connect/status") return SAMPLE_STATUS as T;
        if (path === "/api/v1/connect/devices") return { devices: SAMPLE_DEVICES } as T;
        if (path.endsWith("/exit")) {
          const mode = (body as { mode: "daily_logout" | "full_revoke" }).mode;
          return {
            device_id: "dev-1",
            mode,
            session_cleared: true,
            device_key_retained: mode === "daily_logout",
            sse_disconnected: mode === "full_revoke",
            requires_re_pair: mode === "full_revoke",
          } as T;
        }
        if (path === "/api/v1/connect/pair") {
          return {
            pair_id: "pair-1",
            uri: "fdb://pair?v=2&id=fdb_host_0123456789abcdef&code=ABCD-1234",
            short_code: "ABCD-1234",
            urls: ["ws://100.88.1.9:8080"],
            expires_at: "2027-01-02T01:03:00Z",
          } as T;
        }
        if (path === "/api/v1/connect/sas/commit") {
          return {
            grant_id: "grant-1",
            host_sign_pub_b64: SAMPLE_STATUS.host_sign_pub_b64,
            host_nonce_hex: "aa".repeat(32),
            state: "committed",
            expires_at: "2027-01-02T01:03:00Z",
          } as T;
        }
        if (path.endsWith("/approve")) {
          return {
            grant_id: "grant-1",
            device_id: "dev-new",
            device_key_fingerprint: "abcd1234ef567890",
            state: "approved",
          } as T;
        }
        return SAMPLE_STATUS.drivers[0] as T;
      },
    });

    const status = await api.getStatus();
    expect(status.host_id).toBe("fdb_host_0123456789abcdef");

    await api.updateDriver("connect.cloud", {
      enabled: true,
      config: { claimed: true, relay_url: "wss://hk.relay.fdbase.com" },
    });
    const list = await api.listDevices();
    expect(list.devices.length).toBe(2);

    const daily = await api.exitDevice("dev-1", "daily_logout");
    expect(daily.device_key_retained).toBe(true);
    expect(daily.sse_disconnected).toBe(false);

    const revoke = await api.exitDevice("dev-1", "full_revoke");
    expect(revoke.device_key_retained).toBe(false);
    expect(revoke.sse_disconnected).toBe(true);
    expect(revoke.requires_re_pair).toBe(true);

    const pair = await api.createPair(150);
    expect(pair.short_code).toBe("ABCD-1234");

    const commit = await api.sasCommit({
      device_name: "iPad",
      device_pubkey_b64: "pk_ipad",
      commitment_hex: "00".repeat(32),
    });
    expect(commit.grant_id).toBe("grant-1");

    const approved = await api.sasApprove("grant-1", {
      sas_code: "178721",
      expected_device_pubkey_b64: "pk_ipad",
    });
    expect(approved.state).toBe("approved");

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /api/v1/connect/status",
      "PUT /api/v1/connect/drivers/connect.cloud",
      "GET /api/v1/connect/devices",
      "POST /api/v1/connect/devices/dev-1/exit",
      "POST /api/v1/connect/devices/dev-1/exit",
      "POST /api/v1/connect/pair",
      "POST /api/v1/connect/sas/commit",
      "POST /api/v1/connect/sas/grant-1/approve",
    ]);
  });

  test("hydrates RemoteConnectState from live server DTOs and surfaces fetch errors cleanly", async () => {
    const hydrated = hydrateRemoteConnectStateFromServer(
      createDefaultRemoteConnectState(),
      SAMPLE_STATUS,
      SAMPLE_DEVICES,
      true,
    );
    expect(hydrated.hostId).toBe("fdb_host_0123456789abcdef");
    expect(hydrated.serverSyncState).toBe("live");
    expect(hydrated.activePath).toBe("tailscale");
    expect(hydrated.tailscaleIp).toBe("100.88.1.9");
    expect(hydrated.cloudState).toBe("active");
    expect(hydrated.cloudAccountEmail).toBe("ops@fdbase.dev");
    expect(hydrated.cloudRelayUrlOverride).toBe("wss://hk.relay.fdbase.com");
    expect(hydrated.serverOutboundEndpoints?.map((e) => e.host)).toEqual([
      "connect.fdbase.com",
      "hk.relay.fdbase.com",
    ]);
    expect(hydrated.authorizedDevices.map((d) => `${d.platform}:${d.status}`)).toEqual([
      "ios:active",
      "web:logged_out",
    ]);
    expect(hydrated.netcheck?.summary).toContain("fdb_host_0123456789abcdef");

    const mappedRevoked = mapServerDevicesToRecords([
      { ...SAMPLE_DEVICES[0], revoked_at: "2027-01-02T03:00:00Z", device_key_retained: false },
    ]);
    expect(mappedRevoked[0].status).toBe("revoked");

    const failingApi = createFetchConnectApi({
      getOrigin: () => "http://127.0.0.1:8105",
      getToken: () => "tok-123",
      fetchFn: (async () =>
        new Response(JSON.stringify({ error: "SAS mismatch" }), {
          status: 409,
          headers: { "Content-Type": "application/json" },
        })) as unknown as typeof fetch,
    });
    let caughtMsg = "";
    try {
      await failingApi.sasApprove("grant-x", {
        sas_code: "000000",
        expected_device_pubkey_b64: "pk",
      });
    } catch (err) {
      caughtMsg = err instanceof Error ? err.message : String(err);
    }
    expect(caughtMsg).toContain("SAS mismatch");
  });
});

describe("ADR-0009 NSH SSH tunnel supervisor lifecycle", () => {
  test("adapter supervisor verifies 0700 dir, PID ownership, host_id, and tears down cleanly", async () => {
    let killed = false;
    const adapter: SshTunnelSystemAdapter = {
      statControlDirMode: async () => 0o700,
      spawnSsh: async () => ({
        pid: 8899,
        kill: () => {
          killed = true;
        },
      }),
      inspectLocalListenerPids: async () => [8899],
      probeRemoteHostId: async () => "fdb_host_prod",
    };
    const supervisor = createAdapterSshTunnelSupervisor({
      adapter,
      defaultControlDir: "/Users/dev/.fdbase/ssh-ctl",
      readHosts: () => [{ alias: "prod-vps", hostName: "203.0.113.10", user: "ops", port: 2222 }],
    });

    const hosts = await supervisor.listConfigHosts();
    expect(hosts.map((h) => h.alias)).toEqual(["prod-vps"]);

    const started = await supervisor.start({
      hostAlias: "prod-vps",
      localPort: 18080,
      expectedHostId: "fdb_host_prod",
    });
    expect(started.phase).toBe("connected");
    expect(started.pid).toBe(8899);
    expect(started.credentialsAuthorized).toBe(true);
    expect((await supervisor.status()).phase).toBe("connected");

    const stopped = await supervisor.stop();
    expect(stopped.phase).toBe("idle");
    expect(killed).toBe(true);
  });

  test("native bridge supervisor delegates start/status/stop cleanly through sshTunnelInvoke", async () => {
    const defaults = createSshTunnelHeadlessDefaults();
    const nativeSup = createNativeSshTunnelSupervisor(defaults);

    const started = await nativeSup.start({
      hostAlias: "edge-vps",
      localPort: 18090,
      expectedHostId: "fdb_host_edge",
    });
    expect(started.phase).toBe("connected");
    expect(started.verifiedHostId).toBe("fdb_host_edge");
    expect((await nativeSup.status()).pid).toBe(4242);

    const stopped = await nativeSup.stop();
    expect(stopped.phase).toBe("idle");
  });
});
