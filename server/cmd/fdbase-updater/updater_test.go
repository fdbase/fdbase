package main

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/platform/updater"
)

func buildSignedReleaseBundle(t *testing.T, dataDir, targetVer string, now time.Time) (bundlePath string, roots []updater.RootKey) {
	t.Helper()
	// Create an inner linux release tar.gz containing a dummy fdbased binary and web/dist marker.
	var innerTar bytes.Buffer
	gz := gzip.NewWriter(&innerTar)
	tw := tar.NewWriter(gz)
	writeEntry := func(name string, mode int64, data []byte) {
		if err := tw.WriteHeader(&tar.Header{Name: name, Mode: mode, Size: int64(len(data))}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	writeEntry("fdbased", 0o755, []byte("#!/bin/sh\necho "+targetVer+"\n"))
	writeEntry("web/dist/index.html", 0o644, []byte("<html>"+targetVer+"</html>"))
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	tarBytes := innerTar.Bytes()
	tarSum := sha256.Sum256(tarBytes)
	tarHex := hex.EncodeToString(tarSum[:])
	tarFilename := "fdbase_" + targetVer + "_linux_" + runtime.GOARCH + ".tar.gz"

	rootPub, rootPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	relPub, relPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := updater.SignKeyCert("root-upd-1", rootPriv, updater.ReleaseKeyCert{
		KeyID:     "rel-upd-1",
		PublicKey: hex.EncodeToString(relPub),
		NotBefore: now.Add(-time.Hour),
		NotAfter:  now.Add(60 * 24 * time.Hour),
	})
	if err != nil {
		t.Fatal(err)
	}

	m := updater.Manifest{
		SchemaVersion: updater.ManifestSchemaVersionV1,
		Seq:           100,
		PublishedAt:   now.Add(-time.Minute),
		ExpiresAt:     now.Add(30 * 24 * time.Hour),
		SigningKeyID:  cert.KeyID,
		Channels:      map[string]updater.ChannelInfo{"stable": {Latest: targetVer}},
		Releases: map[string]updater.ReleaseInfo{
			targetVer: {
				Version:       targetVer,
				MigrationRisk: updater.MigrationRiskBackupRecommended,
				Artifacts: &updater.ReleaseArtifacts{
					LinuxTarball: map[string]updater.FileArtifact{
						runtime.GOARCH: {
							Filename: tarFilename,
							Size:     int64(len(tarBytes)),
							SHA256:   tarHex,
						},
					},
				},
			},
		},
	}
	mBytes, _ := json.Marshal(m)
	sigBytes, err := updater.SignManifest(mBytes, relPriv, cert, now)
	if err != nil {
		t.Fatal(err)
	}

	bundleDir := filepath.Join(dataDir, "cache", "updates", "staging")
	if err := os.MkdirAll(bundleDir, 0o750); err != nil {
		t.Fatal(err)
	}
	bundlePath = filepath.Join(bundleDir, "fdbase-"+targetVer+".fdbpkg")
	f, err := os.Create(bundlePath)
	if err != nil {
		t.Fatal(err)
	}
	if err := updater.CreateOfflineBundle(f, mBytes, sigBytes, map[string][]byte{
		tarFilename: tarBytes,
	}); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	_ = f.Close()
	return bundlePath, []updater.RootKey{{ID: "root-upd-1", PublicKey: rootPub}}
}

func readEventsFile(t *testing.T, path string) []upgradeEvent {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read events file: %v", err)
	}
	var out []upgradeEvent
	sc := bufio.NewScanner(bytes.NewReader(raw))
	for sc.Scan() {
		var ev upgradeEvent
		if err := json.Unmarshal(sc.Bytes(), &ev); err == nil {
			out = append(out, ev)
		}
	}
	return out
}

func TestEngine_HappyPathAtomicSymlinkAndEvents(t *testing.T) {
	now := time.Date(2026, 6, 25, 10, 0, 0, 0, time.UTC)
	optDir := filepath.Join(t.TempDir(), "opt-fdbase")
	dataDir := filepath.Join(t.TempDir(), "var-lib-fdbase")
	bundlePath, roots := buildSignedReleaseBundle(t, dataDir, "0.5.0", now)
	oldSlot := filepath.Join(optDir, "releases", "0.3.0")
	if err := os.MkdirAll(oldSlot, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := atomicSetSymlink(filepath.Join(optDir, "current"), oldSlot); err != nil {
		t.Fatal(err)
	}

	readyzSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"ready","version":"0.5.0"}`))
	}))
	defer readyzSrv.Close()

	var backupCalled, migrateCalled, restartCalled atomic.Int32
	eng := NewEngine(EngineConfig{
		OptDir:        optDir,
		DataDir:       dataDir,
		ReadyzURL:     readyzSrv.URL,
		HealthTimeout: 5 * time.Second,
		PollInterval:  50 * time.Millisecond,
		RootKeys:      roots,
		Now:           func() time.Time { return now },
		BackupFn: func(context.Context, string) error {
			backupCalled.Add(1)
			return nil
		},
		MigrateFn: func(context.Context, string) error {
			migrateCalled.Add(1)
			return nil
		},
		RestartFn: func(context.Context, string) error {
			restartCalled.Add(1)
			return nil
		},
	})

	reqBody, _ := json.Marshal(upgradeRequest{
		TargetVersion: "0.5.0",
		BundlePath:    bundlePath,
	})
	rec := httptest.NewRecorder()
	eng.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/upgrade", bytes.NewReader(reqBody)))
	if rec.Code != http.StatusAccepted {
		t.Fatalf("expected 202 Accepted, got %d: %s", rec.Code, rec.Body.String())
	}
	eng.Wait()

	if backupCalled.Load() != 1 || migrateCalled.Load() != 1 || restartCalled.Load() != 1 {
		t.Fatalf("expected backup/migrate/restart each called once, got %d/%d/%d",
			backupCalled.Load(), migrateCalled.Load(), restartCalled.Load())
	}

	wantNew := filepath.Join(optDir, "releases", "0.5.0")
	if got := readLinkSafe(filepath.Join(optDir, "current")); got != wantNew {
		t.Fatalf("expected current symlink -> %s, got %s", wantNew, got)
	}
	if got := readLinkSafe(filepath.Join(optDir, "previous")); got != oldSlot {
		t.Fatalf("expected previous symlink -> %s, got %s", oldSlot, got)
	}

	events := readEventsFile(t, eng.eventsPath)
	if len(events) == 0 || events[len(events)-1].Phase != "completed" {
		t.Fatalf("expected terminal completed event, got %+v", events)
	}
}

func TestEngine_WatchdogFailureAutoRollsBackAtomically(t *testing.T) {
	now := time.Date(2026, 6, 25, 10, 0, 0, 0, time.UTC)
	optDir := filepath.Join(t.TempDir(), "opt-fdbase")
	dataDir := filepath.Join(t.TempDir(), "var-lib-fdbase")
	bundlePath, roots := buildSignedReleaseBundle(t, dataDir, "0.5.0", now)
	oldSlot := filepath.Join(optDir, "releases", "0.3.0")
	_ = os.MkdirAll(oldSlot, 0o755)
	_ = atomicSetSymlink(filepath.Join(optDir, "current"), oldSlot)

	var restarts atomic.Int32
	// Readyz returns 503 on first restart (new broken binary), then 200 after rollback restart!
	readyzSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if restarts.Load() <= 1 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"status":"ready","version":"0.3.0"}`))
	}))
	defer readyzSrv.Close()

	eng := NewEngine(EngineConfig{
		OptDir:        optDir,
		DataDir:       dataDir,
		ReadyzURL:     readyzSrv.URL,
		HealthTimeout: 250 * time.Millisecond,
		PollInterval:  40 * time.Millisecond,
		RootKeys:      roots,
		Now:           func() time.Time { return now },
		BackupFn:      func(context.Context, string) error { return nil },
		MigrateFn:     func(context.Context, string) error { return nil },
		RestartFn: func(context.Context, string) error {
			restarts.Add(1)
			return nil
		},
	})

	reqBody, _ := json.Marshal(upgradeRequest{
		TargetVersion: "0.5.0",
		BundlePath:    bundlePath,
	})
	rec := httptest.NewRecorder()
	eng.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/upgrade", bytes.NewReader(reqBody)))
	if rec.Code != http.StatusAccepted {
		t.Fatalf("expected 202 Accepted, got %d", rec.Code)
	}
	eng.Wait()

	if restarts.Load() != 2 {
		t.Fatalf("expected 2 restarts (upgrade + auto-rollback), got %d", restarts.Load())
	}
	// Current symlink MUST be restored back to oldSlot!
	if got := readLinkSafe(filepath.Join(optDir, "current")); got != oldSlot {
		t.Fatalf("expected current symlink rolled back to %s, got %s", oldSlot, got)
	}
	events := readEventsFile(t, eng.eventsPath)
	if len(events) == 0 || events[len(events)-1].Phase != "rolled_back" {
		t.Fatalf("expected terminal rolled_back event, got %+v", events)
	}
}

