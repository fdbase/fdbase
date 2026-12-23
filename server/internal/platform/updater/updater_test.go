package updater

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
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type testKeyBundle struct {
	rootID      string
	rootPub     ed25519.PublicKey
	rootPriv    ed25519.PrivateKey
	releaseID   string
	releasePub  ed25519.PublicKey
	releasePriv ed25519.PrivateKey
	cert        ReleaseKeyCert
	now         time.Time
}

func newTestKeyBundle(t *testing.T) testKeyBundle {
	t.Helper()
	now := time.Date(2026, 6, 15, 12, 0, 0, 0, time.UTC)
	rootPub, rootPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate root key: %v", err)
	}
	relPub, relPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate release key: %v", err)
	}
	cert, err := SignKeyCert("root-test-1", rootPriv, ReleaseKeyCert{
		KeyID:     "rel-test-2026-q2",
		PublicKey: hex.EncodeToString(relPub),
		NotBefore: now.Add(-24 * time.Hour),
		NotAfter:  now.Add(180 * 24 * time.Hour),
	})
	if err != nil {
		t.Fatalf("sign key cert: %v", err)
	}
	return testKeyBundle{
		rootID:      "root-test-1",
		rootPub:     rootPub,
		rootPriv:    rootPriv,
		releaseID:   "rel-test-2026-q2",
		releasePub:  relPub,
		releasePriv: relPriv,
		cert:        cert,
		now:         now,
	}
}

func sampleManifest(seq uint64, expiresAt time.Time, signingKeyID string) Manifest {
	return Manifest{
		SchemaVersion: ManifestSchemaVersionV1,
		Seq:           seq,
		PublishedAt:   expiresAt.Add(-30 * 24 * time.Hour),
		ExpiresAt:     expiresAt,
		SigningKeyID:  signingKeyID,
		Channels: map[string]ChannelInfo{
			"stable": {
				Latest:      "0.5.0",
				Recommended: "0.5.0",
			},
			"lts": {
				Latest:      "0.4.2",
				Recommended: "0.4.2",
			},
		},
		Releases: map[string]ReleaseInfo{
			"0.4.2": {
				Version:       "0.4.2",
				Channel:       "stable",
				MigrationRisk: MigrationRiskBackupRecommended,
				ReleaseNotes: &ReleaseNotes{
					URL:          "https://github.com/realchendahuang/fdbase/releases/tag/v0.4.2",
					HighlightsZH: []string{"历史数据回填迁移"},
					HighlightsEN: []string{"Required backfill migration"},
				},
			},
			"0.5.0": {
				Version: "0.5.0",
				Channel: "stable",
				UpgradeGraph: &UpgradeGraph{
					MinUpgradeFrom: "0.4.0",
					MandatoryHops: []MandatoryHop{
						{
							WhenBelow:   "0.4.0",
							MustInstall: "0.4.2",
							ReasonZH:    "从低于 0.4.0 升级前必经 0.4.2",
							ReasonEN:    "Must install 0.4.2 before upgrading to 0.5.0",
						},
					},
				},
				Database: &DatabaseRequirements{
					MinPGMajor:         17,
					RequiredExtensions: []string{"vector"},
					MigrationRisk:      MigrationRiskBackupRecommended,
					RollbackSafeTo:     "0.4.2",
					SchemaContract: &SchemaContract{
						CoreHead:                "0018_update.sql",
						BackwardCompatibleUntil: "0.4.0",
					},
				},
				DesktopCompat: &DesktopCompat{
					MinDesktopVersion:         "0.4.0",
					RecommendedDesktopVersion: "0.5.0",
					HardBlockBelow:            "0.3.0",
				},
				SecurityAdvisories: []SecurityAdvisory{
					{
						ID:            "GHSA-test-0001",
						CVE:           "CVE-2026-99999",
						CVSS:          9.1,
						Severity:      SeverityCritical,
						Urgency:       UrgencyImmediate,
						AffectedRange: "<0.5.0",
						SummaryZH:     "修复关键安全漏洞",
						SummaryEN:     "Fixes critical security issue",
					},
				},
				Artifacts: &ReleaseArtifacts{
					Docker: map[string]DockerArtifact{
						"full": {Ref: "ghcr.io/realchendahuang/fdbase:0.5.0", Digest: "sha256:aaaa"},
						"slim": {Ref: "ghcr.io/realchendahuang/fdbase:0.5.0-slim", Digest: "sha256:bbbb"},
					},
					Helm: &HelmArtifact{ChartRef: "oci://ghcr.io/realchendahuang/charts/fdbase", Version: "0.5.0"},
					LinuxTarball: map[string]FileArtifact{
						"amd64": {Filename: "fdbase_0.5.0_linux_amd64.tar.gz", SHA256: strings.Repeat("a", 64)},
					},
				},
			},
		},
	}
}

