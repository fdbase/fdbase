/**
 * Comprehensive ADR-0009 NSH tests:
 * 1. 5s Wall-Clock Jump `Pulse` sleep/wake detector
 * 2. `connect.ssh` ~/.ssh/config parser, hardened OpenSSH `-L` args, and PID + host_id verification
 * 3. `RemoteConnectSettingsPane` UI: master cascade, Dormant-by-Default, custom `relay_url`,
 *    zero-residue cloud uninstall, DailyLogout vs FullRevoke, netcheck, and anti-ClawJacked dialog.
 */
import { describe, expect, open, test } from "nsh/test";
import {
  buildHardenedSshTunnelArgs,
  parseSshConfig,
  SshTunnelController,
  type SshTunnelSystemAdapter,
} from "../../lib/connectSsh";
import {
  applyDailyLogout,
  applyFullRevoke,
  applyUninstallCloud,
  computeOutboundEndpointInventory,
  createDefaultRemoteConnectState,
  formatConnectionPathBadge,
} from "../../lib/remoteConnectState";
import {
  createPulseWakeDetector,
  PULSE_CHECK_INTERVAL_MS,
  PULSE_WAKE_JUMP_THRESHOLD_MS,
  type PulseWakeEvent,
} from "../../lib/store/connection";

const VIEWPORT = { width: 1280, height: 960, locale: "zh-Hans-CN" as const };

describe("ADR-0009 5s Wall-Clock Jump Pulse detector", () => {
  test("ignores normal 5s ticks and backward NTP shifts, triggers immediately on >10s sleep/wake jump", () => {
    let clockMs = 1_000_000;
    let scheduledMs = 0;
    const ticks: Array<() => void> = [];
    let cleared = false;
    const wakeEvents: PulseWakeEvent[] = [];

    const detector = createPulseWakeDetector({
      now: () => clockMs,
      setIntervalFn: (cb, ms) => {
        ticks.push(cb);
        scheduledMs = ms;
        return 42 as unknown as ReturnType<typeof setInterval>;
      },
      clearIntervalFn: () => {
        cleared = true;
      },
      onWakeJump: (ev) => wakeEvents.push(ev),
    });

    detector.start();
    expect(detector.isRunning()).toBe(true);
    expect(scheduledMs).toBe(PULSE_CHECK_INTERVAL_MS);
    expect(PULSE_CHECK_INTERVAL_MS).toBe(5_000);
    expect(PULSE_WAKE_JUMP_THRESHOLD_MS).toBe(10_000);

    const runTick = () => {
      for (const fn of ticks) fn();
    };

    // Normal 5s tick -> no wake trigger
    clockMs += 5_000;
    runTick();
    expect(wakeEvents.length).toBe(0);

    // Slight timer drift (9.5s <= 10s) -> no wake trigger
    clockMs += 9_500;
    runTick();
    expect(wakeEvents.length).toBe(0);

    // Backward NTP clock adjustment -> no wake trigger
    clockMs -= 3_000;
    runTick();
    expect(wakeEvents.length).toBe(0);

    // Laptop sleep/wake jump (+45s > 10s) -> immediate reconnect probe!
    clockMs += 45_000;
    runTick();
    expect(wakeEvents.length).toBe(1);
    expect(wakeEvents[0].elapsedMs).toBe(45_000);

    // Subsequent normal tick does not double-fire
    clockMs += 5_000;
    runTick();
    expect(wakeEvents.length).toBe(1);

    detector.stop();
    expect(cleared).toBe(true);
    expect(detector.isRunning()).toBe(false);
  });
});

