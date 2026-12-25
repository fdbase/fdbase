package bootstrap

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/compose/providers"
	"github.com/fdbase/fdbase/server/internal/core/gateway"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/internal/modules/workflows"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestAttachWireHostRPC_EndToEndBootstrapWiringPG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	space := tk.CreateSpace(t, "wire-hrpc-sp", "Wire HostRPC Space")

	gwClient := gateway.NewClient(tk.GatewayStore)
	wireHub := NewCordisWireHub(tk.Container, tk.ExtRegistry)
	t.Cleanup(func() { _ = wireHub.Close() })

	hostRPC := providers.AttachWireHostRPC(wireHub, providers.WireHostRPCDeps{
		DataDir:   tk.DataDir,
		EventBus:  tk.EventBus,
		BlobStore: tk.BlobStore,
		RunTokens: tk.RunTokens,
		GWClient:  gwClient,
		Workflows: func() *workflows.Service { wf, _ := extruntime.LookupOne(tk.Container, CapWorkflowsService); return wf },
	})
	if hostRPC == nil {
		t.Fatal("AttachWireHostRPC returned nil")
	}
	t.Cleanup(func() { _ = hostRPC.Close() })

	// Short /tmp UDS path to stay safely under macOS 104-byte sun_path limit.
	sockDir, err := os.MkdirTemp("/tmp", "fdb-hrpc-")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	sockPath := filepath.Join(sockDir, "w.sock")

	udsSrv, err := extwire.ListenUDS(sockPath, wireHub, extwire.PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	t.Cleanup(func() { _ = udsSrv.Close() })

	clientPeer, err := extwire.DialUDS(ctx, sockPath, extwire.PeerOptions{})
	if err != nil {
		t.Fatalf("DialUDS: %v", err)
	}
	t.Cleanup(func() { _ = clientPeer.Close() })

	// Register plugin with valid ManifestV2.
	regPayload, _ := json.Marshal(extwire.RegisterParams{
		PluginSlug: "ext-dify-test",
		Version:    "1.0.0",
		Manifest: &extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "org.fdbase.ext-dify-test",
			Slug:          "ext-dify-test",
			Version:       "1.0.0",
			Name:          map[string]string{"en": "Dify Test"},
			License:       "Apache-2.0",
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportUnixSocket},
			Events:        &extsdk.EventHooks{Emits: []string{"ext.ext-dify-test.trigger_fired"}},
			Permissions:   extsdk.Permissions{Scopes: []string{"model:llm"}},
		},
	})
	if _, _, err := clientPeer.Call(ctx, extwire.MethodPluginRegister, regPayload); err != nil {
		t.Fatalf("plugin.register failed: %v", err)
	}

	// Issue real signed RunTokens via gateway.RunTokenManager (valid vs empty-scope fail-closed).
	tok, err := tk.RunTokens.Issue(gateway.RunTokenClaims{
		RunID:   "run-wire-e2e",
		OrgID:   tk.Org.ID,
		SpaceID: space.ID,
		UserID:  tk.Owner.User.ID,
		Scopes:  []string{"host:*", "event:emit"},
	}, 5*time.Minute)
	if err != nil {
		t.Fatalf("issue run token: %v", err)
	}
	emptyScopeTok, err := tk.RunTokens.Issue(gateway.RunTokenClaims{
		RunID:   "run-wire-empty-scope",
		OrgID:   tk.Org.ID,
		SpaceID: space.ID,
		UserID:  tk.Owner.User.ID,
		Scopes:  nil,
	}, 5*time.Minute)
	if err != nil {
		t.Fatalf("issue empty-scope run token: %v", err)
	}

	// 0. Empty-scope RunToken MUST fail-closed across Host-RPC & event.emit.
	emptyEmit, _ := json.Marshal(extsdk.WireEventEmitParams{
		EventType: "ext.ext-dify-test.trigger_fired",
		RunToken:  emptyScopeTok,
	})
	if _, _, err := clientPeer.Call(ctx, extwire.MethodEventEmit, emptyEmit); err == nil {
		t.Fatal("expected empty-scope RunToken event.emit to fail-closed")
	}

	// 1. event.emit publishes through EventBus with verified OrgID/SpaceID.
	gotEvent := make(chan drivers.Event, 1)
	sub, err := tk.EventBus.Subscribe("ext.ext-dify-test.*", func(_ context.Context, evt drivers.Event) {
		gotEvent <- evt
	})
	if err != nil {
		t.Fatalf("EventBus.Subscribe: %v", err)
	}
	defer sub.Unsubscribe()

	emitRaw, _ := json.Marshal(extsdk.WireEventEmitParams{
		EventType: "ext.ext-dify-test.trigger_fired",
		RunToken:  tok,
		Payload:   json.RawMessage(`{"ok":true}`),
	})
	if _, _, err := clientPeer.Call(ctx, extwire.MethodEventEmit, emitRaw); err != nil {
		t.Fatalf("event.emit failed: %v", err)
	}
	select {
	case ev := <-gotEvent:
		if ev.Source != "ext:ext-dify-test" || ev.OrgID != tk.Org.ID || ev.SpaceID != space.ID {
			t.Fatalf("unexpected emitted event: %+v", ev)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for event.emit delivery on EventBus")
	}

	// 2. host.file.upload_inline stores blob into LocalCAS / BlobStore.
	upRaw, _ := json.Marshal(extsdk.WireHostFileUploadInlineParams{
		RunToken:   tok,
		Filename:   "hello.txt",
		MimeType:   "text/plain",
		ContentB64: base64.StdEncoding.EncodeToString([]byte("wire-bootstrap-blob")),
	})
	upResRaw, _, err := clientPeer.Call(ctx, extwire.MethodHostFileUploadInline, upRaw)
	if err != nil {
		t.Fatalf("host.file.upload_inline failed: %v", err)
	}
	var upRes extsdk.WireHostFileUploadResult
	if err := json.Unmarshal(upResRaw, &upRes); err != nil || upRes.SizeBytes != int64(len("wire-bootstrap-blob")) {
		t.Fatalf("unexpected inline upload result: %s (%v)", upResRaw, err)
	}

	// 3. host.kv.{set,get,delete} works end-to-end against PG17 once workflows.Service is registered.
	if err := RunAllMigrationsLocked(ctx, tk.Pool, map[string]bool{workflows.ModuleSlug: true}); err != nil {
		t.Fatalf("RunAllMigrationsLocked workflows: %v", err)
	}
	wfSvc := workflows.NewService(tk.Pool, nil, tk.EventBus)
	wfSvc.SetVault(tk.Vault)
	extruntime.Provide(tk.Container.RootScope(), CapWorkflowsService, wfSvc)

	setRaw, _ := json.Marshal(extsdk.WireHostKVParams{
		RunToken: tok,
		Key:      "cursor",
		ValueB64: base64.StdEncoding.EncodeToString([]byte("pg17-val")),
		TTLSec:   120,
	})
	if _, _, err := clientPeer.Call(ctx, extwire.MethodHostKVSet, setRaw); err != nil {
		t.Fatalf("host.kv.set failed: %v", err)
	}
	getRaw, _ := json.Marshal(extsdk.WireHostKVParams{RunToken: tok, Key: "cursor"})
	kvResRaw, _, err := clientPeer.Call(ctx, extwire.MethodHostKVGet, getRaw)
	if err != nil {
		t.Fatalf("host.kv.get failed: %v", err)
	}
	var kvRes extsdk.WireHostKVResult
	_ = json.Unmarshal(kvResRaw, &kvRes)
	decoded, _ := base64.StdEncoding.DecodeString(kvRes.ValueB64)
	if !kvRes.Found || string(decoded) != "pg17-val" {
		t.Fatalf("host.kv.get mismatch: %+v", kvRes)
	}
	delRaw, _ := json.Marshal(extsdk.WireHostKVParams{RunToken: tok, Key: "cursor"})
	if _, _, err := clientPeer.Call(ctx, extwire.MethodHostKVDelete, delRaw); err != nil {
		t.Fatalf("host.kv.delete failed: %v", err)
	}
}
