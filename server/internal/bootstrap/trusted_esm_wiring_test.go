package bootstrap

import (
	"path/filepath"
	"testing"

	"github.com/fdbase/fdbase/server/internal/config"
)

func TestBuildExtensionsHandlerWiresTrustedESMDirWithoutEnv(t *testing.T) {
	t.Setenv("FDBASE_DATA_DIR", "")

	customDir := t.TempDir()
	hCustom := buildExtensionsHandler(ControlPlaneRuntime{
		Cfg:                  config.Config{DataDir: customDir},
		IncludeAllForOpenAPI: true,
	}, nil, nil)
	wantCustom := filepath.Join(customDir, "trusted-esm")
	if hCustom.TrustedESMDir != wantCustom {
		t.Fatalf("expected TrustedESMDir=%q with explicit DataDir, got %q", wantCustom, hCustom.TrustedESMDir)
	}

	hDefault := buildExtensionsHandler(ControlPlaneRuntime{
		Cfg:                  config.Config{DataDir: "./data/fdbase"},
		IncludeAllForOpenAPI: true,
	}, nil, nil)
	wantDefault := filepath.Join("./data/fdbase", "trusted-esm")
	if hDefault.TrustedESMDir != wantDefault {
		t.Fatalf("expected TrustedESMDir=%q with default DataDir, got %q", wantDefault, hDefault.TrustedESMDir)
	}
}
