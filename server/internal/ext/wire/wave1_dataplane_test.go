package wire

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func mustMarshalRaw(t *testing.T, v any) json.RawMessage {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("json.Marshal: %v", err)
	}
	return b
}

func TestPeer_DualLanePriorityAndTraceparent(t *testing.T) {
	a, b := net.Pipe()
	defer a.Close()
	defer b.Close()

	var receivedTrace atomic.Value
	var streamChunkSeen atomic.Int32
	peerA := NewPeer(newUDSTransport(a, 0, 0), PeerOptions{})
	peerB := NewPeer(newUDSTransport(b, 0, 0), PeerOptions{
		Handler: func(ctx context.Context, method string, params json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
			if method == MethodPluginHealth {
				receivedTrace.Store(TraceparentFromContext(ctx))
				return json.RawMessage(`{"ok":true}`), nil, nil
			}
			if method == MethodHTTPStreamChunk {
				streamChunkSeen.Add(1)
				return nil, nil, nil
			}
			return json.RawMessage(`{"method":"` + method + `"}`), nil, nil
		},
	})
	defer peerA.Close()
	defer peerB.Close()

	// Verify traceparent propagation across Call().
	const tp = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
	ctx := WithTraceparent(context.Background(), tp)
	raw, _, err := peerA.Call(ctx, MethodPluginHealth, mustMarshalRaw(t, map[string]any{"x": 1}))
	if err != nil {
		t.Fatalf("Call ping.fast: %v", err)
	}
	if !strings.Contains(string(raw), `"ok":true`) {
		t.Fatalf("unexpected response: %s", string(raw))
	}
	if got, _ := receivedTrace.Load().(string); got != tp {
		t.Fatalf("expected traceparent %q, got %q", tp, got)
	}

	// Verify large data-lane frame (> ControlLaneMaxBytes) routes through dataSendCh and succeeds,
	// and Prometheus metrics reflect both control & data frames.
	largeChunk := strings.Repeat("A", ControlLaneMaxBytes+1024)
	if err := peerA.Notify(context.Background(), MethodHTTPStreamChunk, mustMarshalRaw(t, HTTPStreamChunkParams{
		StreamID: "s1",
		Seq:      1,
		ChunkB64: base64.StdEncoding.EncodeToString([]byte(largeChunk)),
		EOF:      true,
	})); err != nil {
		t.Fatalf("Notify http.stream_chunk: %v", err)
	}

	deadline := time.Now().Add(2 * time.Second)
	for streamChunkSeen.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if streamChunkSeen.Load() != 1 {
		t.Fatalf("expected http.stream_chunk notification to be received")
	}

	prom := DefaultMetrics.FormatPrometheus()
	if !strings.Contains(prom, "fdbase_wire_frames_sent_total") || !strings.Contains(prom, `fdbase_wire_lane_frames_total{lane="data"}`) {
		t.Fatalf("unexpected prometheus metrics output:\n%s", prom)
	}
}

func TestUDS_SCMRightsReadOnlyFD(t *testing.T) {
	dir := t.TempDir()
	casPath := filepath.Join(dir, "immutable.bin")
	want := []byte("zero-copy-immutable-cas-payload-wave1")
	if err := os.WriteFile(casPath, want, 0o444); err != nil {
		t.Fatalf("write cas file: %v", err)
	}

	sockPath := filepath.Join(dir, "scm.sock")
	ln, err := net.ListenUnix("unix", &net.UnixAddr{Name: sockPath, Net: "unix"})
	if err != nil {
		t.Fatalf("ListenUnix: %v", err)
	}
	defer ln.Close()

	errCh := make(chan error, 1)
	go func() {
		srvConn, aErr := ln.AcceptUnix()
		if aErr != nil {
			errCh <- aErr
			return
		}
		defer srvConn.Close()
		f, fi, oErr := OpenReadOnlyCASFile(casPath)
		if oErr != nil {
			errCh <- oErr
			return
		}
		defer f.Close()
		if fi.Size() != int64(len(want)) {
			errCh <- io.ErrShortBuffer
			return
		}
		errCh <- SendReadOnlyFD(srvConn, f, []byte("sha256:test"))
	}()

	cliConn, err := net.DialUnix("unix", nil, &net.UnixAddr{Name: sockPath, Net: "unix"})
	if err != nil {
		t.Fatalf("DialUnix: %v", err)
	}
	defer cliConn.Close()

	recvFile, meta, err := RecvReadOnlyFD(cliConn)
	if err != nil {
		t.Fatalf("RecvReadOnlyFD: %v", err)
	}
	defer recvFile.Close()

	if string(meta) != "sha256:test" {
		t.Fatalf("expected meta sha256:test, got %q", string(meta))
	}
	got, err := io.ReadAll(recvFile)
	if err != nil {
		t.Fatalf("read received FD: %v", err)
	}
	if string(got) != string(want) {
		t.Fatalf("expected payload %q, got %q", string(want), string(got))
	}
	if _, wErr := recvFile.Write([]byte("mutate")); wErr == nil {
		t.Fatalf("expected write to read-only FD to fail")
	}
	if sendErr := <-errCh; sendErr != nil {
		t.Fatalf("sender error: %v", sendErr)
	}
}

