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
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/platform/updater"
)

func makeReleaseTarGz(t *testing.T, marker string) ([]byte, string) {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	data := []byte("#!/bin/sh\necho " + marker + "\n")
	if err := tw.WriteHeader(&tar.Header{Name: "fdbased", Mode: 0o755, Size: int64(len(data))}); err != nil {
		t.Fatal(err)
	}
	if _, err := tw.Write(data); err != nil {
		t.Fatal(err)
	}
	_ = tw.Close()
	_ = gz.Close()
	raw := buf.Bytes()
	sum := sha256.Sum256(raw)
	return raw, hex.EncodeToString(sum[:])
}

type testSigner struct {
	rootID   string
	rootPub  ed25519.PublicKey
	rootPriv ed25519.PrivateKey
	relPub   ed25519.PublicKey
	relPriv  ed25519.PrivateKey
	cert     updater.ReleaseKeyCert
}

func newTestSigner(t *testing.T, now time.Time) testSigner {
	t.Helper()
	rootPub, rootPriv, _ := ed25519.GenerateKey(rand.Reader)
	relPub, relPriv, _ := ed25519.GenerateKey(rand.Reader)
	cert, err := updater.SignKeyCert("root-14", rootPriv, updater.ReleaseKeyCert{
		KeyID:     "rel-14",
		PublicKey: hex.EncodeToString(relPub),
		NotBefore: now.Add(-time.Hour),
		NotAfter:  now.Add(60 * 24 * time.Hour),
	})
	if err != nil {
		t.Fatal(err)
	}
	return testSigner{
		rootID:   "root-14",
		rootPub:  rootPub,
		rootPriv: rootPriv,
		relPub:   relPub,
		relPriv:  relPriv,
		cert:     cert,
	}
}

func (s testSigner) signPathB(t *testing.T, cacheUpdatesDir string, seq uint64, targetVer, marker string, extraReleases map[string]updater.ReleaseInfo, revoked []string, now time.Time) (manifestPath, sigPath, archivePath string) {
	t.Helper()
	tarBytes, tarHex := makeReleaseTarGz(t, marker)
	tarFilename := "fdbase_" + targetVer + "_linux_" + runtime.GOARCH + ".tar.gz"
	releases := map[string]updater.ReleaseInfo{
		targetVer: {
			Version: targetVer,
			Artifacts: &updater.ReleaseArtifacts{
				LinuxTarball: map[string]updater.FileArtifact{
					runtime.GOARCH: {Filename: tarFilename, Size: int64(len(tarBytes)), SHA256: tarHex},
				},
			},
		},
	}
	for k, v := range extraReleases {
		releases[k] = v
	}
	m := updater.Manifest{
		SchemaVersion: updater.ManifestSchemaVersionV1,
		Seq:           seq,
		PublishedAt:   now.Add(-time.Minute),
		ExpiresAt:     now.Add(30 * 24 * time.Hour),
		SigningKeyID:  s.cert.KeyID,
		RevokedKeyIDs: revoked,
		Channels:      map[string]updater.ChannelInfo{"stable": {Latest: targetVer}},
		Releases:      releases,
	}
	mBytes, _ := json.Marshal(m)
	sigBytes, err := updater.SignManifest(mBytes, s.relPriv, s.cert, now)
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(cacheUpdatesDir, "staging", "pathb-"+targetVer)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		t.Fatal(err)
	}
	manifestPath = filepath.Join(dir, "manifest.json")
	sigPath = filepath.Join(dir, "manifest.json.sig")
	archivePath = filepath.Join(dir, tarFilename)
	_ = os.WriteFile(manifestPath, mBytes, 0o640)
	_ = os.WriteFile(sigPath, sigBytes, 0o640)
	_ = os.WriteFile(archivePath, tarBytes, 0o640)
	return manifestPath, sigPath, archivePath
}

