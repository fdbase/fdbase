package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/platform/updater"
)

func TestParseCLIArgsAndAcquireUnixListener(t *testing.T) {
	t.Setenv("FDBASE_EXTERNAL_DB_BACKUP", "true")
	cfg, err := parseCLIArgs([]string{
		"--socket=/tmp/custom.sock",
		"--opt-dir=/tmp/opt",
		"--data-dir=/tmp/data",
		"--idle-timeout=5s",
		"--health-timeout=10s",
	})
	if err != nil {
		t.Fatalf("parseCLIArgs valid: %v", err)
	}
	if cfg.socketPath != "/tmp/custom.sock" || cfg.optDir != "/tmp/opt" || !cfg.externalDBBackup || cfg.idleTimeout != 5*time.Second {
		t.Fatalf("unexpected parsed cliConfig: %+v", cfg)
	}
	if _, err := parseCLIArgs([]string{"--no-such-flag"}); err == nil {
		t.Fatalf("expected error for unknown flag")
	}

	// Socket activation required without LISTEN_PID/LISTEN_FDS must error.
	t.Setenv("LISTEN_PID", "")
	t.Setenv("LISTEN_FDS", "")
	if _, _, err := acquireUnixListener(filepath.Join(t.TempDir(), "s.sock"), true); err == nil {
		t.Fatalf("expected error when --socket-activation required without LISTEN_FDS")
	}
}

func TestPeerCredListenerRejectsUnauthorizedPeer(t *testing.T) {
	sockDir, err := os.MkdirTemp("/tmp", "fdb-peer-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	sockPath := filepath.Join(sockDir, "p.sock")

	ln, cleanup, err := acquireUnixListener(sockPath, false)
	if err != nil {
		t.Fatal(err)
	}
	defer cleanup()

	var attempts atomic.Int32
	wrapped := &peerCredListener{
		Listener:   ln,
		allowedUID: 10001,
		logger:     slog.New(slog.NewTextHandler(bytes.NewBuffer(nil), nil)),
		verifyFn: func(conn net.Conn, uid uint32) error {
			if attempts.Add(1) == 1 {
				return errors.New("unauthorized uid 9999")
			}
			return nil
		},
	}

	accepted := make(chan net.Conn, 1)
	go func() {
		c, err := wrapped.Accept()
		if err == nil {
			accepted <- c
		}
	}()

	// First connection rejected by verifier.
	c1, err := net.Dial("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	defer c1.Close()

	// Second connection accepted.
	c2, err := net.Dial("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	defer c2.Close()

	select {
	case srvConn := <-accepted:
		_ = srvConn.Close()
	case <-time.After(2 * time.Second):
		t.Fatalf("timed out waiting for authorized second connection")
	}
	if attempts.Load() < 2 {
		t.Fatalf("expected verifier called at least twice, got %d", attempts.Load())
	}
}

func TestHTTPHandlersValidationAndConflict(t *testing.T) {
	eng := NewEngine(EngineConfig{
		OptDir:  t.TempDir(),
		DataDir: t.TempDir(),
	})
	h := eng.Handler()

	// Method validation on all endpoints.
	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodPost, "/v1/status"},
		{http.MethodGet, "/v1/upgrade"},
		{http.MethodGet, "/v1/rollback"},
	} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(tc.method, tc.path, nil))
		if rec.Code != http.StatusMethodNotAllowed {
			t.Fatalf("%s %s: expected 405, got %d", tc.method, tc.path, rec.Code)
		}
	}

	// Upgrade request body validation.
	for _, body := range []string{
		`{bad-json`,
		`{}`,
		`{"target_version":"../evil"}`,
		`{"target_version":"a/b"}`,
		`{"target_version":"` + strings.Repeat("1", 65) + `"}`,
	} {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/upgrade", strings.NewReader(body)))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("body %q: expected 400, got %d", body, rec.Code)
		}
	}

	// Busy conflict on /v1/upgrade and /v1/rollback.
	eng.mu.Lock()
	eng.busy = true
	eng.activeJobID = "upg-busy"
	eng.mu.Unlock()
	if !eng.IsBusy() {
		t.Fatalf("expected IsBusy == true")
	}

	recUpg := httptest.NewRecorder()
	h.ServeHTTP(recUpg, httptest.NewRequest(http.MethodPost, "/v1/upgrade", strings.NewReader(`{"target_version":"1.2.3"}`)))
	if recUpg.Code != http.StatusConflict {
		t.Fatalf("expected 409 Conflict for busy upgrade, got %d", recUpg.Code)
	}

	recRbk := httptest.NewRecorder()
	h.ServeHTTP(recRbk, httptest.NewRequest(http.MethodPost, "/v1/rollback", strings.NewReader(`{"reason":"manual"}`)))
	if recRbk.Code != http.StatusConflict {
		t.Fatalf("expected 409 Conflict for busy rollback, got %d", recRbk.Code)
	}
}

