package ops

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/platform/ha"
	"github.com/realchendahuang/fdbase/server/internal/platform/updater"
)

type stubVerifiedFetcher struct {
	mu     sync.Mutex
	calls  int
	result *updater.FetchResult
	err    error
}

func (f *stubVerifiedFetcher) Fetch(_ context.Context, _ string) (*updater.FetchResult, error) {
	return nil, errors.New("Fetch should not be called when FetchVerified is implemented")
}

func (f *stubVerifiedFetcher) FetchVerified(_ context.Context, _ string, verifier *updater.Verifier) (*updater.FetchResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	if f.err != nil {
		return nil, f.err
	}
	if f.result != nil && !f.result.NotModified && f.result.Manifest == nil {
		m, err := verifier.VerifyManifest(f.result.ManifestBytes, f.result.SigBytes)
		if err != nil {
			return nil, err
		}
		cp := *f.result
		cp.Manifest = m
		return &cp, nil
	}
	return f.result, nil
}

func TestUpdateService_NilGuardsAndHelpers(t *testing.T) {
	ctx := context.Background()
	var nilSvc *UpdateService

	// Nil receiver safety across all methods.
	nilSvc.Start(ctx)
	nilSvc.Stop()
	if _, err := nilSvc.CheckNow(ctx); err == nil {
		t.Fatal("nil CheckNow expected error")
	}
	if st := nilSvc.Status(ctx); st.CurrentVersion != "" {
		t.Fatalf("nil Status expected zero struct, got %+v", st)
	}
	if _, err := nilSvc.Plan(ctx, ""); err == nil {
		t.Fatal("nil Plan expected error")
	}
	if _, err := nilSvc.SetChannel(ctx, "stable"); err == nil {
		t.Fatal("nil SetChannel expected error")
	}
	if err := nilSvc.Snooze(ctx, "0.4.0", 7); err == nil {
		t.Fatal("nil Snooze expected error")
	}
	if err := nilSvc.Dismiss(ctx, "0.4.0"); err == nil {
		t.Fatal("nil Dismiss expected error")
	}
	if _, err := nilSvc.ImportOfflineBundle(ctx, bytes.NewReader(nil), "x.fdbpkg"); err == nil {
		t.Fatal("nil ImportOfflineBundle expected error")
	}
	if minD, hardD, recD := nilSvc.DesktopCompat(); minD != "" || hardD != "" || recD != "" {
		t.Fatalf("nil DesktopCompat expected empty strings")
	}
	if nilSvc.UpdaterAvailable() || nilSvc.EventsFilePath() != "" || nilSvc.ExternalDBBackup() {
		t.Fatal("nil UpdaterAvailable/EventsFilePath/ExternalDBBackup should be false/empty")
	}
	if prom := nilSvc.PrometheusMetrics(); !strings.Contains(prom, "fdbase_build_info") {
		t.Fatalf("expected PrometheusMetrics on nil svc to render gauges, got %q", prom)
	}

	// isSafeBundleID
	for _, good := range []string{"bundle-1", "pkg_2026.07.01", "A0-b_c.1"} {
		if !isSafeBundleID(good) {
			t.Errorf("isSafeBundleID(%q) = false, want true", good)
		}
	}
	for _, bad := range []string{"", ".", ".hidden", "../escape", "a..b", "a/b", "a b", strings.Repeat("a", 129)} {
		if isSafeBundleID(bad) {
			t.Errorf("isSafeBundleID(%q) = true, want false", bad)
		}
	}

	// readFileFromRoot & fileExistsRegular
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "small.txt"), []byte("hello"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "big.txt"), []byte("0123456789"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(dir, "sub"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(dir, "small.txt"), filepath.Join(dir, "link.txt")); err != nil {
		t.Fatal(err)
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()

	if data, err := readFileFromRoot(root, "small.txt", 16); err != nil || string(data) != "hello" {
		t.Fatalf("readFileFromRoot small: data=%q err=%v", data, err)
	}
	if _, err := readFileFromRoot(root, "big.txt", 5); !errors.Is(err, updater.ErrResponseTooLarge) {
		t.Fatalf("readFileFromRoot big: expected ErrResponseTooLarge, got %v", err)
	}
	if _, err := readFileFromRoot(root, "missing.txt", 16); err == nil {
		t.Fatal("readFileFromRoot missing: expected error")
	}

	if !fileExistsRegular(filepath.Join(dir, "small.txt")) {
		t.Fatal("expected regular file to return true")
	}
	if fileExistsRegular(filepath.Join(dir, "sub")) {
		t.Fatal("expected directory to return false")
	}
	if fileExistsRegular(filepath.Join(dir, "link.txt")) {
		t.Fatal("expected symlink to return false")
	}
	if fileExistsRegular(filepath.Join(dir, "nope.txt")) {
		t.Fatal("expected missing file to return false")
	}

	// mergeUniqueStrings
	merged := mergeUniqueStrings([]string{"k1", " ", "k2", "k1"}, []string{" k2 ", "k3", ""})
	if len(merged) != 3 || merged[0] != "k1" || merged[1] != "k2" || merged[2] != "k3" {
		t.Fatalf("unexpected mergeUniqueStrings: %+v", merged)
	}

	// normalizeChannelName
	if normalizeChannelName("BETA") != "beta" || normalizeChannelName("rc") != "beta" ||
		normalizeChannelName("LTS") != "lts" || normalizeChannelName("unknown") != "stable" {
		t.Fatal("normalizeChannelName mismatch")
	}

	// jitteredDuration
	svc, err := NewUpdateService(UpdateServiceConfig{
		DataDir:            t.TempDir(),
		PollJitter:         -1 * time.Second,
		UpdateCheckEnabled: true,
		ExternalDBBackup:   true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !svc.ExternalDBBackup() {
		t.Fatal("expected ExternalDBBackup=true")
	}
	if d := svc.jitteredDuration(10*time.Second, 0); d != 10*time.Second {
		t.Fatalf("jitter=0 expected 10s, got %v", d)
	}
	for i := 0; i < 20; i++ {
		d := svc.jitteredDuration(10*time.Second, 3*time.Second)
		if d < 7*time.Second || d > 13*time.Second {
			t.Fatalf("jitteredDuration out of bounds [7s,13s]: %v", d)
		}
	}
	if d := svc.jitteredDuration(100*time.Millisecond, 5*time.Second); d < time.Second {
		t.Fatalf("expected floor of 1s when base-jitter < 1s, got %v", d)
	}

	// writeAtomicFile empty bytes is no-op.
	if err := writeAtomicFile(filepath.Join(dir, "noop.bin"), nil, 0o600); err != nil {
		t.Fatalf("writeAtomicFile empty: %v", err)
	}
}

func TestUpdateService_ChannelSnoozeDismissPersistenceAndCompat(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 7, 10, 12, 0, 0, 0, time.UTC)
	dataDir := t.TempDir()

	// Pre-write a corrupt state file first -> NewUpdateService must ignore it cleanly.
	cacheDir := filepath.Join(dataDir, "cache", "updates")
	if err := os.MkdirAll(cacheDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cacheDir, updateStateFileName), []byte("{corrupt"), 0o640); err != nil {
		t.Fatal(err)
	}

	svc, err := NewUpdateService(UpdateServiceConfig{
		DataDir:            dataDir,
		CurrentVersion:     "0.3.0",
		Channel:            "stable",
		UpdateCheckEnabled: false,
		Now:                func() time.Time { return now },
	})
	if err != nil {
		t.Fatal(err)
	}

	// Plan without manifest returns ErrManifestNotLoaded.
	if _, err := svc.Plan(ctx, ""); !errors.Is(err, ErrManifestNotLoaded) {
		t.Fatalf("expected ErrManifestNotLoaded, got %v", err)
	}
	// DesktopCompat without manifest returns empty strings.
	if a, b, c := svc.DesktopCompat(); a != "" || b != "" || c != "" {
		t.Fatalf("expected empty DesktopCompat before manifest, got %q %q %q", a, b, c)
	}

	// SetChannel validation and valid transitions.
	if _, err := svc.SetChannel(ctx, "nightly"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("SetChannel(nightly): expected ErrInvalidInput, got %v", err)
	}
	stBeta, err := svc.SetChannel(ctx, " BETA ")
	if err != nil || stBeta.Channel != "beta" {
		t.Fatalf("SetChannel(beta): st=%+v err=%v", stBeta, err)
	}
	stLTS, err := svc.SetChannel(ctx, "lts")
	if err != nil || stLTS.Channel != "lts" {
		t.Fatalf("SetChannel(lts): st=%+v err=%v", stLTS, err)
	}

	// Snooze & Dismiss input validation + clamping + 24h security banner snooze.
	if err := svc.Snooze(ctx, "  ", 5); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("Snooze empty version: expected ErrInvalidInput, got %v", err)
	}
	if err := svc.Dismiss(ctx, "  "); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("Dismiss empty version: expected ErrInvalidInput, got %v", err)
	}
	if err := svc.Snooze(ctx, "0.4.0", 0); err != nil {
		t.Fatal(err)
	}
	if err := svc.Snooze(ctx, "0.4.1", 99); err != nil {
		t.Fatal(err)
	}
	if err := svc.Snooze(ctx, "0.5.0", 1); err != nil {
		t.Fatal(err)
	}
	if err := svc.Dismiss(ctx, "0.4.0"); err != nil {
		t.Fatal(err)
	}

	// Re-instantiate UpdateService on same DataDir -> loadStateLocked restores persisted channel/snoozes/dismissals.
	svc2, err := NewUpdateService(UpdateServiceConfig{
		DataDir:            dataDir,
		CurrentVersion:     "0.3.0",
		Channel:            "stable",
		UpdateCheckEnabled: false,
		Now:                func() time.Time { return now },
	})
	if err != nil {
		t.Fatal(err)
	}
	if svc2.Status(ctx).Channel != "lts" {
		t.Fatalf("expected persisted channel 'lts', got %q", svc2.Status(ctx).Channel)
	}
	if got := svc2.state.SnoozedVersions["0.4.0"]; !got.Equal(now.Add(7 * 24 * time.Hour)) {
		t.Fatalf("expected days=0 default to 7d snooze, got %v", got)
	}
	if got := svc2.state.SnoozedVersions["0.4.1"]; !got.Equal(now.Add(30 * 24 * time.Hour)) {
		t.Fatalf("expected days=99 clamped to 30d snooze, got %v", got)
	}
	if _, ok := svc2.state.SnoozedVersions["__security__:0.5.0"]; !ok {
		t.Fatalf("expected days=1 to set 24h __security__ snooze")
	}

	// DesktopCompat: direct match on CurrentVersion vs fallback to channel latest.
	svc2.mu.Lock()
	svc2.state.Manifest = &updater.Manifest{
		SchemaVersion: updater.ManifestSchemaVersionV1,
		Channels:      map[string]updater.ChannelInfo{"lts": {Latest: "0.5.0"}},
		Releases: map[string]updater.ReleaseInfo{
			"0.3.0": {
				Version: "0.3.0",
				DesktopCompat: &updater.DesktopCompat{
					MinDesktopVersion:         "0.3.0",
					RecommendedDesktopVersion: "0.3.2",
					HardBlockBelow:            "0.2.0",
				},
			},
			"0.5.0": {
				Version: "0.5.0",
				SecurityAdvisories: []updater.SecurityAdvisory{
					{ID: "ADV-1", Severity: updater.SeverityCritical, Urgency: updater.UrgencyImmediate, AffectedRange: "<0.5.0"},
				},
			},
		},
	}
	svc2.mu.Unlock()

	minD, hardD, recD := svc2.DesktopCompat()
	if minD != "0.3.0" || hardD != "0.2.0" || recD != "0.3.2" {
		t.Fatalf("DesktopCompat direct current version match failed: min=%q hard=%q rec=%q", minD, hardD, recD)
	}

	// Because __security__:0.5.0 was snoozed for 24h, L2 security banner is temporarily hidden while within 24h.
	stSecSnoozed := svc2.Status(ctx)
	if stSecSnoozed.BannerVisible || stSecSnoozed.SnoozedUntil == nil {
		t.Fatalf("expected 24h security snooze to hide banner, got %+v", stSecSnoozed)
	}

	// PrometheusMetrics direct helper.
	prom := svc2.PrometheusMetrics()
	if !strings.Contains(prom, `fdbase_update_available{channel="lts",latest_version="0.5.0"`) {
		t.Fatalf("unexpected PrometheusMetrics output:\n%s", prom)
	}
}