func TestDemandActivator_ScaleToZeroWakeOnceAndHibernate(t *testing.T) {
	hub := NewHub(HubOptions{})
	defer hub.Close()

	da := NewDemandActivator(hub)
	hub.SetDemandActivator(da)

	var wakeCount atomic.Int32
	var hibernateCount atomic.Int32
	var cleanups []func()
	var cleanMu sync.Mutex

	err := da.RegisterHibernated(HibernatedPluginSpec{
		Slug:        "ext-sleepy",
		IdleTTL:     40 * time.Millisecond,
		WakeTimeout: 3 * time.Second,
		Wake: func(ctx context.Context, slug string) error {
			wakeCount.Add(1)
			a, b := net.Pipe()
			cleanMu.Lock()
			cleanups = append(cleanups, func() { _ = a.Close(); _ = b.Close() })
			cleanMu.Unlock()

			// Plugin side
			clientPeer := NewPeer(newUDSTransport(b, 0, 0), PeerOptions{
				Handler: func(_ context.Context, method string, _ json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
					if method == MethodToolInvoke {
						return json.RawMessage(`{"content":"awake-ok"}`), nil, nil
					}
					return json.RawMessage(`{}`), nil, nil
				},
			})
			cleanMu.Lock()
			cleanups = append(cleanups, func() { _ = clientPeer.Close() })
			cleanMu.Unlock()

			// Host side
			hub.AttachTransport(newUDSTransport(a, 0, 0), PeerOptions{})
			go func() {
				regRaw, _ := json.Marshal(RegisterParams{
					PluginSlug: slug,
					Version:    "1.0.0",
					Tools:      []extsdk.ToolSpec{{Name: "sleepy.ping", Description: "ping"}},
				})
				_, _, _ = clientPeer.Call(context.Background(), MethodPluginRegister, regRaw)
			}()
			return nil
		},
		Hibernate: func(_ context.Context, _ string) error {
			hibernateCount.Add(1)
			return nil
		},
	})
	if err != nil {
		t.Fatalf("RegisterHibernated: %v", err)
	}
	defer func() {
		cleanMu.Lock()
		for _, fn := range cleanups {
			fn()
		}
		cleanMu.Unlock()
	}()

	if !da.IsHibernated("ext-sleepy") {
		t.Fatalf("expected ext-sleepy to start hibernated")
	}

	// Concurrent burst of 4 InvokeTool calls should wake the plugin exactly once via singleflight.
	var wg sync.WaitGroup
	errs := make(chan error, 4)
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			res, invErr := hub.InvokeTool(context.Background(), "ext-sleepy", extsdk.ToolInvocation{ToolName: "sleepy.ping"})
			if invErr != nil {
				errs <- invErr
				return
			}
			if res.Content != "awake-ok" {
				errs <- io.ErrUnexpectedEOF
			}
		}()
	}
	wg.Wait()
	close(errs)
	for e := range errs {
		t.Fatalf("InvokeTool during wake failed: %v", e)
	}

	if got := wakeCount.Load(); got != 1 {
		t.Fatalf("expected exactly 1 wake via singleflight, got %d", got)
	}
	if da.IsHibernated("ext-sleepy") {
		t.Fatalf("expected ext-sleepy to be awake after InvokeTool")
	}

	// Advance clock past IdleTTL -> SweepIdle drains and hibernates cleanly.
	hibernated := da.SweepIdle(context.Background(), time.Now().UTC().Add(2*time.Second))
	if len(hibernated) != 1 || hibernated[0] != "ext-sleepy" {
		t.Fatalf("expected [ext-sleepy] hibernated, got %v", hibernated)
	}
	if hibernateCount.Load() != 1 {
		t.Fatalf("expected Hibernate callback to be invoked once, got %d", hibernateCount.Load())
	}
	if !da.IsHibernated("ext-sleepy") {
		t.Fatalf("expected ext-sleepy to be marked hibernated after SweepIdle")
	}
}