func TestEngine_ManualRollbackHappyAndErrorPaths(t *testing.T) {
	optDir := filepath.Join(t.TempDir(), "opt")
	dataDir := filepath.Join(t.TempDir(), "data")
	avahiPath := filepath.Join(t.TempDir(), "fdbase.service")
	if err := os.WriteFile(avahiPath, []byte("<service><txt-record>version=0.5.0</txt-record></service>"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Case 1: No previous symlink -> emits failed event.
	engNoPrev := NewEngine(EngineConfig{OptDir: optDir, DataDir: dataDir})
	rec := httptest.NewRecorder()
	engNoPrev.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/rollback", strings.NewReader(`{"reason":"no prev"}`)))
	if rec.Code != http.StatusAccepted {
		t.Fatalf("expected 202 Accepted, got %d", rec.Code)
	}
	engNoPrev.Wait()
	evs := readEventsFile(t, engNoPrev.eventsPath)
	if len(evs) == 0 || evs[len(evs)-1].Phase != "failed" || !strings.Contains(evs[len(evs)-1].Message, "No previous release") {
		t.Fatalf("expected no-previous failure event, got %+v", evs)
	}

	// Setup current -> 0.5.0, previous -> 0.4.0.
	slot04 := filepath.Join(optDir, "releases", "0.4.0")
	slot05 := filepath.Join(optDir, "releases", "0.5.0")
	_ = os.MkdirAll(slot04, 0o755)
	_ = os.MkdirAll(slot05, 0o755)
	_ = atomicSetSymlink(filepath.Join(optDir, "current"), slot05)
	_ = atomicSetSymlink(filepath.Join(optDir, "previous"), slot04)

	// Case 2: Happy path rollback with Boot-Id rotation + Avahi TXT update.
	var restarted atomic.Bool
	readyzSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if !restarted.Load() {
			w.Header().Set("X-FDBase-Boot-Id", "boot-old")
			_, _ = w.Write([]byte(`{"status":"ready","version":"0.5.0"}`))
			return
		}
		w.Header().Set("X-FDBase-Boot-Id", "boot-new")
		_, _ = w.Write([]byte(`{"status":"ready","version":"0.4.0"}`))
	}))
	defer readyzSrv.Close()

	engOK := NewEngine(EngineConfig{
		OptDir:        optDir,
		DataDir:       filepath.Join(t.TempDir(), "data-ok"),
		ReadyzURL:     readyzSrv.URL,
		AvahiFile:     avahiPath,
		HealthTimeout: 2 * time.Second,
		PollInterval:  20 * time.Millisecond,
		RestartFn: func(context.Context, string) error {
			restarted.Store(true)
			return nil
		},
	})
	recOK := httptest.NewRecorder()
	engOK.Handler().ServeHTTP(recOK, httptest.NewRequest(http.MethodPost, "/v1/rollback", strings.NewReader(`{"reason":"regression"}`)))
	engOK.Wait()
	if got := readLinkSafe(filepath.Join(optDir, "current")); got != slot04 {
		t.Fatalf("expected current -> %s, got %s", slot04, got)
	}
	avahiRaw, _ := os.ReadFile(avahiPath)
	if !strings.Contains(string(avahiRaw), "<txt-record>version=0.4.0</txt-record>") {
		t.Fatalf("expected avahi version refreshed to 0.4.0, got %s", string(avahiRaw))
	}
	evsOK := readEventsFile(t, engOK.eventsPath)
	if len(evsOK) == 0 || evsOK[len(evsOK)-1].Phase != "rolled_back" || !strings.Contains(evsOK[len(evsOK)-1].Message, "regression") {
		t.Fatalf("expected rolled_back event with reason, got %+v", evsOK)
	}

	// Case 3: Rollback restart fails.
	engRestartFail := NewEngine(EngineConfig{
		OptDir:        optDir,
		DataDir:       filepath.Join(t.TempDir(), "data-rf"),
		ReadyzURL:     readyzSrv.URL,
		HealthTimeout: 200 * time.Millisecond,
		PollInterval:  20 * time.Millisecond,
		RestartFn:     func(context.Context, string) error { return errors.New("systemd failed") },
	})
	engRestartFail.runRollback(context.Background(), "rbk-rf", "")
	evsRF := readEventsFile(t, engRestartFail.eventsPath)
	if evsRF[len(evsRF)-1].Phase != "failed" || !strings.Contains(evsRF[len(evsRF)-1].Message, "restart failed") {
		t.Fatalf("expected restart failure event, got %+v", evsRF)
	}

	// Case 4: Rollback readyz check fails.
	failReadyz := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer failReadyz.Close()
	engReadyzFail := NewEngine(EngineConfig{
		OptDir:        optDir,
		DataDir:       filepath.Join(t.TempDir(), "data-rz"),
		ReadyzURL:     failReadyz.URL,
		HealthTimeout: 120 * time.Millisecond,
		PollInterval:  20 * time.Millisecond,
		RestartFn:     func(context.Context, string) error { return nil },
	})
	engReadyzFail.runRollback(context.Background(), "rbk-rz", "")
	evsRZ := readEventsFile(t, engReadyzFail.eventsPath)
	if evsRZ[len(evsRZ)-1].Phase != "failed" || !strings.Contains(evsRZ[len(evsRZ)-1].Message, "readyz check failed") {
		t.Fatalf("expected readyz check failure event, got %+v", evsRZ)
	}
}

