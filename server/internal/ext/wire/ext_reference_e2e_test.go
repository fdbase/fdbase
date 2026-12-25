package wire_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func buildExtReferenceBinary(t *testing.T) string {
	t.Helper()
	pluginsDir, err := filepath.Abs(filepath.Join("..", "..", "..", "..", "plugins"))
	if err != nil {
		t.Fatalf("resolve plugins dir: %v", err)
	}
	if _, err := os.Stat(filepath.Join(pluginsDir, "ext-reference", "main.go")); err != nil {
		t.Fatalf("in-repo plugins/ext-reference must be available (no silent skip): %v", err)
	}
	binPath := filepath.Join(t.TempDir(), "ext-reference")
	cmd := exec.Command("go", "build", "-o", binPath, "./ext-reference")
	cmd.Dir = pluginsDir
	cmd.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("build plugins/ext-reference: %v\n%s", err, string(out))
	}
	return binPath
}

func TestWireV2_CrossProcess_ExtReferencePlugin_AllThreeTransports(t *testing.T) {
	binPath := buildExtReferenceBinary(t)

	runCrossProcess := func(t *testing.T, transport string, slug string) {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		container := extruntime.NewContainer()
		reg := registry.New()

		var mounted atomic.Int32
		var unmounted atomic.Int32

		hub := wire.NewHub(wire.HubOptions{})
		hub.BindRuntime(wire.BindOptions{
			Container: container,
			Registry:  reg,
			OnMount: func(s string, _ *extruntime.Scope, _ *wire.RegisterParams) {
				if s == slug {
					mounted.Add(1)
				}
			},
			OnUnmount: func(s string) {
				if s == slug {
					unmounted.Add(1)
				}
			},
		})
		defer func() { _ = hub.Close() }()

		auth := func(r *http.Request) (string, error) {
			if wire.ExtractPluginToken(r) != "cross-proc-secret" {
				return "", wire.ErrUnauthorized
			}
			return "", nil
		}

		var procArgs []string
		switch transport {
		case "unix_socket":
			sock := shortUDSSocketPath(t)
			srv, err := wire.ListenUDS(sock, hub, wire.PeerOptions{})
			if err != nil {
				t.Fatalf("ListenUDS: %v", err)
			}
			defer func() { _ = srv.Close() }()
			procArgs = []string{"--transport", "unix_socket", "--socket", sock, "--slug", slug, "--heartbeat", "100ms"}
		case "reverse_ws":
			ts := httptest.NewServer(wire.WSHandler(hub, auth, wire.PeerOptions{}))
			defer ts.Close()
			wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")
			procArgs = []string{"--transport", "reverse_ws", "--endpoint", wsURL, "--token", "cross-proc-secret", "--slug", slug, "--heartbeat", "100ms"}
		case "streamable_http":
			ts := httptest.NewServer(wire.HTTPStreamHandler(hub, auth, wire.PeerOptions{}))
			defer ts.Close()
			procArgs = []string{"--transport", "streamable_http", "--endpoint", ts.URL, "--token", "cross-proc-secret", "--slug", slug, "--heartbeat", "100ms"}
		default:
			t.Fatalf("unsupported transport %q", transport)
		}

		procCtx, procCancel := context.WithCancel(ctx)
		cmd := exec.CommandContext(procCtx, binPath, procArgs...)
		var procLogs bytes.Buffer
		cmd.Stdout = &procLogs
		cmd.Stderr = &procLogs
		if err := cmd.Start(); err != nil {
			t.Fatalf("start ext-reference subprocess: %v", err)
		}
		t.Cleanup(func() {
			procCancel()
			_ = cmd.Wait()
		})

		// Wait for external process to register & mount into Cordis Scope.
		deadline := time.Now().Add(5 * time.Second)
		for mounted.Load() == 0 && time.Now().Before(deadline) {
			time.Sleep(15 * time.Millisecond)
		}
		if mounted.Load() != 1 {
			t.Fatalf("external ext-reference process failed to register over %s: logs=%s", transport, procLogs.String())
		}

		// 1. Verify unified ToolRegistry enforces ManifestV2 permissions and invokes external OS process via `tool.invoke`.
		if _, err := container.Tools().Execute(ctx, extsdk.ToolInvocation{
			ToolName:  "ext_ref_echo",
			Arguments: json.RawMessage(`{"message":"denied"}`),
			SpaceSlug: "engineering",
			Principal: extsdk.Principal{UserID: "v1", Role: extsdk.RoleViewer},
		}); !errors.Is(err, extruntime.ErrToolForbidden) {
			t.Fatalf("expected ErrToolForbidden for viewer lacking manifest permissions, got %v", err)
		}
		toolRes, err := container.Tools().Execute(ctx, extsdk.ToolInvocation{
			ToolName:  "ext_ref_echo",
			Arguments: json.RawMessage(`{"message":"cross-process-ok"}`),
			SpaceSlug: "engineering",
			Principal: extsdk.Principal{UserID: "u1", Role: extsdk.RoleMember, Scopes: []string{"space:read"}},
		})
		if err != nil {
			t.Fatalf("Tools.Execute(ext_ref_echo) failed: %v", err)
		}
		if toolRes.Content != "echo: cross-process-ok" {
			t.Fatalf("unexpected tool result: %+v", toolRes)
		}

		// 2. Verify Cordis SearchRegistry fans out `search.query` to the external OS process.
		wantURI := "fdb://engineering/ext:" + slug + "/doc/arch-overview"
		searchResp, err := container.Search().Search(ctx, extsdk.Principal{UserID: "u1"}, extsdk.SearchQuery{Query: "Wire v2"})
		if err != nil {
			t.Fatalf("SearchRegistry.Search failed: %v", err)
		}
		if len(searchResp.Hits) != 1 || searchResp.Hits[0].URI != wantURI {
			t.Fatalf("unexpected search hits from external process: got %+v want URI %q", searchResp.Hits, wantURI)
		}

		// 3. Verify Cordis ResolverRegistry resolves `fdb://` URI via the external OS process.
		uri, err := extsdk.ParseURI(searchResp.Hits[0].URI)
		if err != nil {
			t.Fatalf("ParseURI: %v", err)
		}
		resolved, err := container.Resolvers().Resolve(ctx, extsdk.Principal{UserID: "u1"}, uri)
		if err != nil {
			t.Fatalf("ResolverRegistry.Resolve failed: %v", err)
		}
		if resolved.Title != "FDBase Wire v2 Architecture" {
			t.Fatalf("unexpected resolved resource: %+v", resolved)
		}

		// 4. Verify live health probe via ext/registry + heartbeat reception.
		health := reg.CheckAllHealth(ctx)
		if !health[slug].Healthy || health[slug].State != "ready" {
			t.Fatalf("unexpected external plugin health: %+v", health[slug])
		}

		// 5. Terminate external OS process -> verify clean unmount from ALL Cordis registries & ext/registry!
		procCancel()
		_ = cmd.Wait()

		unmountDeadline := time.Now().Add(3 * time.Second)
		for unmounted.Load() == 0 && time.Now().Before(unmountDeadline) {
			time.Sleep(15 * time.Millisecond)
		}
		if unmounted.Load() != 1 {
			t.Fatalf("expected clean unmount callback after external process exit")
		}
		if _, ok := container.Tools().Lookup("ext_ref_echo"); ok {
			t.Fatalf("ext_ref_echo still present in ToolRegistry after disconnect")
		}
		if providers := extruntime.Lookup(container, extruntime.CapSearchProvider); len(providers) != 0 {
			t.Fatalf("SearchProvider still present after disconnect: %d", len(providers))
		}
		if resolvers := extruntime.Lookup(container, extruntime.CapResourceResolver); len(resolvers) != 0 {
			t.Fatalf("ResourceResolver still present after disconnect: %d", len(resolvers))
		}
		if _, _, ok := reg.Get(slug); ok {
			t.Fatalf("%s still present in ext/registry after disconnect", slug)
		}
	}

	t.Run("unix_socket", func(t *testing.T) { runCrossProcess(t, "unix_socket", "ext-reference") })
	t.Run("reverse_ws", func(t *testing.T) { runCrossProcess(t, "reverse_ws", "ext-reference") })
	t.Run("streamable_http", func(t *testing.T) { runCrossProcess(t, "streamable_http", "custom-ref") })
}