describe("ADR-0009 connect.ssh OpenSSH tunnel controller", () => {
  test("parses ~/.ssh/config host aliases, skips wildcards and unsafe injection tokens", () => {
    const sampleConfig = `
# Global defaults (must be ignored)
Host *
  ServerAliveInterval 30

Host prod-vps staging-vps *.internal !excluded
  HostName 203.0.113.10
  User ops
  Port 2222
  IdentityFile ~/.ssh/id_ed25519_ops

Host -oProxyCommand=evil
  HostName 127.0.0.1

Host gpu-box
  HostName=198.51.100.8
  User=ml
  ProxyJump=bastion
`;
    const parsed = parseSshConfig(sampleConfig);
    expect(parsed.map((p) => p.alias)).toEqual(["prod-vps", "staging-vps", "gpu-box"]);
    expect(parsed[0]).toEqual({
      alias: "prod-vps",
      hostName: "203.0.113.10",
      user: "ops",
      port: 2222,
      identityFile: "~/.ssh/id_ed25519_ops",
    });
    expect(parsed[2]).toEqual({
      alias: "gpu-box",
      hostName: "198.51.100.8",
      user: "ml",
      proxyJump: "bastion",
    });
  });

  test("builds hardened OpenSSH -L args with 0700 ControlPath and strict keepalive options", () => {
    const args = buildHardenedSshTunnelArgs({
      hostAlias: "prod-vps",
      localPort: 18080,
      remotePort: 8080,
      controlDir: "/Users/dev/.fdbase/ssh-ctl",
      expectedHostId: "host_prod_01",
    });

    expect(args).toContain("ControlMaster=auto");
    expect(args).toContain("ControlPath=/Users/dev/.fdbase/ssh-ctl/fdbase-%C.sock");
    expect(args).toContain("ControlPersist=60");
    expect(args).toContain("ExitOnForwardFailure=yes");
    expect(args).toContain("ServerAliveInterval=15");
    expect(args).toContain("ServerAliveCountMax=3");
    expect(args).toContain("127.0.0.1:18080:127.0.0.1:8080");
    expect(args.slice(-2)).toEqual(["--", "prod-vps"]);

    // Rejects option injection alias
    expect(() =>
      buildHardenedSshTunnelArgs({
        hostAlias: "-oProxyCommand=id",
        localPort: 18080,
        remotePort: 8080,
        controlDir: "/tmp/ctl",
        expectedHostId: "host_1",
      }),
    ).toThrow();
  });

  test("enforces 0700 dir mode, local listener PID ownership, and remote host_id before credentials", async () => {
    const spec = {
      hostAlias: "prod-vps",
      localPort: 18080,
      remotePort: 8080,
      controlDir: "/Users/dev/.fdbase/ssh-ctl",
      expectedHostId: "host_prod_01",
    };

    // 1. Insecure ControlPath dir (0755) rejected before spawning ssh
    let spawnCount = 0;
    const insecureAdapter: SshTunnelSystemAdapter = {
      statControlDirMode: async () => 0o755,
      spawnSsh: async () => {
        spawnCount += 1;
        return { pid: 1001, kill: () => {} };
      },
      inspectLocalListenerPids: async () => [1001],
      probeRemoteHostId: async () => "host_prod_01",
    };
    const c1 = new SshTunnelController(insecureAdapter);
    const s1 = await c1.connect(spec);
    expect(s1.phase).toBe("error");
    expect(s1.errorCode).toBe("INSECURE_CONTROL_DIR");
    expect(s1.credentialsAuthorized).toBe(false);
    expect(spawnCount).toBe(0);

    // 2. Local port PID mismatch kills tunnel & never probes remote
    let killedPidMismatch = false;
    let probedOnPidMismatch = false;
    const pidMismatchAdapter: SshTunnelSystemAdapter = {
      statControlDirMode: async () => 0o700,
      spawnSsh: async () => ({
        pid: 2002,
        kill: () => {
          killedPidMismatch = true;
        },
      }),
      inspectLocalListenerPids: async () => [9999],
      probeRemoteHostId: async () => {
        probedOnPidMismatch = true;
        return "host_prod_01";
      },
    };
    const c2 = new SshTunnelController(pidMismatchAdapter);
    const s2 = await c2.connect(spec);
    expect(s2.errorCode).toBe("LOCAL_PORT_PID_MISMATCH");
    expect(s2.credentialsAuthorized).toBe(false);
    expect(killedPidMismatch).toBe(true);
    expect(probedOnPidMismatch).toBe(false);

    // 3. Remote host_id mismatch kills tunnel & blocks credentials
    let killedHostMismatch = false;
    const hostMismatchAdapter: SshTunnelSystemAdapter = {
      statControlDirMode: async () => 0o700,
      spawnSsh: async () => ({
        pid: 3003,
        kill: () => {
          killedHostMismatch = true;
        },
      }),
      inspectLocalListenerPids: async () => [3003],
      probeRemoteHostId: async () => "host_attacker_99",
    };
    const c3 = new SshTunnelController(hostMismatchAdapter);
    const s3 = await c3.connect(spec);
    expect(s3.errorCode).toBe("REMOTE_HOST_ID_MISMATCH");
    expect(s3.credentialsAuthorized).toBe(false);
    expect(killedHostMismatch).toBe(true);

    // 4. All checks green -> tunnel connected and credentials authorized
    const okAdapter: SshTunnelSystemAdapter = {
      statControlDirMode: async () => 0o700,
      spawnSsh: async () => ({ pid: 4004, kill: () => {} }),
      inspectLocalListenerPids: async () => [4004],
      probeRemoteHostId: async () => "host_prod_01",
    };
    const c4 = new SshTunnelController(okAdapter);
    const s4 = await c4.connect(spec);
    expect(s4.phase).toBe("connected");
    expect(s4.pid).toBe(4004);
    expect(s4.verifiedHostId).toBe("host_prod_01");
    expect(s4.credentialsAuthorized).toBe(true);
    expect(s4.localEndpoint).toBe("http://127.0.0.1:18080");
    await c4.disconnect();
    expect(c4.getStatus().phase).toBe("idle");
  });
});