func TestVerifyManifest_ValidTamperRollbackAndExpiry(t *testing.T) {
	kb := newTestKeyBundle(t)
	m := sampleManifest(42, kb.now.Add(15*24*time.Hour), kb.releaseID)
	mBytes, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	sigBytes, err := SignManifest(mBytes, kb.releasePriv, kb.cert, kb.now)
	if err != nil {
		t.Fatal(err)
	}

	v := NewVerifier(VerifierConfig{
		RootKeys:    []RootKey{{ID: kb.rootID, PublicKey: kb.rootPub}},
		LastSeenSeq: 41,
		Now:         func() time.Time { return kb.now },
	})

	// 1. Valid verification succeeds.
	got, err := v.VerifyManifest(mBytes, sigBytes)
	if err != nil {
		t.Fatalf("expected valid manifest, got error: %v", err)
	}
	if got.Seq != 42 || got.Channels["stable"].Latest != "0.5.0" {
		t.Fatalf("unexpected parsed manifest: %+v", got)
	}

	// 2. 1-bit tamper in manifest fails closed!
	tampered := append([]byte(nil), mBytes...)
	tampered[len(tampered)/2] ^= 0x01
	if _, err := v.VerifyManifest(tampered, sigBytes); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("expected ErrInvalidSignature on 1-bit manifest tamper, got: %v", err)
	}

	// 3. Missing signature fails closed!
	if _, err := v.VerifyManifest(mBytes, nil); !errors.Is(err, ErrMissingSignature) {
		t.Fatalf("expected ErrMissingSignature on empty sig, got: %v", err)
	}

	// 4. Sequence rollback (seq 42 < lastSeenSeq 43) fails!
	vRollback := NewVerifier(VerifierConfig{
		RootKeys:    []RootKey{{ID: kb.rootID, PublicKey: kb.rootPub}},
		LastSeenSeq: 43,
		Now:         func() time.Time { return kb.now },
	})
	if _, err := vRollback.VerifyManifest(mBytes, sigBytes); !errors.Is(err, ErrRollbackDetected) {
		t.Fatalf("expected ErrRollbackDetected, got: %v", err)
	}

	// 5. Expired manifest (anti-freeze) fails!
	vExpired := NewVerifier(VerifierConfig{
		RootKeys: []RootKey{{ID: kb.rootID, PublicKey: kb.rootPub}},
		Now:      func() time.Time { return kb.now.Add(16 * 24 * time.Hour) },
	})
	if _, err := vExpired.VerifyManifest(mBytes, sigBytes); !errors.Is(err, ErrManifestExpired) {
		t.Fatalf("expected ErrManifestExpired, got: %v", err)
	}

	// 6. Revoked key fails!
	vRevoked := NewVerifier(VerifierConfig{
		RootKeys:      []RootKey{{ID: kb.rootID, PublicKey: kb.rootPub}},
		RevokedKeyIDs: []string{kb.releaseID},
		Now:           func() time.Time { return kb.now },
	})
	if _, err := vRevoked.VerifyManifest(mBytes, sigBytes); !errors.Is(err, ErrRevokedKey) {
		t.Fatalf("expected ErrRevokedKey, got: %v", err)
	}

	// 7. Unknown root key fails!
	vOtherRoot := NewVerifier(VerifierConfig{
		RootKeys: []RootKey{{ID: "other-root", PublicKey: kb.rootPub}},
		Now:      func() time.Time { return kb.now },
	})
	if _, err := vOtherRoot.VerifyManifest(mBytes, sigBytes); !errors.Is(err, ErrUnknownRootKey) {
		t.Fatalf("expected ErrUnknownRootKey, got: %v", err)
	}
}