func TestCLI_SocketActivationFlagParsesWithoutExit2(t *testing.T) {
	bin := filepath.Join(t.TempDir(), "fdbase-updater-testbin")
	buildCmd := exec.Command("go", "build", "-o", bin, ".")
	if out, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("build fdbase-updater: %v\n%s", err, string(out))
	}

	// Pass exact flags from deploy/systemd/fdbase-updater.service:12.
	// Without LISTEN_FDS, it may exit 1 (no systemd socket), but MUST NOT exit 2 ("flag provided but not defined")!
	cmd := exec.Command(bin, "--socket-activation", "--idle-timeout=30s")
	out, err := cmd.CombinedOutput()
	if strings.Contains(string(out), "flag provided but not defined") {
		t.Fatalf("CLI BUG: --socket-activation flag rejected with flag parse error:\n%s", string(out))
	}
	if exitErr, ok := err.(*exec.ExitError); ok && exitErr.ExitCode() == 2 {
		t.Fatalf("CLI BUG: exited with code 2 (flag parse failure):\n%s", string(out))
	}
}

func TestEngine_ArchivePathTOCTOUSwapDuringBackupCannotAlterExtractedBinary(t *testing.T) {
	now := time.Date(2026, 6, 25, 10, 0, 0, 0, time.UTC)
	signer := newTestSigner(t, now)

	optDir := filepath.Join(t.TempDir(), "opt")
	dataDir := filepath.Join(t.TempDir(), "data")
	updatesDir := filepath.Join(dataDir, "cache", "updates")
	oldSlot := filepath.Join(optDir, "releases", "0.3.0")
	_ = os.MkdirAll(oldSlot, 0o755)
	_ = atomicSetSymlink(filepath.Join(optDir, "current"), oldSlot)

	manifestPath, sigPath, archivePath := signer.signPathB(t, updatesDir, 101, "0.5.0", "VERIFIED-GOOD-0.5.0", nil, nil, now)
	evilTar, _ := makeReleaseTarGz(t, "EVIL-ROOT-RCE-SWAPPED")

	var bootSeq atomic.Int32
	bootSeq.Store(1)
	readyzSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if bootSeq.Load() == 1 {
			w.Header().Set("X-FDBase-Boot-Id", "boot-old")
			_, _ = w.Write([]byte(`{"status":"ok","ready":true,"version":"0.3.0"}`))
			return
		}
		w.Header().Set("X-FDBase-Boot-Id", "boot-new")
		_, _ = w.Write([]byte(`{"status":"ok","ready":true,"version":"0.5.0"}`))
	}))
	defer readyzSrv.Close()

	eng := NewEngine(EngineConfig{
		OptDir:        optDir,
		DataDir:       dataDir,
		ReadyzURL:     readyzSrv.URL,
		HealthTimeout: 3 * time.Second,
		PollInterval:  30 * time.Millisecond,
		RootKeys:      []updater.RootKey{{ID: signer.rootID, PublicKey: signer.rootPub}},
		Now:           func() time.Time { return now },
		BackupFn: func(context.Context, string) error {
			// ATTACKER (compromised UID 10001 fdbased) atomically swaps ArchivePath AFTER preflight!
			tmpEvil := archivePath + ".evil"
			if err := os.WriteFile(tmpEvil, evilTar, 0o640); err != nil {
				return err
			}
			return os.Rename(tmpEvil, archivePath)
		},
		MigrateFn: func(context.Context, string) error { return nil },
		RestartFn: func(context.Context, string) error {
			bootSeq.Store(2)
			return nil
		},
	})

	body, _ := json.Marshal(upgradeRequest{
		TargetVersion: "0.5.0",
		ManifestPath:  manifestPath,
		SigPath:       sigPath,
		ArchivePath:   archivePath,
	})
	rec := httptest.NewRecorder()
	eng.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/upgrade", bytes.NewReader(body)))
	eng.Wait()

	extractedBin, err := os.ReadFile(filepath.Join(optDir, "releases", "0.5.0", "fdbased"))
	if err != nil {
		t.Fatalf("read extracted binary: %v", err)
	}
	if strings.Contains(string(extractedBin), "EVIL-ROOT-RCE-SWAPPED") {
		t.Fatalf("SECURITY BUG (P0 ROOT TOCTOU RCE): swapped ArchivePath was extracted instead of verified root-owned copy!")
	}
	if !strings.Contains(string(extractedBin), "VERIFIED-GOOD-0.5.0") {
		t.Fatalf("expected verified binary content, got %q", string(extractedBin))
	}
}

