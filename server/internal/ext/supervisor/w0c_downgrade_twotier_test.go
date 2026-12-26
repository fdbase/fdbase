package supervisor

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
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/ext/fitout"
	"github.com/fdbase/fdbase/server/internal/platform/updater"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func buildVersionedTestManifestJSON(slug, version string) []byte {
	m := extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "test." + slug,
		Slug:          slug,
		Version:       version,
		Name:          map[string]string{"en": "Test Plugin " + slug},
		License:       "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:      extsdk.TierSidecar,
			Transport: extsdk.TransportReverseWS,
		},
	}
	raw, _ := json.MarshalIndent(m, "", "  ")
	return raw
}

func buildVersionedScriptPackageBytes(t *testing.T, kp *fitout.KeyPair, slug, version, script string) []byte {
	t.Helper()
	metaRaw, _ := json.Marshal(PackageMetadata{
		OS:         runtime.GOOS,
		Arch:       runtime.GOARCH,
		Entrypoint: "bin/" + slug,
	})
	return buildTestPackageBytes(t, kp, map[string][]byte{
		ManifestFileName:    buildVersionedTestManifestJSON(slug, version),
		PackageMetaFileName: metaRaw,
		"bin/" + slug:       []byte(script),
	})
}

func buildTwoTierSignedPackageBytes(
	t *testing.T,
	rootKeyID string,
	rootPriv ed25519.PrivateKey,
	releaseKeyID string,
	releasePub ed25519.PublicKey,
	releasePriv ed25519.PrivateKey,
	files map[string][]byte,
) []byte {
	t.Helper()
	now := time.Now().UTC()
	cert, err := updater.SignKeyCert(rootKeyID, rootPriv, updater.ReleaseKeyCert{
		KeyID:     releaseKeyID,
		PublicKey: hex.EncodeToString(releasePub),
		NotBefore: now.Add(-1 * time.Hour),
		NotAfter:  now.Add(24 * time.Hour),
	})
	if err != nil {
		t.Fatalf("SignKeyCert: %v", err)
	}

	digests := make(map[string]string, len(files))
	for name, content := range files {
		sum := sha256.Sum256(content)
		digests[name] = hex.EncodeToString(sum[:])
	}
	checksumsRaw, err := json.MarshalIndent(map[string]any{
		"algorithm": "sha256",
		"files":     digests,
	}, "", "  ")
	if err != nil {
		t.Fatalf("marshal checksums: %v", err)
	}
	sigEnvRaw, err := updater.SignManifest(checksumsRaw, releasePriv, cert, now)
	if err != nil {
		t.Fatalf("SignManifest: %v", err)
	}

	var buf bytes.Buffer
	gzw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gzw)
	writeFile := func(name string, mode int64, data []byte) {
		hdr := &tar.Header{
			Name:     name,
			Typeflag: tar.TypeReg,
			Mode:     mode,
			Size:     int64(len(data)),
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatalf("WriteHeader %s: %v", name, err)
		}
		if _, err := tw.Write(data); err != nil {
			t.Fatalf("Write %s: %v", name, err)
		}
	}
	for name, data := range files {
		mode := int64(0o644)
		if strings.HasPrefix(name, "bin/") {
			mode = 0o755
		}
		writeFile(name, mode, data)
	}
	writeFile(fitout.ChecksumsFileName, 0o644, checksumsRaw)
	writeFile(fitout.SignatureFileName, 0o644, sigEnvRaw)
	if err := tw.Close(); err != nil {
		t.Fatalf("tar close: %v", err)
	}
	if err := gzw.Close(); err != nil {
		t.Fatalf("gzip close: %v", err)
	}
	return buf.Bytes()
}