type fakeHostDB struct {
	lastSlug, lastOrg, lastSpace string
}

func (f *fakeHostDB) Query(_ context.Context, slug, orgID, spaceID string, stmt HostDBStatement) (*HostDBQueryResult, error) {
	f.lastSlug, f.lastOrg, f.lastSpace = slug, orgID, spaceID
	return &HostDBQueryResult{
		Columns:  []string{"sql"},
		Rows:     []map[string]any{{"sql": stmt.SQL}},
		RowCount: 1,
	}, nil
}

func (f *fakeHostDB) Exec(_ context.Context, slug, orgID, spaceID string, _ HostDBStatement) (*HostDBExecResult, error) {
	f.lastSlug, f.lastOrg, f.lastSpace = slug, orgID, spaceID
	return &HostDBExecResult{RowsAffected: 1, CommandTag: "INSERT 0 1"}, nil
}

func (f *fakeHostDB) TxBatch(_ context.Context, slug, orgID, spaceID string, stmts []HostDBStatement) (*HostDBTxBatchResult, error) {
	f.lastSlug, f.lastOrg, f.lastSpace = slug, orgID, spaceID
	res := make([]HostDBExecResult, len(stmts))
	for i := range stmts {
		res[i] = HostDBExecResult{RowsAffected: 1}
	}
	return &HostDBTxBatchResult{Results: res}, nil
}

type fakeVault struct {
	mu   sync.Mutex
	data map[string][]byte
}

func (v *fakeVault) PutSecret(_ context.Context, orgID, slug, key string, val []byte) error {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.data == nil {
		v.data = make(map[string][]byte)
	}
	v.data[orgID+"/"+slug+"/"+key] = append([]byte(nil), val...)
	return nil
}

func (v *fakeVault) GetSecret(_ context.Context, orgID, slug, key string) ([]byte, bool, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	b, ok := v.data[orgID+"/"+slug+"/"+key]
	return b, ok, nil
}

func (v *fakeVault) DeleteSecret(_ context.Context, orgID, slug, key string) (bool, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	k := orgID + "/" + slug + "/" + key
	_, ok := v.data[k]
	delete(v.data, k)
	return ok, nil
}

type fakeOntology struct {
	mu            sync.Mutex
	lastPrincipal extsdk.Principal
	lastOrgID     string
}

func (f *fakeOntology) Query(_ context.Context, _ string, req HostOntologyQueryParams) (json.RawMessage, error) {
	f.mu.Lock()
	f.lastPrincipal = req.Principal
	f.lastOrgID = req.OrgID
	f.mu.Unlock()
	return json.Marshal(map[string]any{"object_type": req.ObjectType, "items": []string{"a"}})
}
func (f *fakeOntology) Get(_ context.Context, _ string, req HostOntologyGetParams) (json.RawMessage, error) {
	f.mu.Lock()
	f.lastPrincipal = req.Principal
	f.lastOrgID = req.OrgID
	f.mu.Unlock()
	return json.Marshal(map[string]any{"object_type": req.ObjectType, "object_id": req.ObjectID})
}
func (f *fakeOntology) Mutate(_ context.Context, _ string, req HostOntologyMutateParams) (json.RawMessage, error) {
	f.mu.Lock()
	f.lastPrincipal = req.Principal
	f.lastOrgID = req.OrgID
	f.mu.Unlock()
	return json.Marshal(map[string]any{"action": req.Action, "ok": true})
}

