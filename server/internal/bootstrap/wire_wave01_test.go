package bootstrap

import (
	"context"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/internal/compose/providers"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/ext/netsecproxy"
	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	platformcrypto "github.com/fdbase/fdbase/server/internal/platform/crypto"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestStartDaemonNetsecProxy_EnforcesManifestEgressAndTokens(t *testing.T) {
	reg := registry.New()
	err := reg.UpsertManifest(&extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "ext.demo.proxy",
		Slug:          "ext-demo-proxy",
		Version:       "1.0.0",
		Name:          map[string]string{"en": "Demo Proxy"},
		License:       "Apache-2.0",
		Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportReverseWS},
		Permissions: extsdk.Permissions{
			EgressDomains: []string{"api.example.com"},
		},
	}, nil)
	if err != nil {
		t.Fatalf("UpsertManifest: %v", err)
	}

	tokStore := netsecproxy.NewMemoryTokenStore()
	tokStore.Register("ext-demo-proxy", "wire-secret-token")

	srv, err := startDaemonNetsecProxy("127.0.0.1:0", tokStore, nil, reg, nil, nil, false)
	if err != nil {
		t.Fatalf("startDaemonNetsecProxy: %v", err)
	}
	defer srv.Close(context.Background())

	// 1. Unauthenticated request -> 407 Proxy Authentication Required.
	reqNoAuth := httptest.NewRequest(http.MethodConnect, "https://api.example.com:443", nil)
	reqNoAuth.Host = "api.example.com:443"
	recNoAuth := httptest.NewRecorder()
	srv.ServeHTTP(recNoAuth, reqNoAuth)
	if recNoAuth.Code != http.StatusProxyAuthRequired {
		t.Fatalf("expected 407 without Proxy-Authorization, got %d", recNoAuth.Code)
	}

	// 2. Authenticated request to non-allowlisted domain -> 403 Forbidden.
	reqDenied := httptest.NewRequest(http.MethodConnect, "https://evil.example.org:443", nil)
	reqDenied.Host = "evil.example.org:443"
	reqDenied.Header.Set("Proxy-Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte("ext-demo-proxy:wire-secret-token")))
	recDenied := httptest.NewRecorder()
	srv.ServeHTTP(recDenied, reqDenied)
	if recDenied.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for non-allowlisted domain, got %d: %s", recDenied.Code, recDenied.Body.String())
	}

	// 3. Authenticated request to loopback / IMDS -> 403 Forbidden.
	reqIMDS := httptest.NewRequest(http.MethodGet, "http://169.254.169.254/latest/meta-data/", nil)
	reqIMDS.URL, _ = url.Parse("http://169.254.169.254/latest/meta-data/")
	reqIMDS.Header.Set("Proxy-Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte("ext-demo-proxy:wire-secret-token")))
	recIMDS := httptest.NewRecorder()
	srv.ServeHTTP(recIMDS, reqIMDS)
	if recIMDS.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for IMDS target, got %d", recIMDS.Code)
	}
}

func TestWireVaultAdapter_AndPrometheusExposer(t *testing.T) {
	dir := t.TempDir()
	vault, err := platformcrypto.NewVault(platformcrypto.VaultConfig{DataDir: dir})
	if err != nil {
		t.Fatalf("NewVault: %v", err)
	}
	hub := extwire.NewHub(extwire.HubOptions{})
	defer hub.Close()
	gw := providers.AttachWireHostRPC(hub, providers.WireHostRPCDeps{
		DataDir: dir,
		Vault:   vault,
	})
	if gw == nil {
		t.Fatalf("expected non-nil HostRPCGateway")
	}
	defer gw.Close()

	// Verify MetricsCollector ExtraExposers includes wire Prometheus metrics.
	mc := coreops.NewMetricsCollector(coreops.MetricsConfig{
		ExtraExposers: []func() string{extwire.DefaultMetrics.FormatPrometheus},
	})
	out := mc.Render(context.Background())
	if !strings.Contains(out, "fdbase_wire_frames_sent_total") {
		t.Fatalf("expected wire metrics in /metrics output, got:\n%s", out)
	}

	// Verify ListenUDS starts & closes cleanly on a short temp socket path (macOS sun_path <= 104 bytes).
	sockDir, err := os.MkdirTemp("/tmp", "fdb-uds-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	defer os.RemoveAll(sockDir)
	sockPath := filepath.Join(sockDir, "wire.sock")
	ln, err := extwire.ListenUDS(sockPath, hub, extwire.PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	if err := ln.Close(); err != nil {
		t.Fatalf("ListenUDS Close: %v", err)
	}
}
