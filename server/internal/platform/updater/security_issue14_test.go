package updater

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestVerifyManifest_AirGapEnforcesSigningTimeWithinKeyCertWindow(t *testing.T) {
	kb := newTestKeyBundle(t)
	m := sampleManifest(70, kb.now.Add(10*24*time.Hour), kb.releaseID)
	m.PublishedAt = kb.now
	mBytes, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}

	// 1. Signed AFTER cert.NotAfter must be rejected even in AllowExpired (air-gap) mode!
	sigAfterNotAfter, err := SignManifest(mBytes, kb.releasePriv, kb.cert, kb.cert.NotAfter.Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	vAirGap := NewVerifier(VerifierConfig{
		RootKeys:     []RootKey{{ID: kb.rootID, PublicKey: kb.rootPub}},
		AllowExpired: true,
		Now:          func() time.Time { return kb.cert.NotAfter.Add(48 * time.Hour) },
	})
	if _, err := vAirGap.VerifyManifest(mBytes, sigAfterNotAfter); !errors.Is(err, ErrKeyCertExpired) {
		t.Fatalf("expected ErrKeyCertExpired when signed_at > cert.NotAfter in air-gap mode, got %v", err)
	}

	// 2. Signed BEFORE cert.NotBefore must also be rejected!
	sigBeforeNotBefore, err := SignManifest(mBytes, kb.releasePriv, kb.cert, kb.cert.NotBefore.Add(-time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := vAirGap.VerifyManifest(mBytes, sigBeforeNotBefore); !errors.Is(err, ErrKeyCertExpired) {
		t.Fatalf("expected ErrKeyCertExpired when signed_at < cert.NotBefore in air-gap mode, got %v", err)
	}

	// 3. Missing/zero signed_at must fail closed in air-gap mode!
	var env SignatureEnvelope
	if err := json.Unmarshal(sigAfterNotAfter, &env); err != nil {
		t.Fatal(err)
	}
	env.SignedAt = time.Time{}
	zeroSignedBytes, _ := json.Marshal(env)
	if _, err := vAirGap.VerifyManifest(mBytes, zeroSignedBytes); !errors.Is(err, ErrKeyCertExpired) {
		t.Fatalf("expected ErrKeyCertExpired when signed_at is zero in air-gap mode, got %v", err)
	}

	// 4. Signed INSIDE [NotBefore, NotAfter] succeeds in air-gap mode even when now > NotAfter and now > ExpiresAt!
	sigValidTime, err := SignManifest(mBytes, kb.releasePriv, kb.cert, kb.now)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := vAirGap.VerifyManifest(mBytes, sigValidTime); err != nil {
		t.Fatalf("expected air-gap manifest signed inside cert validity window to succeed, got %v", err)
	}
}

func TestOfflineBundle_RejectsUnsignedSHA256SUMSExtraFileAndPreExtractionUntrustedPayload(t *testing.T) {
	kb := newTestKeyBundle(t)
	payloadBytes := []byte("legit-release-tarball")
	payloadSum := sha256.Sum256(payloadBytes)
	payloadHex := hex.EncodeToString(payloadSum[:])

	extraEvil := []byte("attacker-injected-binary")
	extraEvilSum := sha256.Sum256(extraEvil)
	extraEvilHex := hex.EncodeToString(extraEvilSum[:])

	m := sampleManifest(80, kb.now.Add(10*24*time.Hour), kb.releaseID)
	rel := m.Releases["0.5.0"]
	rel.Artifacts.LinuxTarball["amd64"] = FileArtifact{
		Filename: "fdbase_0.5.0_linux_amd64.tar.gz",
		Size:     int64(len(payloadBytes)),
		SHA256:   payloadHex,
	}
	m.Releases["0.5.0"] = rel
	mBytes, _ := json.Marshal(m)
	sigBytes, _ := SignManifest(mBytes, kb.releasePriv, kb.cert, kb.now)

	verifier := NewVerifier(VerifierConfig{
		RootKeys: []RootKey{{ID: kb.rootID, PublicKey: kb.rootPub}},
		Now:      func() time.Time { return kb.now },
	})

	// 1. Unsigned SHA256SUMS listing an attacker-added extra file MUST be rejected!
	unsignedSums := []byte(extraEvilHex + "  evil-payload.bin\n" + payloadHex + "  fdbase_0.5.0_linux_amd64.tar.gz\n")
	var unsignedBundle bytes.Buffer
	if err := CreateOfflineBundle(&unsignedBundle, mBytes, sigBytes, map[string][]byte{
		"fdbase_0.5.0_linux_amd64.tar.gz": payloadBytes,
		"SHA256SUMS":                      unsignedSums,
		"evil-payload.bin":                extraEvil,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := VerifyAndExtractBundle(&unsignedBundle, OfflineBundleOptions{
		StagingRoot: filepath.Join(t.TempDir(), "staging-unsigned-sums"),
		Verifier:    verifier,
	}); err == nil {
		t.Fatalf("expected bundle with unsigned SHA256SUMS extra file to be REJECTED")
	}

	// 2. Forged SHA256SUMS.sig MUST be rejected (never silently skipped)!
	var forgedSigBundle bytes.Buffer
	if err := CreateOfflineBundle(&forgedSigBundle, mBytes, sigBytes, map[string][]byte{
		"fdbase_0.5.0_linux_amd64.tar.gz": payloadBytes,
		"SHA256SUMS":                      unsignedSums,
		"SHA256SUMS.sig":                  []byte(`{"signature":"forged"}`),
		"evil-payload.bin":                extraEvil,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := VerifyAndExtractBundle(&forgedSigBundle, OfflineBundleOptions{
		StagingRoot: filepath.Join(t.TempDir(), "staging-forged-sums-sig"),
		Verifier:    verifier,
	}); err == nil {
		t.Fatalf("expected bundle with forged SHA256SUMS.sig to be REJECTED")
	}

	// 3. Untrusted bundle must NOT extract payload files to disk before Ed25519 verification!
	// Construct a tar where a payload appears BEFORE manifest.json and manifest.json.sig is invalid.
	var payloadFirstBuf bytes.Buffer
	gz := gzip.NewWriter(&payloadFirstBuf)
	tw := tar.NewWriter(gz)
	writeEnt := func(name string, data []byte) {
		if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0o640, Size: int64(len(data))}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	writeEnt("fdbase_0.5.0_linux_amd64.tar.gz", payloadBytes)
	writeEnt("manifest.json", mBytes)
	writeEnt("manifest.json.sig", []byte(`{"invalid":true}`))
	_ = tw.Close()
	_ = gz.Close()

	// Point StagingRoot to a read-only directory (0500) so any attempt to write payload files BEFORE
	// verifying Ed25519 would fail with permission error instead of ErrInvalidEnvelope/ErrBundleMissingManifest!
	roParent := t.TempDir()
	roStaging := filepath.Join(roParent, "ro-staging")
	if err := os.MkdirAll(roStaging, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(roStaging, 0o700) })

	_, err := VerifyAndExtractBundle(bytes.NewReader(payloadFirstBuf.Bytes()), OfflineBundleOptions{
		StagingRoot: roStaging,
		Verifier:    verifier,
	})
	if err == nil {
		t.Fatalf("expected untrusted bundle to fail")
	}
	if errors.Is(err, os.ErrPermission) {
		t.Fatalf("VerifyAndExtractBundle touched StagingRoot disk BEFORE verifying Ed25519 signature: %v", err)
	}
}

func TestHTTPFetcher_DefaultSSRFProtectionBlocksLoopbackAndRedirects(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"schema_version":1}`))
	}))
	defer srv.Close()

	// Default NewHTTPFetcher (no custom HTTPClient) MUST block loopback 127.0.0.1 via netsec!
	fetcher := NewHTTPFetcher(HTTPFetcherConfig{
		PrimaryURL:      srv.URL + "/manifest.json",
		DisableFallback: true,
		Timeout:         2 * time.Second,
	})
	if _, err := fetcher.Fetch(context.Background(), ""); err == nil {
		t.Fatalf("expected default HTTPFetcher to block loopback SSRF target %s", srv.URL)
	}

	// Metadata IP must also be blocked.
	metaFetcher := NewHTTPFetcher(HTTPFetcherConfig{
		PrimaryURL:      "http://169.254.169.254/latest/meta-data/manifest.json",
		DisableFallback: true,
		Timeout:         1 * time.Second,
	})
	if _, err := metaFetcher.Fetch(context.Background(), ""); err == nil {
		t.Fatalf("expected default HTTPFetcher to block cloud metadata IP")
	}
}

func TestHTTPFetcher_TamperedPrimaryFailsOverToValidSecondary(t *testing.T) {
	kb := newTestKeyBundle(t)
	m := sampleManifest(90, kb.now.Add(10*24*time.Hour), kb.releaseID)
	mBytes, _ := json.Marshal(m)
	sigBytes, _ := SignManifest(mBytes, kb.releasePriv, kb.cert, kb.now)

	tamperedBytes := append([]byte(nil), mBytes...)
	tamperedBytes[len(tamperedBytes)/2] ^= 0x01

	// Primary returns HTTP 200 application/json with tampered manifest bytes!
	primarySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/releases/manifest.json" {
			_, _ = w.Write(tamperedBytes)
			return
		}
		if r.URL.Path == "/releases/manifest.json.sig" {
			_, _ = w.Write(sigBytes)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer primarySrv.Close()

	// Secondary returns valid signed manifest + sig!
	secondarySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/releases/manifest.json" {
			w.Header().Set("ETag", `"valid-90"`)
			_, _ = w.Write(mBytes)
			return
		}
		if r.URL.Path == "/releases/manifest.json.sig" {
			_, _ = w.Write(sigBytes)
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer secondarySrv.Close()

	verifier := NewVerifier(VerifierConfig{
		RootKeys: []RootKey{{ID: kb.rootID, PublicKey: kb.rootPub}},
		Now:      func() time.Time { return kb.now },
	})

	fetcher := NewHTTPFetcher(HTTPFetcherConfig{
		PrimaryURL:      primarySrv.URL + "/releases/manifest.json",
		MirrorURL:       secondarySrv.URL + "/releases/manifest.json",
		DisableFallback: true,
		Timeout:         3 * time.Second,
		HTTPClient:      secondarySrv.Client(),
	})

	// Must verify Ed25519 during mirror failover so a tampered HTTP 200 primary does not block secondary!
	var res *FetchResult
	var err error
	if vf, ok := any(fetcher).(interface {
		FetchVerified(context.Context, string, *Verifier) (*FetchResult, error)
	}); ok {
		res, err = vf.FetchVerified(context.Background(), "", verifier)
	} else {
		t.Fatalf("HTTPFetcher does not implement FetchVerified for Ed25519-aware mirror failover")
	}
	if err != nil {
		t.Fatalf("expected failover to valid secondary mirror, got %v", err)
	}
	if res.SourceURL != secondarySrv.URL+"/releases/manifest.json" {
		t.Fatalf("expected secondary source URL, got %s", res.SourceURL)
	}
	if _, err := verifier.VerifyManifest(res.ManifestBytes, res.SigBytes); err != nil {
		t.Fatalf("secondary result failed verification: %v", err)
	}
}
