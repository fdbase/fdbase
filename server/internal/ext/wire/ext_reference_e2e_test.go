package wire_test

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/ext/wire"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func buildExtReferenceBinary(t *testing.T) string {
	t.Helper()
	pluginsDir, err := filepath.Abs(filepath.Join("..", "..", "..", "..", "plugins"))
	if err != nil {
		t.Fatalf("resolve plugins dir: %v", err)
	}
	if _, err := os.Stat(filepath.Join(pluginsDir, "ext-reference", "main.go")); err != nil {
		t.Skipf("plugins/ext-reference not available: %v", err)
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

func buildChannelPluginBinary(t *testing.T) string {
	t.Helper()
	pluginsDir, err := filepath.Abs(filepath.Join("..", "..", "..", "..", "plugins"))
	if err != nil {
		t.Fatalf("resolve plugins dir: %v", err)
	}
	if _, err := os.Stat(filepath.Join(pluginsDir, "cmd", "fdbase-channel-plugin", "main.go")); err != nil {
		t.Skipf("plugins/cmd/fdbase-channel-plugin not available: %v", err)
	}
	binPath := filepath.Join(t.TempDir(), "fdbase-channel-plugin")
	cmd := exec.Command("go", "build", "-ldflags", "-X main.Version=0.3.0-e2e", "-o", binPath, "./cmd/fdbase-channel-plugin")
	cmd.Dir = pluginsDir
	cmd.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("build plugins/cmd/fdbase-channel-plugin: %v\n%s", err, string(out))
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

func TestWireV2_CrossProcess_ChannelPlugin_CordisHub_UDS_And_ReverseWS(t *testing.T) {
	binPath := buildChannelPluginBinary(t)

	runChannelE2E := func(t *testing.T, transport string) {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		const (
			pluginToken   = "channel-cordis-e2e-token"
			webhookSecret = "channel-cordis-e2e-hmac"
			wantSlug      = "channel-slack"
		)

		// Upstream mock Slack API server to prove real outbound HTTP delivery.
		var upstreamHits atomic.Int32
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			upstreamHits.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"ok":true,"ts":"1766464800.123456"}`))
		}))
		defer upstream.Close()

		container := extruntime.NewContainer()
		reg := registry.New()

		var (
			mounted      atomic.Int32
			unmounted    atomic.Int32
			healthCount  atomic.Int32
			disposeMu    sync.Mutex
			disposeOrder []string
			inboundCh    = make(chan json.RawMessage, 4)
		)

		hub := wire.NewHub(wire.HubOptions{
			Handler: func(_ context.Context, method string, params json.RawMessage, _ []wire.AttachmentRef) (json.RawMessage, []wire.AttachmentRef, error) {
				if method == wire.MethodChannelInbound {
					cp := append(json.RawMessage(nil), params...)
					select {
					case inboundCh <- cp:
					default:
					}
					return json.RawMessage(`{"ok":true,"status":"recorded"}`), nil, nil
				}
				return nil, nil, &wire.RPCError{Code: wire.CodeMethodNotFound, Message: method}
			},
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
				// Verify strict LIFO Cordis Scope teardown order on disconnect.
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

		// Reserve free localhost port for channel plugin's webhook HTTP listener.
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("reserve webhook port: %v", err)
		}
		whAddr := ln.Addr().String()
		_ = ln.Close()

		adpCfg, _ := json.Marshal(map[string]any{
			"slack": map[string]any{
				"bot_token":       "xoxb-cordis-e2e",
				"api_base_url":    upstream.URL,
				"default_channel": "C01E2E",
			},
		})

		var procArgs []string
		if transport == "unix_socket" {
			sock := shortUDSSocketPath(t)
			srv, err := wire.ListenUDS(sock, hub, wire.PeerOptions{})
			if err != nil {
				t.Fatalf("ListenUDS: %v", err)
			}
			defer func() { _ = srv.Close() }()
			procArgs = []string{
				"--adapter", "slack",
				"--uds-socket", sock,
				"--protocol", "wire_v2",
				"--webhook-listen", whAddr,
				"--webhook-secret", webhookSecret,
				"--config", string(adpCfg),
				"--ping-interval", "80ms",
			}
		} else {
			auth := func(r *http.Request) (string, error) {
				if wire.ExtractPluginToken(r) != pluginToken {
					return "", wire.ErrUnauthorized
				}
				return wantSlug, nil
			}
			mux := http.NewServeMux()
			mux.Handle("/api/v1/ext/wire/ws", wire.WSHandler(hub, auth, wire.PeerOptions{}))
			ts := httptest.NewServer(mux)
			defer ts.Close()
			procArgs = []string{
				"--adapter", "slack",
				"--server-url", ts.URL,
				"--protocol", "wire_v2",
				"--token", pluginToken,
				"--webhook-listen", whAddr,
				"--webhook-secret", webhookSecret,
				"--config", string(adpCfg),
				"--ping-interval", "80ms",
			}
		}

		cmd := exec.Command(binPath, procArgs...)
		var procLogs bytes.Buffer
		cmd.Stdout = &procLogs
		cmd.Stderr = &procLogs
		if err := cmd.Start(); err != nil {
			t.Fatalf("start fdbase-channel-plugin: %v", err)
		}
		t.Cleanup(func() {
			if cmd.Process != nil && cmd.ProcessState == nil {
				_ = cmd.Process.Kill()
				_, _ = cmd.Process.Wait()
			}
		})

		// 1. Wait for real binary to register with validated ManifestV2 and mount into Cordis Scope + ext/registry!
		deadline := time.Now().Add(5 * time.Second)
		for mounted.Load() == 0 && time.Now().Before(deadline) {
			time.Sleep(15 * time.Millisecond)
		}
		if mounted.Load() != 1 {
			t.Fatalf("fdbase-channel-plugin failed to register/mount on Cordis Hub over %s; logs=%s", transport, procLogs.String())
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
			t.Fatalf("expected >=1 plugin.health heartbeat from channel plugin binary; logs=%s", procLogs.String())
		}
		if lastH, ok := hub.LastReportedHealth(wantSlug); !ok || !lastH.Healthy {
			t.Fatalf("unexpected LastReportedHealth: (%+v, %v)", lastH, ok)
		}
		allHealth := reg.CheckAllHealth(ctx)
		if !allHealth[wantSlug].Healthy || allHealth[wantSlug].State != "ready" {
			t.Fatalf("unexpected ext/registry health probe: %+v", allHealth[wantSlug])
		}

		// 3. Inbound webhook -> Mode B signed POST -> channel.inbound RPC on live wire.Hub!
		whBody := []byte(`{"type":"event_callback","event_id":"EvCordis1","event":{"type":"message","user":"U99","channel":"C01E2E","text":"hello cordis hub","ts":"1"}}`)
		tsStr := strconv.FormatInt(time.Now().UTC().Unix(), 10)
		mac := hmac.New(sha256.New, []byte(webhookSecret))
		mac.Write([]byte(tsStr + "."))
		mac.Write(whBody)
		sig := "sha256=" + hex.EncodeToString(mac.Sum(nil))

		whReq, _ := http.NewRequestWithContext(ctx, http.MethodPost, "http://"+whAddr+"/webhook/slack", bytes.NewReader(whBody))
		whReq.Header.Set("Content-Type", "application/json")
		whReq.Header.Set("X-FDBase-Timestamp", tsStr)
		whReq.Header.Set("X-FDBase-Signature", sig)
		whReq.Header.Set("X-FDBase-Delivery-Id", "dlv-cordis-e2e-1")
		whResp, err := http.DefaultClient.Do(whReq)
		if err != nil {
			t.Fatalf("POST webhook: %v", err)
		}
		whResp.Body.Close()
		if whResp.StatusCode != http.StatusOK {
			t.Fatalf("POST webhook status = %d, want 200", whResp.StatusCode)
		}
		select {
		case rawIn := <-inboundCh:
			if !strings.Contains(string(rawIn), "hello cordis hub") {
				t.Fatalf("unexpected channel.inbound payload: %s", string(rawIn))
			}
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for channel.inbound on wire.Hub")
		}

		// 4. Outbound send -> Hub.Call(channel.outbound) -> upstream Slack API!
		outRaw, _, err := hub.Call(ctx, wantSlug, wire.MethodChannelOutbound, json.RawMessage(`{"delivery_id":"dlv-out-1","channel_id":"slack","target":"C01E2E","text":"outbound from cordis hub"}`))
		if err != nil {
			t.Fatalf("hub.Call(channel.outbound) failed: %v", err)
		}
		if !strings.Contains(string(outRaw), `"ok":true`) || upstreamHits.Load() < 1 {
			t.Fatalf("unexpected outbound result=%s upstreamHits=%d", string(outRaw), upstreamHits.Load())
		}

		// 5. Graceful SIGTERM -> clean LIFO Cordis Scope unmount (third -> second -> first) & ext/registry cleanup!
		if err := cmd.Process.Signal(syscall.SIGTERM); err != nil {
			t.Fatalf("SIGTERM channel plugin: %v", err)
		}
		if err := cmd.Wait(); err != nil {
			t.Fatalf("channel plugin returned error on SIGTERM: %v; logs=%s", err, procLogs.String())
		}

		unmountDeadline := time.Now().Add(3 * time.Second)
		for unmounted.Load() == 0 && time.Now().Before(unmountDeadline) {
			time.Sleep(15 * time.Millisecond)
		}
		if unmounted.Load() != 1 {
			t.Fatalf("expected clean unmount after channel plugin exit, got %d", unmounted.Load())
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

	t.Run("unix_socket", func(t *testing.T) { runChannelE2E(t, "unix_socket") })
	t.Run("reverse_ws", func(t *testing.T) { runChannelE2E(t, "reverse_ws") })
}