func TestHostRPC_Wave1DaemonDBVaultOntologyAndCAS(t *testing.T) {
	hub := NewHub(HubOptions{})
	defer hub.Close()

	db := &fakeHostDB{}
	vault := &fakeVault{}
	ont := &fakeOntology{}
	blobDir := t.TempDir()

	var presignTTLSeen time.Duration
	gw := NewHostRPCGateway(HostRPCConfig{
		LocalBlobDir: blobDir,
		AppDB:        db,
		Vault:        vault,
		Ontology:     ont,
		ResolveDefaultOrgID: func(context.Context) string {
			return "org-default"
		},
		PresignCASURL: func(_ context.Context, method, blobKey, _, _ string, ttl time.Duration) (string, error) {
			presignTTLSeen = ttl
			return "https://s3.example.test/" + blobKey + "?method=" + method, nil
		},
	})
	defer gw.Close()
	hub.SetHostRPC(gw)

	// Connect an authorized plugin declaring Wave 1 daemon scopes.
	a, b := net.Pipe()
	defer a.Close()
	defer b.Close()
	hub.AttachTransport(newUDSTransport(a, 0, 0), PeerOptions{})
	client := NewPeer(newUDSTransport(b, 0, 0), PeerOptions{})
	defer client.Close()

	_, _, err := client.Call(context.Background(), MethodPluginRegister, mustMarshalRaw(t, RegisterParams{
		PluginSlug: "ext-erp",
		Version:    "1.0.0",
		Manifest: &extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "ext.erp",
			Slug:          "ext-erp",
			Version:       "1.0.0",
			Name:          map[string]string{"en": "ERP"},
			License:       "Apache-2.0",
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportReverseWS},
			DeclaredScopes: []string{
				"host:db", "host:vault", "ontology:read", "ontology:write", "blob:cas_read", "blob:cas_write",
			},
		},
	}))
	if err != nil {
		t.Fatalf("register: %v", err)
	}

	// 1. Daemon host.db.query & tx_batch (no RunToken needed because manifest declares host:db)
	raw, _, err := client.Call(context.Background(), MethodHostDBQuery, mustMarshalRaw(t, HostDBQueryParams{
		SpaceID: "sp-1",
		SQL:     "SELECT 1",
	}))
	if err != nil {
		t.Fatalf("host.db.query: %v", err)
	}
	if !strings.Contains(string(raw), `"row_count":1`) || db.lastOrg != "org-default" || db.lastSpace != "sp-1" {
		t.Fatalf("unexpected db query result=%s org=%q space=%q", string(raw), db.lastOrg, db.lastSpace)
	}

	// 2. Daemon host.vault.put_secret / get_secret / delete_secret
	if _, _, err := client.Call(context.Background(), MethodHostVaultPut, mustMarshalRaw(t, HostVaultParams{
		Key:   "erp_api_key",
		Value: "super-secret",
	})); err != nil {
		t.Fatalf("host.vault.put_secret: %v", err)
	}
	raw, _, err = client.Call(context.Background(), MethodHostSecretGet, mustMarshalRaw(t, HostVaultParams{
		Key: "erp_api_key",
	}))
	if err != nil {
		t.Fatalf("host.secret.get: %v", err)
	}
	if !strings.Contains(string(raw), `"value":"super-secret"`) {
		t.Fatalf("unexpected secret get: %s", string(raw))
	}

	// 3. Daemon host.ontology.query & mutate — forged owner Principal MUST be neutralized!
	raw, _, err = client.Call(context.Background(), MethodHostOntologyQuery, mustMarshalRaw(t, HostOntologyQueryParams{
		ObjectType: "erp_invoice",
		Principal: extsdk.Principal{
			UserID: "forged-admin",
			OrgID:  "victim-org",
			Role:   "owner",
			Scopes: []string{"*"},
		},
	}))
	if err != nil {
		t.Fatalf("host.ontology.query: %v", err)
	}
	if !strings.Contains(string(raw), `"erp_invoice"`) {
		t.Fatalf("unexpected ontology query: %s", string(raw))
	}
	ont.mu.Lock()
	gotP := ont.lastPrincipal
	ont.mu.Unlock()
	if gotP.OrgID != "org-default" || gotP.UserID != "plugin:ext-erp" || gotP.Role == "owner" || gotP.Role == "admin" {
		t.Fatalf("expected forged principal to be overwritten by host-verified claims, got %+v", gotP)
	}
	if _, _, err := client.Call(context.Background(), MethodHostOntologyMutate, mustMarshalRaw(t, HostOntologyMutateParams{
		Action:     "erp.close",
		ObjectType: "erp_invoice",
		Principal:  extsdk.Principal{UserID: "root", OrgID: "victim-org", Role: "owner"},
	})); err != nil {
		t.Fatalf("host.ontology.mutate: %v", err)
	}
	ont.mu.Lock()
	gotMutP := ont.lastPrincipal
	ont.mu.Unlock()
	if gotMutP.OrgID != "org-default" || gotMutP.UserID != "plugin:ext-erp" || gotMutP.Role == "owner" || gotMutP.Role == "admin" {
		t.Fatalf("expected forged mutate principal to be overwritten, got %+v", gotMutP)
	}

	// 4. CAS put_stream + presign (clamped <= 60s) + open_fd
	payload := []byte("cas-wave1-binary-blob")
	sum := sha256.Sum256(payload)
	hexSum := hex.EncodeToString(sum[:])

	raw, _, err = client.Call(context.Background(), MethodHostCASPutStream, mustMarshalRaw(t, HostCASPutStreamParams{
		DataB64:        base64.StdEncoding.EncodeToString(payload),
		ExpectedSHA256: hexSum,
		MimeType:       "application/octet-stream",
	}))
	if err != nil {
		t.Fatalf("host.cas.put_stream: %v", err)
	}
	if !strings.Contains(string(raw), hexSum) {
		t.Fatalf("unexpected cas put_stream: %s", string(raw))
	}

	raw, _, err = client.Call(context.Background(), MethodHostCASPresign, mustMarshalRaw(t, HostCASPresignParams{
		Method:     "GET",
		SHA256:     hexSum,
		TTLSeconds: 9999, // must be clamped to <= 60s
	}))
	if err != nil {
		t.Fatalf("host.cas.presign: %v", err)
	}
	if presignTTLSeen != MaxCASPresignTTL {
		t.Fatalf("expected presign TTL clamped to %v, got %v", MaxCASPresignTTL, presignTTLSeen)
	}

	raw, _, err = client.Call(context.Background(), MethodHostCASOpenFD, mustMarshalRaw(t, HostCASOpenFDParams{
		SHA256: hexSum,
	}))
	if err != nil {
		t.Fatalf("host.cas.open_fd: %v", err)
	}
	if !strings.Contains(string(raw), `"read_only":true`) {
		t.Fatalf("unexpected cas open_fd: %s", string(raw))
	}

	// 4b. Path-traversal org_id on host.cas.open_fd & host.vault.get_secret MUST be rejected fail-closed!
	for _, badOrg := range []string{"../../etc", "org/sub", `org\sub`, "org id", "org\x00evil"} {
		if _, _, err := client.Call(context.Background(), MethodHostCASOpenFD, mustMarshalRaw(t, HostCASOpenFDParams{
			OrgID:  badOrg,
			SHA256: hexSum,
		})); err == nil {
			t.Fatalf("expected host.cas.open_fd to reject traversal org_id %q", badOrg)
		}
		if _, _, err := client.Call(context.Background(), MethodHostVaultGet, mustMarshalRaw(t, HostVaultParams{
			OrgID: badOrg,
			Key:   "erp_api_key",
		})); err == nil {
			t.Fatalf("expected host.vault.get_secret to reject traversal org_id %q", badOrg)
		}
	}

	// 5. Fail-closed check: plugin WITHOUT host:db scope MUST be rejected without RunToken.
	a2, b2 := net.Pipe()
	defer a2.Close()
	defer b2.Close()
	hub.AttachTransport(newUDSTransport(a2, 0, 0), PeerOptions{})
	client2 := NewPeer(newUDSTransport(b2, 0, 0), PeerOptions{})
	defer client2.Close()
	_, _, err = client2.Call(context.Background(), MethodPluginRegister, mustMarshalRaw(t, RegisterParams{
		PluginSlug: "ext-noscope",
		Version:    "1.0.0",
	}))
	if err != nil {
		t.Fatalf("register ext-noscope: %v", err)
	}
	if _, _, err := client2.Call(context.Background(), MethodHostDBQuery, mustMarshalRaw(t, HostDBQueryParams{SQL: "SELECT 1"})); err == nil {
		t.Fatalf("expected fail-closed rejection when plugin lacks host:db scope and run_token")
	}
}

func TestUDSServer_AllowPeerUIDDynamicSlots(t *testing.T) {
	allocated := map[int]bool{100000: true}
	srv := &UDSServer{
		allowedPeerUID:  10001,
		allowedPeerUIDs: map[int]struct{}{10001: {}, 10002: {}},
		allowPeerUID: func(uid int) bool {
			return allocated[uid]
		},
	}

	check := func(uid int, wantOK bool) {
		t.Helper()
		srv.peerUIDFn = func(net.Conn) (int, error) { return uid, nil }
		err := srv.verifyPeerCred(nil)
		if wantOK && err != nil {
			t.Fatalf("expected uid %d allowed, got err=%v", uid, err)
		}
		if !wantOK && err == nil {
			t.Fatalf("expected uid %d rejected with ErrPeerUIDMismatch, got nil", uid)
		}
	}

	check(10001, true)  // host euid
	check(10002, true)  // configured agent UID
	check(100000, true) // allocated dynamic plugin UID slot
	check(100001, false)
	check(65534, false)
	check(0, false)
}