func TestVerifySHA256_FailClosed(t *testing.T) {
	payload := []byte("fdbase-release-binary-bytes")
	sum := sha256.Sum256(payload)
	hexSum := hex.EncodeToString(sum[:])

	if _, _, err := VerifySHA256(bytes.NewReader(payload), ""); !errors.Is(err, ErrMissingChecksum) {
		t.Fatalf("expected ErrMissingChecksum on empty expected hash, got %v", err)
	}
	if _, _, err := VerifySHA256(bytes.NewReader(payload), strings.Repeat("0", 64)); !errors.Is(err, ErrChecksumMismatch) {
		t.Fatalf("expected ErrChecksumMismatch on wrong hash, got %v", err)
	}
	got, n, err := VerifySHA256(bytes.NewReader(payload), "sha256:"+hexSum)
	if err != nil || got != hexSum || n != int64(len(payload)) {
		t.Fatalf("expected valid sha256 match, got sum=%q n=%d err=%v", got, n, err)
	}
}

func TestOfflineModeExecutesZeroHTTPRequests(t *testing.T) {
	var hits atomic.Int64
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	fetcher := NewFetcher(true, HTTPFetcherConfig{
		PrimaryURL: srv.URL + "/manifest.json",
		HTTPClient: srv.Client(),
	})
	_, err := fetcher.Fetch(context.Background(), "")
	if !errors.Is(err, ErrOfflineMode) {
		t.Fatalf("expected ErrOfflineMode, got %v", err)
	}
	if hits.Load() != 0 {
		t.Fatalf("expected 0 HTTP requests in OfflineMode, got %d", hits.Load())
	}
}

