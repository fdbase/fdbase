package updater

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func makeTestKeyChain(t *testing.T, now time.Time) (ed25519.PublicKey, ed25519.PrivateKey, ed25519.PublicKey, ed25519.PrivateKey, ReleaseKeyCert) {
	t.Helper()
	rootPub, rootPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	relPub, relPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := SignKeyCert("root-cov-1", rootPriv, ReleaseKeyCert{
		KeyID:     "rel-cov-1",
		PublicKey: hex.EncodeToString(relPub),
		NotBefore: now.Add(-time.Hour),
		NotAfter:  now.Add(24 * time.Hour),
	})
	if err != nil {
		t.Fatal(err)
	}
	return rootPub, rootPriv, relPub, relPriv, cert
}

func TestManifestHelpersAndEffectiveAccessors(t *testing.T) {
	now := time.Date(2026, 7, 1, 12, 0, 0, 0, time.UTC)
	var nilManifest *Manifest
	if !nilManifest.EffectivePublishedAt().IsZero() {
		t.Fatalf("nil manifest EffectivePublishedAt must be zero")
	}
	mGen := &Manifest{GeneratedAt: now}
	if !mGen.EffectivePublishedAt().Equal(now) {
		t.Fatalf("expected fallback to GeneratedAt")
	}
	mPub := &Manifest{PublishedAt: now.Add(time.Hour), GeneratedAt: now}
	if !mPub.EffectivePublishedAt().Equal(now.Add(time.Hour)) {
		t.Fatalf("expected PublishedAt to take precedence")
	}

	if !(SecurityAdvisory{Severity: SeverityCritical, Urgency: UrgencyRoutine}).IsImmediateHighOrCritical() {
		t.Fatalf("critical advisory must be immediate")
	}
	if !(SecurityAdvisory{Severity: SeverityHigh, Urgency: ""}).IsImmediateHighOrCritical() {
		t.Fatalf("high advisory with empty urgency must be immediate")
	}
	if (SecurityAdvisory{Severity: SeverityMedium, Urgency: UrgencyImmediate}).IsImmediateHighOrCritical() {
		t.Fatalf("medium advisory must not be immediate high/critical")
	}

	var nilRel *ReleaseInfo
	if nilRel.EffectiveMigrationRisk() != MigrationRiskSafe || nilRel.EffectiveMinUpgradeFrom() != "" ||
		nilRel.EffectiveSchemaContract() != nil || nilRel.EffectiveMinDesktopVersion() != "" || nilRel.EffectiveHardBlockBelow() != "" {
		t.Fatalf("nil ReleaseInfo accessors must return zero/safe defaults")
	}

	relDestructive := &ReleaseInfo{
		Database: &DatabaseRequirements{
			SchemaContract: &SchemaContract{CoreHead: "0010", DestructiveDDL: true},
		},
		MinDesktopVersion: "1.0.0",
		HardBlockBelow:    "0.8.0",
		MinUpgradeFrom:    "0.5.0",
	}
	if relDestructive.EffectiveMigrationRisk() != MigrationRiskBreaking {
		t.Fatalf("destructive DDL schema contract must infer breaking migration risk")
	}
	if relDestructive.EffectiveSchemaContract().CoreHead != "0010" ||
		relDestructive.EffectiveMinDesktopVersion() != "1.0.0" ||
		relDestructive.EffectiveHardBlockBelow() != "0.8.0" ||
		relDestructive.EffectiveMinUpgradeFrom() != "0.5.0" {
		t.Fatalf("unexpected fallback effective accessors")
	}

	relNested := &ReleaseInfo{
		MigrationRisk:  MigrationRiskSafe,
		SchemaContract: &SchemaContract{CoreHead: "0020"},
		DesktopCompat:  &DesktopCompat{MinDesktopVersion: "2.0.0", HardBlockBelow: "1.5.0"},
		UpgradeGraph:   &UpgradeGraph{MinUpgradeFrom: "1.2.0"},
		Database:       &DatabaseRequirements{MigrationRisk: MigrationRiskBackupRecommended},
	}
	if relNested.EffectiveMigrationRisk() != MigrationRiskSafe ||
		relNested.EffectiveSchemaContract().CoreHead != "0020" ||
		relNested.EffectiveMinDesktopVersion() != "2.0.0" ||
		relNested.EffectiveHardBlockBelow() != "1.5.0" ||
		relNested.EffectiveMinUpgradeFrom() != "1.2.0" {
		t.Fatalf("unexpected nested effective accessors")
	}
	relDBRisk := &ReleaseInfo{Database: &DatabaseRequirements{MigrationRisk: MigrationRiskBackupRecommended}}
	if relDBRisk.EffectiveMigrationRisk() != MigrationRiskBackupRecommended {
		t.Fatalf("expected backup_recommended from DatabaseRequirements")
	}
}