describe("ADR-0009 RemoteConnect state reducers & Settings UI", () => {
  test("state reducers preserve devices on cloud uninstall and keep dormant outbound inventory empty", () => {
    const initial = createDefaultRemoteConnectState();
    expect(initial.cloudState).toBe("dormant");
    expect(computeOutboundEndpointInventory(initial)).toEqual([]);
    expect(formatConnectionPathBadge("lan", 4, false).label).toBe("直连 · LAN · 4ms");
    expect(formatConnectionPathBadge("tailscale", 9, false).label).toBe("直连 · Tailscale · 9ms");
    expect(formatConnectionPathBadge("relay_official", 32, false).label).toBe("E2EE 中继 · 32ms");

    const withDevices = {
      ...initial,
      cloudState: "active" as const,
      cloudAccountEmail: "user@example.com",
      cloudRelayUrlOverride: "wss://self-relay.example.com",
      authorizedDevices: [
        {
          id: "d1",
          name: "iPhone",
          platform: "ios" as const,
          pubkeyFingerprint: "fp1",
          source: "qr",
          scopes: ["read", "chat", "approve"] as const,
          status: "active" as const,
          lastSeenAt: "2027-01-02T00:00:00Z",
        },
      ],
    };
    const endpoints = computeOutboundEndpointInventory(withDevices);
    expect(endpoints.map((e) => e.host)).toEqual([
      "connect.fdbase.com",
      "self-relay.example.com",
    ]);

    const afterUninstall = applyUninstallCloud(withDevices);
    expect(afterUninstall.cloudState).toBe("uninstalled");
    expect(afterUninstall.authorizedDevices.length).toBe(1);
    expect(computeOutboundEndpointInventory(afterUninstall)).toEqual([]);

    const afterLogout = applyDailyLogout(withDevices.authorizedDevices, "d1");
    expect(afterLogout[0].status).toBe("logged_out");
    expect(afterLogout[0].pubkeyFingerprint).toBe("fp1");

    const afterRevoke = applyFullRevoke(withDevices.authorizedDevices, "d1");
    expect(afterRevoke[0].status).toBe("revoked");
  });

  test("renders dormant state, master cascade, active custom relay_url, zero-residue uninstall, devices, netcheck, and pairing dialog", async () => {
    const app = await open("./RemoteConnectTestHarness.tsx", VIEWPORT);
    await app.waitFor("id:remote-connect-settings-pane");

    // 1. Dormant-by-Default: 0 outbound endpoints, cloud card dormant, path badge LAN
    await app.waitFor("id:rc-driver-cloud");
    await app.waitFor("id:rc-outbound-empty");
    expect(app.texts().join(" ")).toContain("直连 · LAN");
    expect(app.texts().join(" ")).toContain("休眠 · 0 出站");

    // 2. Master switch cascade OFF -> loopback-only 127.0.0.1, then back ON
    await app.press("id:rc-master-switch");
    expect(app.texts().join(" ")).toContain("仅本机 · 127.0.0.1");
    await app.press("id:rc-master-switch");
    expect(app.texts().join(" ")).toContain("直连 · LAN");

    // 3. Sign in connect.cloud -> outbound endpoints populated; apply custom relay_url
    await app.press("id:rc-cloud-signin-btn");
    await app.waitFor("id:rc-cloud-relay-input");
    expect(app.texts().join(" ")).toContain("connect.fdbase.com");
    expect(app.texts().join(" ")).toContain("relay.fdbase.com");
    await app.type("id:rc-cloud-relay-input", "wss://custom-relay.local.test");
    await app.press("id:rc-cloud-relay-save-btn");
    expect(app.texts().join(" ")).toContain("custom-relay.local.test");

    // 4. Uninstall connect.cloud -> ZERO cloud card/banner residue, devices preserved, outbound empty
    await app.press("id:rc-cloud-uninstall-btn");
    expect(app.shows("id:rc-driver-cloud")).toBe(false);
    expect(app.texts().join(" ")).not.toContain("connect.cloud");
    expect(app.texts().join(" ")).not.toContain("connect.fdbase.com");
    await app.waitFor("id:rc-outbound-empty");
    await app.waitFor("id:rc-device-row-dev-iphone");

    // 5. Authorized devices: DailyLogout vs FullRevoke
    await app.press("id:rc-device-logout-dev-iphone");
    expect(app.texts().join(" ")).toContain("日常登出（保留密钥）");
    await app.press("id:rc-device-revoke-dev-web");
    expect(app.texts().join(" ")).toContain("已撤权");

    // 6. Netcheck diagnostic card
    await app.press("id:rc-netcheck-run-btn");
    await app.waitFor("id:rc-netcheck-card");
    expect(app.texts().join(" ")).toContain("host_id");

    // 7. Anti-ClawJacked pairing confirmation dialog (shows host_id, fingerprint, relay host)
    await app.press("id:rc-harness-mode-pairing");
    await app.waitFor("id:rc-pairing-dialog-body");
    const dialogText = app.texts().join(" ");
    expect(dialogText).toContain("host_lab_99");
    expect(dialogText).toContain("fp_ed25519_7c2e19ab");
    expect(dialogText).toContain("relay.fdbase.com");
    await app.press("id:rc-pairing-confirm-btn");
    expect(app.texts().join(" ")).toContain("host_lab_99:approved");

    // 8. Live backend API hydration: host_id, pair code generation, and 6-digit SAS approval
    await app.press("id:rc-harness-mode-live");
    await app.waitFor("id:rc-host-id-label");
    expect(app.texts().join(" ")).toContain("fdb_host_live9988");
    await app.press("id:rc-pair-generate-btn");
    await app.waitFor("id:rc-generated-pair-box");
    expect(app.texts().join(" ")).toContain("9F2A-771C");
    await app.type("id:rc-sas-code-input", "178721");
    await app.press("id:rc-sas-approve-btn");
    expect(app.texts().join(" ")).toContain("POST:/api/v1/connect/sas/grant-live-42/approve");

    // 9. Graceful offline fallback when fdbased is unreachable
    await app.press("id:rc-harness-mode-offline");
    await app.waitFor("id:rc-offline-badge");
    expect(app.texts().join(" ")).toContain("离线兜底");
  });
});