func TestHTTPFetcher_ZeroTelemetryETagAndMirrorFallback(t *testing.T) {
	kb := newTestKeyBundle(t)
	m := sampleManifest(10, kb.now.Add(10*24*time.Hour), kb.releaseID)
	mBytes, _ := json.Marshal(m)
	sigBytes, _ := SignManifest(mBytes, kb.releasePriv, kb.cert, kb.now)

	// Primary returns SPA HTML 200 trap (must be rejected!).
	primarySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("<!doctype html><html>SPA fallback</html>"))
	}))
	defer primarySrv.Close()

	var mirrorSeenUA string
	var mirrorSeenETag string
	mirrorSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mirrorSeenUA = r.Header.Get("User-Agent")
		mirrorSeenETag = r.Header.Get("If-None-Match")
		if r.URL.Path == "/releases/manifest.json" {
			if mirrorSeenETag == `"etag-v10"` {
				w.WriteHeader(http.StatusNotModified)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("ETag", `"etag-v10"`)
			_, _ = w.Write(mBytes)
			return
		}
		if r.URL.Path == "/releases/manifest.json.sig" {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write(sigBytes)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer mirrorSrv.Close()

	fetcher := NewHTTPFetcher(HTTPFetcherConfig{
		PrimaryURL:      primarySrv.URL + "/releases/manifest.json",
		MirrorURL:       mirrorSrv.URL + "/releases/manifest.json",
		DisableFallback: true,
		Timeout:         3 * time.Second,
		HTTPClient:      mirrorSrv.Client(),
	})

	res, err := fetcher.Fetch(context.Background(), "")
	if err != nil {
		t.Fatalf("expected mirror fallback to succeed, got %v", err)
	}
	if res.NotModified || res.ETag != `"etag-v10"` || res.SourceURL != mirrorSrv.URL+"/releases/manifest.json" {
		t.Fatalf("unexpected fetch result: %+v", res)
	}
	if mirrorSeenUA != UpdaterUserAgent {
		t.Fatalf("expected zero-telemetry User-Agent %q, got %q", UpdaterUserAgent, mirrorSeenUA)
	}

	// Second fetch with ETag returns 304 NotModified.
	res304, err := fetcher.Fetch(context.Background(), res.ETag)
	if err != nil || !res304.NotModified {
		t.Fatalf("expected NotModified=true on matching ETag, got res=%+v err=%v", res304, err)
	}
}

func TestResolveUpgradePlan_MultiHopDAGAndCommands(t *testing.T) {
	kb := newTestKeyBundle(t)
	m := sampleManifest(42, kb.now.Add(10*24*time.Hour), kb.releaseID)

	plan, err := ResolveUpgradePlan(&m, ResolveOptions{
		CurrentVersion: "0.3.0",
		Channel:        "stable",
		InstanceSalt:   "fixed-salt-0123456789abcdef",
		DeployMode:     "docker",
		ImageVariant:   "slim",
		Arch:           "amd64",
		Now:            kb.now,
	})
	if err != nil {
		t.Fatalf("ResolveUpgradePlan failed: %v", err)
	}
	if !plan.UpdateAvailable || plan.TargetVersion != "0.5.0" {
		t.Fatalf("expected update to 0.5.0, got %+v", plan)
	}
	if len(plan.Hops) != 2 {
		t.Fatalf("expected 2 hops (0.3.0 -> 0.4.2 -> 0.5.0), got %d: %+v", len(plan.Hops), plan.Hops)
	}
	if plan.Hops[0].From != "0.3.0" || plan.Hops[0].To != "0.4.2" || !plan.Hops[0].Mandatory {
		t.Fatalf("unexpected hop[0]: %+v", plan.Hops[0])
	}
	if plan.Hops[1].From != "0.4.2" || plan.Hops[1].To != "0.5.0" {
		t.Fatalf("unexpected hop[1]: %+v", plan.Hops[1])
	}
	if plan.Urgency != UrgencyImmediate || len(plan.Advisories) != 1 || plan.Advisories[0].CVE != "CVE-2026-99999" {
		t.Fatalf("expected immediate critical advisory, got urgency=%q advisories=%+v", plan.Urgency, plan.Advisories)
	}
	if !plan.BackupRequired || plan.OverallRisk != MigrationRiskBackupRecommended {
		t.Fatalf("expected backup_recommended & BackupRequired=true, got %+v", plan)
	}
	if len(plan.Commands) == 0 || !strings.Contains(plan.Commands[0].Command, "0.4.2") {
		t.Fatalf("expected docker commands targeting next hop 0.4.2, got %+v", plan.Commands)
	}

	// Verify slim docker variant command on direct 0.4.2 -> 0.5.0 hop.
	directPlan, err := ResolveUpgradePlan(&m, ResolveOptions{
		CurrentVersion: "0.4.2",
		Channel:        "stable",
		DeployMode:     "docker",
		ImageVariant:   "slim",
		Now:            kb.now,
	})
	if err != nil || len(directPlan.Hops) != 1 {
		t.Fatalf("expected 1 direct hop, got plan=%+v err=%v", directPlan, err)
	}
	foundSlim := false
	for _, cmd := range directPlan.Commands {
		if strings.Contains(cmd.Command, "0.5.0-slim@sha256:bbbb") {
			foundSlim = true
		}
	}
	if !foundSlim {
		t.Fatalf("expected slim image digest command, got %+v", directPlan.Commands)
	}
}

func TestRolloutBucketingIsDeterministic(t *testing.T) {
	b1 := RolloutBucket("instance-salt-abc", "rel-0.5.0-wave1")
	b2 := RolloutBucket("instance-salt-abc", "rel-0.5.0-wave1")
	if b1 != b2 {
		t.Fatalf("expected deterministic bucket, got %d vs %d", b1, b2)
	}
	if b1 < 0 || b1 >= 100 {
		t.Fatalf("bucket out of [0,99]: %d", b1)
	}

	// Exact boundary check: InRollout is false when percentage == bucket, true when percentage == bucket+1.
	if InRollout("instance-salt-abc", "0.5.0", "rel-0.5.0-wave1", b1) {
		t.Fatalf("expected InRollout false at percentage == bucket (%d)", b1)
	}
	if !InRollout("instance-salt-abc", "0.5.0", "rel-0.5.0-wave1", b1+1) {
		t.Fatalf("expected InRollout true at percentage == bucket+1 (%d)", b1+1)
	}
	if InRollout("instance-salt-abc", "0.5.0", "rel-0.5.0-wave1", 0) {
		t.Fatalf("expected InRollout false at 0%%")
	}
	if !InRollout("instance-salt-abc", "0.5.0", "rel-0.5.0-wave1", 100) {
		t.Fatalf("expected InRollout true at 100%%")
	}

	// Verify channel rollout deferral vs promotion in ResolveUpgradePlan.
	kb := newTestKeyBundle(t)
	m := sampleManifest(50, kb.now.Add(10*24*time.Hour), kb.releaseID)
	promoteTime := kb.now.Add(48 * time.Hour)
	m.Channels["stable"] = ChannelInfo{
		Latest: "0.5.0",
		Rollout: &RolloutPolicy{
			TargetVersion:   "0.5.0",
			FallbackVersion: "0.4.2",
			Percentage:      0,
			BucketSalt:      "wave-0",
			PromoteAfter:    &promoteTime,
		},
	}
	deferred, err := ResolveUpgradePlan(&m, ResolveOptions{
		CurrentVersion: "0.3.0",
		Channel:        "stable",
		InstanceSalt:   "instance-salt-abc",
		Now:            kb.now,
	})
	if err != nil || !deferred.RolloutDeferred || deferred.TargetVersion != "0.4.2" {
		t.Fatalf("expected rollout deferral to 0.4.2, got %+v err=%v", deferred, err)
	}
	promoted, err := ResolveUpgradePlan(&m, ResolveOptions{
		CurrentVersion: "0.3.0",
		Channel:        "stable",
		InstanceSalt:   "instance-salt-abc",
		Now:            promoteTime.Add(time.Minute),
	})
	if err != nil || promoted.RolloutDeferred || promoted.TargetVersion != "0.5.0" {
		t.Fatalf("expected rollout promotion to 0.5.0 after promote_after, got %+v err=%v", promoted, err)
	}
}

func TestOfflineBundle_VerifyExtractAndRejectTampered(t *testing.T) {
	kb := newTestKeyBundle(t)
	payloadBytes := []byte("mock-linux-release-tarball-payload")
	payloadHash := sha256.Sum256(payloadBytes)
	payloadHex := hex.EncodeToString(payloadHash[:])

	m := sampleManifest(60, kb.now.Add(10*24*time.Hour), kb.releaseID)
	rel := m.Releases["0.5.0"]
	rel.Artifacts.LinuxTarball["amd64"] = FileArtifact{
		Filename: "fdbase_0.5.0_linux_amd64.tar.gz",
		Size:     int64(len(payloadBytes)),
		SHA256:   payloadHex,
	}
	m.Releases["0.5.0"] = rel
	mBytes, _ := json.Marshal(m)
	sigBytes, _ := SignManifest(mBytes, kb.releasePriv, kb.cert, kb.now)

	stagingRoot := filepath.Join(t.TempDir(), "staging")
	verifier := NewVerifier(VerifierConfig{
		RootKeys: []RootKey{{ID: kb.rootID, PublicKey: kb.rootPub}},
		Now:      func() time.Time { return kb.now },
	})

	// 1. Valid bundle succeeds.
	var validBuf bytes.Buffer
	if err := CreateOfflineBundle(&validBuf, mBytes, sigBytes, map[string][]byte{
		"fdbase_0.5.0_linux_amd64.tar.gz": payloadBytes,
	}); err != nil {
		t.Fatal(err)
	}
	res, err := VerifyAndExtractBundle(&validBuf, OfflineBundleOptions{
		StagingRoot: stagingRoot,
		Verifier:    verifier,
	})
	if err != nil {
		t.Fatalf("expected valid offline bundle, got %v", err)
	}
	if res.Manifest.Seq != 60 || res.ExtractedFiles["fdbase_0.5.0_linux_amd64.tar.gz"] != payloadHex {
		t.Fatalf("unexpected bundle result: %+v", res)
	}

	// 2. Tampered payload fails closed and cleans up staging dir.
	var badPayloadBuf bytes.Buffer
	if err := CreateOfflineBundle(&badPayloadBuf, mBytes, sigBytes, map[string][]byte{
		"fdbase_0.5.0_linux_amd64.tar.gz": []byte("tampered-bytes"),
	}); err != nil {
		t.Fatal(err)
	}
	stagingBad := filepath.Join(t.TempDir(), "staging-bad")
	if _, err := VerifyAndExtractBundle(&badPayloadBuf, OfflineBundleOptions{
		StagingRoot: stagingBad,
		Verifier:    verifier,
	}); !errors.Is(err, ErrChecksumMismatch) {
		t.Fatalf("expected ErrChecksumMismatch, got %v", err)
	}
	entries, _ := os.ReadDir(stagingBad)
	if len(entries) != 0 {
		t.Fatalf("expected failed staging dir to be cleaned up, found %d entries", len(entries))
	}

	// 3. Path traversal archive is rejected!
	var evilBuf bytes.Buffer
	gz := gzip.NewWriter(&evilBuf)
	tw := tar.NewWriter(gz)
	_ = tw.WriteHeader(&tar.Header{Name: "../escape.txt", Mode: 0o644, Size: 4})
	_, _ = tw.Write([]byte("evil"))
	_ = tw.Close()
	_ = gz.Close()
	if _, err := VerifyAndExtractBundle(&evilBuf, OfflineBundleOptions{
		StagingRoot: filepath.Join(t.TempDir(), "staging-evil"),
		Verifier:    verifier,
	}); !errors.Is(err, ErrBundlePathTraversal) {
		t.Fatalf("expected ErrBundlePathTraversal, got %v", err)
	}
}