func TestVerifierEdgeCasesAndKeyEncoding(t *testing.T) {
	now := time.Date(2026, 7, 1, 12, 0, 0, 0, time.UTC)

	// DefaultRootKeys returns valid 32-byte Ed25519 keys.
	defaults := DefaultRootKeys()
	if len(defaults) < 2 || len(defaults[0].PublicKey) != ed25519.PublicKeySize {
		t.Fatalf("unexpected DefaultRootKeys: %+v", defaults)
	}
	// NewVerifier with empty config loads defaults and trims revoked keys.
	defaultV := NewVerifier(VerifierConfig{RevokedKeyIDs: []string{"  rev-1  ", ""}})
	if len(defaultV.rootKeys) < 2 || !defaultV.revokedKeys["rev-1"] {
		t.Fatalf("unexpected default verifier state")
	}

	rootPub, rootPriv, relPub, relPriv, cert := makeTestKeyChain(t, now)
	v := NewVerifier(VerifierConfig{
		RootKeys:    []RootKey{{ID: "root-cov-1", PublicKey: rootPub}},
		LastSeenSeq: 10,
		Now:         func() time.Time { return now },
	})

	// SignKeyCert & SignManifest validation errors.
	if _, err := SignKeyCert("root", []byte("short"), cert); err == nil {
		t.Fatalf("expected invalid root private key size error")
	}
	if _, err := SignKeyCert("", rootPriv, cert); err == nil {
		t.Fatalf("expected missing root_key_id error")
	}
	if _, err := SignManifest([]byte("{}"), []byte("short"), cert, now); err == nil {
		t.Fatalf("expected invalid release private key size error")
	}
	if _, err := SignManifest(nil, relPriv, cert, now); err == nil {
		t.Fatalf("expected empty manifestBytes error")
	}

	// Verify envelope validation errors.
	if _, err := v.VerifyManifest(nil, []byte("{}")); !errors.Is(err, ErrMissingSignature) {
		t.Fatalf("expected ErrMissingSignature, got %v", err)
	}
	if _, err := v.VerifyManifest([]byte("{}"), []byte("not-json")); !errors.Is(err, ErrInvalidEnvelope) {
		t.Fatalf("expected ErrInvalidEnvelope, got %v", err)
	}
	if _, err := v.VerifyManifest([]byte("{}"), []byte(`{"schema_version":99}`)); !errors.Is(err, ErrInvalidEnvelope) {
		t.Fatalf("expected unsupported schema_version error, got %v", err)
	}
	if _, err := v.VerifyManifest([]byte("{}"), []byte(`{"schema_version":1,"key_id":"rel-cov-1"}`)); !errors.Is(err, ErrInvalidEnvelope) {
		t.Fatalf("expected missing key_cert error, got %v", err)
	}
	badIDEnv, _ := json.Marshal(SignatureEnvelope{SchemaVersion: 1, KeyID: "other", KeyCert: &cert, Signature: "aa"})
	if _, err := v.VerifyManifest([]byte("{}"), badIDEnv); !errors.Is(err, ErrInvalidEnvelope) {
		t.Fatalf("expected key_id mismatch error, got %v", err)
	}

	// Revoked root key check.
	vRevRoot := NewVerifier(VerifierConfig{
		RootKeys:      []RootKey{{ID: "root-cov-1", PublicKey: rootPub}},
		RevokedKeyIDs: []string{"root-cov-1"},
		Now:           func() time.Time { return now },
	})
	mValid := Manifest{
		SchemaVersion: 1,
		Seq:           12,
		GeneratedAt:   now.Add(-time.Minute),
		ExpiresAt:     now.Add(time.Hour),
		SigningKeyID:  "rel-cov-1",
	}
	mBytes, _ := json.Marshal(mValid)
	sigBytes, err := SignManifest(mBytes, relPriv, cert, now)
	if err != nil {
		t.Fatal(err)
	}
	// Also test SignManifest with zero signedAt defaults to current UTC time.
	if sigAuto, err := SignManifest(mBytes, relPriv, cert, time.Time{}); err != nil || len(sigAuto) == 0 {
		t.Fatalf("SignManifest zero signedAt: %v", err)
	}
	if _, err := vRevRoot.VerifyManifest(mBytes, sigBytes); !errors.Is(err, ErrRevokedKey) {
		t.Fatalf("expected ErrRevokedKey for revoked root, got %v", err)
	}

	// Valid manifest populates PublishedAt from GeneratedAt.
	gotM, err := v.VerifyManifest(mBytes, sigBytes)
	if err != nil || gotM.PublishedAt.IsZero() {
		t.Fatalf("expected valid manifest with PublishedAt populated, got (%+v, %v)", gotM, err)
	}

	// Verify signed_at outside cert window in online mode AND bad signature encoding.
	sigOutOfWindow, err := SignManifest(mBytes, relPriv, cert, now.Add(48*time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := v.VerifyManifest(mBytes, sigOutOfWindow); !errors.Is(err, ErrKeyCertExpired) {
		t.Fatalf("expected ErrKeyCertExpired for signed_at outside cert window, got %v", err)
	}
	badSigEnv, _ := json.Marshal(SignatureEnvelope{SchemaVersion: 1, KeyID: cert.KeyID, KeyCert: &cert, Signature: "not-valid-sig", SignedAt: now})
	if _, err := v.VerifyManifest(mBytes, badSigEnv); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("expected ErrInvalidSignature for bad signature encoding, got %v", err)
	}

	// Manifest schema errors after valid Ed25519 signature.
	signAndVerify := func(raw []byte, ver *Verifier) error {
		s, err := SignManifest(raw, relPriv, cert, now)
		if err != nil {
			t.Fatal(err)
		}
		_, err = ver.VerifyManifest(raw, s)
		return err
	}
	if err := signAndVerify([]byte("{bad-json"), v); !errors.Is(err, ErrInvalidManifest) {
		t.Fatalf("expected ErrInvalidManifest for bad json, got %v", err)
	}
	badSchema, _ := json.Marshal(Manifest{SchemaVersion: 2, Seq: 12, ExpiresAt: now.Add(time.Hour)})
	if err := signAndVerify(badSchema, v); !errors.Is(err, ErrInvalidManifest) {
		t.Fatalf("expected ErrInvalidManifest for bad schema_version, got %v", err)
	}
	zeroSeq, _ := json.Marshal(Manifest{SchemaVersion: 1, Seq: 0, ExpiresAt: now.Add(time.Hour)})
	if err := signAndVerify(zeroSeq, v); !errors.Is(err, ErrInvalidManifest) {
		t.Fatalf("expected ErrInvalidManifest for seq=0, got %v", err)
	}
	wrongSigner, _ := json.Marshal(Manifest{SchemaVersion: 1, Seq: 12, SigningKeyID: "other-key", ExpiresAt: now.Add(time.Hour)})
	if err := signAndVerify(wrongSigner, v); !errors.Is(err, ErrInvalidManifest) {
		t.Fatalf("expected ErrInvalidManifest for signing_key_id mismatch, got %v", err)
	}
	selfRevoked, _ := json.Marshal(Manifest{SchemaVersion: 1, Seq: 12, RevokedKeyIDs: []string{"rel-cov-1"}, ExpiresAt: now.Add(time.Hour)})
	if err := signAndVerify(selfRevoked, v); !errors.Is(err, ErrRevokedKey) {
		t.Fatalf("expected ErrRevokedKey for manifest self-revoking signer, got %v", err)
	}
	missingExp, _ := json.Marshal(Manifest{SchemaVersion: 1, Seq: 12})
	if err := signAndVerify(missingExp, v); !errors.Is(err, ErrManifestExpired) {
		t.Fatalf("expected ErrManifestExpired for missing expires_at, got %v", err)
	}

	// Cert not yet valid (now < notBefore) and air-gap missing signed_at.
	vEarly := NewVerifier(VerifierConfig{
		RootKeys: []RootKey{{ID: "root-cov-1", PublicKey: rootPub}},
		Now:      func() time.Time { return now.Add(-2 * time.Hour) },
	})
	if err := signAndVerify(mBytes, vEarly); !errors.Is(err, ErrKeyCertExpired) {
		t.Fatalf("expected ErrKeyCertExpired before NotBefore, got %v", err)
	}

	vAirgap := NewVerifier(VerifierConfig{
		RootKeys:     []RootKey{{ID: "root-cov-1", PublicKey: rootPub}},
		AllowExpired: true,
		Now:          func() time.Time { return now },
	})
	var envNoSignedAt SignatureEnvelope
	_ = json.Unmarshal(sigBytes, &envNoSignedAt)
	envNoSignedAt.SignedAt = time.Time{}
	sigNoSignedAt, _ := json.Marshal(envNoSignedAt)
	if _, err := vAirgap.VerifyManifest(mBytes, sigNoSignedAt); !errors.Is(err, ErrKeyCertExpired) {
		t.Fatalf("expected ErrKeyCertExpired in air-gap mode without signed_at, got %v", err)
	}

	// VerifyFileSHA256 & decodeKeyOrSig (base64 & raw base64 & errors).
	tmpFile := filepath.Join(t.TempDir(), "payload.bin")
	_ = os.WriteFile(tmpFile, []byte("checksum-me"), 0o644)
	sum := sha256.Sum256([]byte("checksum-me"))
	hexSum := hex.EncodeToString(sum[:])
	if err := VerifyFileSHA256(tmpFile, "sha256:"+strings.ToUpper(hexSum)); err != nil {
		t.Fatalf("VerifyFileSHA256 valid: %v", err)
	}
	if err := VerifyFileSHA256(filepath.Join(t.TempDir(), "missing"), hexSum); err == nil {
		t.Fatalf("expected error for missing file")
	}
	if normalizeSHA256Hex("zzzz"+strings.Repeat("0", 60)) != "" {
		t.Fatalf("non-hex sha256 must normalize to empty")
	}
	if _, err := decodeKeyOrSig("", 32); err == nil {
		t.Fatalf("empty decodeKeyOrSig must fail")
	}
	if b, err := decodeKeyOrSig(base64.StdEncoding.EncodeToString(relPub), ed25519.PublicKeySize); err != nil || !bytes.Equal(b, relPub) {
		t.Fatalf("StdEncoding base64 decode failed: %v", err)
	}
	if b, err := decodeKeyOrSig(base64.RawStdEncoding.EncodeToString(relPub), ed25519.PublicKeySize); err != nil || !bytes.Equal(b, relPub) {
		t.Fatalf("RawStdEncoding base64 decode failed: %v", err)
	}
	if _, err := decodeKeyOrSig("invalid-encoding", 32); err == nil {
		t.Fatalf("invalid encoding must fail")
	}
}

func TestHTTPFetcherEdgeCasesAndFailover(t *testing.T) {
	// NoopFetcher.FetchVerified returns ErrOfflineMode.
	if _, err := (NoopFetcher{}).FetchVerified(context.Background(), "", nil); !errors.Is(err, ErrOfflineMode) {
		t.Fatalf("expected ErrOfflineMode from NoopFetcher.FetchVerified, got %v", err)
	}

	// NewFetcher online mode populates default CDN -> CN -> GitHub sources.
	onlineFetcher := NewFetcher(false, HTTPFetcherConfig{})
	hf, ok := onlineFetcher.(*HTTPFetcher)
	if !ok {
		t.Fatalf("expected *HTTPFetcher when offlineMode=false")
	}
	srcs := hf.Sources()
	if len(srcs) != 3 || srcs[0] != DefaultPrimaryManifestURL || srcs[1] != DefaultCNMirrorManifestURL || srcs[2] != DefaultGitHubFallbackManifestURL {
		t.Fatalf("unexpected default sources: %v", srcs)
	}
	var nilHF *HTTPFetcher
	if nilHF.Sources() != nil {
		t.Fatalf("nil HTTPFetcher.Sources must return nil")
	}
	if _, err := nilHF.Fetch(context.Background(), ""); err == nil {
		t.Fatalf("nil HTTPFetcher.Fetch must return error")
	}

	// validateJSONContentType & readAllCapped edge cases.
	if err := validateJSONContentType(""); err != nil {
		t.Fatalf("empty content-type should be allowed, got %v", err)
	}
	if err := validateJSONContentType("application/xml"); !errors.Is(err, ErrUnexpectedMediaType) {
		t.Fatalf("expected ErrUnexpectedMediaType for application/xml, got %v", err)
	}
	if _, err := readAllCapped(strings.NewReader("12345"), 4); !errors.Is(err, ErrResponseTooLarge) {
		t.Fatalf("expected ErrResponseTooLarge, got %v", err)
	}

	// Failover tests:
	// Mirror 1: returns bogus 304 when no ETag sent, then 200 with HTML signature.
	// Mirror 2: returns valid 200 manifest + valid 200 signature, and 304 when ETag matches.
	var mirror1Mode string = "bogus304"
	m1 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, ".sig") {
			w.Header().Set("Content-Type", "text/html")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte("<html>login</html>"))
			return
		}
		if mirror1Mode == "bogus304" {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"schema_version":1,"seq":1}`))
	}))
	defer m1.Close()

	m2 := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("If-None-Match") == `"v1"` {
			w.Header().Set("ETag", `"v1"`)
			w.WriteHeader(http.StatusNotModified)
			return
		}
		if strings.HasSuffix(r.URL.Path, ".sig") {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"sig":"ok"}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("ETag", `"v1"`)
		_, _ = w.Write([]byte(`{"schema_version":1,"seq":2}`))
	}))
	defer m2.Close()

	fetcher := NewHTTPFetcher(HTTPFetcherConfig{
		PrimaryURL:  m1.URL + "/manifest.json",
		MirrorURL:   m2.URL + "/manifest.json",
		FallbackURL: m2.URL + "/manifest.json", // duplicate must be deduplicated
		HTTPClient:  m2.Client(),
	})
	if len(fetcher.Sources()) != 2 {
		t.Fatalf("expected deduplicated 2 sources, got %v", fetcher.Sources())
	}

	res, err := fetcher.Fetch(context.Background(), "")
	if err != nil || res.SourceURL != m2.URL+"/manifest.json" || res.ETag != `"v1"` {
		t.Fatalf("expected failover from bogus-304 m1 to m2, got (%+v, %v)", res, err)
	}

	// Now m1 serves HTML .sig -> must still fail over to m2!
	mirror1Mode = "htmlsig"
	res2, err := fetcher.Fetch(context.Background(), "")
	if err != nil || res2.SourceURL != m2.URL+"/manifest.json" {
		t.Fatalf("expected failover from HTML-.sig m1 to m2, got (%+v, %v)", res2, err)
	}

	// ETag 304 on m2 directly.
	fetcherM2 := NewHTTPFetcher(HTTPFetcherConfig{
		PrimaryURL:      m2.URL + "/manifest.json",
		DisableFallback: true,
		HTTPClient:      m2.Client(),
	})
	res304, err := fetcherM2.Fetch(context.Background(), `"v1"`)
	if err != nil || !res304.NotModified || res304.ETag != `"v1"` {
		t.Fatalf("expected 304 NotModified, got (%+v, %v)", res304, err)
	}

	// All mirrors failing: non-200 manifest, non-200 signature, and SSRF policy block on loopback.
	mErr := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, ".sig") {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if r.URL.Path == "/500" {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"schema_version":1}`))
	}))
	defer mErr.Close()
	failFetcher := NewHTTPFetcher(HTTPFetcherConfig{
		PrimaryURL:  mErr.URL + "/500",
		MirrorURL:   mErr.URL + "/manifest.json",
		FallbackURL: "http://127.0.0.1:1/bad",
		HTTPClient:  mErr.Client(),
	})
	if _, err := failFetcher.Fetch(context.Background(), ""); err == nil || !strings.Contains(err.Error(), "all manifest sources failed") {
		t.Fatalf("expected all manifest sources failed error, got %v", err)
	}
	// Default policy (no custom HTTPClient) blocks loopback SSRF URL before dialing.
	ssrfFetcher := NewHTTPFetcher(HTTPFetcherConfig{
		PrimaryURL:      mErr.URL + "/manifest.json",
		DisableFallback: true,
	})
	if _, err := ssrfFetcher.Fetch(context.Background(), ""); err == nil {
		t.Fatalf("expected SSRF policy rejection for loopback URL")
	}
}

