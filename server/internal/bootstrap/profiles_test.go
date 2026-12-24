package bootstrap

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/modules/channels"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/meetings"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
	"github.com/realchendahuang/fdbase/server/internal/modules/workflows"
)

func TestKnownBuiltinModuleMigrations(t *testing.T) {
	migs := KnownBuiltinModuleMigrations()
	if len(migs) < 12 {
		t.Fatalf("expected at least 12 built-in module migration sets, got %d", len(migs))
	}
	for slug, sqls := range migs {
		if len(sqls) == 0 {
			t.Errorf("module %q has zero embedded migrations", slug)
		}
	}
}

func TestResolveEnabledBuiltinModules_MatrixAndPatchOverrides(t *testing.T) {
	gotMin, err := ResolveEnabledBuiltinModules(config.Config{Profile: "minimal"})
	if err != nil {
		t.Fatalf("profile minimal: %v", err)
	}
	if len(gotMin) != 0 {
		t.Fatalf("profile minimal: want 0 enabled modules, got %v", gotMin)
	}

	std, err := ResolveEnabledBuiltinModules(config.Config{Profile: "workspace"})
	if err != nil {
		t.Fatalf("profile workspace: %v", err)
	}
	for _, want := range []string{kb.ModuleSlug, tables.ModuleSlug, channels.ModuleSlug, "samples"} {
		if !std[want] {
			t.Errorf("standard profile missing expected module %q (got %v)", want, std)
		}
	}

	ent, err := ResolveEnabledBuiltinModules(config.Config{Profile: "enterprise"})
	if err != nil {
		t.Fatalf("profile enterprise: %v", err)
	}
	for _, want := range []string{kb.ModuleSlug, tables.ModuleSlug, meetings.ModuleSlug, workflows.ModuleSlug, devstudio.ModuleSlug} {
		if !ent[want] {
			t.Errorf("enterprise profile missing expected module %q", want)
		}
	}

	tmpDir := t.TempDir()
	enablePatch := filepath.Join(tmpDir, "enable.yaml")
	if err := os.WriteFile(enablePatch, []byte("profile: minimal\nenable:\n  - ext-vfs\n  - ext-tables\n"), 0o600); err != nil {
		t.Fatalf("write enablePatch: %v", err)
	}
	patchedMin, err := ResolveEnabledBuiltinModules(config.Config{Profile: "enterprise", PatchFile: enablePatch})
	if err != nil {
		t.Fatalf("enablePatch: %v", err)
	}
	if !patchedMin[kb.ModuleSlug] || !patchedMin[tables.ModuleSlug] || patchedMin[meetings.ModuleSlug] {
		t.Fatalf("unexpected patched minimal modules: %v", patchedMin)
	}

	disablePatch := filepath.Join(tmpDir, "disable.yaml")
	if err := os.WriteFile(disablePatch, []byte("disable:\n  - ext-meetings\n  - ext-channels\n"), 0o600); err != nil {
		t.Fatalf("write disablePatch: %v", err)
	}
	patchedEnt, err := ResolveEnabledBuiltinModules(config.Config{Profile: "enterprise", PatchFile: disablePatch})
	if err != nil {
		t.Fatalf("disablePatch: %v", err)
	}
	if patchedEnt[meetings.ModuleSlug] || patchedEnt[channels.ModuleSlug] {
		t.Fatalf("expected meetings and channels disabled by patch, got %v", patchedEnt)
	}

	if _, err := ResolveEnabledBuiltinModules(config.Config{Profile: "standard", PatchFile: filepath.Join(tmpDir, "missing.yaml")}); err == nil {
		t.Fatalf("expected error on missing patch file")
	}
}

