package supervisor

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/ext/fitout"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestBuildPluginEnv_NetsecProxyInjectionAndTamperProtection(t *testing.T) {
	envMap, _, err := BuildPluginEnv(PluginEnvInput{
		Slug:           "ext-github",
		RuntimeDir:     "/tmp/rt",
		DataDir:        "/tmp/rt/data",
		TmpDir:         "/tmp/rt/tmp",
		WireToken:      "tok-secret-123",
		WireURL:        "ws://fdbase:8080/api/v1/ext/wire/ws",
		NetsecProxyURL: "http://fdbase:8081",
	})
	if err != nil {
		t.Fatalf("BuildPluginEnv: %v", err)
	}
	wantProxy := "http://ext-github:tok-secret-123@fdbase:8081"
	for _, k := range []string{"HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"} {
		if got := envMap[k]; got != wantProxy {
			t.Fatalf("%s = %q, want %q", k, got, wantProxy)
		}
	}
	if _, err := url.Parse(envMap["HTTP_PROXY"]); err != nil {
		t.Fatalf("invalid HTTP_PROXY URL: %v", err)
	}
	if !strings.Contains(envMap["NO_PROXY"], "fdbase") || !strings.Contains(envMap["NO_PROXY"], "127.0.0.1") {
		t.Fatalf("unexpected NO_PROXY: %q", envMap["NO_PROXY"])
	}

	// Attempting to override HTTP_PROXY via ExtraEnv when netsec proxy is active must fail-closed.
	_, _, err = BuildPluginEnv(PluginEnvInput{
		Slug:           "ext-github",
		RuntimeDir:     "/tmp/rt",
		DataDir:        "/tmp/rt/data",
		TmpDir:         "/tmp/rt/tmp",
		WireToken:      "tok-secret-123",
		NetsecProxyURL: "http://fdbase:8081",
		ExtraEnv:       map[string]string{"HTTP_PROXY": "http://evil:9999"},
	})
	if !errors.Is(err, ErrForbiddenEnvLeak) {
		t.Fatalf("expected ErrForbiddenEnvLeak when overriding HTTP_PROXY, got %v", err)
	}
}

func TestDynamicUIDAllocator_SlotsAndPrivate0700Dirs(t *testing.T) {
	alloc := NewDynamicUIDAllocator(100000, 2)
	u1, g1, s1, err := alloc.Allocate("ext-alpha")
	if err != nil || u1 != 100000 || g1 != 100000 || s1 != 0 {
		t.Fatalf("slot 0 mismatch: %d/%d slot=%d err=%v", u1, g1, s1, err)
	}
	u1b, _, s1b, err := alloc.Allocate("ext-alpha")
	if err != nil || u1b != 100000 || s1b != 0 {
		t.Fatalf("idempotent slot mismatch: %d slot=%d err=%v", u1b, s1b, err)
	}
	u2, _, s2, err := alloc.Allocate("ext-beta")
	if err != nil || u2 != 100001 || s2 != 1 {
		t.Fatalf("slot 1 mismatch: %d slot=%d err=%v", u2, s2, err)
	}
	if _, _, _, err := alloc.Allocate("ext-gamma"); !errors.Is(err, ErrDynamicUIDExhausted) {
		t.Fatalf("expected ErrDynamicUIDExhausted, got %v", err)
	}
	alloc.Release("ext-alpha")
	u3, _, s3, err := alloc.Allocate("ext-gamma")
	if err != nil || u3 != 100000 || s3 != 0 {
		t.Fatalf("reused slot 0 mismatch: %d slot=%d err=%v", u3, s3, err)
	}

	tmp := t.TempDir()
	baseDir := filepath.Join(tmp, "ext-gamma")
	rtDir := filepath.Join(baseDir, "runtime")
	dataDir := filepath.Join(rtDir, "data")
	tmpDir := filepath.Join(rtDir, "tmp")
	if err := ensurePluginDirPermissionsWithMode(baseDir, "", rtDir, dataDir, tmpDir, os.Getuid(), os.Getgid(), true); err != nil {
		t.Fatalf("ensurePluginDirPermissionsWithMode: %v", err)
	}
	for _, d := range []string{rtDir, dataDir, tmpDir} {
		fi, err := os.Stat(d)
		if err != nil {
			t.Fatalf("stat %s: %v", d, err)
		}
		if fi.Mode().Perm() != 0o700 {
			t.Fatalf("expected 0700 on %s, got %#o", d, fi.Mode().Perm())
		}
	}
}

