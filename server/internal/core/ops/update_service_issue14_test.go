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
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/platform/updater"
)

func TestUpdateService_304OnExpiredCachedManifestFailsClosed(t *testing.T) {
	now := time.Date(2026, 6, 20, 10, 0, 0, 0, time.UTC)
	curNow := now

	m := updater.Manifest{
		SchemaVersion: updater.ManifestSchemaVersionV1,
		Seq:           10,
		PublishedAt:   now.Add(-time.Hour),
		ExpiresAt:     now.Add(24 * time.Hour),
		Channels:      map[string]updater.ChannelInfo{"stable": {Latest: "0.4.0"}},
		Releases: map[string]updater.ReleaseInfo{
			"0.4.0": {Version: "0.4.0", Channel: "stable"},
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

	svc, err := NewUpdateService(UpdateServiceConfig{
		DataDir:            t.TempDir(),
		CurrentVersion:     "0.3.0",
		UpdateCheckEnabled: true,
		ManualCooldown:     time.Second,
		Fetcher:            fetcher,
		RootKeys:           roots,
		Now:                func() time.Time { return curNow },
	})
	if err != nil {
		t.Fatal(err)
	}

	// First check populates cached manifest with ExpiresAt = now + 24h.
	st1, err := svc.CheckNow(context.Background())
	if err != nil {
		t.Fatalf("initial CheckNow failed: %v", err)
	}
	origSuccessAt := *st1.LastSuccessAt

	// Advance clock PAST ExpiresAt (+48h), and have upstream return HTTP 304 Not Modified (freeze attack!).
	curNow = now.Add(48 * time.Hour)
	fetcher.result = &updater.FetchResult{
		NotModified: true,
		ETag:        `"etag-10"`,
		SourceURL:   "https://fdbase.com/releases/manifest.json",
		FetchedAt:   curNow,
	}

	st2, err := svc.CheckNow(context.Background())
	if !errors.Is(err, updater.ErrManifestExpired) {
		t.Fatalf("SECURITY BUG: expected ErrManifestExpired on HTTP 304 with expired cached manifest, got err=%v", err)
	}
	if st2.LastSuccessAt == nil || !st2.LastSuccessAt.Equal(origSuccessAt) {
		t.Fatalf("SECURITY BUG: HTTP 304 on expired manifest refreshed LastSuccessAt (%v -> %v)", origSuccessAt, st2.LastSuccessAt)
	}
}

type blockingFetcher struct {
	started chan struct{}
	release chan struct{}
	result  *updater.FetchResult
}

func (f *blockingFetcher) Fetch(ctx context.Context, _ string) (*updater.FetchResult, error) {
	close(f.started)
	select {
	case <-f.release:
		return f.result, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func TestUpdateService_ConcurrentOfflineImportCannotBeOverwrittenByOlderFetch(t *testing.T) {
	now := time.Date(2026, 6, 20, 10, 0, 0, 0, time.UTC)

	// Older online manifest (seq=40) vs newer offline bundle (seq=50) sharing the same root key.
	mOld := updater.Manifest{
		SchemaVersion: updater.ManifestSchemaVersionV1,
		Seq:           40,
		PublishedAt:   now.Add(-2 * time.Hour),
		ExpiresAt:     now.Add(48 * time.Hour),
		Channels:      map[string]updater.ChannelInfo{"stable": {Latest: "0.4.0"}},
		Releases:      map[string]updater.ReleaseInfo{"0.4.0": {Version: "0.4.0"}},
	}
	oldBytes, oldSig, rootsOld := signTestManifest(t, mOld, now)

	payload := []byte("offline-pkg-seq-50")
	pSum := sha256.Sum256(payload)
	mNew := updater.Manifest{
		SchemaVersion: updater.ManifestSchemaVersionV1,
		Seq:           50,
		PublishedAt:   now.Add(-time.Hour),
		ExpiresAt:     now.Add(48 * time.Hour),
		Channels:      map[string]updater.ChannelInfo{"stable": {Latest: "0.5.0"}},
		Releases: map[string]updater.ReleaseInfo{
			"0.5.0": {
				Version: "0.5.0",
				Artifacts: &updater.ReleaseArtifacts{
					LinuxTarball: map[string]updater.FileArtifact{
						"amd64": {Filename: "fdbase_0.5.0_linux_amd64.tar.gz", SHA256: hex.EncodeToString(pSum[:])},
					},
				},
			},
		},
	}
	newBytes, newSig, rootsNew := signTestManifest(t, mNew, now)
	// Combine both test root keys with distinct IDs? Actually signTestManifest uses "root-ops-1".
	// Let's re-sign mNew with a distinct root key or reuse rootsOld by giving rootsNew a distinct ID—easier:
	// let's just trust both keys by modifying rootsNew ID? No, cert has RootKeyID "root-ops-1".
	// Instead, let's test using the same root keypair!
	_ = newBytes
	_ = newSig
	_ = rootsNew

	// Build both manifests under the same root keypair:
	bf := &blockingFetcher{
		started: make(chan struct{}),
		release: make(chan struct{}),
		result: &updater.FetchResult{
			ManifestBytes: oldBytes,
			SigBytes:      oldSig,
			ETag:          `"seq-40"`,
			SourceURL:     "https://fdbase.com/releases/manifest.json",
			FetchedAt:     now,
		},
	}

	svc, err := NewUpdateService(UpdateServiceConfig{
		DataDir:            t.TempDir(),
		CurrentVersion:     "0.3.0",
		UpdateCheckEnabled: true,
		ManualCooldown:     time.Second,
		Fetcher:            bf,
		RootKeys:           rootsOld,
		Now:                func() time.Time { return now },
	})
	if err != nil {
		t.Fatal(err)
	}

	// Start slow online CheckNow (which reads lastSeenSeq=0 before blocking on network).
	fetchDone := make(chan error, 1)
	go func() {
		_, fErr := svc.CheckNow(context.Background())
		fetchDone <- fErr
	}()

	<-bf.started

	// While online fetch is in flight, simulate a newer offline import advancing state to seq=50!
	svc.mu.Lock()
	svc.cfg.RootKeys = rootsNew
	svc.mu.Unlock()
	var bundleBuf bytes.Buffer
	if err := updater.CreateOfflineBundle(&bundleBuf, newBytes, newSig, map[string][]byte{
		"fdbase_0.5.0_linux_amd64.tar.gz": payload,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.ImportOfflineBundle(context.Background(), &bundleBuf, "fdbase-0.5.0.fdbpkg"); err != nil {
		t.Fatalf("ImportOfflineBundle seq=50 failed: %v", err)
	}

	// Restore rootsOld so online fetch passes signature verification (seq=40 < current seq=50).
	svc.mu.Lock()
	svc.cfg.RootKeys = rootsOld
	svc.mu.Unlock()

	close(bf.release)
	fetchErr := <-fetchDone
	if !errors.Is(fetchErr, updater.ErrRollbackDetected) {
		t.Fatalf("SECURITY BUG: slower online fetch (seq=40) was not rejected with ErrRollbackDetected after offline seq=50: err=%v", fetchErr)
	}
	st := svc.Status(context.Background())
	if st.ManifestSeq != 50 || st.LatestVersion != "0.5.0" {
		t.Fatalf("SECURITY BUG: slower online fetch overwrote newer offline manifest! got seq=%d latest=%q", st.ManifestSeq, st.LatestVersion)
	}
}

func TestUpdateService_TriggerUpgradeWiresOnlineArchiveStagingAndBundleID(t *testing.T) {
	now := time.Date(2026, 6, 20, 10, 0, 0, 0, time.UTC)
	tarPayload := []byte("verified-online-tarball-payload")
	tarSum := sha256.Sum256(tarPayload)
	tarHex := hex.EncodeToString(tarSum[:])
	tarName := "fdbase_0.5.0_linux_" + runtime.GOARCH + ".tar.gz"

	dlSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v0.5.0/"+tarName {
			_, _ = w.Write(tarPayload)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer dlSrv.Close()

	m := updater.Manifest{
		SchemaVersion: updater.ManifestSchemaVersionV1,
		Seq:           60,
		PublishedAt:   now.Add(-time.Hour),
		ExpiresAt:     now.Add(48 * time.Hour),
		Mirrors:       updater.ManifestMirrors{Global: dlSrv.URL},
		Channels:      map[string]updater.ChannelInfo{"stable": {Latest: "0.5.0"}},
		Releases: map[string]updater.ReleaseInfo{
			"0.5.0": {
				Version: "0.5.0",
				Artifacts: &updater.ReleaseArtifacts{
					LinuxTarball: map[string]updater.FileArtifact{
						runtime.GOARCH: {Filename: tarName, Size: int64(len(tarPayload)), SHA256: tarHex},
					},
				},
			},
		},
	}
	mBytes, sigBytes, roots := signTestManifest(t, m, now)

	sockDir, err := os.MkdirTemp("/tmp", "fdb-stage-")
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

	var captured UpdaterUpgradeRequest
	srv := &http.Server{
		Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_ = json.NewDecoder(r.Body).Decode(&captured)
			w.WriteHeader(http.StatusAccepted)
			_ = json.NewEncoder(w).Encode(UpdaterJobResponse{Accepted: true, JobID: "job-stage-1", Phase: "preflight"})
		}),
	}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	svc, err := NewUpdateService(UpdateServiceConfig{
		DataDir:            t.TempDir(),
		CurrentVersion:     "0.3.0",
		UpdateCheckEnabled: true,
		UpdaterSocketPath:  sockPath,
		Fetcher: &stubManifestFetcher{
			result: &updater.FetchResult{
				ManifestBytes: mBytes,
				SigBytes:      sigBytes,
				ETag:          `"seq-60"`,
				SourceURL:     dlSrv.URL + "/manifest.json",
				FetchedAt:     now,
			},
		},
		ArtifactHTTPClient: dlSrv.Client(),
		RootKeys:           roots,
		Now:                func() time.Time { return now },
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svc.CheckNow(context.Background()); err != nil {
		t.Fatalf("CheckNow: %v", err)
	}
	if _, err := svc.TriggerUpgrade(context.Background(), UpdaterUpgradeRequest{TargetVersion: "0.5.0"}); err != nil {
		t.Fatalf("TriggerUpgrade online staging: %v", err)
	}
	if captured.ArchivePath == "" || captured.ManifestPath == "" || captured.SigPath == "" {
		t.Fatalf("expected online staging to wire ManifestPath, SigPath, and ArchivePath, got %+v", captured)
	}
	if err := updater.VerifyFileSHA256(captured.ArchivePath, tarHex); err != nil {
		t.Fatalf("staged online archive SHA-256 mismatch: %v", err)
	}
}