func TestResolveRAGAndRefineryPluginEnabled(t *testing.T) {
	tmpDir := t.TempDir()
	enableBoth := filepath.Join(tmpDir, "enable_both.yaml")
	_ = os.WriteFile(enableBoth, []byte("enable:\n  - ext-rag-pgvector\n  - ext-refinery\n"), 0o600)
	disableBoth := filepath.Join(tmpDir, "disable_both.yaml")
	_ = os.WriteFile(disableBoth, []byte("disable:\n  - ext-rag-pgvector\n  - ext-refinery\n"), 0o600)

	if on, err := ResolveRAGPluginEnabled(config.Config{Profile: "minimal"}, true); err != nil || on {
		t.Fatalf("minimal RAG: want false, got %v err=%v", on, err)
	}
	if on, err := ResolveRAGPluginEnabled(config.Config{Profile: "enterprise"}, true); err != nil || !on {
		t.Fatalf("enterprise+pgvector RAG: want true, got %v err=%v", on, err)
	}
	if on, err := ResolveRAGPluginEnabled(config.Config{Profile: "enterprise"}, false); err != nil || on {
		t.Fatalf("enterprise-no-pgvector RAG: want false, got %v err=%v", on, err)
	}
	if on, err := ResolveRAGPluginEnabled(config.Config{Profile: "minimal", PatchFile: enableBoth}, false); err != nil || !on {
		t.Fatalf("patch enable RAG: want true, got %v err=%v", on, err)
	}
	if on, err := ResolveRAGPluginEnabled(config.Config{Profile: "enterprise", PatchFile: disableBoth}, true); err != nil || on {
		t.Fatalf("patch disable RAG: want false, got %v err=%v", on, err)
	}

	if on, err := ResolveRefineryPluginEnabled(config.Config{Profile: "minimal"}, map[string]bool{kb.ModuleSlug: true}); err != nil || on {
		t.Fatalf("minimal refinery: want false, got %v err=%v", on, err)
	}
	if on, err := ResolveRefineryPluginEnabled(config.Config{Profile: "enterprise"}, map[string]bool{kb.ModuleSlug: true}); err != nil || !on {
		t.Fatalf("enterprise+kb refinery: want true, got %v err=%v", on, err)
	}
	if on, err := ResolveRefineryPluginEnabled(config.Config{Profile: "enterprise"}, map[string]bool{}); err != nil || on {
		t.Fatalf("enterprise-no-kb refinery: want false, got %v err=%v", on, err)
	}
	if on, err := ResolveRefineryPluginEnabled(config.Config{Profile: "minimal", PatchFile: enableBoth}, map[string]bool{}); err != nil || !on {
		t.Fatalf("patch enable refinery: want true, got %v err=%v", on, err)
	}
	if on, err := ResolveRefineryPluginEnabled(config.Config{Profile: "enterprise", PatchFile: disableBoth}, map[string]bool{kb.ModuleSlug: true}); err != nil || on {
		t.Fatalf("patch disable refinery: want false, got %v err=%v", on, err)
	}
}

func TestBuildReverseWSEndpointURLAndParseEnvBool(t *testing.T) {
	cases := []struct {
		cfg  config.Config
		slug string
		want string
	}{
		{
			cfg:  config.Config{PublicURL: "https://app.example.invalid/fdb/"},
			slug: "channel-slack",
			want: "wss://app.example.invalid/fdb/api/v1/ext/channels/channel-slack/ws",
		},
		{
			cfg:  config.Config{PublicURL: "http://internal.local:9090?x=1#frag"},
			slug: "channel-dingtalk",
			want: "ws://internal.local:9090/api/v1/ext/channels/channel-dingtalk/ws",
		},
		{
			cfg:  config.Config{Port: "9000"},
			slug: "channel-discord",
			want: "ws://127.0.0.1:9000/api/v1/ext/channels/channel-discord/ws",
		},
		{
			cfg:  config.Config{},
			slug: "channel-telegram",
			want: "ws://127.0.0.1:8080/api/v1/ext/channels/channel-telegram/ws",
		},
	}
	for _, tc := range cases {
		if got := BuildReverseWSEndpointURL(tc.cfg, tc.slug); got != tc.want {
			t.Errorf("BuildReverseWSEndpointURL(%+v, %q) = %q, want %q", tc.cfg, tc.slug, got, tc.want)
		}
	}

	t.Setenv("FDBASE_TEST_BOOL", "true")
	if !ParseEnvBool("FDBASE_TEST_BOOL") {
		t.Errorf("expected true")
	}
	t.Setenv("FDBASE_TEST_BOOL", "YES")
	if !ParseEnvBool("FDBASE_TEST_BOOL") {
		t.Errorf("expected YES -> true")
	}
	t.Setenv("FDBASE_TEST_BOOL", "0")
	if ParseEnvBool("FDBASE_TEST_BOOL") {
		t.Errorf("expected 0 -> false")
	}
}