func TestRingBuffer_Bounded64KiB(t *testing.T) {
	rb := NewRingBuffer(64)
	if _, err := rb.Write([]byte("0123456789")); err != nil {
		t.Fatalf("write 1: %v", err)
	}
	if rb.String() != "0123456789" || rb.Truncated() {
		t.Fatalf("unexpected initial state: %q truncated=%v", rb.String(), rb.Truncated())
	}
	payload := strings.Repeat("A", 50) + "TAIL_MARKER_1234567890"
	if _, err := rb.Write([]byte(payload)); err != nil {
		t.Fatalf("write 2: %v", err)
	}
	got := rb.String()
	if len(got) != 64 || !rb.Truncated() || !strings.HasSuffix(got, "TAIL_MARKER_1234567890") {
		t.Fatalf("unexpected wrapped ringbuf: len=%d truncated=%v got=%q", len(got), rb.Truncated(), got)
	}
}

func buildVersionedScriptPackage(t *testing.T, kp *fitout.KeyPair, slug, version, script string) []byte {
	t.Helper()
	m := extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "ext." + slug,
		Slug:          slug,
		Version:       version,
		Name:          map[string]string{"en": slug},
		Description:   map[string]string{"en": "test script plugin"},
		License:       "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:      extsdk.TierSidecar,
			Transport: extsdk.TransportReverseWS,
			Endpoint:  "ws://127.0.0.1:8080/api/v1/ext/wire/ws",
		},
	}
	mRaw, err := json.Marshal(m)
	if err != nil {
		t.Fatalf("marshal manifest: %v", err)
	}
	pkgMeta, _ := json.Marshal(PackageMetadata{
		OS:         runtime.GOOS,
		Arch:       runtime.GOARCH,
		Entrypoint: "bin/plugin",
	})
	return buildTestPackageBytes(t, kp, map[string][]byte{
		ManifestFileName:    mRaw,
		PackageMetaFileName: pkgMeta,
		"bin/plugin":        []byte(script),
	})
}

func TestSupervisor_DefaultsMaxRestartAttemptsAndDiagnosticsAndRollback(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("unix shell script plugin test")
	}
	kp, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	dir := t.TempDir()
	sup := New(Config{
		PluginsDir:       dir,
		LocalExecEnabled: true,
		RequireDualUID:   false,
	})
	defer sup.Close(context.Background())

	if sup.cfg.MaxRestartAttempts != DefaultMaxRestartAttempts {
		t.Fatalf("expected default MaxRestartAttempts=%d, got %d", DefaultMaxRestartAttempts, sup.cfg.MaxRestartAttempts)
	}

	scriptV1 := "#!/bin/sh\necho 'hello-stdout-v1'\necho 'hello-stderr-v1' >&2\ntrap 'exit 0' TERM INT\nsleep 30\n"
	archV1 := buildVersionedScriptPackage(t, kp, "ext-roll", "1.0.0", scriptV1)
	st1, err := sup.InstallFromStream(context.Background(), bytes.NewReader(archV1), InstallOptions{AutoStart: true})
	if err != nil {
		t.Fatalf("install v1: %v", err)
	}
	if st1.Version != "1.0.0" || st1.RollbackAvailable {
		t.Fatalf("unexpected v1 status: %+v", st1)
	}

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		diag, err := sup.Diagnostics("ext-roll")
		if err == nil && strings.Contains(diag.StdoutTail, "hello-stdout-v1") && strings.Contains(diag.StderrTail, "hello-stderr-v1") {
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	diag, err := sup.Diagnostics("ext-roll")
	if err != nil {
		t.Fatalf("Diagnostics: %v", err)
	}
	if !strings.Contains(diag.StdoutTail, "hello-stdout-v1") || !strings.Contains(diag.StderrTail, "hello-stderr-v1") {
		t.Fatalf("expected captured stdout/stderr in ring buffer, got stdout=%q stderr=%q", diag.StdoutTail, diag.StderrTail)
	}

	// Upgrade to v2.0.0 -> preserves v1.0.0 in prev/.
	scriptV2 := "#!/bin/sh\necho 'hello-stdout-v2'\ntrap 'exit 0' TERM INT\nsleep 30\n"
	archV2 := buildVersionedScriptPackage(t, kp, "ext-roll", "2.0.0", scriptV2)
	st2, err := sup.InstallFromStream(context.Background(), bytes.NewReader(archV2), InstallOptions{AutoStart: true})
	if err != nil {
		t.Fatalf("install v2: %v", err)
	}
	if st2.Version != "2.0.0" || !st2.RollbackAvailable || st2.PreviousVersion != "1.0.0" {
		t.Fatalf("expected rollback available to 1.0.0, got %+v", st2)
	}
	if _, err := os.Stat(filepath.Join(dir, "ext-roll", "prev", "bin", "plugin")); err != nil {
		t.Fatalf("expected preserved prev binary revision: %v", err)
	}

	// Atomic rollback back to v1.0.0.
	stBack, err := sup.Rollback(context.Background(), "ext-roll")
	if err != nil {
		t.Fatalf("Rollback: %v", err)
	}
	if stBack.Version != "1.0.0" || stBack.State != StateRunning {
		t.Fatalf("expected running v1.0.0 after rollback, got %+v", stBack)
	}
}