func TestEngine_RejectsUntrustedBundleBeforeTouchingDisk(t *testing.T) {
	now := time.Date(2026, 6, 25, 10, 0, 0, 0, time.UTC)
	optDir := filepath.Join(t.TempDir(), "opt-fdbase")
	dataDir := filepath.Join(t.TempDir(), "var-lib-fdbase")
	bundlePath, _ := buildSignedReleaseBundle(t, dataDir, "0.5.0", now)
	// Use a DIFFERENT root key so independent verification MUST fail!
	otherRootPub, _, _ := ed25519.GenerateKey(rand.Reader)
	var backupCalled atomic.Int32
	eng := NewEngine(EngineConfig{
		OptDir:   optDir,
		DataDir:  dataDir,
		RootKeys: []updater.RootKey{{ID: "root-upd-1", PublicKey: otherRootPub}},
		Now:      func() time.Time { return now },
		BackupFn: func(context.Context, string) error {
			backupCalled.Add(1)
			return nil
		},
		MigrateFn: func(context.Context, string) error { return nil },
		RestartFn: func(context.Context, string) error { return nil },
	})

	reqBody, _ := json.Marshal(upgradeRequest{
		TargetVersion: "0.5.0",
		BundlePath:    bundlePath,
	})
	rec := httptest.NewRecorder()
	eng.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/upgrade", bytes.NewReader(reqBody)))
	eng.Wait()

	if backupCalled.Load() != 0 {
		t.Fatalf("expected untrusted bundle to fail before Phase 1 backup")
	}
	if _, err := os.Stat(filepath.Join(optDir, "releases", "0.5.0")); !os.IsNotExist(err) {
		t.Fatalf("expected untrusted bundle NOT to create release directory on disk")
	}
	events := readEventsFile(t, eng.eventsPath)
	if len(events) == 0 || events[len(events)-1].Phase != "failed" || !strings.Contains(events[len(events)-1].Message, "Preflight verification rejected") {
		t.Fatalf("expected preflight verification failure event, got %+v", events)
	}
}

