package bootstrap

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/core/brand"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
)

func TestBuildControlPlaneRouter_PluginRestoreIsNonBlockingOnCorruptPlugin(t *testing.T) {
	dataDir := t.TempDir()
	corruptDir := filepath.Join(dataDir, "runtime", "plugins", "ext-corrupt")
	if err := os.MkdirAll(corruptDir, 0o750); err != nil {
		t.Fatalf("mkdir corrupt plugin dir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(corruptDir, "installed.json"), []byte("{corrupt"), 0o640); err != nil {
		t.Fatalf("write corrupt installed.json: %v", err)
	}

	container := extruntime.NewContainer()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		_ = container.Shutdown(ctx)
	})

	start := time.Now()
	router, api := BuildControlPlaneRouter(ControlPlaneRuntime{
		Cfg: config.Config{
			DataDir:    dataDir,
			Port:       "8080",
			GatewayURL: "http://fdbase:8080",
			DeployMode: config.DeployModeBinary,
		},
		BrandMgr:        brand.NewManager(""),
		CordisContainer: container,
	})
	elapsed := time.Since(start)
	if router == nil || api == nil {
		t.Fatal("expected BuildControlPlaneRouter to succeed even when a persisted plugin is corrupt")
	}
	if elapsed > 2*time.Second {
		t.Fatalf("BuildControlPlaneRouter blocked for %v; startup recovery must be non-blocking", elapsed)
	}

	// Ensure OpenAPI dump mode also succeeds without touching runtime plugins.
	routerDump, apiDump := BuildControlPlaneRouter(ControlPlaneRuntime{
		Cfg: config.Config{
			DataDir:    dataDir,
			DeployMode: config.DeployModeBinary,
		},
		BrandMgr:             brand.NewManager(""),
		IncludeAllForOpenAPI: true,
	})
	if routerDump == nil || apiDump == nil {
		t.Fatal("expected BuildControlPlaneRouter(IncludeAllForOpenAPI) to succeed")
	}
}