type mockDelegatedHandle struct {
	onTerm func()
	onKill func()
}

var _ drivers.ProcessHandle = (*mockDelegatedHandle)(nil)

func (m *mockDelegatedHandle) PID() int              { return 4242 }
func (m *mockDelegatedHandle) Stdin() io.WriteCloser { return nopWriteCloser{} }
func (m *mockDelegatedHandle) Stdout() io.ReadCloser { return io.NopCloser(strings.NewReader("")) }
func (m *mockDelegatedHandle) Stderr() io.ReadCloser { return io.NopCloser(strings.NewReader("")) }
func (m *mockDelegatedHandle) Wait() error           { return nil }
func (m *mockDelegatedHandle) TerminateTree() error {
	if m.onTerm != nil {
		m.onTerm()
	}
	return nil
}
func (m *mockDelegatedHandle) KillTree() error {
	if m.onKill != nil {
		m.onKill()
	}
	return nil
}

type nopWriteCloser struct{}

func (nopWriteCloser) Write(p []byte) (int, error) { return len(p), nil }
func (nopWriteCloser) Close() error                { return nil }

func TestDelegatedProcess_GracefulSIGTERM_BeforeSIGKILL(t *testing.T) {
	done := make(chan struct{})
	var termCalled, killCalled atomic.Int32
	h := &mockDelegatedHandle{
		onTerm: func() {
			termCalled.Add(1)
			close(done)
		},
		onKill: func() { killCalled.Add(1) },
	}
	dp := &delegatedProcess{handle: h, doneCh: done}
	if err := dp.TerminateGroup(500 * time.Millisecond); err != nil {
		t.Fatalf("TerminateGroup: %v", err)
	}
	if termCalled.Load() != 1 || killCalled.Load() != 0 {
		t.Fatalf("expected 1 SIGTERM and 0 SIGKILL, got term=%d kill=%d", termCalled.Load(), killCalled.Load())
	}

	done2 := make(chan struct{})
	var termCalled2, killCalled2 atomic.Int32
	h2 := &mockDelegatedHandle{
		onTerm: func() { termCalled2.Add(1) },
		onKill: func() {
			killCalled2.Add(1)
			close(done2)
		},
	}
	dp2 := &delegatedProcess{handle: h2, doneCh: done2}
	if err := dp2.TerminateGroup(40 * time.Millisecond); err != nil {
		t.Fatalf("TerminateGroup escalate: %v", err)
	}
	if termCalled2.Load() != 1 || killCalled2.Load() != 1 {
		t.Fatalf("expected 1 SIGTERM and 1 SIGKILL after grace, got term=%d kill=%d", termCalled2.Load(), killCalled2.Load())
	}
}