func TestDaemon_UnixSocketStatusAndIdleAutoExit(t *testing.T) {
	sockDir, err := os.MkdirTemp("/tmp", "fdb-updd-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	sockPath := filepath.Join(sockDir, "u.sock")

	ln, cleanup, err := acquireUnixListener(sockPath, false)
	if err != nil {
		t.Fatalf("acquireUnixListener: %v", err)
	}
	defer cleanup()

	done := make(chan error, 1)
	go func() {
		done <- runDaemon(context.Background(), ln, EngineConfig{
			OptDir:           t.TempDir(),
			DataDir:          t.TempDir(),
			PeerCredVerifier: func(net.Conn, uint32) error { return nil },
		}, 200*time.Millisecond, nil)
	}()

	client := &http.Client{
		Timeout: 2 * time.Second,
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", sockPath)
			},
		},
	}
	resp, err := client.Get("http://fdbase-updater/v1/status")
	if err != nil {
		t.Fatalf("GET /v1/status over unix socket: %v", err)
	}
	var st statusResponse
	if err := json.NewDecoder(resp.Body).Decode(&st); err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()
	if !st.Running || st.Busy {
		t.Fatalf("unexpected daemon status: %+v", st)
	}

	// Daemon must auto-exit cleanly after idleTimeout (200ms).
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("runDaemon returned error: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("expected fdbase-updater to auto-exit after idle timeout")
	}
}

