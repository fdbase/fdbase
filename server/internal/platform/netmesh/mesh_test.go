package netmesh

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type spyBackend struct {
	connectCalls    atomic.Int32
	disconnectCalls atomic.Int32
	probeCalls      atomic.Int32
	connectErr      error
	session         BackendSession
}

func (s *spyBackend) Name() string { return "spy" }

func (s *spyBackend) Connect(_ context.Context, _ MeshConfig) (BackendSession, error) {
	s.connectCalls.Add(1)
	if s.connectErr != nil {
		return BackendSession{}, s.connectErr
	}
	return s.session, nil
}

func (s *spyBackend) Disconnect(_ context.Context) error {
	s.disconnectCalls.Add(1)
	return nil
}

func (s *spyBackend) Probe(_ context.Context) (BackendSession, error) {
	s.probeCalls.Add(1)
	return s.session, nil
}

func TestMeshController_LazyZeroOverheadWhenDisabled(t *testing.T) {
	spy := &spyBackend{
		session: BackendSession{State: StateConnected, MagicDNS: "fdbase.ts.net"},
	}

	beforeGoroutines := runtime.NumGoroutine()
	ctrl := NewMeshController(WithBackend(spy))

	st := ctrl.GetStatus()
	if st.Enabled || st.State != StateDisabled || st.HasAuthKey || st.TailnetIPs == nil || len(st.TailnetIPs) != 0 {
		t.Fatalf("unexpected initial disabled status: %+v", st)
	}

	// Refresh and Stop while disabled MUST remain zero-cost no-ops.
	if st2, err := ctrl.Refresh(context.Background()); err != nil || st2.State != StateDisabled {
		t.Fatalf("Refresh while disabled: st=%+v err=%v", st2, err)
	}
	if _, err := ctrl.Configure(context.Background(), MeshConfig{Enabled: false}); err != nil {
		t.Fatalf("Configure(Enabled=false): %v", err)
	}
	if err := ctrl.Stop(context.Background()); err != nil {
		t.Fatalf("Stop while disabled: %v", err)
	}

	if spy.connectCalls.Load() != 0 || spy.probeCalls.Load() != 0 || spy.disconnectCalls.Load() != 0 {
		t.Fatalf("expected zero backend calls when disabled, got connect=%d probe=%d disconnect=%d",
			spy.connectCalls.Load(), spy.probeCalls.Load(), spy.disconnectCalls.Load())
	}

	afterGoroutines := runtime.NumGoroutine()
	if afterGoroutines > beforeGoroutines {
		t.Fatalf("lazy disabled MeshController leaked goroutines: before=%d after=%d", beforeGoroutines, afterGoroutines)
	}
}

func TestMeshController_EmbeddedLifecycleAndAuthKeyRedaction(t *testing.T) {
	now := time.Date(2026, 12, 17, 13, 0, 0, 0, time.UTC)
	ctrl := NewMeshController(WithClock(func() time.Time { return now }))

	ctx := context.Background()
	// 1. Enable without AuthKey -> StateConnecting.
	stConnecting, err := ctrl.Configure(ctx, MeshConfig{
		Enabled:       true,
		Hostname:      "fdbase-edge",
		AdvertisePort: 8080,
	})
	if err != nil {
		t.Fatalf("Configure connecting: %v", err)
	}
	if !stConnecting.Enabled || stConnecting.State != StateConnecting || stConnecting.HasAuthKey {
		t.Fatalf("expected connecting without auth key, got %+v", stConnecting)
	}
	if stConnecting.MagicDNS != "fdbase-edge.ts.net" {
		t.Fatalf("expected MagicDNS fdbase-edge.ts.net, got %q", stConnecting.MagicDNS)
	}

	// 2. Enable with Headscale ControlURL + AuthKey -> StateConnected, AuthKey NEVER echoed in JSON.
	secretKey := "tskey-auth-kSecretValue999888777"
	stConn, err := ctrl.Configure(ctx, MeshConfig{
		Enabled:       true,
		ControlURL:    "https://headscale.corp.example/",
		Hostname:      "fdbase-hq",
		AuthKey:       secretKey,
		AdvertisePort: 8080,
	})
	if err != nil {
		t.Fatalf("Configure connected: %v", err)
	}
	if !stConn.Enabled || stConn.State != StateConnected || !stConn.HasAuthKey || stConn.ConnectedAt == nil {
		t.Fatalf("expected connected status, got %+v", stConn)
	}
	if stConn.MagicDNS != "fdbase-hq.headscale.corp.example" {
		t.Fatalf("unexpected MagicDNS: %q", stConn.MagicDNS)
	}
	rawJSON, _ := json.Marshal(stConn)
	if strings.Contains(string(rawJSON), secretKey) {
		t.Fatalf("MeshStatus JSON leaked AuthKey plaintext: %s", string(rawJSON))
	}

	// 3. Updating non-secret field while enabled retains in-memory AuthKey.
	stUpdated, err := ctrl.Configure(ctx, MeshConfig{
		Enabled:       true,
		ControlURL:    "https://headscale.corp.example",
		Hostname:      "fdbase-hq",
		AdvertisePort: 9090,
	})
	if err != nil {
		t.Fatalf("Configure port update: %v", err)
	}
	if !stUpdated.HasAuthKey || stUpdated.AdvertisePort != 9090 || stUpdated.State != StateConnected {
		t.Fatalf("expected retained auth key and updated port, got %+v", stUpdated)
	}

	// 4. Disable -> immediately releases state & clears AuthKey back to StateDisabled.
	stOff, err := ctrl.Configure(ctx, MeshConfig{Enabled: false})
	if err != nil {
		t.Fatalf("Configure disable: %v", err)
	}
	if stOff.Enabled || stOff.State != StateDisabled || stOff.HasAuthKey || stOff.MagicDNS != "" || len(stOff.TailnetIPs) != 0 {
		t.Fatalf("expected clean disabled state, got %+v", stOff)
	}

	// 5. Validation guards.
	if _, err := ctrl.Configure(ctx, MeshConfig{Enabled: true, ControlURL: "ftp://bad-scheme"}); !errors.Is(err, ErrInvalidConfig) {
		t.Fatalf("expected ErrInvalidConfig for bad control_url, got %v", err)
	}
	if _, err := ctrl.Configure(ctx, MeshConfig{Enabled: true, Hostname: "bad host!"}); !errors.Is(err, ErrInvalidConfig) {
		t.Fatalf("expected ErrInvalidConfig for bad hostname, got %v", err)
	}
	if _, err := ctrl.Configure(ctx, MeshConfig{Enabled: true, AdvertisePort: 70000}); !errors.Is(err, ErrInvalidConfig) {
		t.Fatalf("expected ErrInvalidConfig for bad port, got %v", err)
	}
}