func TestEngine_RejectsReplaySeqAndVersionDowngradeUnlessYanked(t *testing.T) {
	now := time.Date(2026, 6, 25, 10, 0, 0, 0, time.UTC)
	signer := newTestSigner(t, now)

	optDir := filepath.Join(t.TempDir(), "opt")
	dataDir := filepath.Join(t.TempDir(), "data")
	updatesDir := filepath.Join(dataDir, "cache", "updates")
	oldSlot := filepath.Join(optDir, "releases", "0.3.0")
	_ = os.MkdirAll(oldSlot, 0o755)
	_ = atomicSetSymlink(filepath.Join(optDir, "current"), oldSlot)

	var currentVer atomic.Value
	currentVer.Store("0.3.0")
	var bootCounter atomic.Int32
	bootCounter.Store(1)

	readyzSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("X-FDBase-Boot-Id", "boot-"+string(rune('0'+bootCounter.Load())))
		_, _ = w.Write([]byte(`{"status":"ok","ready":true,"version":"` + currentVer.Load().(string) + `"}`))
	}))
	defer readyzSrv.Close()

	runUpgradeReq := func(ver, mp, sp, ap string) upgradeEvent {
		eng := NewEngine(EngineConfig{
			OptDir:        optDir,
			DataDir:       dataDir,
			ReadyzURL:     readyzSrv.URL,
			HealthTimeout: 2 * time.Second,
			PollInterval:  25 * time.Millisecond,
			RootKeys:      []updater.RootKey{{ID: signer.rootID, PublicKey: signer.rootPub}},
			Now:           func() time.Time { return now },
			BackupFn:      func(context.Context, string) error { return nil },
			MigrateFn:     func(context.Context, string) error { return nil },
			RestartFn: func(context.Context, string) error {
				bootCounter.Add(1)
				currentVer.Store(ver)
				return nil
			},
		})
		body, _ := json.Marshal(upgradeRequest{
			TargetVersion: ver,
			ManifestPath:  mp,
			SigPath:       sp,
			ArchivePath:   ap,
		})
		rec := httptest.NewRecorder()
		eng.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/upgrade", bytes.NewReader(body)))
		eng.Wait()
		evs := readEventsFile(t, eng.eventsPath)
		return evs[len(evs)-1]
	}

	// 1. Upgrade 0.3.0 -> 0.5.0 with seq=100 succeeds.
	mp1, sp1, ap1 := signer.signPathB(t, updatesDir, 100, "0.5.0", "v0.5.0", nil, nil, now)
	ev1 := runUpgradeReq("0.5.0", mp1, sp1, ap1)
	if ev1.Phase != "completed" {
		t.Fatalf("expected initial upgrade to 0.5.0 to complete, got %+v", ev1)
	}

	// 2. Replaying seq=100 (same seq <= last_seen_seq) for 0.6.0 MUST be rejected!
	mpReplay, spReplay, apReplay := signer.signPathB(t, updatesDir, 100, "0.6.0", "v0.6.0", nil, nil, now)
	evReplay := runUpgradeReq("0.6.0", mpReplay, spReplay, apReplay)
	if evReplay.Phase != "failed" {
		t.Fatalf("SECURITY BUG: replaying seq=100 <= last_seen_seq=100 was NOT rejected! got %+v", evReplay)
	}

	// 3. Downgrading 0.5.0 -> 0.4.0 with higher seq=101 MUST be rejected when 0.5.0 is NOT yanked!
	mpDown, spDown, apDown := signer.signPathB(t, updatesDir, 101, "0.4.0", "v0.4.0", nil, nil, now)
	evDown := runUpgradeReq("0.4.0", mpDown, spDown, apDown)
	if evDown.Phase != "failed" {
		t.Fatalf("SECURITY BUG: version downgrade 0.5.0 -> 0.4.0 was NOT rejected! got %+v", evDown)
	}

	// 4. Downgrading 0.5.0 -> 0.4.0 with seq=102 when 0.5.0 IS yanked MUST succeed!
	mpYanked, spYanked, apYanked := signer.signPathB(t, updatesDir, 102, "0.4.0", "v0.4.0-safe", map[string]updater.ReleaseInfo{
		"0.5.0": {Version: "0.5.0", Yanked: true, YankReason: "critical CVE", SupersededBy: "0.4.0"},
	}, nil, now)
	evYanked := runUpgradeReq("0.4.0", mpYanked, spYanked, apYanked)
	if evYanked.Phase != "completed" {
		t.Fatalf("expected downgrade from yanked 0.5.0 -> 0.4.0 to succeed, got %+v", evYanked)
	}
}

