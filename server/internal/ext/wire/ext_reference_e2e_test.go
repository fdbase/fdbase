package wire_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync/atomic"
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

func TestWireV2_CrossProcess_ExtReferencePlugin_UDS_And_ReverseWS(t *testing.T) {
	binPath := buildExtReferenceBinary(t)

	runCrossProcess := func(t *testing.T, transport string) {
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
			OnMount: func(slug string, _ *extruntime.Scope, _ *wire.RegisterParams) {
				if slug == "ext-reference" {
					mounted.Add(1)
				}
			},
			OnUnmount: func(slug string) {
				if slug == "ext-reference" {
					unmounted.Add(1)
				}
			},
		})
		defer func() { _ = hub.Close() }()

		var procArgs []string
		if transport == "unix_socket" {
			sock := shortUDSSocketPath(t)
			srv, err := wire.ListenUDS(sock, hub, wire.PeerOptions{})
			if err != nil {
				t.Fatalf("ListenUDS: %v", err)
			}
			defer func() { _ = srv.Close() }()
			procArgs = []string{"--transport", "unix_socket", "--socket", sock, "--heartbeat", "100ms"}
		} else {
			auth := func(r *http.Request) (string, error) {
				if wire.ExtractPluginToken(r) != "cross-proc-secret" {
					return "", errors.New("unauthorized")
				}
				return "", nil
			}
			ts := httptest.NewServer(wire.WSHandler(hub, auth, wire.PeerOptions{}))
			defer ts.Close()
			wsURL := "ws" + strings.TrimPrefix(ts.URL, "http")
			procArgs = []string{"--transport", "reverse_ws", "--endpoint", wsURL, "--token", "cross-proc-secret", "--heartbeat", "100ms"}
		}

		procCtx, procCancel := context.WithCancel(ctx)
		cmd := exec.CommandContext(procCtx, binPath, procArgs...)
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
			t.Fatalf("external ext-reference process failed to register over %s", transport)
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
		searchResp, err := container.Search().Search(ctx, extsdk.Principal{UserID: "u1"}, extsdk.SearchQuery{Query: "Wire v2"})
		if err != nil {
			t.Fatalf("SearchRegistry.Search failed: %v", err)
		}
		if len(searchResp.Hits) != 1 || searchResp.Hits[0].URI != "fdb://engineering/ext-reference/doc/arch-overview" {
			t.Fatalf("unexpected search hits from external process: %+v", searchResp.Hits)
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

		// 4. Verify live health probe via ext/registry.
		health := reg.CheckAllHealth(ctx)
		if !health["ext-reference"].Healthy || health["ext-reference"].State != "ready" {
			t.Fatalf("unexpected external plugin health: %+v", health["ext-reference"])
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
		if _, _, ok := reg.Get("ext-reference"); ok {
			t.Fatalf("ext-reference still present in ext/registry after disconnect")
		}
	}

	t.Run("unix_socket", func(t *testing.T) { runCrossProcess(t, "unix_socket") })
	t.Run("reverse_ws", func(t *testing.T) { runCrossProcess(t, "reverse_ws") })
}
