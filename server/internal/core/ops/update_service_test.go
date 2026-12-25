package ops

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/internal/platform/ha"
	"github.com/fdbase/fdbase/server/internal/platform/updater"
)

type stubManifestFetcher struct {
	mu       sync.Mutex
	calls    int
	result   *updater.FetchResult
	err      error
	lastETag string
}

func (f *stubManifestFetcher) Fetch(_ context.Context, etag string) (*updater.FetchResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	f.lastETag = etag
	if f.err != nil {
		return nil, f.err
	}
	return f.result, nil
}

func signTestManifest(t *testing.T, m updater.Manifest, now time.Time) ([]byte, []byte, []updater.RootKey) {
	t.Helper()
	rootPub, rootPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	relPub, relPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	notBefore := now.Add(-time.Hour)
	if !m.PublishedAt.IsZero() && m.PublishedAt.Before(notBefore) {
		notBefore = m.PublishedAt.Add(-time.Hour)
	}
	cert, err := updater.SignKeyCert("root-ops-1", rootPriv, updater.ReleaseKeyCert{
		KeyID:     "rel-ops-2026",
		PublicKey: hex.EncodeToString(relPub),
		NotBefore: notBefore,
		NotAfter:  now.Add(90 * 24 * time.Hour),
	})
	if err != nil {
		t.Fatal(err)
	}
	m.SigningKeyID = cert.KeyID
	mBytes, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	sigBytes, err := updater.SignManifest(mBytes, relPriv, cert, now)
	if err != nil {
		t.Fatal(err)
	}
	return mBytes, sigBytes, []updater.RootKey{{ID: "root-ops-1", PublicKey: rootPub}}
}

