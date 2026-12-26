package wire_test

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/wireclient"
)

func TestChannelMethodsInCanonicalPrimitivesAndSupported(t *testing.T) {
	methods := []string{
		extwire.MethodChannelInbound,
		extwire.MethodChannelOutbound,
		extwire.MethodChannelPing,
	}
	canon := make(map[string]bool)
	for _, m := range extwire.CanonicalPrimitives() {
		canon[m] = true
	}
	for _, m := range methods {
		if !extwire.IsSupportedMethod(m) {
			t.Fatalf("IsSupportedMethod(%q) = false, want true", m)
		}
		if !canon[m] {
			t.Fatalf("CanonicalPrimitives() missing %q", m)
		}
	}
}

func TestClusterBridgeRemoteHTTPProxyPreservesClientHost(t *testing.T) {
	leaseStore := extwire.NewMemoryWireLeaseStore()
	const clusterSecret = "test-host-preserve-secret-0123456789"
	const externalHost = "workspace-edge.local:8443"
	externalOrigin := "https" + "://" + externalHost

	var (
		mu             sync.Mutex
		observedHost   string
		observedXFHost string
		observedOrigin string
	)

	// Replica A holds the sidecar WS connection and wraps its mux to record incoming Host/X-Forwarded-Host.
	cA := extruntime.NewContainer()
	regA := registry.New()
	hubA := extwire.NewHub(extwire.HubOptions{})
	hubA.BindRuntime(extwire.BindOptions{Container: cA, Registry: regA})
	baseMuxA := buildHostWireMux(cA, hubA)
	srvA := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/api/v1/ext/routes/") {
			mu.Lock()
			observedHost = r.Host
			observedXFHost = r.Header.Get("X-Forwarded-Host")
			observedOrigin = r.Header.Get("Origin")
			mu.Unlock()
		}
		baseMuxA.ServeHTTP(w, r)
	}))
	t.Cleanup(srvA.Close)

	cbA := extwire.AttachClusterBridge(context.Background(), extwire.WireClusterBridgeConfig{
		Hub:               hubA,
		LeaseStore:        leaseStore,
		NodeID:            "node-a",
		SelfPeerURL:       srvA.URL,
		ClusterSecret:     clusterSecret,
		LeaseTTL:          30 * time.Second,
		RenewInterval:     10 * time.Second,
		ReconcileInterval: 50 * time.Millisecond,
	})
	t.Cleanup(func() {
		_ = cbA.Close()
		_ = hubA.Close()
	})

	// Replica B proxies requests to Replica A.
	cB := extruntime.NewContainer()
	regB := registry.New()
	hubB := extwire.NewHub(extwire.HubOptions{})
	hubB.BindRuntime(extwire.BindOptions{Container: cB, Registry: regB})
	srvB := httptest.NewServer(buildHostWireMux(cB, hubB))
	t.Cleanup(srvB.Close)

	cbB := extwire.AttachClusterBridge(context.Background(), extwire.WireClusterBridgeConfig{
		Hub:               hubB,
		LeaseStore:        leaseStore,
		NodeID:            "node-b",
		SelfPeerURL:       srvB.URL,
		ClusterSecret:     clusterSecret,
		LeaseTTL:          30 * time.Second,
		RenewInterval:     10 * time.Second,
		ReconcileInterval: 50 * time.Millisecond,
	})
	t.Cleanup(func() {
		_ = cbB.Close()
		_ = hubB.Close()
	})

	cli := wireclient.New(wireclient.Config{
		Slug:      "workspace-hostcheck",
		Version:   "0.1.0",
		Transport: string(extsdk.TransportReverseWS),
		Endpoint:  "ws" + strings.TrimPrefix(srvA.URL, "http") + "/api/v1/ext/wire/ws?slug=workspace-hostcheck",
		Token:     "tok-hc",
		Manifest: &extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "fdbase.workspace-hostcheck",
			Slug:          "workspace-hostcheck",
			Name:          map[string]string{"en": "Host Check"},
			Version:       "0.1.0",
			License:       "Apache-2.0",
			Provides:      []string{extwire.MethodHTTPInvoke},
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportReverseWS},
		},
	})
	cli.HandleHTTP(func(_ context.Context, _ wireclient.HTTPInvokeParams) (wireclient.HTTPInvokeResult, error) {
		return wireclient.TextResponse(200, "application/json", `{"ok":true}`), nil
	})

	runCtx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = cli.Run(runCtx) }()
	select {
	case <-cli.Ready():
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for sidecar Ready")
	}

	if err := cbB.Reconcile(context.Background()); err != nil {
		t.Fatalf("cbB.Reconcile: %v", err)
	}

	req, err := http.NewRequest(http.MethodPost, srvB.URL+"/api/v1/ext/routes/workspace-hostcheck/ping", strings.NewReader(`{}`))
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Host = externalHost
	req.Header.Set("Origin", externalOrigin)
	req.Header.Set("Content-Type", "application/json")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("Do proxied request: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"ok":true`) {
		t.Fatalf("unexpected proxied response (%d): %s", resp.StatusCode, string(body))
	}

	mu.Lock()
	defer mu.Unlock()
	if observedHost != externalHost {
		t.Fatalf("expected owner replica to observe preserved Host %q, got %q", externalHost, observedHost)
	}
	if observedXFHost != externalHost {
		t.Fatalf("expected X-Forwarded-Host %q, got %q", externalHost, observedXFHost)
	}
	if observedOrigin != externalOrigin {
		t.Fatalf("expected preserved Origin header, got %q", observedOrigin)
	}
}
