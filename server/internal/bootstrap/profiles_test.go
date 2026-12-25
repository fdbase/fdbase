package bootstrap

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/modules/agentrooms"
	"github.com/fdbase/fdbase/server/internal/modules/channels"
	"github.com/fdbase/fdbase/server/internal/modules/collab"
	"github.com/fdbase/fdbase/server/internal/modules/conversations"
	"github.com/fdbase/fdbase/server/internal/modules/devstudio"
	"github.com/fdbase/fdbase/server/internal/modules/gitkb"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/modules/kbconnectors"
	"github.com/fdbase/fdbase/server/internal/modules/meetings"
	"github.com/fdbase/fdbase/server/internal/modules/projects"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/modules/workflows"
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

func TestResolveEnabledBuiltinModules_BaseAndFDEProfiles(t *testing.T) {
	baseMods, err := ResolveEnabledBuiltinModules(config.Config{Profile: config.ProfileBase})
	if err != nil {
		t.Fatalf("profile base: %v", err)
	}
	for _, want := range []string{"ontology", "connectors", kb.ModuleSlug, tables.ModuleSlug, collab.ModuleSlug, devstudio.ModuleSlug} {
		if !baseMods[want] {
			t.Errorf("base profile missing expected module %q (got %v)", want, baseMods)
		}
	}
	for _, forbidden := range []string{
		workflows.ModuleSlug,
		gitkb.ModuleSlug,
		kbconnectors.ModuleSlug,
		conversations.ModuleSlug,
		meetings.ModuleSlug,
		projects.ModuleSlug,
		agentrooms.ModuleSlug,
		channels.ModuleSlug,
		"samples",
	} {
		if baseMods[forbidden] {
			t.Errorf("base profile must not enable %q (got %v)", forbidden, baseMods)
		}
	}

	fdeMods, err := ResolveEnabledBuiltinModules(config.Config{Profile: config.ProfileFDE})
	if err != nil {
		t.Fatalf("profile fde: %v", err)
	}
	for _, want := range []string{
		"ontology",
		"connectors",
		kb.ModuleSlug,
		tables.ModuleSlug,
		collab.ModuleSlug,
		devstudio.ModuleSlug,
		workflows.ModuleSlug,
		gitkb.ModuleSlug,
		kbconnectors.ModuleSlug,
	} {
		if !fdeMods[want] {
			t.Errorf("fde profile missing expected module %q (got %v)", want, fdeMods)
		}
	}
	for _, forbidden := range []string{
		conversations.ModuleSlug,
		meetings.ModuleSlug,
		projects.ModuleSlug,
		agentrooms.ModuleSlug,
		channels.ModuleSlug,
		"samples",
	} {
		if fdeMods[forbidden] {
			t.Errorf("fde profile must not enable office suite module %q (got %v)", forbidden, fdeMods)
		}
	}

	// Base profile keeps optional RAG and Refinery off by default; FDE activates them when available.
	if on, err := ResolveRAGPluginEnabled(config.Config{Profile: config.ProfileBase}, true); err != nil || on {
		t.Fatalf("base RAG: want false, got %v err=%v", on, err)
	}
	if on, err := ResolveRAGPluginEnabled(config.Config{Profile: config.ProfileFDE}, true); err != nil || !on {
		t.Fatalf("fde+pgvector RAG: want true, got %v err=%v", on, err)
	}
	if on, err := ResolveRefineryPluginEnabled(config.Config{Profile: config.ProfileBase}, baseMods); err != nil || on {
		t.Fatalf("base refinery: want false, got %v err=%v", on, err)
	}
	if on, err := ResolveRefineryPluginEnabled(config.Config{Profile: config.ProfileFDE}, fdeMods); err != nil || !on {
		t.Fatalf("fde+kb refinery: want true, got %v err=%v", on, err)
	}
}

func TestProfileSSOTParity_AllFiveProfiles(t *testing.T) {
	// Every profile in config / bootstrap must resolve identically to extsdk.DefaultProfile SSOT
	// with zero hidden hardcoded overrides.
	cases := []struct {
		raw       string
		canonical string
		wantCount int
	}{
		{"minimal", config.ProfileMinimal, 0},
		{"  BASE ", config.ProfileBase, 6},
		{"FDE", config.ProfileFDE, 9},
		{"workspace", config.ProfileWorkspace, 8},
		{"enterprise", config.ProfileEnterprise, 17},
		{"unknown-legacy", config.ProfileEnterprise, 17},
	}
	for _, tc := range cases {
		if got := config.NormalizeProfile(tc.raw); got != tc.canonical {
			t.Errorf("config.NormalizeProfile(%q) = %q, want %q", tc.raw, got, tc.canonical)
		}
		mods, err := ResolveEnabledBuiltinModules(config.Config{Profile: tc.raw})
		if err != nil {
			t.Fatalf("ResolveEnabledBuiltinModules(%q): %v", tc.raw, err)
		}
		if len(mods) != tc.wantCount {
			t.Errorf("ResolveEnabledBuiltinModules(%q) len=%d, want %d (got %v)", tc.raw, len(mods), tc.wantCount, mods)
		}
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

func TestResolveAgentGatewayURL(t *testing.T) {
	t.Setenv("FDBASE_GATEWAY_URL", "")
	if got := ResolveAgentGatewayURL(config.Config{}); got != "http://127.0.0.1:8080/gateway/openai/v1" {
		t.Fatalf("default gatewayURL = %q", got)
	}
	if got := ResolveAgentGatewayURL(config.Config{Port: "9090"}); got != "http://127.0.0.1:9090/gateway/openai/v1" {
		t.Fatalf("custom port gatewayURL = %q", got)
	}
	if got := ResolveAgentGatewayURL(config.Config{GatewayURL: "http://fdbase:8080/"}); got != "http://fdbase:8080/gateway/openai/v1" {
		t.Fatalf("cfg base URL = %q", got)
	}
	if got := ResolveAgentGatewayURL(config.Config{GatewayURL: "http://fdbase:8080/gateway/openai/v1/"}); got != "http://fdbase:8080/gateway/openai/v1" {
		t.Fatalf("cfg full URL = %q", got)
	}
	t.Setenv("FDBASE_GATEWAY_URL", "http://fdbase-ctrl:8080")
	if got := ResolveAgentGatewayURL(config.Config{Port: "9090"}); got != "http://fdbase-ctrl:8080/gateway/openai/v1" {
		t.Fatalf("env base URL = %q", got)
	}
	if got := ResolveAgentGatewayURL(config.Config{GatewayURL: "http://explicit:8080"}); got != "http://explicit:8080/gateway/openai/v1" {
		t.Fatalf("cfg must take precedence over env, got %q", got)
	}
	if loaded := config.Load(); loaded.GatewayURL != "http://fdbase-ctrl:8080" {
		t.Fatalf("config.Load().GatewayURL = %q, want http://fdbase-ctrl:8080", loaded.GatewayURL)
	}
}