func TestOfflineBundleSeekableAndStreamingComprehensive(t *testing.T) {
	now := time.Date(2026, 7, 1, 12, 0, 0, 0, time.UTC)
	rootPub, _, _, relPriv, cert := makeTestKeyChain(t, now)
	verifier := NewVerifier(VerifierConfig{
		RootKeys: []RootKey{{ID: "root-cov-1", PublicKey: rootPub}},
		Now:      func() time.Time { return now },
	})

	// Parameter validation errors.
	if _, err := VerifyAndExtractBundle(nil, OfflineBundleOptions{StagingRoot: t.TempDir(), Verifier: verifier}); !errors.Is(err, ErrBundleInvalidFormat) {
		t.Fatalf("expected ErrBundleInvalidFormat for nil reader, got %v", err)
	}
	if _, err := VerifyAndExtractBundle(bytes.NewReader(nil), OfflineBundleOptions{StagingRoot: t.TempDir()}); err == nil {
		t.Fatalf("expected error for nil verifier")
	}
	if _, err := VerifyAndExtractBundle(bytes.NewReader(nil), OfflineBundleOptions{Verifier: verifier}); err == nil {
		t.Fatalf("expected error for empty StagingRoot")
	}

	// openTarStream magic checks: zstd & bad gzip.
	if _, _, err := openTarStream(bytes.NewReader([]byte{0x28, 0xb5, 0x2f, 0xfd, 0x00})); !errors.Is(err, ErrBundleInvalidFormat) {
		t.Fatalf("expected ErrBundleInvalidFormat for zstd stream, got %v", err)
	}
	if _, _, err := openTarStream(bytes.NewReader([]byte{0x1f, 0x8b, 0x00, 0x00})); !errors.Is(err, ErrBundleInvalidFormat) {
		t.Fatalf("expected ErrBundleInvalidFormat for corrupt gzip, got %v", err)
	}

	// Build a valid manifest + payload + signed SHA256SUMS + subdir.
	payloadData := []byte("verified-linux-release-tarball")
	payloadSum := sha256.Sum256(payloadData)
	payloadHex := hex.EncodeToString(payloadSum[:])
	extraData := []byte("signed-via-sha256sums")
	extraSum := sha256.Sum256(extraData)
	extraHex := hex.EncodeToString(extraSum[:])

	m := Manifest{
		SchemaVersion: 1,
		Seq:           42,
		PublishedAt:   now.Add(-time.Minute),
		ExpiresAt:     now.Add(24 * time.Hour),
		SigningKeyID:  cert.KeyID,
		Channels:      map[string]ChannelInfo{"stable": {Latest: "1.0.0"}},
		Releases: map[string]ReleaseInfo{
			"1.0.0": {
				Version: "1.0.0",
				Artifacts: &ReleaseArtifacts{
					LinuxTarball: map[string]FileArtifact{
						"amd64": {Filename: "fdbase_1.0.0_linux_amd64.tar.gz", SHA256: payloadHex},
					},
				},
			},
		},
	}
	mBytes, _ := json.Marshal(m)
	sigBytes, err := SignManifest(mBytes, relPriv, cert, now)
	if err != nil {
		t.Fatal(err)
	}
	sumsBytes := []byte("# comment\n" + extraHex + "  ./extra/helper.bin\n")
	sumsSigBytes, err := SignManifest(sumsBytes, relPriv, cert, now)
	if err != nil {
		t.Fatal(err)
	}

	buildTarGz := func(entries []struct {
		name string
		typ  byte
		data []byte
	}) []byte {
		var buf bytes.Buffer
		gz := gzip.NewWriter(&buf)
		tw := tar.NewWriter(gz)
		for _, e := range entries {
			hdr := &tar.Header{Name: e.name, Typeflag: e.typ, Mode: 0o644, Size: int64(len(e.data))}
			if e.typ == tar.TypeDir {
				hdr.Mode = 0o755
				hdr.Size = 0
			}
			_ = tw.WriteHeader(hdr)
			if len(e.data) > 0 {
				_, _ = tw.Write(e.data)
			}
		}
		_ = tw.Close()
		_ = gz.Close()
		return buf.Bytes()
	}

	validArchive := buildTarGz([]struct {
		name string
		typ  byte
		data []byte
	}{
		{"manifest.json", tar.TypeReg, mBytes},
		{"manifest.json.sig", tar.TypeReg, sigBytes},
		{"SHA256SUMS", tar.TypeReg, sumsBytes},
		{"SHA256SUMS.sig", tar.TypeReg, sumsSigBytes},
		{"extra", tar.TypeDir, nil},
		{"extra/helper.bin", tar.TypeReg, extraData},
		{"fdbase_1.0.0_linux_amd64.tar.gz", tar.TypeReg, payloadData},
	})

	// 1. Seekable happy path (*bytes.Reader implements io.ReadSeeker).
	seekRes, err := VerifyAndExtractBundle(bytes.NewReader(validArchive), OfflineBundleOptions{
		StagingRoot: t.TempDir(),
		Verifier:    verifier,
	})
	if err != nil {
		t.Fatalf("seekable valid bundle failed: %v", err)
	}
	if seekRes.ExtractedFiles["extra/helper.bin"] != extraHex || seekRes.ExtractedFiles["fdbase_1.0.0_linux_amd64.tar.gz"] != payloadHex {
		t.Fatalf("unexpected extracted files: %+v", seekRes.ExtractedFiles)
	}

	// 2. Streaming happy path (wrapper hides io.ReadSeeker).
	type readerOnly struct{ io.Reader }
	streamRes, err := VerifyAndExtractBundle(readerOnly{bytes.NewReader(validArchive)}, OfflineBundleOptions{
		StagingRoot: t.TempDir(),
		Verifier:    verifier,
	})
	if err != nil {
		t.Fatalf("streaming valid bundle failed: %v", err)
	}
	if streamRes.ExtractedFiles["extra/helper.bin"] != extraHex {
		t.Fatalf("unexpected streaming extracted files: %+v", streamRes.ExtractedFiles)
	}

	// 3. Seekable errors: missing SHA256SUMS.sig, conflicting SHA256SUMS, unverified extra file, symlink, maxEntries, maxBytes.
	unsignedSumsArchive := buildTarGz([]struct {
		name string
		typ  byte
		data []byte
	}{
		{"manifest.json", tar.TypeReg, mBytes},
		{"manifest.json.sig", tar.TypeReg, sigBytes},
		{"SHA256SUMS", tar.TypeReg, sumsBytes},
	})
	if _, err := VerifyAndExtractBundle(bytes.NewReader(unsignedSumsArchive), OfflineBundleOptions{StagingRoot: t.TempDir(), Verifier: verifier}); !errors.Is(err, ErrMissingSignature) {
		t.Fatalf("expected ErrMissingSignature for unsigned SHA256SUMS (seekable), got %v", err)
	}
	if _, err := VerifyAndExtractBundle(readerOnly{bytes.NewReader(unsignedSumsArchive)}, OfflineBundleOptions{StagingRoot: t.TempDir(), Verifier: verifier}); !errors.Is(err, ErrMissingSignature) {
		t.Fatalf("expected ErrMissingSignature for unsigned SHA256SUMS (streaming), got %v", err)
	}

	conflictSums := []byte(strings.Repeat("a", 64) + "  fdbase_1.0.0_linux_amd64.tar.gz\n")
	conflictSumsSig, _ := SignManifest(conflictSums, relPriv, cert, now)
	conflictArchive := buildTarGz([]struct {
		name string
		typ  byte
		data []byte
	}{
		{"manifest.json", tar.TypeReg, mBytes},
		{"manifest.json.sig", tar.TypeReg, sigBytes},
		{"SHA256SUMS", tar.TypeReg, conflictSums},
		{"SHA256SUMS.sig", tar.TypeReg, conflictSumsSig},
		{"fdbase_1.0.0_linux_amd64.tar.gz", tar.TypeReg, payloadData},
	})
	if _, err := VerifyAndExtractBundle(bytes.NewReader(conflictArchive), OfflineBundleOptions{StagingRoot: t.TempDir(), Verifier: verifier}); !errors.Is(err, ErrChecksumMismatch) {
		t.Fatalf("expected ErrChecksumMismatch for conflicting SHA256SUMS, got %v", err)
	}

	unlistedArchive := buildTarGz([]struct {
		name string
		typ  byte
		data []byte
	}{
		{"manifest.json", tar.TypeReg, mBytes},
		{"manifest.json.sig", tar.TypeReg, sigBytes},
		{"rogue.bin", tar.TypeReg, []byte("unlisted")},
	})
	if _, err := VerifyAndExtractBundle(bytes.NewReader(unlistedArchive), OfflineBundleOptions{StagingRoot: t.TempDir(), Verifier: verifier}); !errors.Is(err, ErrMissingChecksum) {
		t.Fatalf("expected ErrMissingChecksum for unlisted payload, got %v", err)
	}

	if _, err := VerifyAndExtractBundle(bytes.NewReader(validArchive), OfflineBundleOptions{StagingRoot: t.TempDir(), Verifier: verifier, MaxEntries: 2}); !errors.Is(err, ErrBundleTooLarge) {
		t.Fatalf("expected ErrBundleTooLarge for MaxEntries, got %v", err)
	}
	if _, err := VerifyAndExtractBundle(bytes.NewReader(validArchive), OfflineBundleOptions{StagingRoot: t.TempDir(), Verifier: verifier, MaxExtractBytes: 10}); !errors.Is(err, ErrBundleTooLarge) {
		t.Fatalf("expected ErrBundleTooLarge for MaxExtractBytes, got %v", err)
	}

	// Streaming payload before manifest rejected.
	outOfOrder := buildTarGz([]struct {
		name string
		typ  byte
		data []byte
	}{
		{"fdbase_1.0.0_linux_amd64.tar.gz", tar.TypeReg, payloadData},
		{"manifest.json", tar.TypeReg, mBytes},
		{"manifest.json.sig", tar.TypeReg, sigBytes},
	})
	if _, err := VerifyAndExtractBundle(readerOnly{bytes.NewReader(outOfOrder)}, OfflineBundleOptions{StagingRoot: t.TempDir(), Verifier: verifier}); !errors.Is(err, ErrBundleMissingManifest) {
		t.Fatalf("expected ErrBundleMissingManifest for out-of-order streaming bundle, got %v", err)
	}

	// Seekable symlink and path traversal rejection before touching disk.
	symlinkArchive := buildTarGz([]struct {
		name string
		typ  byte
		data []byte
	}{
		{"manifest.json", tar.TypeReg, mBytes},
		{"manifest.json.sig", tar.TypeReg, sigBytes},
		{"evil-link", tar.TypeSymlink, nil},
	})
	if _, err := VerifyAndExtractBundle(bytes.NewReader(symlinkArchive), OfflineBundleOptions{StagingRoot: t.TempDir(), Verifier: verifier}); !errors.Is(err, ErrBundlePathTraversal) {
		t.Fatalf("expected ErrBundlePathTraversal for symlink in seekable bundle, got %v", err)
	}
	traversalArchive := buildTarGz([]struct {
		name string
		typ  byte
		data []byte
	}{
		{"../escape.txt", tar.TypeReg, []byte("x")},
	})
	if _, err := VerifyAndExtractBundle(bytes.NewReader(traversalArchive), OfflineBundleOptions{StagingRoot: t.TempDir(), Verifier: verifier}); !errors.Is(err, ErrBundlePathTraversal) {
		t.Fatalf("expected ErrBundlePathTraversal for ../escape in seekable bundle, got %v", err)
	}
	missingManifestArchive := buildTarGz([]struct {
		name string
		typ  byte
		data []byte
	}{
		{"only.bin", tar.TypeReg, []byte("x")},
	})
	if _, err := VerifyAndExtractBundle(bytes.NewReader(missingManifestArchive), OfflineBundleOptions{StagingRoot: t.TempDir(), Verifier: verifier}); !errors.Is(err, ErrBundleMissingManifest) {
		t.Fatalf("expected ErrBundleMissingManifest for seekable bundle without manifest, got %v", err)
	}

	// sanitizeTarPath edge cases.
	if s, err := sanitizeTarPath("   "); err != nil || s != "" {
		t.Fatalf("blank sanitizeTarPath = (%q, %v)", s, err)
	}
	for _, bad := range []string{"/abs/path", "has\x00null", `a\..\b`} {
		if _, err := sanitizeTarPath(bad); !errors.Is(err, ErrBundlePathTraversal) {
			t.Fatalf("expected ErrBundlePathTraversal for %q, got %v", bad, err)
		}
	}
}