func TestReleaseLayoutNormalization_BinAndRootAndTarZst(t *testing.T) {
	// 1. Production tarball placing binaries under bin/ -> both <dest>/bin/<name> and <dest>/<name> exist (0755).
	var rawTar bytes.Buffer
	tw := tar.NewWriter(&rawTar)
	for _, entry := range []struct {
		name string
		data string
	}{
		{"bin/fdbased", "#!/bin/sh\necho migrate-ok\n"},
		{"bin/fdbase", "#!/bin/sh\necho cli-ok\n"},
	} {
		if err := tw.WriteHeader(&tar.Header{Name: entry.name, Mode: 0o755, Size: int64(len(entry.data))}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write([]byte(entry.data)); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}

	archivePath := filepath.Join(t.TempDir(), "release.tar.gz")
	if zstdBin, err := exec.LookPath("zstd"); err == nil {
		archivePath = filepath.Join(t.TempDir(), "release.tar.zst")
		cmd := exec.Command(zstdBin, "-3", "--check", "-c")
		cmd.Stdin = bytes.NewReader(rawTar.Bytes())
		zstBytes, cErr := cmd.Output()
		if cErr != nil {
			t.Fatalf("zstd compress: %v", cErr)
		}
		if err := os.WriteFile(archivePath, zstBytes, 0o644); err != nil {
			t.Fatal(err)
		}
	} else {
		var gzBuf bytes.Buffer
		gz := gzip.NewWriter(&gzBuf)
		_, _ = gz.Write(rawTar.Bytes())
		_ = gz.Close()
		if err := os.WriteFile(archivePath, gzBuf.Bytes(), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	destBinLayout := filepath.Join(t.TempDir(), "releases", "0.9.0")
	if err := extractReleaseTarGz(archivePath, destBinLayout); err != nil {
		t.Fatalf("extractReleaseTarGz (bin/ layout): %v", err)
	}
	for _, p := range []string{
		filepath.Join(destBinLayout, "bin", "fdbased"),
		filepath.Join(destBinLayout, "fdbased"),
		filepath.Join(destBinLayout, "bin", "fdbase"),
		filepath.Join(destBinLayout, "fdbase"),
	} {
		st, err := os.Stat(p)
		if err != nil {
			t.Fatalf("expected normalized binary at %s: %v", p, err)
		}
		if st.Mode().Perm()&0o111 == 0 {
			t.Fatalf("expected executable permissions on %s, got %v", p, st.Mode().Perm())
		}
	}
	migBin, err := resolveReleaseMigrateBinary(destBinLayout)
	if err != nil || migBin != filepath.Join(destBinLayout, "bin", "fdbased") {
		t.Fatalf("expected resolveReleaseMigrateBinary -> <dir>/bin/fdbased, got %q err=%v", migBin, err)
	}

	// 2. Root-layout tarball placing fdbased at root -> <dest>/bin/fdbased is also populated for systemd ExecStart!
	var rootTarGz bytes.Buffer
	gz := gzip.NewWriter(&rootTarGz)
	tw2 := tar.NewWriter(gz)
	script := []byte("#!/bin/sh\necho root-ok\n")
	if err := tw2.WriteHeader(&tar.Header{Name: "fdbased", Mode: 0o755, Size: int64(len(script))}); err != nil {
		t.Fatal(err)
	}
	_, _ = tw2.Write(script)
	_ = tw2.Close()
	_ = gz.Close()
	rootArchive := filepath.Join(t.TempDir(), "root-layout.tar.gz")
	if err := os.WriteFile(rootArchive, rootTarGz.Bytes(), 0o644); err != nil {
		t.Fatal(err)
	}
	destRootLayout := filepath.Join(t.TempDir(), "releases", "0.9.1")
	if err := extractReleaseTarGz(rootArchive, destRootLayout); err != nil {
		t.Fatalf("extractReleaseTarGz (root layout): %v", err)
	}
	if _, err := os.Stat(filepath.Join(destRootLayout, "bin", "fdbased")); err != nil {
		t.Fatalf("expected systemd ExecStart binary <dest>/bin/fdbased normalized from root layout: %v", err)
	}
}

func TestEngine_CompanionSupervisorServicesRestartOnUpgradeAndRollback(t *testing.T) {
	now := time.Date(2026, 6, 25, 10, 0, 0, 0, time.UTC)
	optDir := filepath.Join(t.TempDir(), "opt-fdbase")
	dataDir := filepath.Join(t.TempDir(), "var-lib-fdbase")
	bundlePath, roots := buildSignedReleaseBundle(t, dataDir, "0.5.0", now)
	oldSlot := filepath.Join(optDir, "releases", "0.3.0")
	if err := os.MkdirAll(oldSlot, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := atomicSetSymlink(filepath.Join(optDir, "current"), oldSlot); err != nil {
		t.Fatal(err)
	}

	var curReadyVer atomic.Value
	curReadyVer.Store("0.5.0")
	var bootCounter atomic.Int32
	readyzSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ver := curReadyVer.Load().(string)
		bid := "boot-" + ver + "-" + string(rune('0'+bootCounter.Load()))
		w.Header().Set("X-FDBase-Boot-Id", bid)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"ready","version":"` + ver + `","boot_id":"` + bid + `"}`))
	}))
	defer readyzSrv.Close()

	var mu sync.Mutex
	var restartedUnits []string
	eng := NewEngine(EngineConfig{
		OptDir:            optDir,
		DataDir:           dataDir,
		ReadyzURL:         readyzSrv.URL,
		ServiceName:       "fdbased.service",
		CompanionServices: []string{"fdbase-agent-supervisor.service", "fdbase-plugin-supervisor.service"},
		HealthTimeout:     5 * time.Second,
		PollInterval:      40 * time.Millisecond,
		RootKeys:          roots,
		Now:               func() time.Time { return now },
		BackupFn:          func(context.Context, string) error { return nil },
		MigrateFn:         func(context.Context, string) error { return nil },
		RestartFn: func(_ context.Context, unit string) error {
			mu.Lock()
			restartedUnits = append(restartedUnits, unit)
			mu.Unlock()
			if unit == "fdbased.service" {
				bootCounter.Add(1)
			}
			return nil
		},
	})

	// 1. Upgrade restarts fdbased + both companion supervisors.
	reqBody, _ := json.Marshal(upgradeRequest{TargetVersion: "0.5.0", BundlePath: bundlePath})
	rec := httptest.NewRecorder()
	eng.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/upgrade", bytes.NewReader(reqBody)))
	eng.Wait()

	mu.Lock()
	gotUpgradeRestarts := strings.Join(restartedUnits, ",")
	restartedUnits = nil
	mu.Unlock()
	wantOrder := "fdbased.service,fdbase-agent-supervisor.service,fdbase-plugin-supervisor.service"
	if gotUpgradeRestarts != wantOrder {
		t.Fatalf("expected upgrade restarts %q, got %q", wantOrder, gotUpgradeRestarts)
	}

	// 2. Manual /v1/rollback ALSO restarts fdbased + both companion supervisors onto restored 0.3.0 slot.
	curReadyVer.Store("0.3.0")
	recRB := httptest.NewRecorder()
	eng.Handler().ServeHTTP(recRB, httptest.NewRequest(http.MethodPost, "/v1/rollback", bytes.NewReader([]byte(`{"reason":"test"}`))))
	eng.Wait()

	mu.Lock()
	gotRollbackRestarts := strings.Join(restartedUnits, ",")
	mu.Unlock()
	if gotRollbackRestarts != wantOrder {
		t.Fatalf("expected rollback restarts %q, got %q", wantOrder, gotRollbackRestarts)
	}
}
