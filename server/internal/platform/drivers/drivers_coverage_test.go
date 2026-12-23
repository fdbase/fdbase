package drivers

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

func TestDiskWatermarkAndHITLContextHelpers(t *testing.T) {
	if _, err := CheckDiskWatermark("   "); !errors.Is(err, ErrInvalidPath) {
		t.Fatalf("empty dataDir expected ErrInvalidPath, got %v", err)
	}
	wm, err := CheckDiskWatermark(filepath.Join(t.TempDir(), "nonexistent", "nested"))
	if err != nil || wm.TotalBytes == 0 {
		t.Fatalf("CheckDiskWatermark nested non-existent path failed: (%+v, %v)", wm, err)
	}

	okWM := classifyDiskWatermark("/data", 100, 60, 60, 40, 40.0, 85.0, 95.0)
	if okWM.Status != "ok" || okWM.Warning || okWM.Blocked {
		t.Fatalf("unexpected ok watermark: %+v", okWM)
	}
	warnWM := classifyDiskWatermark("/data", 100, 10, 10, 90, 90.0, 85.0, 95.0)
	if warnWM.Status != "warning" || !warnWM.Warning || warnWM.Blocked {
		t.Fatalf("unexpected warning watermark: %+v", warnWM)
	}
	blockWM := classifyDiskWatermark("/data", 100, 2, 2, 98, 98.0, 85.0, 95.0)
	if blockWM.Status != "blocked" || !blockWM.Warning || !blockWM.Blocked {
		t.Fatalf("unexpected blocked watermark: %+v", blockWM)
	}

	// HITLApproval context helpers.
	if HITLApprovalFromContext(nil) != nil || HITLApprovalFromContext(context.Background()) != nil {
		t.Fatalf("expected nil HITLApprovalFunc on nil/empty ctx")
	}
	called := false
	ctx := WithHITLApproval(context.Background(), func(context.Context, HITLPermissionRequest) (HITLPermissionDecision, error) {
		called = true
		return HITLPermissionDecision{Approved: true}, nil
	})
	fn := HITLApprovalFromContext(ctx)
	if fn == nil {
		t.Fatalf("expected HITLApprovalFunc from context")
	}
	dec, err := fn(ctx, HITLPermissionRequest{})
	if !called || !dec.Approved || err != nil {
		t.Fatalf("HITL callback invocation failed")
	}
}

func TestPG17_AdvisoryLockerAndMemoryLockerEdgeCases(t *testing.T) {
	ctx := context.Background()
	mem := NewMemoryLocker()
	if mem.Name() != "memory" {
		t.Fatalf("unexpected MemoryLocker.Name: %q", mem.Name())
	}
	if _, _, err := mem.TryLock(ctx, "  "); !errors.Is(err, ErrEmptyLockKey) {
		t.Fatalf("expected ErrEmptyLockKey, got %v", err)
	}
	if _, err := mem.Lock(ctx, ""); !errors.Is(err, ErrEmptyLockKey) {
		t.Fatalf("expected ErrEmptyLockKey on Lock, got %v", err)
	}

	if _, err := NewPGAdvisoryLocker(nil); !errors.Is(err, ErrNilPGPool) {
		t.Fatalf("expected ErrNilPGPool, got %v", err)
	}

	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping live PG17 PGAdvisoryLocker test")
	}
	pCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	pool, err := pgxpool.New(pCtx, baseDSN)
	if err != nil {
		t.Fatalf("connect PG17: %v", err)
	}
	t.Cleanup(pool.Close)

	locker, err := NewPGAdvisoryLocker(pool)
	if err != nil {
		t.Fatalf("NewPGAdvisoryLocker: %v", err)
	}
	if locker.Name() != "pg-advisory" {
		t.Fatalf("unexpected locker Name: %q", locker.Name())
	}
	if _, _, err := locker.TryLock(pCtx, ""); !errors.Is(err, ErrEmptyLockKey) {
		t.Fatalf("expected ErrEmptyLockKey, got %v", err)
	}
	if _, err := locker.Lock(pCtx, ""); !errors.Is(err, ErrEmptyLockKey) {
		t.Fatalf("expected ErrEmptyLockKey on Lock, got %v", err)
	}

	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	key := "cov-advisory-lock-" + hex.EncodeToString(rnd[:])
	lease1, ok, err := locker.TryLock(pCtx, key)
	if err != nil || !ok {
		t.Fatalf("first TryLock failed: ok=%v err=%v", ok, err)
	}
	pgLease := lease1.(*pgAdvisoryLease)
	if pgLease.Key() != key || pgLease.LockID() != AdvisoryLockID(key) {
		t.Fatalf("unexpected lease metadata: key=%q lockID=%d", pgLease.Key(), pgLease.LockID())
	}

	// Second TryLock on same key from another session must return ok=false.
	if lease2, ok2, err := locker.TryLock(pCtx, key); err != nil || ok2 || lease2 != nil {
		t.Fatalf("second TryLock should fail to acquire while held: ok=%v err=%v", ok2, err)
	}

	// Blocking Lock waits until lease1 unlocks.
	acquiredCh := make(chan LockLease, 1)
	go func() {
		l, lErr := locker.Lock(pCtx, key)
		if lErr == nil {
			acquiredCh <- l
		}
	}()
	time.Sleep(80 * time.Millisecond)
	if err := lease1.Unlock(nil); err != nil {
		t.Fatalf("lease1.Unlock(nil): %v", err)
	}
	select {
	case lease2 := <-acquiredCh:
		if err := lease2.Unlock(pCtx); err != nil {
			t.Fatalf("lease2.Unlock: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for PGAdvisoryLocker.Lock after unlock")
	}
}