func TestEngine_StagedPathBAndUpgradeFailureModes(t *testing.T) {
	now := time.Date(2026, 6, 25, 10, 0, 0, 0, time.UTC)

	// Helper to build Path B staged files (manifest.json, manifest.json.sig, tarball) inside <dataDir>/cache/updates/staging/<bundleID>.
	stageBundleID := func(t *testing.T, dataDir, bundleID, ver string, seq uint64, yanked bool, omitArch bool) []updater.RootKey {
		t.Helper()
		var inner bytes.Buffer
		gz := gzip.NewWriter(&inner)
		tw := tar.NewWriter(gz)
		_ = tw.WriteHeader(&tar.Header{Name: "bin", Typeflag: tar.TypeDir, Mode: 0o755})
		_ = tw.WriteHeader(&tar.Header{Name: "fdbased", Typeflag: tar.TypeReg, Mode: 0, Size: 4})
		_, _ = tw.Write([]byte("echo"))
		_ = tw.Close()
		_ = gz.Close()
		tarBytes := inner.Bytes()
		sum := sha256.Sum256(tarBytes)
		tarHex := hex.EncodeToString(sum[:])
		tarName := "fdbase_" + ver + ".tar.gz"

		rootPub, rootPriv, _ := ed25519.GenerateKey(rand.Reader)
		relPub, relPriv, _ := ed25519.GenerateKey(rand.Reader)
		cert, err := updater.SignKeyCert("root-b", rootPriv, updater.ReleaseKeyCert{
			KeyID:     "rel-b",
			PublicKey: hex.EncodeToString(relPub),
			NotBefore: now.Add(-time.Hour),
			NotAfter:  now.Add(24 * time.Hour),
		})
		if err != nil {
			t.Fatal(err)
		}
		tarMap := map[string]updater.FileArtifact{}
		if !omitArch {
			tarMap[runtime.GOARCH] = updater.FileArtifact{Filename: tarName, Size: int64(len(tarBytes)), SHA256: tarHex}
		}
		m := updater.Manifest{
			SchemaVersion: updater.ManifestSchemaVersionV1,
			Seq:           seq,
			PublishedAt:   now.Add(-time.Minute),
			ExpiresAt:     now.Add(24 * time.Hour),
			SigningKeyID:  cert.KeyID,
			Channels:      map[string]updater.ChannelInfo{"stable": {Latest: ver}},
			Releases: map[string]updater.ReleaseInfo{
				ver: {
					Version:    ver,
					Yanked:     yanked,
					YankReason: "critical CVE",
					Artifacts:  &updater.ReleaseArtifacts{LinuxTarball: tarMap},
				},
			},
		}
		mBytes, _ := json.Marshal(m)
		sigBytes, err := updater.SignManifest(mBytes, relPriv, cert, now)
		if err != nil {
			t.Fatal(err)
		}
		dir := filepath.Join(dataDir, "cache", "updates", "staging", bundleID)
		_ = os.MkdirAll(dir, 0o750)
		_ = os.WriteFile(filepath.Join(dir, "manifest.json"), mBytes, 0o640)
		_ = os.WriteFile(filepath.Join(dir, "manifest.json.sig"), sigBytes, 0o640)
		_ = os.WriteFile(filepath.Join(dir, tarName), tarBytes, 0o640)
		return []updater.RootKey{{ID: "root-b", PublicKey: rootPub}}
	}

	// Path B happy path with ExternalDBBackup + SkipBackup=true.
	optDir := filepath.Join(t.TempDir(), "opt")
	dataDir := filepath.Join(t.TempDir(), "data")
	roots := stageBundleID(t, dataDir, "bundle_01", "0.6.0", 50, false, false)

	var restartedB atomic.Bool
	readyz := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !restartedB.Load() {
			_, _ = w.Write([]byte(`{"status":"ready","version":"0.5.0","boot_id":"b1"}`))
			return
		}
		_, _ = w.Write([]byte(`{"status":"ready","version":"0.6.0","boot_id":"b2"}`))
	}))
	defer readyz.Close()

	var backupCalls atomic.Int32
	eng := NewEngine(EngineConfig{
		OptDir:           optDir,
		DataDir:          dataDir,
		ReadyzURL:        readyz.URL,
		HealthTimeout:    2 * time.Second,
		PollInterval:     20 * time.Millisecond,
		RootKeys:         roots,
		ExternalDBBackup: true,
		Now:              func() time.Time { return now },
		BackupFn:         func(context.Context, string) error { backupCalls.Add(1); return nil },
		MigrateFn:        func(context.Context, string) error { return nil },
		RestartFn:        func(context.Context, string) error { restartedB.Store(true); return nil },
	})
	eng.runUpgrade(context.Background(), "upg-b", upgradeRequest{
		TargetVersion: "0.6.0",
		BundleID:      "bundle_01",
		SkipBackup:    true,
	})
	if backupCalls.Load() != 0 {
		t.Fatalf("expected backup skipped when ExternalDBBackup+SkipBackup=true")
	}
	evs := readEventsFile(t, eng.eventsPath)
	if evs[len(evs)-1].Phase != "completed" {
		t.Fatalf("expected Path B upgrade completed, got %+v", evs)
	}

	// Path B error cases: invalid bundle_id, missing paths, yanked release, missing arch.
	if _, _, err := eng.verifyUpgradeInputs(upgradeRequest{TargetVersion: "0.7.0", BundleID: "../evil"}, ""); err == nil {
		t.Fatalf("expected invalid bundle_id error")
	}
	if _, _, err := eng.verifyUpgradeInputs(upgradeRequest{TargetVersion: "0.7.0"}, ""); err == nil {
		t.Fatalf("expected missing input paths error")
	}

	dataYanked := filepath.Join(t.TempDir(), "data-yank")
	rootsYank := stageBundleID(t, dataYanked, "b-yank", "0.7.0", 60, true, false)
	engYank := NewEngine(EngineConfig{OptDir: optDir, DataDir: dataYanked, RootKeys: rootsYank, Now: func() time.Time { return now }})
	if _, _, err := engYank.verifyUpgradeInputs(upgradeRequest{TargetVersion: "0.7.0", BundleID: "b-yank"}, ""); err == nil || !strings.Contains(err.Error(), "yanked") {
		t.Fatalf("expected yanked error, got %v", err)
	}

	dataNoArch := filepath.Join(t.TempDir(), "data-noarch")
	rootsNoArch := stageBundleID(t, dataNoArch, "b-noarch", "0.7.0", 61, false, true)
	engNoArch := NewEngine(EngineConfig{OptDir: optDir, DataDir: dataNoArch, RootKeys: rootsNoArch, Now: func() time.Time { return now }})
	if _, _, err := engNoArch.verifyUpgradeInputs(upgradeRequest{TargetVersion: "0.7.0", BundleID: "b-noarch"}, ""); err == nil || !strings.Contains(err.Error(), "no linux_tarball") {
		t.Fatalf("expected missing arch error, got %v", err)
	}

	// Failure phases in runUpgrade: BackupFn fails, MigrateFn fails, RestartFn fails (triggering autoRollback).
	for _, tc := range []struct {
		name      string
		backupErr error
		migErr    error
		restErr   error
		wantPhase string
	}{
		{"backup_fails", errors.New("disk full"), nil, nil, "failed"},
		{"migrate_fails", nil, errors.New("sql error"), nil, "failed"},
		{"restart_fails_auto_rollback_also_fails", nil, nil, errors.New("unit dead"), "failed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d := filepath.Join(t.TempDir(), "d")
			o := filepath.Join(t.TempDir(), "o")
			oldSlot := filepath.Join(o, "releases", "0.1.0")
			_ = os.MkdirAll(oldSlot, 0o755)
			_ = atomicSetSymlink(filepath.Join(o, "current"), oldSlot)
			bp, rks := buildSignedReleaseBundle(t, d, "0.2.0", now)
			e := NewEngine(EngineConfig{
				OptDir:        o,
				DataDir:       d,
				ReadyzURL:     readyz.URL,
				HealthTimeout: 200 * time.Millisecond,
				PollInterval:  20 * time.Millisecond,
				RootKeys:      rks,
				Now:           func() time.Time { return now },
				BackupFn:      func(context.Context, string) error { return tc.backupErr },
				MigrateFn:     func(context.Context, string) error { return tc.migErr },
				RestartFn:     func(context.Context, string) error { return tc.restErr },
			})
			e.runUpgrade(context.Background(), "upg-"+tc.name, upgradeRequest{TargetVersion: "0.2.0", BundlePath: bp})
			evList := readEventsFile(t, e.eventsPath)
			if evList[len(evList)-1].Phase != tc.wantPhase {
				t.Fatalf("%s: expected phase %q, got %+v", tc.name, tc.wantPhase, evList[len(evList)-1])
			}
		})
	}
}

