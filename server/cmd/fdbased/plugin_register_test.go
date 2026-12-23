package main

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/modules/agentrooms"
	"github.com/realchendahuang/fdbase/server/internal/modules/cloudassets"
	"github.com/realchendahuang/fdbase/server/internal/modules/collab"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/modules/gitkb"
	"github.com/realchendahuang/fdbase/server/internal/modules/meetings"
	"github.com/realchendahuang/fdbase/server/internal/modules/projects"
	"github.com/realchendahuang/fdbase/server/internal/modules/workflows"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestBuildReverseWSEndpointURL_ManifestValid(t *testing.T) {
	cases := []struct {
		name      string
		publicURL string
		port      string
		slug      string
		want      string
	}{
		{
			name:      "http public url converts to ws",
			publicURL: "http://127.0.0.1:18102",
			port:      "18102",
			slug:      "channel-all",
			want:      "ws://127.0.0.1:18102/api/v1/ext/channels/channel-all/ws",
		},
		{
			name:      "https public url with trailing slash converts to wss",
			publicURL: "https://box.fdbase.com/",
			port:      "8080",
			slug:      "channel-slack",
			want:      "wss://box.fdbase.com/api/v1/ext/channels/channel-slack/ws",
		},
		{
			name:      "empty public url falls back to loopback port",
			publicURL: "",
			port:      "18101",
			slug:      "channel-telegram",
			want:      "ws://127.0.0.1:18101/api/v1/ext/channels/channel-telegram/ws",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := buildReverseWSEndpointURL(config.Config{
				PublicURL: tc.publicURL,
				Port:      tc.port,
			}, tc.slug)
			if got != tc.want {
				t.Fatalf("buildReverseWSEndpointURL() = %q, want %q", got, tc.want)
			}
			m := &extsdk.Manifest{
				SchemaVersion: extsdk.SchemaVersionV1,
				ID:            "ext.channel." + tc.slug,
				Slug:          tc.slug,
				Version:       "0.3.0",
				Name:          map[string]string{"en": tc.slug},
				Description:   map[string]string{"en": "test"},
				License:       "Apache-2.0",
				Runtime: extsdk.RuntimeSpec{
					Tier:      extsdk.TierSidecar,
					Transport: extsdk.TransportReverseWS,
					Endpoint:  got,
				},
				Contributes: extsdk.Contributes{
					Channels: []extsdk.ChannelContribution{{Driver: "slack", SupportsCards: true, SupportsButtons: true}},
				},
			}
			if err := m.Validate(); err != nil {
				t.Fatalf("Manifest.Validate() rejected built endpoint %q: %v", got, err)
			}
		})
	}
}

func TestResolveEnabledBuiltinModules_ProfilesAndPatch(t *testing.T) {
	// minimal -> 0 business modules
	minMods, err := resolveEnabledBuiltinModules(config.Config{Profile: config.ProfileMinimal})
	if err != nil {
		t.Fatalf("minimal profile: %v", err)
	}
	if len(minMods) != 0 {
		t.Fatalf("minimal profile expected 0 modules, got %+v", minMods)
	}

	// workspace -> projects + collab
	wsMods, err := resolveEnabledBuiltinModules(config.Config{Profile: config.ProfileWorkspace})
	if err != nil {
		t.Fatalf("workspace profile: %v", err)
	}
	if !wsMods[projects.ModuleSlug] || !wsMods[collab.ModuleSlug] || wsMods[devstudio.ModuleSlug] {
		t.Fatalf("unexpected workspace modules: %+v", wsMods)
	}

	// enterprise -> all 8 builtin modules
	entMods, err := resolveEnabledBuiltinModules(config.Config{Profile: config.ProfileEnterprise})
	if err != nil {
		t.Fatalf("enterprise profile: %v", err)
	}
	if len(entMods) != 8 {
		t.Fatalf("enterprise profile expected 8 modules, got %d (%+v)", len(entMods), entMods)
	}

	// patch file overlay: minimal + enable ext-git
	patchPath := filepath.Join(t.TempDir(), "fdbase.patch.yaml")
	if err := os.WriteFile(patchPath, []byte("profile: minimal\nenable:\n  - ext-git\n"), 0o600); err != nil {
		t.Fatalf("write patch yaml: %v", err)
	}
	patched, err := resolveEnabledBuiltinModules(config.Config{Profile: config.ProfileEnterprise, PatchFile: patchPath})
	if err != nil {
		t.Fatalf("patch overlay: %v", err)
	}
	if len(patched) != 1 || !patched[gitkb.ModuleSlug] {
		t.Fatalf("expected only git-kb enabled by patch, got %+v", patched)
	}
}

func TestCordisContainer_RegistersAndDisposesAll8Modules(t *testing.T) {
	c := extruntime.NewContainer()
	reg := registry.New()

	mods := []extsdk.Extension{
		agentrooms.NewModule(nil),
		workflows.NewModule(nil, nil, nil),
		projects.NewModule(nil, nil),
		collab.NewModule(nil, nil),
		meetings.NewModule(nil, nil),
		cloudassets.NewModule(cloudassets.ServiceConfig{}),
	}
	if g, err := gitkb.NewModule(gitkb.ServiceConfig{DataDir: t.TempDir()}); err == nil {
		mods = append(mods, g)
	} else {
		t.Fatalf("gitkb.NewModule: %v", err)
	}
	if d, err := devstudio.NewModule(devstudio.ServiceConfig{ArtifactsDir: t.TempDir()}); err == nil {
		mods = append(mods, d)
	} else {
		t.Fatalf("devstudio.NewModule: %v", err)
	}

	for _, mod := range mods {
		if err := mod.Init(context.Background(), map[string]any{"skip_migrate": true}); err != nil {
			t.Fatalf("module %s Init(skip_migrate=true) failed: %v", mod.Manifest().Slug, err)
		}
		sc := c.RootScope().Fork("module:"+mod.Manifest().Slug, extsdk.ScopeLevelHost)
		if err := reg.RegisterInScope(sc, mod); err != nil {
			t.Fatalf("RegisterInScope %s failed: %v", mod.Manifest().Slug, err)
		}
	}
	if got := len(reg.List()); got != 8 {
		t.Fatalf("expected 8 registered modules in extRegistry, got %d", got)
	}
	if err := c.Shutdown(context.Background()); err != nil {
		t.Fatalf("Container.Shutdown failed: %v", err)
	}
	if got := len(reg.List()); got != 0 {
		t.Fatalf("expected 0 modules in extRegistry after Cordis Shutdown LIFO dispose, got %d", got)
	}
}