func TestW0C_InstallFromStream_BlocksVersionDowngradeZeroSideEffects(t *testing.T) {
	kp, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	pluginsDir := t.TempDir()
	sup := New(Config{
		PluginsDir:        pluginsDir,
		LocalExecEnabled:  true,
		TrustedPublicKeys: []ed25519.PublicKey{kp.PublicKey},
		RequireSignature:  true,
		TokenIssuer:       newMockTokenIssuer(),
	})
	defer sup.Close(context.Background())

	pkgV12 := buildVersionedScriptPackageBytes(t, kp, "ext-verguard", "1.2.0", "#!/bin/sh\nsleep 5\n")
	st12, err := sup.InstallFromStream(context.Background(), bytes.NewReader(pkgV12), InstallOptions{})
	if err != nil {
		t.Fatalf("InstallFromStream v1.2.0: %v", err)
	}
	if st12.Version != "1.2.0" {
		t.Fatalf("expected version 1.2.0, got %q", st12.Version)
	}

	// Attempt downgrade to 1.1.0 without AllowDowngrade -> must reject with ErrVersionDowngrade and zero disk mutation.
	pkgV11 := buildVersionedScriptPackageBytes(t, kp, "ext-verguard", "1.1.0", "#!/bin/sh\nsleep 5\n")
	if _, err := sup.InstallFromStream(context.Background(), bytes.NewReader(pkgV11), InstallOptions{}); !errors.Is(err, ErrVersionDowngrade) {
		t.Fatalf("expected ErrVersionDowngrade on 1.2.0 -> 1.1.0, got %v", err)
	}

	manifestOnDisk, err := os.ReadFile(filepath.Join(pluginsDir, "ext-verguard", "current", ManifestFileName))
	if err != nil {
		t.Fatalf("read current manifest after blocked downgrade: %v", err)
	}
	if !strings.Contains(string(manifestOnDisk), `"1.2.0"`) {
		t.Fatalf("expected current manifest on disk to remain 1.2.0, got: %s", manifestOnDisk)
	}
	entries, err := os.ReadDir(pluginsDir)
	if err != nil {
		t.Fatalf("ReadDir pluginsDir: %v", err)
	}
	for _, ent := range entries {
		if strings.HasPrefix(ent.Name(), ".stage-") {
			t.Fatalf("unexpected leftover staging directory %q after blocked downgrade", ent.Name())
		}
	}

	// Explicit AllowDowngrade: true succeeds.
	st11, err := sup.InstallFromStream(context.Background(), bytes.NewReader(pkgV11), InstallOptions{
		AllowDowngrade: true,
	})
	if err != nil {
		t.Fatalf("InstallFromStream v1.1.0 with AllowDowngrade=true failed: %v", err)
	}
	if st11.Version != "1.1.0" {
		t.Fatalf("expected version 1.1.0 after explicit AllowDowngrade, got %q", st11.Version)
	}
}

func TestW0C_TwoTierReleaseKeyCertSignatureAndRevocation(t *testing.T) {
	rootPub, rootPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate root key: %v", err)
	}
	relPub, relPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate release key: %v", err)
	}
	rootID := fitout.KeyIDFromPublicKey(rootPub)
	relID := "fdbase-ext-rel-2026-q4"

	metaRaw, _ := json.Marshal(PackageMetadata{
		OS:         runtime.GOOS,
		Arch:       runtime.GOARCH,
		Entrypoint: "bin/ext-twotier",
	})
	pkgBytes := buildTwoTierSignedPackageBytes(t, rootID, rootPriv, relID, relPub, relPriv, map[string][]byte{
		ManifestFileName:    buildVersionedTestManifestJSON("ext-twotier", "1.0.0"),
		PackageMetaFileName: metaRaw,
		"bin/ext-twotier":   []byte("#!/bin/sh\nexit 0\n"),
	})

	// 1. Valid two-tier Root -> ReleaseKeyCert package passes VerifyAndStagePackage.
	staged, err := VerifyAndStagePackage(bytes.NewReader(pkgBytes), PackageVerifyOptions{
		InstallRoot:       t.TempDir(),
		TrustedPublicKeys: []ed25519.PublicKey{rootPub},
		RequireSignature:  true,
		TargetGOOS:        runtime.GOOS,
		TargetGOARCH:      runtime.GOARCH,
	})
	if err != nil {
		t.Fatalf("VerifyAndStagePackage two-tier valid failed: %v", err)
	}
	if staged.SignatureKeyID != relID {
		t.Fatalf("expected staged.SignatureKeyID=%q, got %q", relID, staged.SignatureKeyID)
	}

	// 2. Revoking the ReleaseKeyCert ID fails closed with ErrUntrustedKey.
	if _, err := VerifyAndStagePackage(bytes.NewReader(pkgBytes), PackageVerifyOptions{
		InstallRoot:       t.TempDir(),
		TrustedPublicKeys: []ed25519.PublicKey{rootPub},
		RevokedKeyIDs:     []string{relID},
		RequireSignature:  true,
		TargetGOOS:        runtime.GOOS,
		TargetGOARCH:      runtime.GOARCH,
	}); !errors.Is(err, ErrUntrustedKey) {
		t.Fatalf("expected ErrUntrustedKey when release key %q is revoked, got %v", relID, err)
	}
}