func TestPickLinuxTarball_RequiresExactGOARCH(t *testing.T) {
	otherArch := "arm64"
	if runtime.GOARCH == "arm64" {
		otherArch = "amd64"
	}
	rel := updater.ReleaseInfo{
		Version: "0.5.0",
		Artifacts: &updater.ReleaseArtifacts{
			LinuxTarball: map[string]updater.FileArtifact{
				otherArch: {Filename: "fdbase_0.5.0_linux_" + otherArch + ".tar.gz", SHA256: strings.Repeat("a", 64)},
			},
		},
	}
	if art, ok := pickLinuxTarball(rel); ok {
		t.Fatalf("BUG: pickLinuxTarball selected wrong architecture %+v on %s", art, runtime.GOARCH)
	}
}

func TestWaitForReadyz_RejectsUnchangedBootIDAndEmptyOrMismatchedVersion(t *testing.T) {
	// 1. Empty version in 200 OK JSON must FAIL!
	srvEmptyVer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("X-FDBase-Boot-Id", "boot-2")
		_, _ = w.Write([]byte(`{"status":"ok","ready":true}`))
	}))
	defer srvEmptyVer.Close()

	engEmpty := NewEngine(EngineConfig{
		OptDir:        t.TempDir(),
		DataDir:       t.TempDir(),
		ReadyzURL:     srvEmptyVer.URL,
		HealthTimeout: 150 * time.Millisecond,
		PollInterval:  30 * time.Millisecond,
	})
	if err := engEmpty.waitForReadyz(context.Background(), "0.5.0"); err == nil {
		t.Fatalf("BUG: waitForReadyz accepted empty version field in readyz JSON!")
	}

	// 2. Unchanged X-FDBase-Boot-Id across upgrade restart must FAIL watchdog and trigger auto-rollback!
	now := time.Date(2026, 6, 25, 10, 0, 0, 0, time.UTC)
	signer := newTestSigner(t, now)
	optDir := filepath.Join(t.TempDir(), "opt")
	dataDir := filepath.Join(t.TempDir(), "data")
	updatesDir := filepath.Join(dataDir, "cache", "updates")
	oldSlot := filepath.Join(optDir, "releases", "0.3.0")
	_ = os.MkdirAll(oldSlot, 0o755)
	_ = atomicSetSymlink(filepath.Join(optDir, "current"), oldSlot)
	mp, sp, ap := signer.signPathB(t, updatesDir, 200, "0.5.0", "v0.5.0", nil, nil, now)

	// Always returns the SAME boot-id ("boot-draining-old"), simulating draining old process!
	srvStaleBoot := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("X-FDBase-Boot-Id", "boot-draining-old")
		_, _ = w.Write([]byte(`{"status":"ok","ready":true,"version":"0.5.0"}`))
	}))
	defer srvStaleBoot.Close()

	var restarts atomic.Int32
	engStale := NewEngine(EngineConfig{
		OptDir:        optDir,
		DataDir:       dataDir,
		ReadyzURL:     srvStaleBoot.URL,
		HealthTimeout: 200 * time.Millisecond,
		PollInterval:  30 * time.Millisecond,
		RootKeys:      []updater.RootKey{{ID: signer.rootID, PublicKey: signer.rootPub}},
		Now:           func() time.Time { return now },
		BackupFn:      func(context.Context, string) error { return nil },
		MigrateFn:     func(context.Context, string) error { return nil },
		RestartFn: func(context.Context, string) error {
			restarts.Add(1)
			return nil
		},
	})
	body, _ := json.Marshal(upgradeRequest{
		TargetVersion: "0.5.0",
		ManifestPath:  mp,
		SigPath:       sp,
		ArchivePath:   ap,
	})
	rec := httptest.NewRecorder()
	engStale.Handler().ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/v1/upgrade", bytes.NewReader(body)))
	engStale.Wait()

	if restarts.Load() < 2 {
		t.Fatalf("BUG: waitForReadyz passed on unchanged X-FDBase-Boot-Id and skipped auto-rollback! restarts=%d", restarts.Load())
	}
	if got := readLinkSafe(filepath.Join(optDir, "current")); got != oldSlot {
		t.Fatalf("expected rollback to %s, got %s", oldSlot, got)
	}
}