func TestUpdateService_CheckCooldownSnoozeBypassAndMetrics(t *testing.T) {
	now := time.Date(2026, 6, 20, 10, 0, 0, 0, time.UTC)
	curNow := now

	m := updater.Manifest{
		SchemaVersion: updater.ManifestSchemaVersionV1,
		Seq:           10,
		PublishedAt:   now.Add(-time.Hour),
		ExpiresAt:     now.Add(30 * 24 * time.Hour),
		Channels: map[string]updater.ChannelInfo{
			"stable": {Latest: "0.4.0"},
		},
		Releases: map[string]updater.ReleaseInfo{
			"0.4.0": {
				Version:       "0.4.0",
				Channel:       "stable",
				MigrationRisk: updater.MigrationRiskSafe,
				DesktopCompat: &updater.DesktopCompat{
					MinDesktopVersion:         "0.3.5",
					RecommendedDesktopVersion: "0.4.0",
					HardBlockBelow:            "0.2.5",
				},
			},
		},
	}
	mBytes, sigBytes, roots := signTestManifest(t, m, now)
	fetcher := &stubManifestFetcher{
		result: &updater.FetchResult{
			ManifestBytes: mBytes,
			SigBytes:      sigBytes,
			ETag:          `"etag-10"`,
			SourceURL:     "https://fdbase.com/releases/manifest.json",
			FetchedAt:     now,
		},
	}

	bus := drivers.NewMemoryEventBus()
	defer bus.Close()
	var busEvents []string
	_, _ = bus.Subscribe("system.update.*", func(_ context.Context, evt drivers.Event) {
		busEvents = append(busEvents, evt.Type)
	})

	var notices []SystemUpdateNotice
	peers := ha.NewPeerRegistry("node-a", "http://10.0.0.1:8080", nil)
	peers.UpsertPeerMeta("node-b", "http://10.0.0.2:8080", "0.4.0", "docker")

	svc, err := NewUpdateService(UpdateServiceConfig{
		DataDir:            t.TempDir(),
		CurrentVersion:     "0.3.0",
		Commit:             "abc1234",
		DeployMode:         "docker",
		ImageVariant:       "full",
		UpdateCheckEnabled: true,
		ManualCooldown:     60 * time.Second,
		Fetcher:            fetcher,
		RootKeys:           roots,
		EventBus:           bus,
		Peers:              peers,
		NoticeCallback: func(_ context.Context, n SystemUpdateNotice) error {
			notices = append(notices, n)
			return nil
		},
		Now: func() time.Time { return curNow },
	})
	if err != nil {
		t.Fatal(err)
	}

	// First manual check succeeds and emits update available event + notice once.
	st, err := svc.CheckNow(context.Background())
	if err != nil {
		t.Fatalf("CheckNow failed: %v", err)
	}
	if !st.UpdateAvailable || st.LatestVersion != "0.4.0" || !st.BannerVisible {
		t.Fatalf("unexpected UpdateStatus: %+v", st)
	}
	if len(st.ClusterNodes) != 2 || st.ClusterNodes[0].Version != "0.3.0" || st.ClusterNodes[1].Version != "0.4.0" {
		t.Fatalf("expected cluster nodes with versions, got %+v", st.ClusterNodes)
	}
	if len(busEvents) != 1 || busEvents[0] != EventSystemUpdateAvailable {
		t.Fatalf("expected 1 EventSystemUpdateAvailable, got %+v", busEvents)
	}
	if len(notices) != 1 || notices[0].Kind != "update_available" {
		t.Fatalf("expected 1 notice callback, got %+v", notices)
	}

	// Second check within 60s returns ErrCheckCooldown without hitting fetcher.
	if _, err := svc.CheckNow(context.Background()); !errors.Is(err, ErrCheckCooldown) {
		t.Fatalf("expected ErrCheckCooldown, got %v", err)
	}
	if fetcher.calls != 1 {
		t.Fatalf("expected 1 fetcher call due to cooldown, got %d", fetcher.calls)
	}

	// Snooze hides routine update banner.
	if err := svc.Snooze(context.Background(), "0.4.0", 7); err != nil {
		t.Fatal(err)
	}
	if st2 := svc.Status(context.Background()); st2.BannerVisible || st2.SnoozedUntil == nil {
		t.Fatalf("expected routine update banner snoozed, got %+v", st2)
	}

	// Dismiss also suppresses routine update banner.
	if err := svc.Dismiss(context.Background(), "0.4.0"); err != nil {
		t.Fatal(err)
	}

	// Now advance clock past cooldown and deliver a manifest with a Critical CVE affecting <0.4.0!
	curNow = now.Add(2 * time.Minute)
	m.Seq = 11
	rel := m.Releases["0.4.0"]
	rel.SecurityAdvisories = []updater.SecurityAdvisory{
		{
			ID:            "GHSA-crit-1",
			CVE:           "CVE-2026-11111",
			Severity:      updater.SeverityCritical,
			Urgency:       updater.UrgencyImmediate,
			AffectedRange: "<0.4.0",
			SummaryEN:     "Critical auth bypass",
		},
	}
	m.Releases["0.4.0"] = rel
	mBytes2, sigBytes2, roots2 := signTestManifest(t, m, curNow)
	svc.cfg.RootKeys = roots2
	fetcher.result = &updater.FetchResult{
		ManifestBytes: mBytes2,
		SigBytes:      sigBytes2,
		ETag:          `"etag-11"`,
		SourceURL:     "https://fdbase.com/releases/manifest.json",
		FetchedAt:     curNow,
	}

	st3, err := svc.CheckNow(context.Background())
	if err != nil {
		t.Fatalf("second CheckNow failed: %v", err)
	}
	if !st3.BannerVisible || st3.Dismissed {
		t.Fatalf("critical immediate CVE MUST bypass snooze and dismiss! got %+v", st3)
	}

	// Desktop compat exposed dynamically from manifest.
	minD, hardD, recD := svc.DesktopCompat()
	if minD != "0.3.5" || hardD != "0.2.5" || recD != "0.4.0" {
		t.Fatalf("unexpected DesktopCompat: min=%q hard=%q rec=%q", minD, hardD, recD)
	}

	// Verify Prometheus metrics include all 4 required low-cardinality gauges.
	mc := NewMetricsCollector(MetricsConfig{UpdateMetrics: svc})
	prom := mc.Render(context.Background())
	for _, want := range []string{
		`fdbase_build_info{version="0.3.0",commit="abc1234",deploy_mode="docker",image_variant="full"} 1`,
		`fdbase_update_available{channel="stable",latest_version="0.4.0",urgency="immediate"} 1`,
		`fdbase_current_version_yanked 0`,
		`fdbase_update_check_last_success_timestamp_seconds `,
	} {
		if !strings.Contains(prom, want) {
			t.Fatalf("expected Prometheus metric %q in output:\n%s", want, prom)
		}
	}
}