type mockFullWireLifecyclePeers struct {
	mockWirePeers
	markMu         sync.Mutex
	marked         []string
	unmarked       []string
	clearedOwners  []string
}

func (m *mockFullWireLifecyclePeers) MarkKnownPlugin(slug string, _ time.Duration) {
	m.markMu.Lock()
	defer m.markMu.Unlock()
	m.marked = append(m.marked, slug)
}

func (m *mockFullWireLifecyclePeers) UnmarkKnownPlugin(slug string) {
	m.markMu.Lock()
	defer m.markMu.Unlock()
	m.unmarked = append(m.unmarked, slug)
}

func (m *mockFullWireLifecyclePeers) ClearPluginApprovalOwners(_ context.Context, slug string) error {
	m.markMu.Lock()
	defer m.markMu.Unlock()
	m.clearedOwners = append(m.clearedOwners, slug)
	return nil
}

func TestW0C_KnownWirePeerMarkerAndApprovalCleanerLifecycle(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX shell script test requires Unix")
	}
	kp, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	peers := &mockFullWireLifecyclePeers{
		mockWirePeers: mockWirePeers{healthy: true, healthMsg: "ok"},
	}
	sup := New(Config{
		PluginsDir:        t.TempDir(),
		LocalExecEnabled:  true,
		TrustedPublicKeys: []ed25519.PublicKey{kp.PublicKey},
		RequireSignature:  true,
		TokenIssuer:       newMockTokenIssuer(),
		WirePeers:         peers,
	})
	defer sup.Close(context.Background())

	pkg := buildVersionedScriptPackageBytes(t, kp, "ext-lifecycle-peer", "1.0.0", "#!/bin/sh\ntrap 'exit 0' TERM INT\nwhile true; do sleep 1; done\n")
	if _, err := sup.InstallFromStream(context.Background(), bytes.NewReader(pkg), InstallOptions{AutoStart: true}); err != nil {
		t.Fatalf("InstallFromStream AutoStart: %v", err)
	}
	if _, err := sup.Stop(context.Background(), "ext-lifecycle-peer"); err != nil {
		t.Fatalf("Stop: %v", err)
	}
	if err := sup.Uninstall(context.Background(), "ext-lifecycle-peer"); err != nil {
		t.Fatalf("Uninstall: %v", err)
	}

	peers.markMu.Lock()
	defer peers.markMu.Unlock()
	if len(peers.marked) == 0 || peers.marked[0] != "ext-lifecycle-peer" {
		t.Fatalf("expected MarkKnownPlugin called on Start, got %v", peers.marked)
	}
	if len(peers.unmarked) == 0 || peers.unmarked[0] != "ext-lifecycle-peer" {
		t.Fatalf("expected UnmarkKnownPlugin called on Stop/Uninstall, got %v", peers.unmarked)
	}
	if len(peers.clearedOwners) == 0 || peers.clearedOwners[0] != "ext-lifecycle-peer" {
		t.Fatalf("expected ClearPluginApprovalOwners called on Uninstall, got %v", peers.clearedOwners)
	}
}
