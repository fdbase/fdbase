package registry_test

import (
	"context"
	"encoding/json"
	"errors"
	"sync/atomic"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	"github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type bridgedExt struct {
	*stubExt
	eventHits atomic.Int32
}

func (b *bridgedExt) OnEvent(_ context.Context, _ *extsdk.DomainEvent) error {
	b.eventHits.Add(1)
	return nil
}

func (b *bridgedExt) Tools() []extsdk.ToolDefinition {
	return []extsdk.ToolDefinition{
		{Name: "git_status_v1", Description: "Legacy v1 tool", RiskLevel: extsdk.RiskL0},
	}
}

func (b *bridgedExt) Invoke(_ context.Context, req extsdk.ToolCallRequest) (*extsdk.ToolCallResult, error) {
	return &extsdk.ToolCallResult{
		Content: "bridged:" + req.ToolName,
		Data:    map[string]any{"actor": req.ActorID},
	}, nil
}

func TestRegistryStoragesOperatorsHarnesses(t *testing.T) {
	reg := registry.New()
	if err := reg.RegisterManifest(makeContainerSuiteManifest(), nil); err != nil {
		t.Fatalf("RegisterManifest omni-suite: %v", err)
	}

	storages := reg.Storages()
	if len(storages) != 1 || storages[0].Contribution.Provider != "ext:omni-drive" {
		t.Fatalf("unexpected Storages(): %+v", storages)
	}
	if st, ok := reg.StorageByProvider("ext:omni-drive"); !ok || st.Slug != "omni-suite" {
		t.Fatalf("StorageByProvider failed: ok=%v st=%+v", ok, st)
	}

	operators := reg.Operators()
	if len(operators) != 1 || operators[0].Contribution.ID != "pdf-ocr" {
		t.Fatalf("unexpected Operators(): %+v", operators)
	}
	if op, ok := reg.OperatorByID("pdf-ocr"); !ok || op.Slug != "omni-suite" {
		t.Fatalf("OperatorByID failed: ok=%v op=%+v", ok, op)
	}

	harnesses := reg.Harnesses()
	if len(harnesses) != 1 || harnesses[0].Contribution.Engine != "acp:codex" {
		t.Fatalf("unexpected Harnesses(): %+v", harnesses)
	}
	if h, ok := reg.HarnessByEngine("ACP:CODEX"); !ok || h.Slug != "omni-suite" {
		t.Fatalf("HarnessByEngine failed: ok=%v h=%+v", ok, h)
	}
}

func TestRegistryRuntimeScopeBridge(t *testing.T) {
	ctx := context.Background()
	reg := registry.New()
	container := runtime.NewContainer()
	defer func() { _ = container.Shutdown(ctx) }()

	ext := &bridgedExt{stubExt: makeGitKBExt()}
	scope := container.RootScope().Fork("plugin:git-kb", extsdk.ScopeLevelHost)

	if err := reg.RegisterInScope(scope, ext); err != nil {
		t.Fatalf("RegisterInScope: %v", err)
	}
	if _, _, ok := reg.Get("git-kb"); !ok {
		t.Fatal("expected git-kb registered in registry")
	}

	// Verify v1 ToolExtension bridged into Cordis O(1) ToolRegistry.
	res, err := container.Tools().Execute(ctx, extsdk.ToolInvocation{
		ToolName:  "git_status_v1",
		Arguments: json.RawMessage(`{"repo":"demo"}`),
		Principal: extsdk.Principal{UserID: "u1"},
	})
	if err != nil || res.Content != "bridged:git_status_v1" {
		t.Fatalf("bridged tool call failed: res=%+v err=%v", res, err)
	}

	// Verify v1 EventHandler bridged into Cordis EventBus.
	evt, err := extsdk.NewDomainEvent("e1", extsdk.EventVFSFileUpserted, "test", "org1", "sp1", "fdb://sp1/vfs/file/1", nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := container.Events().Publish(ctx, evt); err != nil {
		t.Fatal(err)
	}
	if ext.eventHits.Load() != 1 {
		t.Fatalf("expected 1 bridged event hit, got %d", ext.eventHits.Load())
	}

	// Also test UpsertManifestInScope on a separate child scope.
	tgScope := container.RootScope().Fork("session:telegram", extsdk.ScopeLevelSession)
	if err := reg.UpsertManifestInScope(tgScope, makeTelegramSidecarManifest("2.0.0"), nil); err != nil {
		t.Fatalf("UpsertManifestInScope: %v", err)
	}
	if _, _, ok := reg.Get("channel-telegram"); !ok {
		t.Fatal("expected channel-telegram registered")
	}

	// Disposing scopes must clean up Registry, Tools, and Events with zero zombies.
	if err := scope.Dispose(ctx); err != nil {
		t.Fatalf("scope.Dispose: %v", err)
	}
	if _, _, ok := reg.Get("git-kb"); ok {
		t.Fatal("expected git-kb unregistered after scope.Dispose")
	}
	if _, err := container.Tools().Execute(ctx, extsdk.ToolInvocation{ToolName: "git_status_v1"}); !errors.Is(err, runtime.ErrToolNotFound) {
		t.Fatalf("expected ErrToolNotFound after scope.Dispose, got %v", err)
	}
	_ = container.Events().Publish(ctx, evt)
	if ext.eventHits.Load() != 1 {
		t.Fatalf("expected no new event hits after scope.Dispose, got %d", ext.eventHits.Load())
	}

	if err := tgScope.Dispose(ctx); err != nil {
		t.Fatalf("tgScope.Dispose: %v", err)
	}
	if _, _, ok := reg.Get("channel-telegram"); ok {
		t.Fatal("expected channel-telegram unregistered after tgScope.Dispose")
	}
}