func TestDefaultBackup_FailsClosedWhenDSNUnset(t *testing.T) {
	t.Setenv("FDBASE_DATABASE_DIRECT_URL", "")
	t.Setenv("FDBASE_DATABASE_URL", "")
	t.Setenv("FDBASE_EXTERNAL_DB_BACKUP", "")

	eng := NewEngine(EngineConfig{
		OptDir:  t.TempDir(),
		DataDir: t.TempDir(),
	})
	if err := eng.defaultBackup(context.Background(), "0.5.0"); err == nil {
		t.Fatalf("SECURITY BUG: defaultBackup silently returned nil when PG DSN env vars are unset!")
	}
}

func TestPeerCred_NonLinuxFailsClosed(t *testing.T) {
	if runtime.GOOS == "linux" {
		t.Skip("non-Linux fail-closed check")
	}
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()
	if err := verifyUnixPeerCred(c1, defaultFDBasedUID); err == nil {
		t.Fatalf("SECURITY BUG: peercred_other.go failed open (returned nil) on %s", runtime.GOOS)
	}
}

func TestEngine_RejectsPathsOutsideUpdatesCacheAndSymlinkEscape(t *testing.T) {
	now := time.Date(2026, 6, 25, 10, 0, 0, 0, time.UTC)
	signer := newTestSigner(t, now)

	optDir := filepath.Join(t.TempDir(), "opt")
	dataDir := filepath.Join(t.TempDir(), "data")
	updatesDir := filepath.Join(dataDir, "cache", "updates")
	outsideDir := t.TempDir()

	// Place signed artifacts outside <DataDir>/cache/updates/.
	mpOut, spOut, apOut := signer.signPathB(t, outsideDir, 300, "0.5.0", "outside", nil, nil, now)
	// Also create a symlink inside updatesDir pointing outside!
	if err := os.MkdirAll(filepath.Join(updatesDir, "staging"), 0o750); err != nil {
		t.Fatal(err)
	}
	symlinkArchive := filepath.Join(updatesDir, "staging", "escape.tar.gz")
	if err := os.Symlink(apOut, symlinkArchive); err != nil {
		t.Fatal(err)
	}

	eng := NewEngine(EngineConfig{
		OptDir:    optDir,
		DataDir:   dataDir,
		RootKeys:  []updater.RootKey{{ID: signer.rootID, PublicKey: signer.rootPub}},
		Now:       func() time.Time { return now },
		BackupFn:  func(context.Context, string) error { return nil },
		MigrateFn: func(context.Context, string) error { return nil },
		RestartFn: func(context.Context, string) error { return nil },
	})

	// 1. Paths outside updatesDir rejected.
	if _, _, err := eng.verifyUpgradeInputs(upgradeRequest{
		TargetVersion: "0.5.0",
		ManifestPath:  mpOut,
		SigPath:       spOut,
		ArchivePath:   apOut,
	}, "0.3.0"); err == nil {
		t.Fatalf("SECURITY BUG: verifyUpgradeInputs accepted paths outside <DataDir>/cache/updates/")
	}

	// 2. Symlink inside updatesDir pointing outside rejected by os.OpenRoot.
	mpIn, spIn, _ := signer.signPathB(t, updatesDir, 301, "0.5.0", "inside", nil, nil, now)
	if _, _, err := eng.verifyUpgradeInputs(upgradeRequest{
		TargetVersion: "0.5.0",
		ManifestPath:  mpIn,
		SigPath:       spIn,
		ArchivePath:   symlinkArchive,
	}, "0.3.0"); err == nil {
		t.Fatalf("SECURITY BUG: verifyUpgradeInputs followed symlink escaping <DataDir>/cache/updates/")
	}
}