func TestMeshController_BackendErrorRedactsAuthKey(t *testing.T) {
	secret := "tskey-auth-TopSecretLeakCheck123"
	spy := &spyBackend{
		connectErr: errors.New("dial control plane rejected auth_key=" + secret),
	}
	ctrl := NewMeshController(WithBackend(spy))

	st, err := ctrl.Configure(context.Background(), MeshConfig{
		Enabled:  true,
		Hostname: "fdbase-err",
		AuthKey:  secret,
	})
	if err == nil {
		t.Fatalf("expected error from failing backend")
	}
	if st.State != StateError {
		t.Fatalf("expected StateError, got %s", st.State)
	}
	if strings.Contains(st.LastError, secret) {
		t.Fatalf("LastError leaked AuthKey: %q", st.LastError)
	}
	if !strings.Contains(st.LastError, "[REDACTED_AUTH_KEY]") {
		t.Fatalf("expected redacted placeholder in LastError, got %q", st.LastError)
	}
}

func TestTailscaleCLIBackend_MockBinaryAndMissingBinary(t *testing.T) {
	fakeTS := filepath.Join(t.TempDir(), "fake-tailscale.sh")
	script := `#!/bin/sh
cat <<'EOF'
{
  "BackendState": "Running",
  "Self": {
    "DNSName": "fdbase-prod.tail1234.ts.net.",
    "TailscaleIPs": ["100.101.102.103", "fd7a:115c:a1e0::1"]
  },
  "Peer": {
    "peer-a": {},
    "peer-b": {}
  }
}
EOF
`
	if err := os.WriteFile(fakeTS, []byte(script), 0o700); err != nil {
		t.Fatalf("write fake tailscale cli: %v", err)
	}

	ctrl := NewMeshController(WithBackend(NewTailscaleCLIBackend(fakeTS)))
	st, err := ctrl.Configure(context.Background(), MeshConfig{
		Enabled:       true,
		Hostname:      "fdbase-prod",
		AdvertisePort: 8080,
	})
	if err != nil {
		t.Fatalf("Configure tailscale-cli: %v", err)
	}
	if st.Backend != "tailscale-cli" || st.State != StateConnected || st.MagicDNS != "fdbase-prod.tail1234.ts.net" {
		t.Fatalf("unexpected tailscale-cli status: %+v", st)
	}
	if st.PeerCount != 2 || len(st.TailnetIPs) != 2 {
		t.Fatalf("unexpected peers/ips: %+v", st)
	}

	// Missing binary must return ErrTailscaleUnavailable.
	missingCtrl := NewMeshController(WithBackend(NewTailscaleCLIBackend("/nonexistent/tailscale-bin-xyz")))
	if _, err := missingCtrl.Configure(context.Background(), MeshConfig{Enabled: true, Hostname: "fdbase"}); !errors.Is(err, ErrTailscaleUnavailable) {
		t.Fatalf("expected ErrTailscaleUnavailable, got %v", err)
	}
}

func TestMeshController_ConcurrentRaceSafety(t *testing.T) {
	ctrl := NewMeshController()
	ctx := context.Background()
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			for j := 0; j < 10; j++ {
				if (idx+j)%2 == 0 {
					_, _ = ctrl.Configure(ctx, MeshConfig{
						Enabled:  true,
						Hostname: "fdbase-race",
						AuthKey:  "tskey-auth-race",
					})
				} else {
					_ = ctrl.Stop(ctx)
				}
				_ = ctrl.GetStatus()
				_, _ = ctrl.Refresh(ctx)
			}
		}(i)
	}
	wg.Wait()
	if err := ctrl.Stop(ctx); err != nil {
		t.Fatalf("final Stop: %v", err)
	}
	if st := ctrl.GetStatus(); st.State != StateDisabled || st.HasAuthKey {
		t.Fatalf("expected disabled after final stop, got %+v", st)
	}
}