func TestUpdateService_StartStopPollVerifiedFetcherYankedAndAdvisory(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 8, 1, 10, 0, 0, 0, time.UTC)

	// Build a manifest where CurrentVersion (0.3.0) is yanked AND a critical advisory has ID (empty CVE)
	// AND routine release has ZH-only highlights on a separate check.
	m := updater.Manifest{
		SchemaVersion: updater.ManifestSchemaVersionV1,
		Seq:           30,
		PublishedAt:   now.Add(-time.Hour),
		ExpiresAt:     now.Add(48 * time.Hour),
		Channels:      map[string]updater.ChannelInfo{"stable": {Latest: "0.4.0"}},
		Releases: map[string]updater.ReleaseInfo{
			"0.3.0": {
				Version:    "0.3.0",
				Yanked:     true,
				YankReason: "critical memory corruption",
			},
			"0.4.0": {
				Version: "0.4.0",
				SecurityAdvisories: []updater.SecurityAdvisory{
					{
						ID:            "GHSA-no-cve-1",
						Severity:      updater.SeverityHigh,
						Urgency:       updater.UrgencyImmediate,
						AffectedRange: "<0.4.0",
					},
				},
			},
		},
	}
	mBytes, sigBytes, roots := signTestManifest(t, m, now)
	vf := &stubVerifiedFetcher{
		result: &updater.FetchResult{
			ManifestBytes: mBytes,
			SigBytes:      sigBytes,
			ETag:          `"vf-30"`,
			SourceURL:     "https://releases.example/manifest.json",
			FetchedAt:     now,
		},
	}

	bus := drivers.NewMemoryEventBus()
	defer bus.Close()
	var eventMu sync.Mutex
	var events []string
	_, _ = bus.Subscribe("system.update.*", func(_ context.Context, e drivers.Event) {
		eventMu.Lock()
		events = append(events, e.Type)
		eventMu.Unlock()
	})
	var noticeMu sync.Mutex
	var notices []SystemUpdateNotice

	svc, err := NewUpdateService(UpdateServiceConfig{
		DataDir:            t.TempDir(),
		CurrentVersion:     "0.3.0",
		DeployMode:         "docker",
		UpdateCheckEnabled: true,
		PollInterval:       15 * time.Millisecond,
		PollJitter:         0,
		ManualCooldown:     time.Millisecond,
		Fetcher:            vf,
		RootKeys:           roots,
		EventBus:           bus,
		NoticeCallback: func(_ context.Context, n SystemUpdateNotice) error {
			noticeMu.Lock()
			notices = append(notices, n)
			noticeMu.Unlock()
			return nil
		},
		Now: func() time.Time { return now },
	})
	if err != nil {
		t.Fatal(err)
	}

	// Start twice (second call is idempotent no-op), wait for background pollAsLeader to run, then Stop.
	svc.Start(ctx)
	svc.Start(ctx)

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if svc.Status(ctx).ManifestSeq == 30 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	svc.Stop()

	st := svc.Status(ctx)
	if st.ManifestSeq != 30 || !st.CurrentYanked || st.YankReason != "critical memory corruption" {
		t.Fatalf("expected background poll to load yanked manifest seq=30, got %+v", st)
	}

	noticeMu.Lock()
	gotNotices := append([]SystemUpdateNotice(nil), notices...)
	noticeMu.Unlock()
	var sawYanked, sawAdvisory bool
	for _, n := range gotNotices {
		if n.Kind == "version_yanked" {
			sawYanked = true
		}
		if n.Kind == "security_advisory" && len(n.CVEIDs) == 1 && n.CVEIDs[0] == "GHSA-no-cve-1" {
			sawAdvisory = true
		}
	}
	if !sawYanked || !sawAdvisory {
		t.Fatalf("expected both version_yanked and security_advisory(GHSA-no-cve-1) notices, got %+v", gotNotices)
	}

	// HTTP 304 NotModified with valid non-expired cached manifest succeeds and updates LastSourceURL.
	vf.mu.Lock()
	vf.result = &updater.FetchResult{NotModified: true, SourceURL: "https://mirror.example/manifest.json"}
	vf.mu.Unlock()
	if err := svc.fetchAndVerify(ctx, false); err != nil {
		t.Fatalf("expected 304 on valid cached manifest to succeed, got %v", err)
	}
	if svc.Status(ctx).LastSourceURL != "https://mirror.example/manifest.json" {
		t.Fatalf("expected LastSourceURL updated on 304, got %q", svc.Status(ctx).LastSourceURL)
	}

	// Fetcher error records LastError.
	vf.mu.Lock()
	vf.err = errors.New("upstream timeout")
	vf.mu.Unlock()
	if err := svc.fetchAndVerify(ctx, false); err == nil {
		t.Fatal("expected fetch error")
	}
	if !strings.Contains(svc.Status(ctx).LastError, "upstream timeout") {
		t.Fatalf("expected LastError populated, got %q", svc.Status(ctx).LastError)
	}

	// Invalid signature path (plain Fetcher returning tampered sig bytes).
	plainSvc, err := NewUpdateService(UpdateServiceConfig{
		DataDir:            t.TempDir(),
		CurrentVersion:     "0.3.0",
		UpdateCheckEnabled: true,
		Fetcher: &stubManifestFetcher{
			result: &updater.FetchResult{
				ManifestBytes: mBytes,
				SigBytes:      []byte("corrupt-signature"),
			},
		},
		RootKeys: roots,
		Now:      func() time.Time { return now },
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := plainSvc.fetchAndVerify(ctx, false); err == nil {
		t.Fatal("expected signature verification error")
	}
	if plainSvc.Status(ctx).LastError == "" {
		t.Fatal("expected LastError set after bad signature")
	}

	// Offline Start does NOT launch poller goroutine and stops immediately.
	offSvc, err := NewUpdateService(UpdateServiceConfig{
		DataDir:     t.TempDir(),
		OfflineMode: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	offSvc.Start(ctx)
	offSvc.Stop()
}

func TestUpdateService_PG17_PollAsLeaderAdvisoryLockAndControlBus(t *testing.T) {
	pool, _ := openTempAuditPG(t)
	ctx := context.Background()
	now := time.Date(2026, 8, 5, 10, 0, 0, 0, time.UTC)

	m := updater.Manifest{
		SchemaVersion: updater.ManifestSchemaVersionV1,
		Seq:           77,
		PublishedAt:   now.Add(-time.Hour),
		ExpiresAt:     now.Add(48 * time.Hour),
		Channels:      map[string]updater.ChannelInfo{"stable": {Latest: "0.6.0"}},
		Releases: map[string]updater.ReleaseInfo{
			"0.6.0": {
				Version:      "0.6.0",
				ReleaseNotes: &updater.ReleaseNotes{HighlightsZH: []string{"中文亮点"}},
			},
		},
	}
	mBytes, sigBytes, roots := signTestManifest(t, m, now)
	fetcher := &stubManifestFetcher{
		result: &updater.FetchResult{
			ManifestBytes: mBytes,
			SigBytes:      sigBytes,
			ETag:          `"seq-77"`,
			SourceURL:     "https://releases.example/m.json",
			FetchedAt:     now,
		},
	}

	ctrlBus, err := ha.NewControlBus(ha.BusConfig{
		DirectPool: pool,
		NodeID:     "ops-leader-test",
		Channel:    "fdbase_ctrl_ops_test",
	})
	if err != nil {
		t.Fatalf("NewControlBus: %v", err)
	}
	defer ctrlBus.Close()

	var noticeHighlights []string
	svc, err := NewUpdateService(UpdateServiceConfig{
		DataDir:            t.TempDir(),
		CurrentVersion:     "0.3.0",
		UpdateCheckEnabled: true,
		DirectPool:         pool,
		ControlBus:         ctrlBus,
		Fetcher:            fetcher,
		RootKeys:           roots,
		NoticeCallback: func(_ context.Context, n SystemUpdateNotice) error {
			noticeHighlights = n.Highlights
			return nil
		},
		Now: func() time.Time { return now },
	})
	if err != nil {
		t.Fatal(err)
	}

	// First, hold the PG advisory lock on another dedicated connection -> pollAsLeader must skip without calling fetcher!
	holderConn, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var locked bool
	if err := holderConn.QueryRow(ctx, `SELECT pg_try_advisory_lock(hashtext($1))`, haUpdateAdvisoryLockID).Scan(&locked); err != nil || !locked {
		holderConn.Release()
		t.Fatalf("failed to pre-lock advisory lock: locked=%v err=%v", locked, err)
	}

	svc.pollAsLeader(ctx)
	if fetcher.calls != 0 {
		holderConn.Release()
		t.Fatalf("expected pollAsLeader to skip when another replica holds advisory lock, calls=%d", fetcher.calls)
	}

	// Release lock -> pollAsLeader acquires lock, fetches, broadcasts HASignalUpdateSynced, and releases lock.
	_, _ = holderConn.Exec(ctx, `SELECT pg_advisory_unlock(hashtext($1))`, haUpdateAdvisoryLockID)
	holderConn.Release()

	svc.pollAsLeader(ctx)
	if fetcher.calls != 1 || svc.Status(ctx).ManifestSeq != 77 {
		t.Fatalf("expected pollAsLeader to fetch seq=77, calls=%d seq=%d", fetcher.calls, svc.Status(ctx).ManifestSeq)
	}
	if len(noticeHighlights) != 1 || noticeHighlights[0] != "中文亮点" {
		t.Fatalf("expected HighlightsZH fallback in notice, got %+v", noticeHighlights)
	}

	// Start subscribes to ControlBus HASignalUpdateSynced and Stop unsubscribes cleanly.
	svc.Start(ctx)
	svc.Stop()
}

func TestUpdateService_PrepareUpgradeRequest_BundleIDOfflineAutoWireAndOnlineStage(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 8, 10, 0, 0, 0, 0, time.UTC)
	tarName := "fdbase_0.7.0_linux_" + runtime.GOARCH + ".tar.gz"
	tarPayload := []byte("real-tarball-bytes-for-arch-" + runtime.GOARCH)
	tarSum := sha256.Sum256(tarPayload)
	tarHex := hex.EncodeToString(tarSum[:])

	dataDir := t.TempDir()
	svc, err := NewUpdateService(UpdateServiceConfig{
		DataDir:            dataDir,
		CurrentVersion:     "0.3.0",
		UpdateCheckEnabled: true,
		Now:                func() time.Time { return now },
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1. Explicit BundleID error branches.
	if _, err := svc.prepareUpgradeRequest(ctx, UpdaterUpgradeRequest{BundleID: "../bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("unsafe bundle_id: expected ErrInvalidInput, got %v", err)
	}
	if _, err := svc.prepareUpgradeRequest(ctx, UpdaterUpgradeRequest{BundleID: "missing-root"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("missing staging dir: expected ErrInvalidInput, got %v", err)
	}

	stagingRoot := filepath.Join(svc.cacheDir, "staging")
	bundleDir := filepath.Join(stagingRoot, "b-valid")
	if err := os.MkdirAll(bundleDir, 0o750); err != nil {
		t.Fatal(err)
	}
	// Missing manifest.json
	if _, err := svc.prepareUpgradeRequest(ctx, UpdaterUpgradeRequest{BundleID: "b-valid"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("missing manifest.json: expected ErrInvalidInput, got %v", err)
	}
	// Present manifest.json but missing manifest.json.sig
	if err := os.WriteFile(filepath.Join(bundleDir, "manifest.json"), []byte("{bad"), 0o640); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.prepareUpgradeRequest(ctx, UpdaterUpgradeRequest{BundleID: "b-valid"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("missing sig: expected ErrInvalidInput, got %v", err)
	}
	// Invalid manifest JSON
	if err := os.WriteFile(filepath.Join(bundleDir, "manifest.json.sig"), []byte("sig"), 0o640); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.prepareUpgradeRequest(ctx, UpdaterUpgradeRequest{BundleID: "b-valid"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("invalid manifest json: expected ErrInvalidInput, got %v", err)
	}

	writeManifest := func(m updater.Manifest) {
		b, _ := json.Marshal(m)
		if err := os.WriteFile(filepath.Join(bundleDir, "manifest.json"), b, 0o640); err != nil {
			t.Fatal(err)
		}
	}

	// Unknown version -> ErrUnknownVersion
	writeManifest(updater.Manifest{
		SchemaVersion: updater.ManifestSchemaVersionV1,
		Channels:      map[string]updater.ChannelInfo{"stable": {Latest: "0.7.0"}},
		Releases:      map[string]updater.ReleaseInfo{},
	})
	if _, err := svc.prepareUpgradeRequest(ctx, UpdaterUpgradeRequest{BundleID: "b-valid"}); !errors.Is(err, updater.ErrUnknownVersion) {
		t.Fatalf("unknown version: expected ErrUnknownVersion, got %v", err)
	}

	// Nil artifacts -> ErrInvalidInput
	writeManifest(updater.Manifest{
		SchemaVersion: updater.ManifestSchemaVersionV1,
		Channels:      map[string]updater.ChannelInfo{"stable": {Latest: "0.7.0"}},
		Releases:      map[string]updater.ReleaseInfo{"0.7.0": {Version: "0.7.0"}},
	})
	if _, err := svc.prepareUpgradeRequest(ctx, UpdaterUpgradeRequest{BundleID: "b-valid"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("nil artifacts: expected ErrInvalidInput, got %v", err)
	}

	// Missing current GOARCH artifact -> ErrInvalidInput
	writeManifest(updater.Manifest{
		SchemaVersion: updater.ManifestSchemaVersionV1,
		Channels:      map[string]updater.ChannelInfo{"stable": {Latest: "0.7.0"}},
		Releases: map[string]updater.ReleaseInfo{
			"0.7.0": {
				Version:   "0.7.0",
				Artifacts: &updater.ReleaseArtifacts{LinuxTarball: map[string]updater.FileArtifact{"mips64": {Filename: "x.tar.gz"}}},
			},
		},
	})
	if _, err := svc.prepareUpgradeRequest(ctx, UpdaterUpgradeRequest{BundleID: "b-valid"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("missing arch artifact: expected ErrInvalidInput, got %v", err)
	}

	// Matching arch but archive file missing -> ErrInvalidInput
	writeManifest(updater.Manifest{
		SchemaVersion: updater.ManifestSchemaVersionV1,
		Channels:      map[string]updater.ChannelInfo{"stable": {Latest: "0.7.0"}},
		Releases: map[string]updater.ReleaseInfo{
			"0.7.0": {
				Version: "0.7.0",
				Artifacts: &updater.ReleaseArtifacts{
					LinuxTarball: map[string]updater.FileArtifact{
						runtime.GOARCH: {Filename: tarName, SHA256: tarHex},
					},
				},
			},
		},
	})
	if _, err := svc.prepareUpgradeRequest(ctx, UpdaterUpgradeRequest{BundleID: "b-valid"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("missing archive file: expected ErrInvalidInput, got %v", err)
	}

	// Present archive file -> resolves TargetVersion from active channel and fills all paths!
	if err := os.WriteFile(filepath.Join(bundleDir, tarName), tarPayload, 0o640); err != nil {
		t.Fatal(err)
	}
	resolved, err := svc.prepareUpgradeRequest(ctx, UpdaterUpgradeRequest{BundleID: "b-valid"})
	if err != nil {
		t.Fatalf("valid BundleID prepareUpgradeRequest failed: %v", err)
	}
	if resolved.TargetVersion != "0.7.0" || resolved.ArchivePath != filepath.Join(bundleDir, tarName) ||
		resolved.ManifestPath != filepath.Join(bundleDir, "manifest.json") || resolved.SigPath != filepath.Join(bundleDir, "manifest.json.sig") {
		t.Fatalf("unexpected resolved BundleID request: %+v", resolved)
	}

	// 2. Auto-wire already staged offline bundle (path 2a) + rollback check on ImportOfflineBundle.
	mOff := updater.Manifest{
		SchemaVersion: updater.ManifestSchemaVersionV1,
		Seq:           80,
		PublishedAt:   now.Add(-time.Hour),
		ExpiresAt:     now.Add(24 * time.Hour),
		Channels:      map[string]updater.ChannelInfo{"stable": {Latest: "0.7.0"}},
		Releases: map[string]updater.ReleaseInfo{
			"0.7.0": {
				Version: "0.7.0",
				Artifacts: &updater.ReleaseArtifacts{
					LinuxTarball: map[string]updater.FileArtifact{
						runtime.GOARCH: {Filename: tarName, SHA256: tarHex},
					},
				},
			},
		},
	}
	mBytes, sigBytes, roots := signTestManifest(t, mOff, now)
	svc.cfg.RootKeys = roots
	var bundleBuf bytes.Buffer
	if err := updater.CreateOfflineBundle(&bundleBuf, mBytes, sigBytes, map[string][]byte{tarName: tarPayload}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ImportOfflineBundle(ctx, &bundleBuf, "fdbase-0.7.0.fdbpkg"); err != nil {
		t.Fatalf("ImportOfflineBundle: %v", err)
	}
	autoWired, err := svc.prepareUpgradeRequest(ctx, UpdaterUpgradeRequest{TargetVersion: "0.7.0"})
	if err != nil {
		t.Fatalf("auto-wire offline bundle failed: %v", err)
	}
	if autoWired.BundleID == "" || autoWired.ArchivePath == "" || !fileExistsRegular(autoWired.ArchivePath) {
		t.Fatalf("expected auto-wired offline bundle paths, got %+v", autoWired)
	}

	// 3. stageOnlineArchive: mirror fallback (HTTP 500 -> bad SHA256 -> OK), cache hit reuse, all-fail, SSRF guard.
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		switch r.URL.Path {
		case "/err500":
			w.WriteHeader(http.StatusInternalServerError)
		case "/badsha":
			_, _ = w.Write([]byte("wrong-payload"))
		case "/good":
			_, _ = w.Write(tarPayload)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	svcOnline, err := NewUpdateService(UpdateServiceConfig{
		DataDir:            t.TempDir(),
		UpdateCheckEnabled: true,
		ArtifactHTTPClient: srv.Client(),
	})
	if err != nil {
		t.Fatal(err)
	}
	art := updater.FileArtifact{Filename: tarName, SHA256: tarHex}
	path1, err := svcOnline.stageOnlineArchive(ctx, art, []string{
		"://bad-url",
		srv.URL + "/err500",
		srv.URL + "/badsha",
		srv.URL + "/good",
	})
	if err != nil {
		t.Fatalf("stageOnlineArchive fallback failed: %v", err)
	}
	if hits.Load() != 3 {
		t.Fatalf("expected 3 HTTP attempts (err500, badsha, good), got %d", hits.Load())
	}
	// Second call hits local SHA-256 verified cache with ZERO HTTP requests!
	path2, err := svcOnline.stageOnlineArchive(ctx, art, []string{srv.URL + "/good"})
	if err != nil || path2 != path1 || hits.Load() != 3 {
		t.Fatalf("expected cached archive reuse without HTTP request: path2=%q hits=%d err=%v", path2, hits.Load(), err)
	}
	// All URLs fail returns combined error.
	if _, err := svcOnline.stageOnlineArchive(ctx, updater.FileArtifact{Filename: "other.tar.gz", SHA256: tarHex}, []string{srv.URL + "/err500"}); err == nil {
		t.Fatal("expected error when all download URLs fail")
	}
	// Default netsec policy (ArtifactHTTPClient == nil) blocks loopback SSRF URL.
	svcSSRF, err := NewUpdateService(UpdateServiceConfig{DataDir: t.TempDir(), UpdateCheckEnabled: true})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svcSSRF.stageOnlineArchive(ctx, updater.FileArtifact{Filename: "ssrf.tar.gz", SHA256: tarHex}, []string{"http://127.0.0.1:9999/a.tar.gz"}); err == nil {
		t.Fatal("expected SSRF policy to reject 127.0.0.1 archive URL")
	}

	// buildArchiveDownloadURLs deduplication.
	urls := buildArchiveDownloadURLs(&updater.Manifest{
		Mirrors: updater.ManifestMirrors{
			Global: "https://dl.example.com/",
			CN:     "https://dl.example.com",
			GitHub: "https://gh.example.com",
		},
	}, "0.7.0", updater.FileArtifact{
		URL:      "https://dl.example.com/v0.7.0/app.tar.gz",
		Filename: "app.tar.gz",
	})
	if len(urls) != 2 || urls[0] != "https://dl.example.com/v0.7.0/app.tar.gz" || urls[1] != "https://gh.example.com/v0.7.0/app.tar.gz" {
		t.Fatalf("unexpected deduplicated download URLs: %+v", urls)
	}
}

func TestUpdateService_RollbackErrorsAndReadUpgradeEventsFollow(t *testing.T) {
	ctx := context.Background()

	// Unavailable socket returns ErrUpdaterNotAvail for TriggerUpgrade, TriggerRollback, UpdaterStatus.
	svcNoSock, err := NewUpdateService(UpdateServiceConfig{
		DataDir:           t.TempDir(),
		UpdaterSocketPath: filepath.Join(t.TempDir(), "nonexistent.sock"),
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svcNoSock.TriggerUpgrade(ctx, UpdaterUpgradeRequest{TargetVersion: "0.5.0"}); !errors.Is(err, ErrUpdaterNotAvail) {
		t.Fatalf("TriggerUpgrade no sock: expected ErrUpdaterNotAvail, got %v", err)
	}
	if _, err := svcNoSock.TriggerRollback(ctx, UpdaterRollbackRequest{Reason: "test"}); !errors.Is(err, ErrUpdaterNotAvail) {
		t.Fatalf("TriggerRollback no sock: expected ErrUpdaterNotAvail, got %v", err)
	}
	if _, err := svcNoSock.UpdaterStatus(ctx); !errors.Is(err, ErrUpdaterNotAvail) {
		t.Fatalf("UpdaterStatus no sock: expected ErrUpdaterNotAvail, got %v", err)
	}

	// Real Unix socket testing TriggerRollback success + HTTP 500 error.
	sockDir, err := os.MkdirTemp("/tmp", "fdb-rb-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	sockPath := filepath.Join(sockDir, "u.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	var failNext atomic.Bool
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/rollback", func(w http.ResponseWriter, r *http.Request) {
		if failNext.Load() {
			w.WriteHeader(http.StatusConflict)
			_, _ = w.Write([]byte("rollback busy"))
			return
		}
		var req UpdaterRollbackRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		w.WriteHeader(http.StatusAccepted)
		_ = json.NewEncoder(w).Encode(UpdaterJobResponse{
			Accepted: true,
			JobID:    "rb-1",
			Phase:    "rollback",
			Message:  req.Reason,
		})
	})
	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	svcSock, err := NewUpdateService(UpdateServiceConfig{
		DataDir:           t.TempDir(),
		UpdaterSocketPath: sockPath,
	})
	if err != nil {
		t.Fatal(err)
	}
	rbRes, err := svcSock.TriggerRollback(ctx, UpdaterRollbackRequest{Reason: "smoke-failed"})
	if err != nil || !rbRes.Accepted || rbRes.JobID != "rb-1" || rbRes.Message != "smoke-failed" {
		t.Fatalf("TriggerRollback unexpected: res=%+v err=%v", rbRes, err)
	}
	failNext.Store(true)
	if _, err := svcSock.TriggerRollback(ctx, UpdaterRollbackRequest{Reason: "retry"}); err == nil || !strings.Contains(err.Error(), "HTTP 409") {
		t.Fatalf("expected HTTP 409 error from rollback, got %v", err)
	}

	// ReadUpgradeEvents edge cases.
	// 1. nil emit is no-op.
	if err := ReadUpgradeEvents(ctx, "/does/not/matter", "", "", false, nil); err != nil {
		t.Fatalf("ReadUpgradeEvents nil emit: %v", err)
	}
	// 2. Non-existent file with follow=false returns error.
	missingEvents := filepath.Join(t.TempDir(), "missing.jsonl")
	if err := ReadUpgradeEvents(ctx, missingEvents, "", "", false, func(UpgradeEvent) error { return nil }); err == nil {
		t.Fatal("expected error for missing events file when follow=false")
	}
	// 3. follow=true waits for file creation, skips blank/corrupt/other-job/older-id lines, stops on terminal event.
	eventsFile := filepath.Join(t.TempDir(), "events.jsonl")
	go func() {
		time.Sleep(60 * time.Millisecond)
		var buf bytes.Buffer
		buf.WriteString("\nnot-valid-json\n")
		b1, _ := json.Marshal(UpgradeEvent{ID: "1", JobID: "job-A", Phase: "preflight", Status: "ok"})
		bOther, _ := json.Marshal(UpgradeEvent{ID: "2", JobID: "job-OTHER", Phase: "backup", Status: "ok"})
		b2, _ := json.Marshal(UpgradeEvent{ID: "3", JobID: "job-A", Phase: "extract", Status: "running"})
		buf.Write(b1)
		buf.WriteByte('\n')
		buf.Write(bOther)
		buf.WriteByte('\n')
		buf.Write(b2)
		buf.WriteByte('\n')
		_ = os.WriteFile(eventsFile, buf.Bytes(), 0o640)

		time.Sleep(80 * time.Millisecond)
		f, err := os.OpenFile(eventsFile, os.O_APPEND|os.O_WRONLY, 0o640)
		if err == nil {
			b3, _ := json.Marshal(UpgradeEvent{ID: "4", JobID: "job-A", Phase: "rolled_back", Status: "rolled_back"})
			_, _ = f.Write(append(b3, '\n'))
			_ = f.Close()
		}
	}()

	followCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	var seen []string
	err = ReadUpgradeEvents(followCtx, eventsFile, "job-A", "2", true, func(ev UpgradeEvent) error {
		seen = append(seen, ev.ID+":"+ev.Phase)
		return nil
	})
	if err != nil {
		t.Fatalf("ReadUpgradeEvents follow failed: %v", err)
	}
	if len(seen) != 2 || seen[0] != "3:extract" || seen[1] != "4:rolled_back" {
		t.Fatalf("unexpected followed events: %+v", seen)
	}

	// 4. Emit error aborts immediately.
	stopErr := errors.New("client disconnected")
	if err := ReadUpgradeEvents(ctx, eventsFile, "job-A", "", false, func(UpgradeEvent) error { return stopErr }); !errors.Is(err, stopErr) {
		t.Fatalf("expected emit error propagation, got %v", err)
	}

	// 5. follow=true cancelled while waiting for missing file returns ctx.Err().
	cCtx, cCancel := context.WithTimeout(ctx, 80*time.Millisecond)
	defer cCancel()
	if err := ReadUpgradeEvents(cCtx, filepath.Join(t.TempDir(), "never.jsonl"), "", "", true, func(UpgradeEvent) error { return nil }); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected DeadlineExceeded waiting for missing file, got %v", err)
	}
}