func TestEngine_PersistsRevokedKeyIDsAcrossRuns(t *testing.T) {
	now := time.Date(2026, 6, 25, 10, 0, 0, 0, time.UTC)
	rootPub, rootPriv, _ := ed25519.GenerateKey(rand.Reader)
	goodPub, goodPriv, _ := ed25519.GenerateKey(rand.Reader)
	badPub, badPriv, _ := ed25519.GenerateKey(rand.Reader)

	goodCert, _ := updater.SignKeyCert("root-rev", rootPriv, updater.ReleaseKeyCert{
		KeyID: "rel-good", PublicKey: hex.EncodeToString(goodPub), NotBefore: now.Add(-time.Hour), NotAfter: now.Add(48 * time.Hour),
	})
	badCert, _ := updater.SignKeyCert("root-rev", rootPriv, updater.ReleaseKeyCert{
		KeyID: "rel-compromised", PublicKey: hex.EncodeToString(badPub), NotBefore: now.Add(-time.Hour), NotAfter: now.Add(48 * time.Hour),
	})

	goodSigner := testSigner{rootID: "root-rev", rootPub: rootPub, rootPriv: rootPriv, relPub: goodPub, relPriv: goodPriv, cert: goodCert}
	badSigner := testSigner{rootID: "root-rev", rootPub: rootPub, rootPriv: rootPriv, relPub: badPub, relPriv: badPriv, cert: badCert}

	optDir := filepath.Join(t.TempDir(), "opt")
	dataDir := filepath.Join(t.TempDir(), "data")
	updatesDir := filepath.Join(dataDir, "cache", "updates")

	// 1. Good manifest revokes "rel-compromised" and persists it in root-owned state.
	mp1, sp1, ap1 := goodSigner.signPathB(t, updatesDir, 400, "0.5.0", "good", nil, []string{"rel-compromised"}, now)
	eng1 := NewEngine(EngineConfig{
		OptDir:   optDir,
		DataDir:  dataDir,
		RootKeys: []updater.RootKey{{ID: "root-rev", PublicKey: rootPub}},
		Now:      func() time.Time { return now },
	})
	_, cleanup1, err := eng1.verifyUpgradeInputs(upgradeRequest{
		TargetVersion: "0.5.0", ManifestPath: mp1, SigPath: sp1, ArchivePath: ap1,
	}, "0.3.0")
	if cleanup1 != nil {
		cleanup1()
	}
	if err != nil {
		t.Fatalf("first verification failed: %v", err)
	}

	// 2. Subsequent manifest signed by "rel-compromised" (even with higher seq=401 and empty revoked_key_ids) MUST be rejected!
	mp2, sp2, ap2 := badSigner.signPathB(t, updatesDir, 401, "0.6.0", "evil", nil, nil, now)
	eng2 := NewEngine(EngineConfig{
		OptDir:   optDir,
		DataDir:  dataDir,
		RootKeys: []updater.RootKey{{ID: "root-rev", PublicKey: rootPub}},
		Now:      func() time.Time { return now },
	})
	if _, cleanup2, err := eng2.verifyUpgradeInputs(upgradeRequest{
		TargetVersion: "0.6.0", ManifestPath: mp2, SigPath: sp2, ArchivePath: ap2,
	}, "0.5.0"); err == nil {
		if cleanup2 != nil {
			cleanup2()
		}
		t.Fatalf("SECURITY BUG: persisted revoked key 'rel-compromised' was NOT rejected on subsequent run!")
	}
}