func TestUpdateService_OfflineModeAndBundleImport(t *testing.T) {
	now := time.Date(2026, 7, 1, 0, 0, 0, 0, time.UTC)
	payload := []byte("offline-tarball-content")
	sum := sha256.Sum256(payload)
	m := updater.Manifest{
		SchemaVersion: updater.ManifestSchemaVersionV1,
		Seq:           20,
		PublishedAt:   now.Add(-40 * 24 * time.Hour),
		ExpiresAt:     now.Add(-5 * 24 * time.Hour), // Expired in wall-clock time, allowed in air-gap offline mode!
		Channels:      map[string]updater.ChannelInfo{"stable": {Latest: "0.5.0"}},
		Releases: map[string]updater.ReleaseInfo{
			"0.5.0": {
				Version:       "0.5.0",
				MigrationRisk: updater.MigrationRiskBackupRecommended,
				Artifacts: &updater.ReleaseArtifacts{
					LinuxTarball: map[string]updater.FileArtifact{
						"amd64": {Filename: "fdbase_0.5.0_linux_amd64.tar.gz", SHA256: hex.EncodeToString(sum[:])},
					},
				},
			},
		},
	}
	mBytes, sigBytes, roots := signTestManifest(t, m, now)
	var bundleBuf bytes.Buffer
	if err := updater.CreateOfflineBundle(&bundleBuf, mBytes, sigBytes, map[string][]byte{
		"fdbase_0.5.0_linux_amd64.tar.gz": payload,
	}); err != nil {
		t.Fatal(err)
	}

	svc, err := NewUpdateService(UpdateServiceConfig{
		DataDir:            t.TempDir(),
		CurrentVersion:     "0.3.0",
		DeployMode:         "oem",
		OfflineMode:        true,
		UpdateCheckEnabled: true,
		RootKeys:           roots,
		Now:                func() time.Time { return now },
	})
	if err != nil {
		t.Fatal(err)
	}

	// Outbound check strictly fails with ErrOfflineMode.
	if _, err := svc.CheckNow(context.Background()); !errors.Is(err, updater.ErrOfflineMode) {
		t.Fatalf("expected ErrOfflineMode in offline mode, got %v", err)
	}

	// Offline bundle import verifies Ed25519 + SHA-256 and updates manifest state.
	res, err := svc.ImportOfflineBundle(context.Background(), &bundleBuf, "fdbase-0.5.0.fdbpkg")
	if err != nil {
		t.Fatalf("ImportOfflineBundle failed: %v", err)
	}
	if res.Manifest.Seq != 20 {
		t.Fatalf("unexpected imported seq: %d", res.Manifest.Seq)
	}
	plan, err := svc.Plan(context.Background(), "")
	if err != nil || !plan.UpdateAvailable || plan.TargetVersion != "0.5.0" {
		t.Fatalf("unexpected plan after offline import: plan=%+v err=%v", plan, err)
	}
}

func TestUpdateService_UnixSocketIPCAndSSEEventResume(t *testing.T) {
	// Use a short socket path under /tmp to stay well within macOS 104-byte sun_path limit.
	sockDir, err := os.MkdirTemp("/tmp", "fdb-upd-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	sockPath := filepath.Join(sockDir, "u.sock")
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("listen unix: %v", err)
	}
	defer ln.Close()

	mux := http.NewServeMux()
	mux.HandleFunc("/v1/status", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(UpdaterDaemonStatus{
			Running:       true,
			Busy:          false,
			CurrentTarget: "/opt/fdbase/releases/0.3.0",
		})
	})
	mux.HandleFunc("/v1/upgrade", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusAccepted)
		_ = json.NewEncoder(w).Encode(UpdaterJobResponse{
			Accepted:      true,
			JobID:         "job-123",
			Phase:         "preflight",
			TargetVersion: "0.5.0",
		})
	})
	srv := &http.Server{Handler: mux}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	dataDir := t.TempDir()
	svc, err := NewUpdateService(UpdateServiceConfig{
		DataDir:           dataDir,
		DeployMode:        "oem",
		OfflineMode:       true,
		UpdaterSocketPath: sockPath,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !svc.UpdaterAvailable() {
		t.Fatalf("expected UpdaterAvailable() == true")
	}

	dst, err := svc.UpdaterStatus(context.Background())
	if err != nil || !dst.Running || dst.CurrentTarget != "/opt/fdbase/releases/0.3.0" {
		t.Fatalf("unexpected UpdaterStatus: %+v err=%v", dst, err)
	}
	job, err := svc.TriggerUpgrade(context.Background(), UpdaterUpgradeRequest{TargetVersion: "0.5.0"})
	if err != nil || !job.Accepted || job.JobID != "job-123" {
		t.Fatalf("unexpected TriggerUpgrade: %+v err=%v", job, err)
	}

	// Test JSONL event stream resume with Last-Event-ID.
	events := []UpgradeEvent{
		{ID: "1", JobID: "job-123", Phase: "preflight", Status: "ok", ProgressPct: 10},
		{ID: "2", JobID: "job-123", Phase: "backup", Status: "ok", ProgressPct: 30},
		{ID: "3", JobID: "job-123", Phase: "completed", Status: "completed", ProgressPct: 100},
	}
	var lines bytes.Buffer
	for _, ev := range events {
		b, _ := json.Marshal(ev)
		lines.Write(b)
		lines.WriteByte('\n')
	}
	if err := os.WriteFile(svc.EventsFilePath(), lines.Bytes(), 0o640); err != nil {
		t.Fatal(err)
	}

	var resumed []string
	err = ReadUpgradeEvents(context.Background(), svc.EventsFilePath(), "job-123", "1", false, func(ev UpgradeEvent) error {
		resumed = append(resumed, ev.ID+":"+ev.Phase)
		return nil
	})
	if err != nil {
		t.Fatalf("ReadUpgradeEvents failed: %v", err)
	}
	if len(resumed) != 2 || resumed[0] != "2:backup" || resumed[1] != "3:completed" {
		t.Fatalf("expected resumed events [2:backup 3:completed], got %+v", resumed)
	}
}