func TestResolverSemVerSaltRolloutCyclesAndCommands(t *testing.T) {
	// ParseSemVer, String, Compare, comparePrerelease.
	v1, err := ParseSemVer("V1.2-alpha.1+build.9")
	if err != nil || v1.String() != "1.2.0-alpha.1+build.9" {
		t.Fatalf("unexpected ParseSemVer/String: %+v (%v)", v1, err)
	}
	for _, bad := range []string{"", "1", "1.2.3.4", "-1.0.0", "1.-2.0", "1.2.x"} {
		if _, err := ParseSemVer(bad); !errors.Is(err, ErrInvalidSemVer) {
			t.Fatalf("expected ErrInvalidSemVer for %q, got %v", bad, err)
		}
	}
	cmpCases := []struct {
		a, b string
		want int
	}{
		{"1.0.0-alpha", "1.0.0", -1},
		{"1.0.0", "1.0.0-alpha", 1},
		{"1.0.0-1", "1.0.0-alpha", -1},
		{"1.0.0-alpha", "1.0.0-1", 1},
		{"1.0.0-alpha.1", "1.0.0-alpha.2", -1},
		{"1.0.0-alpha", "1.0.0-alpha.1", -1},
		{"1.0.0-beta", "1.0.0-alpha", 1},
		{"2.0.0", "1.9.9", 1},
		{"1.2.0", "1.3.0", -1},
		{"1.2.3", "1.2.4", -1},
	}
	for _, tc := range cmpCases {
		got, err := CompareSemVer(tc.a, tc.b)
		if err != nil || got != tc.want {
			t.Fatalf("CompareSemVer(%q, %q) = (%d, %v), want %d", tc.a, tc.b, got, err, tc.want)
		}
	}

	// MatchRange operators.
	if !MatchRange("1.2.0", "*") || !MatchRange("1.2.0", ">=1.0.0 <=1.2.0 >1.1.0 <2.0.0 ==1.2.0 =1.2.0 1.2.0") {
		t.Fatalf("expected MatchRange true for valid compound constraints")
	}
	if MatchRange("bad", ">=1.0.0") || MatchRange("1.0.0", ">=bad") || MatchRange("1.0.0", ">1.0.0") || MatchRange("1.0.0", "<1.0.0") || MatchRange("1.0.0", "<=0.9.0") || MatchRange("1.0.0", ">=1.1.0") || MatchRange("1.0.0", "=1.1.0") {
		t.Fatalf("expected MatchRange false for violated constraints")
	}

	// EnsureLocalSalt creates persistent 0600 file and reloads identically.
	saltPath := filepath.Join(t.TempDir(), "sub", "salt")
	s1, err := EnsureLocalSalt(saltPath)
	if err != nil || len(s1) != 32 {
		t.Fatalf("EnsureLocalSalt create: (%q, %v)", s1, err)
	}
	s2, err := EnsureLocalSalt(saltPath)
	if err != nil || s2 != s1 {
		t.Fatalf("EnsureLocalSalt reload: got %q want %q (%v)", s2, s1, err)
	}

	// ResolveUpgradePlan edge cases.
	now := time.Date(2026, 7, 1, 12, 0, 0, 0, time.UTC)
	if _, err := ResolveUpgradePlan(nil, ResolveOptions{}); !errors.Is(err, ErrInvalidManifest) {
		t.Fatalf("nil manifest must return ErrInvalidManifest")
	}

	zeroPct := 0
	promotePast := now.Add(-time.Hour)
	m := &Manifest{
		SchemaVersion: 1,
		Seq:           50,
		Channels: map[string]ChannelInfo{
			"stable": {
				Latest: "0.5.0",
				Rollout: &RolloutPolicy{
					TargetVersion:   "0.6.0",
					FallbackVersion: "0.5.0",
					Percentage:      0,
				},
			},
			"promoted": {
				Latest: "0.5.0",
				Rollout: &RolloutPolicy{
					TargetVersion: "0.6.0",
					Percentage:    0,
					PromoteAfter:  &promotePast,
				},
			},
			"release_pct": {Latest: "0.7.0"},
			"yanked_ch":   {Latest: "0.4.0"},
		},
		Releases: map[string]ReleaseInfo{
			"0.3.0": {Version: "0.3.0"},
			"0.4.0": {
				Version:      "0.4.0",
				Yanked:       true,
				YankReason:   "bad migration",
				SupersededBy: "0.5.0",
			},
			"0.5.0": {
				Version: "0.5.0",
				SecurityAdvisories: []SecurityAdvisory{
					{ID: "ADV-LOW", Severity: SeverityLow, AffectedRange: "<0.5.0"},
					{ID: "ADV-MED", Severity: SeverityMedium, AffectedRange: "<0.5.0"},
					{ID: "ADV-HIGH", Severity: SeverityHigh, Urgency: UrgencyImmediate, AffectedRange: "<0.5.0"},
					{ID: "ADV-CRIT", Severity: SeverityCritical, AffectedRange: "<0.5.0"},
					{ID: "ADV-INFO", Severity: SeverityInfo, AffectedRange: "<0.5.0"},
				},
			},
			"0.6.0": {
				Version:        "0.6.0",
				MinUpgradeFrom: "0.5.0",
				MigrationRisk:  MigrationRiskBreaking,
			},
			"0.7.0": {
				Version:        "0.7.0",
				RolloutPercent: &zeroPct,
			},
		},
	}

	if _, err := ResolveUpgradePlan(m, ResolveOptions{Channel: "nonexistent"}); !errors.Is(err, ErrUnknownChannel) {
		t.Fatalf("expected ErrUnknownChannel, got %v", err)
	}
	if _, err := ResolveUpgradePlan(m, ResolveOptions{TargetVersion: "9.9.9"}); !errors.Is(err, ErrUnknownVersion) {
		t.Fatalf("expected ErrUnknownVersion, got %v", err)
	}

	// Deferred rollout falls back to 0.5.0 and sorts advisories critical->high->medium->low->info.
	pDeferred, err := ResolveUpgradePlan(m, ResolveOptions{CurrentVersion: "0.3.0", Channel: "stable", InstanceSalt: "inst-1", Now: now})
	if err != nil || !pDeferred.RolloutDeferred || pDeferred.TargetVersion != "0.5.0" || len(pDeferred.Advisories) != 5 || pDeferred.Advisories[0].ID != "ADV-CRIT" || pDeferred.Urgency != UrgencyImmediate {
		t.Fatalf("unexpected deferred plan: %+v (err=%v)", pDeferred, err)
	}

	// PromoteAfter elapsed promotes to 0.6.0 and resolves 0.3.0 -> 0.5.0 -> 0.6.0 via min_upgrade_from.
	pPromoted, err := ResolveUpgradePlan(m, ResolveOptions{CurrentVersion: "0.3.0", Channel: "promoted", Now: now})
	if err != nil || pPromoted.TargetVersion != "0.6.0" || len(pPromoted.Hops) != 2 || pPromoted.Hops[0].To != "0.5.0" || pPromoted.OverallRisk != MigrationRiskBreaking {
		t.Fatalf("unexpected promoted multi-hop plan: %+v (err=%v)", pPromoted, err)
	}

	// Release-level RolloutPercent=0 defers update.
	pRelPct, err := ResolveUpgradePlan(m, ResolveOptions{CurrentVersion: "0.5.0", Channel: "release_pct", Now: now})
	if err != nil || !pRelPct.RolloutDeferred || pRelPct.UpdateAvailable {
		t.Fatalf("expected release-level rollout_percent deferral: %+v (err=%v)", pRelPct, err)
	}

	// Yanked current version with explicit downgrade/switch target produces mandatory replacement hop.
	pYankDowngrade, err := ResolveUpgradePlan(m, ResolveOptions{CurrentVersion: "0.4.0", TargetVersion: "0.3.0", Now: now})
	if err != nil || !pYankDowngrade.CurrentYanked || !pYankDowngrade.UpdateAvailable || len(pYankDowngrade.Hops) != 1 || pYankDowngrade.Hops[0].To != "0.3.0" {
		t.Fatalf("expected yanked emergency switch hop: %+v (err=%v)", pYankDowngrade, err)
	}

	// Yanked channel latest follows SupersededBy -> 0.5.0.
	pYankCh, err := ResolveUpgradePlan(m, ResolveOptions{CurrentVersion: "0.3.0", Channel: "yanked_ch", Now: now})
	if err != nil || pYankCh.TargetVersion != "0.5.0" {
		t.Fatalf("expected yanked channel target superseded to 0.5.0, got %+v (err=%v)", pYankCh, err)
	}

	// Non-semver current version ("dev") resolves cleanly.
	pDev, err := ResolveUpgradePlan(m, ResolveOptions{CurrentVersion: "dev", TargetVersion: "0.5.0", Now: now})
	if err != nil || !pDev.UpdateAvailable {
		t.Fatalf("expected dev -> 0.5.0 update available, got %+v (err=%v)", pDev, err)
	}

	// Upgrade graph cycle detection: non-semver self-target triggers visited[nextKey] cycle guard.
	cycleManifest := &Manifest{
		SchemaVersion: 1,
		Seq:           1,
		Releases:      map[string]ReleaseInfo{},
	}
	if _, err := solveUpgradeHops(cycleManifest, "dev-loop", "dev-loop"); !errors.Is(err, ErrUpgradeCycle) {
		t.Fatalf("expected ErrUpgradeCycle, got %v", err)
	}

	// GenerateUpgradeCommands across all deploy modes.
	if cmds := GenerateUpgradeCommands("docker", "full", "amd64", false, "", nil); cmds != nil {
		t.Fatalf("empty targetVersion must return nil commands")
	}
	artRel := &ReleaseInfo{
		Artifacts: &ReleaseArtifacts{
			Docker: map[string]DockerArtifact{
				"slim": {Ref: "ghcr.io/realchendahuang/fdbase:1.0.0-slim", Digest: "sha256:abc"},
			},
			Helm: &HelmArtifact{ChartRef: "oci://custom/fdbase"},
			LinuxTarball: map[string]FileArtifact{
				"arm64": {Filename: "custom_1.0.0_arm64.tar.gz"},
			},
		},
	}
	for _, tc := range []struct {
		mode, variant, arch string
		offline             bool
		wantSubstr          string
	}{
		{"docker", "slim", "amd64", true, "fdbase update import"},
		{"docker", "slim", "amd64", false, "ghcr.io/realchendahuang/fdbase:1.0.0-slim@sha256:abc"},
		{"1panel", "full", "amd64", false, "1Panel"},
		{"casaos", "full", "amd64", false, "CasaOS"},
		{"helm", "full", "amd64", false, "oci://custom/fdbase"},
		{"systemd", "native", "amd64", false, "install.sh upgrade"},
		{"oem", "native", "amd64", false, "install.sh upgrade"},
		{"binary", "native", "arm64", false, "custom_1.0.0_arm64.tar.gz"},
	} {
		cmds := GenerateUpgradeCommands(tc.mode, tc.variant, tc.arch, tc.offline, "1.0.0", artRel)
		joined := ""
		for _, c := range cmds {
			joined += c.Label + " " + c.Command + " " + c.Description + "\n"
		}
		if !strings.Contains(joined, tc.wantSubstr) {
			t.Fatalf("GenerateUpgradeCommands(%s, offline=%v) missing %q in:\n%s", tc.mode, tc.offline, tc.wantSubstr, joined)
		}
	}
}