func TestHelpers_AntiRollbackStateConfinementReadyzScrubTarPrune(t *testing.T) {
	// validateAntiRollbackAndUpgradeVersion edge cases.
	m := &updater.Manifest{
		Seq: 10,
		Releases: map[string]updater.ReleaseInfo{
			"1.0.0": {Version: "1.0.0", Yanked: true},
			"1.1.0": {Version: "1.1.0", Yanked: false},
		},
	}
	if err := validateAntiRollbackAndUpgradeVersion(m, 10, "0.9.0", "1.0.0"); !errors.Is(err, updater.ErrRollbackDetected) {
		t.Fatalf("expected seq rollback error, got %v", err)
	}
	if err := validateAntiRollbackAndUpgradeVersion(m, 5, "dev-build", "dev-build"); err == nil {
		t.Fatalf("expected already installed error for identical non-semver")
	}
	if err := validateAntiRollbackAndUpgradeVersion(m, 5, "dev-build", "1.0.0"); err != nil {
		t.Fatalf("expected non-semver upgrade allowed, got %v", err)
	}
	if err := validateAntiRollbackAndUpgradeVersion(m, 5, "1.0.0", "0.9.0"); err != nil {
		t.Fatalf("expected downgrade allowed when current version 1.0.0 is yanked, got %v", err)
	}
	if err := validateAntiRollbackAndUpgradeVersion(m, 5, "1.1.0", "1.0.0"); !errors.Is(err, updater.ErrRollbackDetected) {
		t.Fatalf("expected downgrade rejected when current version 1.1.0 is not yanked, got %v", err)
	}

	// loadUpdaterState: empty file and corrupt JSON.
	e := NewEngine(EngineConfig{DataDir: t.TempDir()})
	statePath := e.stateFilePath()
	_ = os.MkdirAll(filepath.Dir(statePath), 0o700)
	_ = os.WriteFile(statePath, []byte("   \n"), 0o600)
	if st, err := e.loadUpdaterState(); err != nil || st.LastSeenSeq != 0 {
		t.Fatalf("empty state file should load zero state, got (%+v, %v)", st, err)
	}
	_ = os.WriteFile(statePath, []byte("{corrupt"), 0o600)
	if _, err := e.loadUpdaterState(); err == nil {
		t.Fatalf("expected error on corrupt state JSON")
	}

	// openConfinedInput / readConfinedInputBytes / copyConfinedInputToRootFile edge cases.
	updatesDir := filepath.Join(t.TempDir(), "updates")
	_ = os.MkdirAll(filepath.Join(updatesDir, "sub"), 0o755)
	_ = os.WriteFile(filepath.Join(updatesDir, "sub", "small.txt"), []byte("hello world"), 0o644)
	if _, err := openConfinedInput(updatesDir, ""); err == nil {
		t.Fatalf("empty path must fail")
	}
	if _, err := openConfinedInput(updatesDir, "../outside"); err == nil {
		t.Fatalf("parent traversal must fail")
	}
	if _, err := openConfinedInput(updatesDir, "sub"); err == nil {
		t.Fatalf("directory (non-regular file) must fail")
	}
	if b, err := readConfinedInputBytes(updatesDir, "sub/small.txt", 100); err != nil || string(b) != "hello world" {
		t.Fatalf("relative confined read failed: (%q, %v)", string(b), err)
	}
	if _, err := readConfinedInputBytes(updatesDir, "sub/small.txt", 4); err == nil {
		t.Fatalf("expected cap exceeded error on readConfinedInputBytes")
	}
	if err := copyConfinedInputToRootFile(updatesDir, "sub/small.txt", filepath.Join(t.TempDir(), "dst"), 4); err == nil {
		t.Fatalf("expected cap exceeded error on copyConfinedInputToRootFile")
	}

	// isSafeSlug edge cases.
	if !isSafeSlug("bundle_01-v2.0") || isSafeSlug("") || isSafeSlug(".hidden") || isSafeSlug("a..b") || isSafeSlug("a/b") {
		t.Fatalf("unexpected isSafeSlug results")
	}

	// waitForReadyzWithBootID branches: non-JSON -> migrating -> stale boot_id -> omitted version -> wrong version -> ok.
	var step atomic.Int32
	rzSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch step.Add(1) {
		case 1:
			_, _ = w.Write([]byte("not-json"))
		case 2:
			_, _ = w.Write([]byte(`{"migrating":true}`))
		case 3:
			_, _ = w.Write([]byte(`{"boot_id":"old-boot","version":"2.0.0"}`))
		case 4:
			_, _ = w.Write([]byte(`{"boot_id":"new-boot"}`))
		case 5:
			_, _ = w.Write([]byte(`{"boot_id":"new-boot","version":"1.9.0"}`))
		default:
			_, _ = w.Write([]byte(`{"boot_id":"new-boot","version":"v2.0.0"}`))
		}
	}))
	defer rzSrv.Close()
	engRZ := NewEngine(EngineConfig{
		ReadyzURL:     rzSrv.URL,
		HealthTimeout: 3 * time.Second,
		PollInterval:  10 * time.Millisecond,
	})
	if err := engRZ.waitForReadyzWithBootID(context.Background(), "2.0.0", "old-boot"); err != nil {
		t.Fatalf("expected waitForReadyzWithBootID to converge, got %v", err)
	}
	// Empty expectedVersion returns immediately on 200.
	if err := engRZ.waitForReadyz(context.Background(), ""); err != nil {
		t.Fatalf("expected waitForReadyz with empty version to succeed, got %v", err)
	}

	// scrubUpdaterPgDSN: URI query params + keyword/value libpq string + empty error.
	if _, _, _, err := scrubUpdaterPgDSN("   "); err == nil {
		t.Fatalf("expected error on empty DSN")
	}
	safeURI, u1, p1, err := scrubUpdaterPgDSN("postgresql://127.0.0.1:5435/fdb?user=alice&password=s3cr3t&sslmode=disable")
	if err != nil || u1 != "alice" || p1 != "s3cr3t" || strings.Contains(safeURI, "s3cr3t") || strings.Contains(safeURI, "alice") {
		t.Fatalf("unexpected URI scrub: safe=%q user=%q pass=%q err=%v", safeURI, u1, p1, err)
	}
	safeKV, u2, p2, err := scrubUpdaterPgDSN(`host=127.0.0.1 port=5435 user='bob\'s' password='p\w' dbname=fdb application_name='app 1'`)
	if err != nil || u2 != "bob's" || p2 != "pw" || strings.Contains(safeKV, "password") || !strings.Contains(safeKV, "application_name='app 1'") {
		t.Fatalf("unexpected KV scrub: safe=%q user=%q pass=%q err=%v", safeKV, u2, p2, err)
	}

	// buildUpdaterPgDumpCommand with newline password uses PGPASSWORD fallback.
	cmdNL, cleanNL, err := buildUpdaterPgDumpCommand(context.Background(), "pg_dump", t.TempDir(), "/tmp/out.sql", "postgres://u:line1%0Aline2@127.0.0.1:5435/db", 10001, 10001)
	if err != nil {
		t.Fatalf("buildUpdaterPgDumpCommand newline pw: %v", err)
	}
	defer cleanNL()
	if !strings.Contains(strings.Join(cmdNL.Env, "\n"), "PGPASSWORD=line1\nline2") {
		t.Fatalf("expected PGPASSWORD fallback for newline password, env=%v", cmdNL.Env)
	}

	// defaultBackup with externalDBBackup=true vs missing DSN.
	eExt := NewEngine(EngineConfig{DataDir: t.TempDir(), ExternalDBBackup: true})
	if err := eExt.defaultBackup(context.Background(), "1.0.0"); err != nil {
		t.Fatalf("expected nil from defaultBackup with ExternalDBBackup=true, got %v", err)
	}
	t.Setenv("FDBASE_EXTERNAL_DB_BACKUP", "")
	t.Setenv("FDBASE_DATABASE_DIRECT_URL", "")
	t.Setenv("FDBASE_DATABASE_URL", "")
	eNoDSN := NewEngine(EngineConfig{DataDir: t.TempDir()})
	if err := eNoDSN.defaultBackup(context.Background(), "1.0.0"); err == nil {
		t.Fatalf("expected error from defaultBackup without DSN")
	}

	// defaultMigrate with missing binary and with executable script (success & failure).
	relDir := t.TempDir()
	if err := eNoDSN.defaultMigrate(context.Background(), relDir); err == nil {
		t.Fatalf("expected error when release binary missing")
	}
	okBin := filepath.Join(relDir, "fdbased")
	_ = os.WriteFile(okBin, []byte("#!/bin/sh\nexit 0\n"), 0o755)
	if err := eNoDSN.defaultMigrate(context.Background(), relDir); err != nil {
		t.Fatalf("expected stub fdbased --migrate-only to succeed, got %v", err)
	}
	_ = os.WriteFile(okBin, []byte("#!/bin/sh\necho bad-mig >&2\nexit 1\n"), 0o755)
	if err := eNoDSN.defaultMigrate(context.Background(), relDir); err == nil || !strings.Contains(err.Error(), "bad-mig") {
		t.Fatalf("expected error from failing stub fdbased, got %v", err)
	}

	// extractReleaseTarGz: unsafe path, disallowed symlink entry, and replacing existing destDir.
	writeTarGz := func(hdr tar.Header, body []byte) string {
		p := filepath.Join(t.TempDir(), "test.tar.gz")
		f, _ := os.Create(p)
		gz := gzip.NewWriter(f)
		tw := tar.NewWriter(gz)
		_ = tw.WriteHeader(&hdr)
		if len(body) > 0 {
			_, _ = tw.Write(body)
		}
		_ = tw.Close()
		_ = gz.Close()
		_ = f.Close()
		return p
	}
	badPathTar := writeTarGz(tar.Header{Name: "../escape", Typeflag: tar.TypeReg, Size: 1}, []byte("x"))
	if err := extractReleaseTarGz(badPathTar, filepath.Join(t.TempDir(), "out")); err == nil {
		t.Fatalf("expected unsafe tar path error")
	}
	symlinkTar := writeTarGz(tar.Header{Name: "link", Typeflag: tar.TypeSymlink, Linkname: "/etc/passwd"}, nil)
	if err := extractReleaseTarGz(symlinkTar, filepath.Join(t.TempDir(), "out")); err == nil {
		t.Fatalf("expected disallowed tar symlink entry error")
	}
	goodTar := writeTarGz(tar.Header{Name: "./fdbased", Typeflag: tar.TypeReg, Mode: 0, Size: 2}, []byte("ok"))
	existingDest := filepath.Join(t.TempDir(), "rel")
	_ = os.MkdirAll(existingDest, 0o755)
	_ = os.WriteFile(filepath.Join(existingDest, "stale.txt"), []byte("old"), 0o644)
	if err := extractReleaseTarGz(goodTar, existingDest); err != nil {
		t.Fatalf("extractReleaseTarGz over existing destDir: %v", err)
	}
	if _, err := os.Stat(filepath.Join(existingDest, "stale.txt")); !os.IsNotExist(err) {
		t.Fatalf("expected old release dir replaced cleanly")
	}

	// pruneOldReleases keeps current, previous, and newest extra slot while deleting older slots.
	pruneOpt := t.TempDir()
	for idx, ver := range []string{"0.1.0", "0.2.0", "0.3.0", "0.4.0", "0.5.0"} {
		d := filepath.Join(pruneOpt, "releases", ver)
		_ = os.MkdirAll(d, 0o755)
		ts := time.Now().Add(time.Duration(idx) * time.Minute)
		_ = os.Chtimes(d, ts, ts)
	}
	_ = atomicSetSymlink(filepath.Join(pruneOpt, "current"), filepath.Join(pruneOpt, "releases", "0.5.0"))
	_ = atomicSetSymlink(filepath.Join(pruneOpt, "previous"), filepath.Join(pruneOpt, "releases", "0.4.0"))
	pruneOldReleases(pruneOpt, 0) // no-op
	pruneOldReleases(pruneOpt, 3) // keep current (0.5.0), previous (0.4.0), and 1 newest extra (0.3.0)
	for _, kept := range []string{"0.5.0", "0.4.0", "0.3.0"} {
		if _, err := os.Stat(filepath.Join(pruneOpt, "releases", kept)); err != nil {
			t.Fatalf("expected %s retained, got %v", kept, err)
		}
	}
	for _, pruned := range []string{"0.1.0", "0.2.0"} {
		if _, err := os.Stat(filepath.Join(pruneOpt, "releases", pruned)); !os.IsNotExist(err) {
			t.Fatalf("expected %s pruned", pruned)
		}
	}
}