func TestBlobStoreLocalAndS3ExtendedMethods(t *testing.T) {
	ctx := context.Background()

	// LocalCASBlobStore edge cases.
	if _, err := NewLocalCASBlobStore(""); err == nil {
		t.Fatalf("expected error for empty local CAS root")
	}
	if got := CASBlobKey("org1", "a"); got == "" {
		t.Fatalf("CASBlobKey short digest should still produce safe key")
	}
	local, err := NewLocalCASBlobStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if local.Name() != "local-cas" {
		t.Fatalf("unexpected local CAS Name: %q", local.Name())
	}
	if _, err := local.PresignPut(ctx, "k", "text/plain", time.Minute); !errors.Is(err, ErrPresignUnavailable) {
		t.Fatalf("expected ErrPresignUnavailable from LocalCASBlobStore.PresignPut, got %v", err)
	}
	if _, err := local.Put(ctx, "k", nil, 0, "text/plain"); err == nil {
		t.Fatalf("expected error on nil body Put")
	}
	if _, _, err := local.Get(ctx, "does/not/exist"); !errors.Is(err, ErrBlobNotFound) {
		t.Fatalf("expected ErrBlobNotFound on Get missing key, got %v", err)
	}
	if _, err := local.Stat(ctx, "does/not/exist"); !errors.Is(err, ErrBlobNotFound) {
		t.Fatalf("expected ErrBlobNotFound on Stat missing key, got %v", err)
	}
	if err := local.Delete(ctx, "does/not/exist"); err != nil {
		t.Fatalf("Delete missing key should be idempotent, got %v", err)
	}
	if err := local.Close(); err != nil {
		t.Fatalf("local.Close: %v", err)
	}
	if err := local.Close(); err != nil {
		t.Fatalf("second local.Close: %v", err)
	}

	// S3BlobStore: Name, Close, Stat (200/404/500), Delete (204/404/500), PresignGet/Put (default TTL & nil presignClient).
	var mode string
	s3Srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch mode {
		case "404":
			w.WriteHeader(http.StatusNotFound)
			return
		case "500":
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		switch r.Method {
		case http.MethodHead:
			w.Header().Set("Content-Length", "42")
			w.Header().Set("Content-Type", "application/pdf")
			w.Header().Set("ETag", `W/"deadbeef"`)
			w.Header().Set("Last-Modified", time.Now().UTC().Format(http.TimeFormat))
			w.WriteHeader(http.StatusOK)
		case http.MethodDelete:
			w.WriteHeader(http.StatusNoContent)
		default:
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer s3Srv.Close()

	s3Store, err := NewS3BlobStore(S3BlobStoreConfig{
		Endpoint:        s3Srv.URL,
		PublicEndpoint:  s3Srv.URL,
		Bucket:          "test-bucket",
		Region:          "us-east-1",
		AccessKeyID:     "AKIA",
		SecretAccessKey: "SECRET",
		Prefix:          "tenant1",
		UsePathStyle:    true,
		AllowLoopback:   true,
		HTTPClient:      s3Srv.Client(),
	})
	if err != nil {
		t.Fatalf("NewS3BlobStore: %v", err)
	}
	if s3Store.Name() != "s3" {
		t.Fatalf("unexpected S3BlobStore.Name: %q", s3Store.Name())
	}
	if _, err := s3Store.Put(ctx, "docs/nil", nil, 0, ""); err == nil {
		t.Fatalf("expected error on S3 nil reader Put")
	}
	if err := s3Store.Close(); err != nil {
		t.Fatalf("S3BlobStore.Close: %v", err)
	}
	if st, err := s3Store.Stat(ctx, "docs/a.pdf"); err != nil || st.SizeBytes != 42 || st.ETag != "deadbeef" {
		t.Fatalf("S3BlobStore.Stat 200 failed: (%+v, %v)", st, err)
	}
	if err := s3Store.Delete(ctx, "docs/a.pdf"); err != nil {
		t.Fatalf("S3BlobStore.Delete 204 failed: %v", err)
	}

	mode = "404"
	if _, err := s3Store.Stat(ctx, "docs/missing"); !errors.Is(err, ErrBlobNotFound) {
		t.Fatalf("expected ErrBlobNotFound on S3 Stat 404, got %v", err)
	}
	if err := s3Store.Delete(ctx, "docs/missing"); err != nil {
		t.Fatalf("expected S3 Delete 404 to be idempotent, got %v", err)
	}

	mode = "500"
	if _, err := s3Store.Stat(ctx, "docs/err"); err == nil {
		t.Fatalf("expected error on S3 Stat 500")
	}
	if err := s3Store.Delete(ctx, "docs/err"); err == nil {
		t.Fatalf("expected error on S3 Delete 500")
	}

	// PresignGet & PresignPut with ttl <= 0 default, plus nil presignClient guard.
	if u, err := s3Store.PresignGet(ctx, "docs/a.pdf", 0); err != nil || !strings.Contains(u, "tenant1/docs/a.pdf") {
		t.Fatalf("PresignGet default ttl failed: (%q, %v)", u, err)
	}
	if u, err := s3Store.PresignPut(ctx, "docs/a.pdf", "application/pdf", 0); err != nil || !strings.Contains(u, "tenant1/docs/a.pdf") {
		t.Fatalf("PresignPut default ttl failed: (%q, %v)", u, err)
	}
	s3NoPresign := &S3BlobStore{}
	if _, err := s3NoPresign.PresignGet(ctx, "k", time.Minute); !errors.Is(err, ErrPresignUnavailable) {
		t.Fatalf("expected ErrPresignUnavailable for nil presignClient on Get")
	}
	if _, err := s3NoPresign.PresignPut(ctx, "k", "", time.Minute); !errors.Is(err, ErrPresignUnavailable) {
		t.Fatalf("expected ErrPresignUnavailable for nil presignClient on Put")
	}
}

func TestStorageEventBusOpsAndRuntimeEdgeCases(t *testing.T) {
	ctx := context.Background()

	// LocalRootStorage accessors & error paths.
	if _, err := NewLocalRootStorage(""); err == nil {
		t.Fatalf("expected error for empty storage root")
	}
	stRoot := t.TempDir()
	st, err := NewLocalRootStorage(stRoot)
	if err != nil {
		t.Fatal(err)
	}
	if st.Name() != "local-os-root" || st.RootDir() == "" || st.Root() == nil {
		t.Fatalf("unexpected LocalRootStorage accessors")
	}
	if _, err := st.Read(ctx, "../escape"); !errors.Is(err, ErrInvalidPath) {
		t.Fatalf("Read traversal expected ErrInvalidPath, got %v", err)
	}
	if _, err := st.Stat(ctx, "../escape"); !errors.Is(err, ErrInvalidPath) {
		t.Fatalf("Stat traversal expected ErrInvalidPath, got %v", err)
	}
	if err := st.Delete(ctx, "../escape"); !errors.Is(err, ErrInvalidPath) {
		t.Fatalf("Delete traversal expected ErrInvalidPath, got %v", err)
	}
	if _, err := st.List(ctx, "../escape"); !errors.Is(err, ErrInvalidPath) {
		t.Fatalf("List traversal expected ErrInvalidPath, got %v", err)
	}
	if err := st.WriteAtomic(ctx, "../escape", []byte("x"), 0o600); !errors.Is(err, ErrInvalidPath) {
		t.Fatalf("WriteAtomic traversal expected ErrInvalidPath, got %v", err)
	}
	if err := st.Close(); err != nil {
		t.Fatalf("st.Close: %v", err)
	}
	if err := st.Close(); err != nil {
		t.Fatalf("second st.Close: %v", err)
	}

	// MemoryEventBus edge cases.
	bus := NewMemoryEventBus()
	if bus.Name() != "memory" {
		t.Fatalf("unexpected EventBus.Name: %q", bus.Name())
	}
	if _, err := (Event{Type: "a", Source: "b", Data: json.RawMessage(`{bad`)}).Normalize(); err == nil {
		t.Fatalf("expected Normalize error for invalid JSON Data")
	}
	if _, err := bus.Subscribe("", func(context.Context, Event) {}); err == nil {
		t.Fatalf("expected error for empty pattern")
	}
	if _, err := bus.Subscribe("x.*", nil); err == nil {
		t.Fatalf("expected error for nil handler")
	}
	if !matchEventPattern("*", "a.b.c") || !matchEventPattern("a.b.*", "a.b.c") || matchEventPattern("a.b", "a.b.c") {
		t.Fatalf("unexpected matchEventPattern results")
	}
	_ = bus.Close()
	if err := bus.Publish(ctx, Event{Type: "t", Source: "s"}); err == nil {
		t.Fatalf("expected Publish error on closed bus")
	}

	// StandardOpsProbe edge cases.
	probe := NewStandardOpsProbe(0)
	if probe.Name() != "standard-ops-probe" || probe.IsMigrating() {
		t.Fatalf("unexpected probe defaults")
	}
	probe.SetMigrating(true)
	if !probe.IsMigrating() {
		t.Fatalf("expected IsMigrating == true")
	}
	probe.RegisterLiveness("", func(context.Context) CheckResult { return CheckResult{Status: StatusOK} })
	probe.RegisterReadiness("x", nil)

	// ProcessRuntime Capabilities, Stdin/Stderr/PID/KillTree, Validate errors.
	procRT := NewProcessRuntime(os.Geteuid(), os.Getegid())
	caps := procRT.Capabilities()
	if !caps.SupportsProcessGroupKill {
		t.Fatalf("expected SupportsProcessGroupKill on unix")
	}
	if err := (ProcessConfig{}).Validate(); err == nil {
		t.Fatalf("empty ProcessConfig must fail Validate")
	}
	if runtime.GOOS != "windows" {
		cfg := DefaultProcessConfig("/bin/sh", []string{"-c", "cat; echo errline >&2"}, t.TempDir())
		cfg.RequireDualUID = false
		h, err := procRT.Spawn(ctx, cfg)
		if err != nil {
			t.Fatalf("ProcessRuntime.Spawn: %v", err)
		}
		if h.PID() <= 0 || h.Stdin() == nil || h.Stderr() == nil {
			t.Fatalf("expected live PID, Stdin, and Stderr")
		}
		_, _ = io.WriteString(h.Stdin(), "hello-stdin")
		_ = h.Stdin().Close()
		outB, _ := io.ReadAll(h.Stdout())
		errB, _ := io.ReadAll(h.Stderr())
		if err := h.Wait(); err != nil {
			t.Fatalf("Wait: %v", err)
		}
		if string(outB) != "hello-stdin" || !strings.Contains(string(errB), "errline") {
			t.Fatalf("unexpected process I/O: out=%q err=%q", string(outB), string(errB))
		}
		_ = h.KillTree() // already exited -> safe no-op
	}

	// ContainerRuntime Config(), Wait(), Stop(), Stdin(), Stderr(), and resolvePathSafely.
	stubExec := CommandExecutorFunc(func(c context.Context, name string, args ...string) *exec.Cmd {
		if len(args) > 0 && args[0] == "wait" {
			return exec.CommandContext(c, "/bin/sh", "-c", "echo 0")
		}
		return exec.CommandContext(c, "/bin/sh", "-c", "printf ok")
	})
	crt := NewContainerRuntime(ContainerRuntimeConfig{
		Binary:            "docker",
		Image:             "alpine:3.20",
		AllowedSpaceRoots: []string{t.TempDir()},
		CommandExecutor:   stubExec,
	})
	if crt.Config().Image != "alpine:3.20" {
		t.Fatalf("unexpected ContainerRuntime.Config()")
	}
	if err := crt.Stop(ctx, "cid-1", 2); err == nil {
		t.Fatalf("expected Stop to reject unmanaged container ID")
	}
	if err := crt.Stop(ctx, "fdbase-run-cov1", 2); err != nil {
		t.Fatalf("ContainerRuntime.Stop managed ID: %v", err)
	}
	ch, err := crt.Start(ctx, RunSpec{ID: "cov2", Command: "/bin/sh", Args: []string{"-c", "echo hi"}, Interactive: true})
	if err != nil {
		t.Fatalf("ContainerRuntime.Start: %v", err)
	}
	_ = ch.Stdin()
	_ = ch.Stderr()
	_ = ch.Stop(ctx, 1)
	if err := crt.Wait(ctx, ch); err != nil {
		t.Fatalf("ContainerRuntime.Wait: %v", err)
	}
	nonExistent := filepath.Join(t.TempDir(), "does", "not", "exist")
	if resolved, err := resolvePathSafely(nonExistent); err != nil || !strings.HasSuffix(resolved, filepath.Join("does", "not", "exist")) {
		t.Fatalf("resolvePathSafely non-existent failed: (%q, %v)", resolved, err)
	}
	if u, err := url.Parse("http://example.com"); err != nil || u.Host == "" {
		t.Fatalf("sanity")
	}

	// SupervisorRuntime stdin write/close + stderr + PID roundtrip.
	if runtime.GOOS != "windows" {
		if _, err := NewAgentSupervisorServer(AgentSupervisorConfig{}); err == nil {
			t.Fatalf("expected error for empty SocketPath")
		}
		sockDir, err := os.MkdirTemp("/tmp", "fdb-supcov-")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
		sockPath := filepath.Join(sockDir, "s.sock")
		srv, err := NewAgentSupervisorServer(AgentSupervisorConfig{SocketPath: sockPath})
		if err != nil {
			t.Fatal(err)
		}
		sCtx, sCancel := context.WithCancel(ctx)
		doneCh := make(chan error, 1)
		go func() { doneCh <- srv.Serve(sCtx) }()
		defer func() {
			sCancel()
			_ = srv.Close()
			<-doneCh
		}()

		supRT := NewSupervisorRuntime(sockPath, os.Geteuid(), os.Getegid())
		supCfg := DefaultProcessConfig("/bin/sh", []string{"-c", "cat; echo sup-err >&2"}, t.TempDir())
		supCfg.RequireDualUID = false
		h, err := supRT.Spawn(ctx, supCfg)
		if err != nil {
			t.Fatalf("SupervisorRuntime.Spawn: %v", err)
		}
		if h.PID() <= 0 || h.Stdin() == nil || h.Stderr() == nil {
			t.Fatalf("expected supervisor PID, Stdin, Stderr")
		}
		_, _ = bytes.NewBufferString("via-uds").WriteTo(h.Stdin())
		_ = h.Stdin().Close()
		var errB []byte
		errDone := make(chan struct{})
		go func() {
			errB, _ = io.ReadAll(h.Stderr())
			close(errDone)
		}()
		outB, _ := io.ReadAll(h.Stdout())
		<-errDone
		if err := h.Wait(); err != nil {
			t.Fatalf("supervisor Wait: %v", err)
		}
		if string(outB) != "via-uds" || !strings.Contains(string(errB), "sup-err") {
			t.Fatalf("unexpected supervisor I/O: out=%q err=%q", string(outB), string(errB))
		}
	}
}

func TestDriversDeepErrorAndEdgePaths(t *testing.T) {
	ctx := context.Background()
	canceledCtx, cancel := context.WithCancel(ctx)
	cancel()

	// 1. LocalCASBlobStore: canceled ctx, closed store, GetRange errors, Get on directory, EnsureReady on closed.
	dir := t.TempDir()
	local, err := NewLocalCASBlobStore(dir)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := local.Put(canceledCtx, "a/b", strings.NewReader("x"), 1, ""); !errors.Is(err, context.Canceled) {
		t.Fatalf("Put canceled ctx: %v", err)
	}
	if _, _, err := local.Get(canceledCtx, "a/b"); !errors.Is(err, context.Canceled) {
		t.Fatalf("Get canceled ctx: %v", err)
	}
	if _, err := local.Stat(canceledCtx, "a/b"); !errors.Is(err, context.Canceled) {
		t.Fatalf("Stat canceled ctx: %v", err)
	}
	if err := local.Delete(canceledCtx, "a/b"); !errors.Is(err, context.Canceled) {
		t.Fatalf("Delete canceled ctx: %v", err)
	}
	// Put then test GetRange invalid offset & out-of-bounds.
	if _, err := local.Put(ctx, "sub/file.bin", strings.NewReader("abcdef"), 6, ""); err != nil {
		t.Fatal(err)
	}
	if _, _, err := local.GetRange(ctx, "sub/file.bin", -1, 2); !errors.Is(err, ErrInvalidPath) {
		t.Fatalf("negative offset expected ErrInvalidPath, got %v", err)
	}
	if _, _, err := local.GetRange(ctx, "sub/file.bin", 100, 2); !errors.Is(err, ErrRangeNotSatisfiable) {
		t.Fatalf("offset > size expected ErrRangeNotSatisfiable, got %v", err)
	}
	if _, _, err := local.Get(ctx, "sub"); err == nil {
		t.Fatalf("Get on directory must fail")
	}
	if err := local.Close(); err != nil {
		t.Fatal(err)
	}
	// Operations after Close return ErrStorageClosed.
	local.root = nil
	if err := local.EnsureReady(ctx); !errors.Is(err, ErrStorageClosed) {
		t.Fatalf("EnsureReady closed: %v", err)
	}
	if _, err := local.Put(ctx, "k", strings.NewReader("x"), 1, ""); !errors.Is(err, ErrStorageClosed) {
		t.Fatalf("Put closed: %v", err)
	}
	if _, _, err := local.Get(ctx, "k"); !errors.Is(err, ErrStorageClosed) {
		t.Fatalf("Get closed: %v", err)
	}
	if _, err := local.Stat(ctx, "k"); !errors.Is(err, ErrStorageClosed) {
		t.Fatalf("Stat closed: %v", err)
	}
	if err := local.Delete(ctx, "k"); !errors.Is(err, ErrStorageClosed) {
		t.Fatalf("Delete closed: %v", err)
	}

	// 2. S3BlobStore: EnsureReady (HeadBucket 404 -> CreateBucket 200, and 500 error), Get 404 / 416 / 500, Put failure, computeMultipartPartSize.
	if _, err := NewS3BlobStore(S3BlobStoreConfig{}); err == nil {
		t.Fatalf("empty endpoint must fail")
	}
	if _, err := NewS3BlobStore(S3BlobStoreConfig{Endpoint: "http://127.0.0.1:9000", AllowLoopback: true}); err == nil {
		t.Fatalf("empty bucket must fail")
	}
	if _, err := NewS3BlobStore(S3BlobStoreConfig{Endpoint: "http://127.0.0.1:9000", AllowLoopback: true, Bucket: "b"}); err == nil {
		t.Fatalf("missing credentials must fail")
	}
	if ps, err := computeMultipartPartSize(0, 100<<30); err != nil || ps <= 5<<20 {
		t.Fatalf("computeMultipartPartSize for 100GiB: ps=%d err=%v", ps, err)
	}
	if _, err := computeMultipartPartSize(5<<20, 60<<40); err == nil {
		t.Fatalf("expected error for >50TiB object")
	}

	var s3Phase string
	s3Mock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch s3Phase {
		case "head404_create200":
			if r.Method == http.MethodHead {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.WriteHeader(http.StatusOK)
		case "head500":
			w.WriteHeader(http.StatusInternalServerError)
		case "get404":
			w.WriteHeader(http.StatusNotFound)
		case "get416":
			w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
		case "put500":
			w.WriteHeader(http.StatusInternalServerError)
		default:
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer s3Mock.Close()

	s3S, err := NewS3BlobStore(S3BlobStoreConfig{
		Endpoint:        s3Mock.URL,
		Bucket:          "b1",
		AccessKeyID:     "ak",
		SecretAccessKey: "sk",
		UsePathStyle:    true,
		AllowLoopback:   true,
		HTTPClient:      s3Mock.Client(),
	})
	if err != nil {
		t.Fatal(err)
	}
	s3Phase = "head404_create200"
	if err := s3S.EnsureReady(ctx); err != nil {
		t.Fatalf("EnsureReady 404->create: %v", err)
	}
	s3Phase = "head500"
	if err := s3S.EnsureReady(ctx); err == nil {
		t.Fatalf("EnsureReady 500 expected error")
	}
	s3Phase = "get404"
	if _, _, err := s3S.Get(ctx, "missing"); !errors.Is(err, ErrBlobNotFound) {
		t.Fatalf("Get 404 expected ErrBlobNotFound, got %v", err)
	}
	s3Phase = "get416"
	if _, _, err := s3S.GetRange(ctx, "obj", 999, 10); !errors.Is(err, ErrRangeNotSatisfiable) {
		t.Fatalf("GetRange 416 expected ErrRangeNotSatisfiable, got %v", err)
	}
	s3Phase = "put500"
	if _, err := s3S.Put(ctx, "obj", strings.NewReader("hi"), 2, ""); err == nil {
		t.Fatalf("Put 500 expected error")
	}

	// 3. SupervisorRuntime: ExpectedUID mismatch, dial failure, child non-zero exit, KillTree on sleeping child, bad command spawn error.
	if runtime.GOOS != "windows" {
		if _, err := NewAgentSupervisorServer(AgentSupervisorConfig{
			SocketPath:  filepath.Join(t.TempDir(), "u.sock"),
			ExpectedUID: os.Geteuid() + 999,
		}); err == nil {
			t.Fatalf("expected ExpectedUID mismatch error")
		}

		badSup := NewSupervisorRuntime(filepath.Join(t.TempDir(), "missing.sock"), os.Geteuid(), os.Getegid())
		if _, err := badSup.Spawn(ctx, DefaultProcessConfig("/bin/sh", []string{"-c", "echo hi"}, t.TempDir())); err == nil {
			t.Fatalf("expected dial error on missing supervisor socket")
		}

		sockDir, _ := os.MkdirTemp("/tmp", "fdb-supdeep-")
		t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
		sockPath := filepath.Join(sockDir, "s.sock")
		srv, err := NewAgentSupervisorServer(AgentSupervisorConfig{SocketPath: sockPath})
		if err != nil {
			t.Fatal(err)
		}
		sCtx, sCancel := context.WithCancel(ctx)
		doneCh := make(chan error, 1)
		go func() { doneCh <- srv.Serve(sCtx) }()
		defer func() {
			sCancel()
			_ = srv.Close()
			<-doneCh
		}()

		supRT := NewSupervisorRuntime(sockPath, os.Geteuid(), os.Getegid())
		// Non-zero exit code.
		nzCfg := DefaultProcessConfig("/bin/sh", []string{"-c", "exit 7"}, t.TempDir())
		nzCfg.RequireDualUID = false
		hNZ, err := supRT.Spawn(ctx, nzCfg)
		if err != nil {
			t.Fatalf("Spawn exit 7: %v", err)
		}
		if err := hNZ.Wait(); err == nil {
			t.Fatalf("expected non-zero exit error from Wait")
		}

		// KillTree terminates sleeping child cleanly.
		slpCfg := DefaultProcessConfig("/bin/sh", []string{"-c", "sleep 30"}, t.TempDir())
		slpCfg.RequireDualUID = false
		hSlp, err := supRT.Spawn(ctx, slpCfg)
		if err != nil {
			t.Fatalf("Spawn sleep: %v", err)
		}
		if err := hSlp.KillTree(); err != nil {
			t.Fatalf("supervisor KillTree: %v", err)
		}
		_ = hSlp.Wait()

		// Nonexistent binary returns spawn error from server.
		missCfg := DefaultProcessConfig("/nonexistent/binary/fdbase_test_missing", nil, t.TempDir())
		missCfg.RequireDualUID = false
		if _, err := supRT.Spawn(ctx, missCfg); err == nil {
			t.Fatalf("expected spawn error for missing binary")
		}
	}

	// 4. ContainerRuntime error paths & classifyDaemonError & CheckDaemon failure.
	if err := classifyDaemonError("docker", exec.ErrNotFound, ""); !errors.Is(err, ErrContainerDaemonUnavailable) {
		t.Fatalf("classifyDaemonError ErrNotFound: %v", err)
	}
	if err := classifyDaemonError("docker", errors.New("exit 1"), "cannot connect to the docker daemon"); !errors.Is(err, ErrContainerDaemonUnavailable) {
		t.Fatalf("classifyDaemonError unreachable: %v", err)
	}
	failExec := CommandExecutorFunc(func(c context.Context, name string, args ...string) *exec.Cmd {
		return exec.CommandContext(c, "/bin/sh", "-c", "echo 'cannot connect to the docker daemon' >&2; exit 1")
	})
	crtFail := NewContainerRuntime(ContainerRuntimeConfig{
		Binary:            "docker",
		Image:             "alpine:3.20",
		AllowedSpaceRoots: []string{t.TempDir()},
		CommandExecutor:   failExec,
	})
	if err := crtFail.CheckDaemon(ctx); !errors.Is(err, ErrContainerDaemonUnavailable) {
		t.Fatalf("CheckDaemon expected ErrContainerDaemonUnavailable, got %v", err)
	}
	if err := crtFail.Wait(ctx, nil); err == nil {
		t.Fatalf("Wait(nil) expected error")
	}
	if err := crtFail.Kill(ctx, "unmanaged-cid"); err == nil {
		t.Fatalf("Kill unmanaged expected error")
	}
	// Validation edge cases in BuildContainerArgs.
	for _, spec := range []RunSpec{
		{Command: ""},
		{Command: "echo", Image: "bad image!"},
		{Command: "echo", Network: "host"},
		{Command: "echo", EnvWhitelist: map[string]string{"FDBASE_MASTER_KEY": "leak"}},
		{Command: "echo", Mounts: []MountSpec{{HostPath: "/etc/passwd", ContainerPath: "/workspace"}}},
		{Command: "echo", Mounts: []MountSpec{{HostPath: t.TempDir(), ContainerPath: "/etc/evil"}}},
	} {
		if _, err := BuildContainerArgs(crtFail.Config(), spec); err == nil {
			t.Fatalf("expected BuildContainerArgs error for %+v", spec)
		}
	}

	// 5. LocalRootStorage sanitizeRelPath & WriteAtomic / Delete edge cases.
	for _, bad := range []string{"", "/abs", "a\x00b", `a\..\b`, "..", "a/../b"} {
		if _, err := sanitizeRelPath(bad, false); !errors.Is(err, ErrInvalidPath) {
			t.Fatalf("sanitizeRelPath(%q) expected ErrInvalidPath, got %v", bad, err)
		}
	}
	st2, err := NewLocalRootStorage(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer st2.Close()
	if err := st2.WriteAtomic(ctx, "nested/doc.txt", []byte("v1"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := st2.WriteAtomic(ctx, "nested/doc.txt", []byte("v2"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := st2.Delete(ctx, "nested/missing.txt"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("Delete missing expected os.ErrNotExist, got %v", err)
	}
	if err := st2.WriteAtomic(canceledCtx, "nested/c.txt", []byte("x"), 0o600); !errors.Is(err, context.Canceled) {
		t.Fatalf("WriteAtomic canceled ctx: %v", err)
	}

	// 6. S3 streaming unknown-size Put (size=-1) + multipart upload abort on UploadPart error & CompleteMultipartUpload error.
	var aborted atomic.Int32
	var mpMode string
	mpMock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		switch {
		case r.Method == http.MethodPost && q.Has("uploads"):
			w.Header().Set("Content-Type", "application/xml")
			_, _ = w.Write([]byte(`<InitiateMultipartUploadResult><UploadId>up-123</UploadId></InitiateMultipartUploadResult>`))
		case r.Method == http.MethodDelete && q.Get("uploadId") == "up-123":
			aborted.Add(1)
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodPut && q.Get("uploadId") == "up-123":
			if mpMode == "fail_part" {
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			w.Header().Set("ETag", `"p1"`)
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodPost && q.Get("uploadId") == "up-123":
			if mpMode == "fail_complete" {
				w.WriteHeader(http.StatusInternalServerError)
				return
			}
			w.Header().Set("Content-Type", "application/xml")
			_, _ = w.Write([]byte(`<CompleteMultipartUploadResult><ETag>"done"</ETag></CompleteMultipartUploadResult>`))
		case r.Method == http.MethodPut:
			w.Header().Set("ETag", `"single-stream"`)
			w.WriteHeader(http.StatusOK)
		default:
			w.WriteHeader(http.StatusOK)
		}
	}))
	defer mpMock.Close()

	s3MP, err := NewS3BlobStore(S3BlobStoreConfig{
		Endpoint:           mpMock.URL,
		Bucket:             "b1",
		AccessKeyID:        "ak",
		SecretAccessKey:    "sk",
		UsePathStyle:       true,
		AllowLoopback:      true,
		MultipartPartBytes: 5 << 20,
		HTTPClient:         mpMock.Client(),
	})
	if err != nil {
		t.Fatal(err)
	}
	// Unknown size (-1) small stream uses single PutObject path.
	if info, err := s3MP.Put(ctx, "stream/small.bin", strings.NewReader("stream-data"), -1, ""); err != nil || info.ETag != "single-stream" {
		t.Fatalf("S3 unknown-size small Put failed: (%+v, %v)", info, err)
	}
	// Force multipart with small partSizeBytes on struct for fast in-memory test of abort paths.
	s3MP.partSizeBytes = 16
	// Unknown size (-1) exceeding partSize promotes to multipart upload and succeeds!
	mpMode = "ok"
	if info, err := s3MP.Put(ctx, "stream/mp-unknown-size.bin", bytes.NewReader(bytes.Repeat([]byte("u"), 40)), -1, ""); err != nil || info.SizeBytes != 40 || info.ETag != "done" {
		t.Fatalf("S3 unknown-size multipart Put failed: (%+v, %v)", info, err)
	}
	// Small size hint (size=5 < partSize=16) with actual stream > partSize promotes to multipart!
	if info, err := s3MP.Put(ctx, "stream/mp-lying-hint.bin", bytes.NewReader(bytes.Repeat([]byte("h"), 40)), 5, ""); err != nil || info.SizeBytes != 40 {
		t.Fatalf("S3 lying size hint multipart promotion failed: (%+v, %v)", info, err)
	}
	mpMode = "fail_part"
	if _, err := s3MP.Put(ctx, "stream/mp1.bin", bytes.NewReader(bytes.Repeat([]byte("a"), 40)), 40, "application/octet-stream"); err == nil {
		t.Fatalf("expected error on multipart UploadPart 500")
	}
	mpMode = "fail_complete"
	if _, err := s3MP.Put(ctx, "stream/mp2.bin", bytes.NewReader(bytes.Repeat([]byte("b"), 40)), 40, "application/octet-stream"); err == nil {
		t.Fatalf("expected error on multipart CompleteMultipartUpload 500")
	}
	if aborted.Load() < 2 {
		t.Fatalf("expected AbortMultipartUpload called on both multipart failures, got %d", aborted.Load())
	}

	// 7. Supervisor protocol defense-in-depth over raw UDS frames (bad frame type, bad JSON, invalid config, UID mismatch).
	if runtime.GOOS != "windows" {
		sockDir, _ := os.MkdirTemp("/tmp", "fdb-supproto-")
		t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
		sockPath := filepath.Join(sockDir, "p.sock")
		srv, err := NewAgentSupervisorServer(AgentSupervisorConfig{SocketPath: sockPath})
		if err != nil {
			t.Fatal(err)
		}
		sCtx, sCancel := context.WithCancel(ctx)
		doneCh := make(chan error, 1)
		go func() { doneCh <- srv.Serve(sCtx) }()
		defer func() {
			sCancel()
			_ = srv.Close()
			<-doneCh
		}()

		sendRaw := func(ft byte, payload []byte) supervisorSpawnResp {
			c, dErr := net.Dial("unix", sockPath)
			if dErr != nil {
				t.Fatalf("dial unix: %v", dErr)
			}
			defer c.Close()
			if err := writeSupervisorFrame(c, ft, payload); err != nil {
				t.Fatalf("writeSupervisorFrame: %v", err)
			}
			_, raw, err := readSupervisorFrame(c)
			if err != nil {
				t.Fatalf("readSupervisorFrame: %v", err)
			}
			var resp supervisorSpawnResp
			_ = json.Unmarshal(raw, &resp)
			return resp
		}
		if resp := sendRaw(supervisorFrameStdin, []byte("hi")); !strings.Contains(resp.Error, "expected spawn request") {
			t.Fatalf("expected bad frame type rejection, got %+v", resp)
		}
		if resp := sendRaw(supervisorFrameSpawnReq, []byte("{bad-json")); !strings.Contains(resp.Error, "invalid spawn request") {
			t.Fatalf("expected bad JSON rejection, got %+v", resp)
		}
		if resp := sendRaw(supervisorFrameSpawnReq, []byte(`{"command":""}`)); resp.Error == "" {
			t.Fatalf("expected empty command rejection")
		}
		mismatchCfg, _ := json.Marshal(ProcessConfig{
			Command:        "/bin/sh",
			RequireDualUID: true,
			AgentUID:       os.Geteuid() + 555,
		})
		if resp := sendRaw(supervisorFrameSpawnReq, mismatchCfg); !strings.Contains(resp.Error, "dual-UID") && !strings.Contains(resp.Error, "UID") {
			t.Fatalf("expected dual-UID mismatch rejection, got %+v", resp)
		}

		// Supervisor Spawn with empty socket path & invalid ProcessConfig.
		if _, err := NewSupervisorRuntime("", 10002, 10002).Spawn(ctx, DefaultProcessConfig("/bin/sh", nil, t.TempDir())); err == nil {
			t.Fatalf("expected error for empty supervisor socket path")
		}
		if _, err := NewSupervisorRuntime(sockPath, os.Geteuid(), os.Getegid()).Spawn(ctx, ProcessConfig{}); err == nil {
			t.Fatalf("expected error for invalid ProcessConfig")
		}
	}

	// 8. Failure-recovery paths: mid-stream reader errors on LocalCAS & S3 multipart, PGAdvisoryLocker poll-cancel & error session, ContainerRuntime Wait cancel & ProcessRuntime start failure.
	type errReader struct{}
	var failR io.Reader = io.MultiReader(bytes.NewReader(bytes.Repeat([]byte("z"), 20)), iotestErrReader{errors.New("stream broken")})
	_ = errReader{}
	local2, err := NewLocalCASBlobStore(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer local2.Close()
	if _, err := local2.Put(ctx, "broken/obj", failR, 100, ""); err == nil {
		t.Fatalf("expected error on broken reader in LocalCASBlobStore.Put")
	}
	mpMode = "ok"
	if _, err := s3MP.Put(ctx, "stream/mp-err.bin", io.MultiReader(bytes.NewReader(bytes.Repeat([]byte("c"), 20)), iotestErrReader{errors.New("disk read fail")}), 40, ""); err == nil {
		t.Fatalf("expected error on broken stream reader in S3 multipart Put")
	}

	// PGAdvisoryLocker fake source: TryAdvisoryLock error triggers broken Release; busy lock + ctx cancel triggers timeout.
	errSrc := &fakeAdvisorySrc{tryErr: errors.New("conn reset")}
	lErr := newPGAdvisoryLockerWithSource(errSrc, 0)
	if _, _, err := lErr.TryLock(ctx, "k1"); err == nil || !errSrc.releasedBroken {
		t.Fatalf("expected TryAdvisoryLock error and broken session release")
	}
	busySrc := &fakeAdvisorySrc{alwaysBusy: true}
	lBusy := newPGAdvisoryLockerWithSource(busySrc, 10*time.Millisecond)
	shortCtx, shortCancel := context.WithTimeout(ctx, 35*time.Millisecond)
	defer shortCancel()
	if _, err := lBusy.Lock(shortCtx, "k1"); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected DeadlineExceeded waiting on busy advisory lock, got %v", err)
	}

	// ProcessRuntime.Spawn with non-existent command fails cleanly.
	if _, err := NewProcessRuntime(os.Geteuid(), os.Getegid()).Spawn(ctx, ProcessConfig{
		Command: "/nonexistent/fdbase-missing-cmd",
		WorkDir: t.TempDir(),
	}); err == nil {
		t.Fatalf("expected ProcessRuntime.Spawn error for nonexistent binary")
	}

	// ContainerRuntime.Wait canceled context & Start error.
	if _, err := crtFail.Start(ctx, RunSpec{}); err == nil {
		t.Fatalf("expected ContainerRuntime.Start validation error")
	}
	sleepExec := CommandExecutorFunc(func(c context.Context, name string, args ...string) *exec.Cmd {
		if len(args) > 0 && args[0] == "run" {
			return exec.CommandContext(c, "/bin/sh", "-c", "sleep 5")
		}
		return exec.CommandContext(c, "/bin/sh", "-c", "exit 0")
	})
	crtSleep := NewContainerRuntime(ContainerRuntimeConfig{
		Binary:            "docker",
		Image:             "alpine:3.20",
		AllowedSpaceRoots: []string{t.TempDir()},
		CommandExecutor:   sleepExec,
	})
	hSlpC, err := crtSleep.Start(ctx, RunSpec{ID: "waitcancel", Command: "/bin/sh", Args: []string{"-c", "sleep 5"}})
	if err != nil {
		t.Fatalf("crtSleep.Start: %v", err)
	}
	wCtx, wCancel := context.WithTimeout(ctx, 40*time.Millisecond)
	defer wCancel()
	if err := crtSleep.Wait(wCtx, hSlpC); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected DeadlineExceeded on ContainerRuntime.Wait, got %v", err)
	}
	// LocalRootStorage operations on closed storage return ErrStorageClosed; List on missing/file fails cleanly.
	if err := st2.Close(); err != nil {
		t.Fatal(err)
	}
	st2.root = nil
	if _, err := st2.Read(ctx, "nested/doc.txt"); !errors.Is(err, ErrStorageClosed) {
		t.Fatalf("closed Read: %v", err)
	}
	if err := st2.WriteAtomic(ctx, "nested/doc.txt", []byte("x"), 0o600); !errors.Is(err, ErrStorageClosed) {
		t.Fatalf("closed WriteAtomic: %v", err)
	}
	if _, err := st2.Stat(ctx, "nested/doc.txt"); !errors.Is(err, ErrStorageClosed) {
		t.Fatalf("closed Stat: %v", err)
	}
	if err := st2.Delete(ctx, "nested/doc.txt"); !errors.Is(err, ErrStorageClosed) {
		t.Fatalf("closed Delete: %v", err)
	}
	if _, err := st2.List(ctx, "."); !errors.Is(err, ErrStorageClosed) {
		t.Fatalf("closed List: %v", err)
	}
	// PGAdvisoryLocker nil-key / canceled ctx & MemoryLocker canceled ctx.
	if _, _, err := NewMemoryLocker().TryLock(canceledCtx, "k"); !errors.Is(err, context.Canceled) {
		t.Fatalf("MemoryLocker canceled TryLock: %v", err)
	}
	if _, _, err := lBusy.TryLock(canceledCtx, "k"); !errors.Is(err, context.Canceled) {
		t.Fatalf("PGAdvisoryLocker canceled TryLock: %v", err)
	}
	// Empty uploadId & 500 on CreateMultipartUpload.
	s3BadMP := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/xml")
		_, _ = w.Write([]byte(`<InitiateMultipartUploadResult><UploadId></UploadId></InitiateMultipartUploadResult>`))
	}))
	defer s3BadMP.Close()
	s3EmptyUID, _ := NewS3BlobStore(S3BlobStoreConfig{
		Endpoint: s3BadMP.URL, Bucket: "b1", AccessKeyID: "ak", SecretAccessKey: "sk",
		UsePathStyle: true, AllowLoopback: true, HTTPClient: s3BadMP.Client(),
	})
	s3EmptyUID.partSizeBytes = 16
	if _, err := s3EmptyUID.Put(ctx, "mp/empty", bytes.NewReader(bytes.Repeat([]byte("e"), 40)), 40, ""); err == nil {
		t.Fatalf("expected error for empty multipart upload_id")
	}
	_ = hSlpC.KillTree()
}

type iotestErrReader struct{ err error }

func (r iotestErrReader) Read([]byte) (int, error) { return 0, r.err }

type fakeAdvisorySrc struct {
	tryErr         error
	alwaysBusy     bool
	releasedBroken bool
}

func (f *fakeAdvisorySrc) AcquireSession(context.Context) (pgAdvisorySession, error) {
	return f, nil
}
func (f *fakeAdvisorySrc) TryAdvisoryLock(context.Context, int64) (bool, error) {
	if f.tryErr != nil {
		return false, f.tryErr
	}
	return !f.alwaysBusy, nil
}
func (f *fakeAdvisorySrc) AdvisoryUnlock(context.Context, int64) (bool, error) { return true, nil }
func (f *fakeAdvisorySrc) Release(_ context.Context, broken bool) {
	if broken {
		f.releasedBroken = true
	}
}