// TestWireV2_CrossProcess_ExtReference_CordisHub_Lifecycle_And_LIFO_SIGTERM exercises the real
// in-repo plugins/ext-reference binary across all three wire v2 transports (UDS, Reverse WS,
// Streamable HTTP), validating ManifestV2 registration, periodic plugin.health heartbeats,
// live RPC + event delivery + rpc.cancel, and strict LIFO Cordis Scope disposal on SIGTERM.
func TestWireV2_CrossProcess_ExtReference_CordisHub_Lifecycle_And_LIFO_SIGTERM(t *testing.T) {
	binPath := buildExtReferenceBinary(t)

	runLifecycleE2E := func(t *testing.T, transport, wantSlug string) {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		const pluginToken = "ext-ref-cordis-e2e-token"

		container := extruntime.NewContainer()
		reg := registry.New()

		var (
			mounted      atomic.Int32
			unmounted    atomic.Int32
			healthCount  atomic.Int32
			disposeMu    sync.Mutex
			disposeOrder []string
		)

		hub := wire.NewHub(wire.HubOptions{
			OnHealth: func(slug string, _ *wire.Peer, st extsdk.HealthStatus) {
				if slug == wantSlug && st.Healthy {
					healthCount.Add(1)
				}
			},
		})
		hub.BindRuntime(wire.BindOptions{
			Container: container,
			Registry:  reg,
			OnMount: func(slug string, scope *extruntime.Scope, _ *wire.RegisterParams) {
				if slug != wantSlug {
					return
				}
				// Verify strict LIFO Cordis Scope teardown order on graceful SIGTERM disconnect.
				scope.Defer(func(context.Context) error {
					disposeMu.Lock()
					disposeOrder = append(disposeOrder, "first")
					disposeMu.Unlock()
					return nil
				})
				scope.Defer(func(context.Context) error {
					disposeMu.Lock()
					disposeOrder = append(disposeOrder, "second")
					disposeMu.Unlock()
					return nil
				})
				scope.Defer(func(context.Context) error {
					disposeMu.Lock()
					disposeOrder = append(disposeOrder, "third")
					disposeMu.Unlock()
					return nil
				})
				mounted.Add(1)
			},
			OnUnmount: func(slug string) {
				if slug == wantSlug {
					unmounted.Add(1)
				}
			},
		})
		defer func() { _ = hub.Close() }()

		auth := func(r *http.Request) (string, error) {
			if wire.ExtractPluginToken(r) != pluginToken {
				return "", wire.ErrUnauthorized
			}
			return wantSlug, nil
		}

		var procArgs []string
		switch transport {
		case "unix_socket":
			sock := shortUDSSocketPath(t)
			srv, err := wire.ListenUDS(sock, hub, wire.PeerOptions{})
			if err != nil {
				t.Fatalf("ListenUDS: %v", err)
			}
			defer func() { _ = srv.Close() }()
			procArgs = []string{
				"--transport", "unix_socket",
				"--socket", sock,
				"--slug", wantSlug,
				"--heartbeat", "80ms",
			}
		case "reverse_ws":
			mux := http.NewServeMux()
			mux.Handle("/api/v1/ext/wire/ws", wire.WSHandler(hub, auth, wire.PeerOptions{}))
			ts := httptest.NewServer(mux)
			defer ts.Close()
			wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/api/v1/ext/wire/ws"
			procArgs = []string{
				"--transport", "reverse_ws",
				"--endpoint", wsURL,
				"--token", pluginToken,
				"--slug", wantSlug,
				"--heartbeat", "80ms",
			}
		case "streamable_http":
			mux := http.NewServeMux()
			mux.Handle("/api/v1/ext/wire/stream", wire.HTTPStreamHandler(hub, auth, wire.PeerOptions{}))
			ts := httptest.NewServer(mux)
			defer ts.Close()
			procArgs = []string{
				"--transport", "streamable_http",
				"--endpoint", ts.URL + "/api/v1/ext/wire/stream",
				"--token", pluginToken,
				"--slug", wantSlug,
				"--heartbeat", "80ms",
			}
		default:
			t.Fatalf("unsupported transport %q", transport)
		}

		cmd := exec.Command(binPath, procArgs...)
		var procLogs bytes.Buffer
		cmd.Stdout = &procLogs
		cmd.Stderr = &procLogs
		if err := cmd.Start(); err != nil {
			t.Fatalf("start ext-reference binary: %v", err)
		}
		t.Cleanup(func() {
			if cmd.Process != nil && cmd.ProcessState == nil {
				_ = cmd.Process.Kill()
				_, _ = cmd.Process.Wait()
			}
		})

		// 1. Wait for real binary to register with validated ManifestV2 and mount into Cordis Scope + ext/registry.
		deadline := time.Now().Add(5 * time.Second)
		for mounted.Load() == 0 && time.Now().Before(deadline) {
			time.Sleep(15 * time.Millisecond)
		}
		if mounted.Load() != 1 {
			t.Fatalf("ext-reference failed to register/mount on Cordis Hub over %s; logs=%s", transport, procLogs.String())
		}
		regMeta, ok := hub.PeerRegistration(wantSlug)
		if !ok || regMeta.Manifest == nil || regMeta.Manifest.SchemaVersion != extsdk.SchemaVersionV2 {
			t.Fatalf("expected validated ManifestV2 on Hub.PeerRegistration, got (%+v, %v)", regMeta, ok)
		}
		if _, _, ok := reg.Get(wantSlug); !ok {
			t.Fatalf("expected %s mounted in ext/registry", wantSlug)
		}

		// 2. Verify periodic plugin.health heartbeats + host CheckAllHealth probe.
		hbDeadline := time.Now().Add(3 * time.Second)
		for healthCount.Load() == 0 && time.Now().Before(hbDeadline) {
			time.Sleep(15 * time.Millisecond)
		}
		if healthCount.Load() == 0 {
			t.Fatalf("expected >=1 plugin.health heartbeat from ext-reference binary; logs=%s", procLogs.String())
		}
		if lastH, ok := hub.LastReportedHealth(wantSlug); !ok || !lastH.Healthy {
			t.Fatalf("unexpected LastReportedHealth: (%+v, %v)", lastH, ok)
		}
		allHealth := reg.CheckAllHealth(ctx)
		if !allHealth[wantSlug].Healthy || allHealth[wantSlug].State != "ready" {
			t.Fatalf("unexpected ext/registry health probe: %+v", allHealth[wantSlug])
		}

		// 3. Verify direct Hub.Call(event.deliver) + ToolRegistry execution + rpc.cancel propagation.
		evtRaw, _, err := hub.Call(ctx, wantSlug, wire.MethodEventDeliver, json.RawMessage(`{"event":{"specversion":"1.0","id":"evt-e2e-1","type":"resource.upserted","source":"test"}}`))
		if err != nil {
			t.Fatalf("hub.Call(event.deliver) failed: %v", err)
		}
		if !strings.Contains(string(evtRaw), `"ok":true`) {
			t.Fatalf("unexpected event.deliver response: %s", string(evtRaw))
		}
		toolRes, err := container.Tools().Execute(ctx, extsdk.ToolInvocation{
			ToolName:  "ext_ref_doc_get",
			Arguments: json.RawMessage(`{"id":"runbook-ops"}`),
			SpaceSlug: "ops",
			Principal: extsdk.Principal{UserID: "u1", Role: extsdk.RoleMember, Scopes: []string{"space:read"}},
		})
		if err != nil {
			t.Fatalf("Tools.Execute(ext_ref_doc_get) failed: %v", err)
		}
		if !strings.Contains(toolRes.Content, "Sidecar Lifecycle Runbook") {
			t.Fatalf("unexpected ext_ref_doc_get content: %q", toolRes.Content)
		}

		// Verify rpc.cancel aborts a slow cross-process tool invocation promptly.
		cancelCtx, cancelCall := context.WithTimeout(ctx, 80*time.Millisecond)
		defer cancelCall()
		if _, err := container.Tools().Execute(cancelCtx, extsdk.ToolInvocation{
			ToolName:  "ext_ref_echo",
			Arguments: json.RawMessage(`{"message":"slow","delay_ms":5000}`),
			SpaceSlug: "engineering",
			Principal: extsdk.Principal{UserID: "u1", Role: extsdk.RoleMember, Scopes: []string{"space:read"}},
		}); err == nil {
			t.Fatalf("expected canceled error for slow ext_ref_echo")
		}

		// 4. Graceful SIGTERM -> clean LIFO Cordis Scope unmount (third -> second -> first) & ext/registry cleanup!
		if err := cmd.Process.Signal(syscall.SIGTERM); err != nil {
			t.Fatalf("SIGTERM ext-reference: %v", err)
		}
		if err := cmd.Wait(); err != nil {
			t.Fatalf("ext-reference returned error on SIGTERM: %v; logs=%s", err, procLogs.String())
		}

		unmountDeadline := time.Now().Add(3 * time.Second)
		for unmounted.Load() == 0 && time.Now().Before(unmountDeadline) {
			time.Sleep(15 * time.Millisecond)
		}
		if unmounted.Load() != 1 {
			t.Fatalf("expected clean unmount after ext-reference exit, got %d", unmounted.Load())
		}
		disposeMu.Lock()
		gotOrder := strings.Join(disposeOrder, ",")
		disposeMu.Unlock()
		if gotOrder != "third,second,first" {
			t.Fatalf("expected strict LIFO Cordis dispose order third,second,first, got %q", gotOrder)
		}
		if _, _, ok := reg.Get(wantSlug); ok {
			t.Fatalf("%s still present in ext/registry after disconnect", wantSlug)
		}
		if _, ok := hub.GetPeer(wantSlug); ok {
			t.Fatalf("%s still present in hub.GetPeer after disconnect", wantSlug)
		}
	}

	t.Run("unix_socket", func(t *testing.T) { runLifecycleE2E(t, "unix_socket", "ext-reference") })
	t.Run("reverse_ws", func(t *testing.T) { runLifecycleE2E(t, "reverse_ws", "ext-reference") })
	t.Run("streamable_http", func(t *testing.T) { runLifecycleE2E(t, "streamable_http", "ext-reference-http") })
}
