package updater

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func repoRootForUpdaterTest(t *testing.T) string {
	t.Helper()
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	// server/internal/platform/updater -> repo root is 4 levels up.
	root := filepath.Clean(filepath.Join(wd, "..", "..", "..", ".."))
	if _, err := os.Stat(filepath.Join(root, "scripts", "build-release-manifest.mjs")); err != nil {
		t.Fatalf("could not locate scripts/build-release-manifest.mjs from %s: %v", wd, err)
	}
	return root
}

func TestCrossLanguage_NodeSignerVerifiedByGoVerifierAndFailClosedVerify(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node binary not installed on PATH")
	}

	rootDir := repoRootForUpdaterTest(t)
	scriptPath := filepath.Join(rootDir, "scripts", "build-release-manifest.mjs")
	tmpDir := t.TempDir()

	// Generate root and release Ed25519 keypairs in Go.
	rootPub, rootPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	relPub, relPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 6, 15, 12, 0, 0, 0, time.UTC)

	// Mint a Root-signed ReleaseKeyCert in Go.
	cert, err := SignKeyCert("fdbase-root-test", rootPriv, ReleaseKeyCert{
		KeyID:     "fdbase-rel-crosslang-1",
		PublicKey: hex.EncodeToString(relPub),
		NotBefore: now.Add(-24 * time.Hour),
		NotAfter:  now.Add(180 * 24 * time.Hour),
	})
	if err != nil {
		t.Fatal(err)
	}
	certPath := filepath.Join(tmpDir, "key-cert.json")
	certBytes, _ := json.MarshalIndent(cert, "", "  ")
	if err := os.WriteFile(certPath, certBytes, 0o600); err != nil {
		t.Fatal(err)
	}

	// Write raw 32-byte hex seed for release private key.
	relSeedPath := filepath.Join(tmpDir, "rel.key")
	if err := os.WriteFile(relSeedPath, []byte(hex.EncodeToString(relPriv.Seed())), 0o600); err != nil {
		t.Fatal(err)
	}

	distDir := filepath.Join(tmpDir, "dist")
	if err := os.MkdirAll(distDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(distDir, "fdbase_0.5.0_linux_amd64.tar.gz"), []byte("crosslang-tar"), 0o644); err != nil {
		t.Fatal(err)
	}
	outDir := filepath.Join(tmpDir, "out")

	// 1. Run Node signer (`generate`) with release private key + root-signed key cert.
	genCmd := exec.Command("node", scriptPath, "generate",
		"--version", "0.5.0",
		"--channel", "stable",
		"--dist-dir", distDir,
		"--out-dir", outDir,
		"--key-id", "fdbase-rel-crosslang-1",
		"--private-key", relSeedPath,
		"--key-cert", certPath,
		"--now", now.Format(time.RFC3339),
	)
	if out, err := genCmd.CombinedOutput(); err != nil {
		t.Fatalf("node generate failed: %v\n%s", err, string(out))
	}

	manifestPath := filepath.Join(outDir, "manifest.json")
	sigPath := filepath.Join(outDir, "manifest.json.sig")
	mBytes, err := os.ReadFile(manifestPath)
	if err != nil {
		t.Fatalf("read generated manifest.json: %v", err)
	}
	sigBytes, err := os.ReadFile(sigPath)
	if err != nil {
		t.Fatalf("read generated manifest.json.sig: %v", err)
	}

	// 2. Verify Node signer output with Go updater.Verifier!
	goVerifier := NewVerifier(VerifierConfig{
		RootKeys: []RootKey{{ID: "fdbase-root-test", PublicKey: rootPub}},
		Now:      func() time.Time { return now.Add(time.Hour) },
	})
	verifiedManifest, err := goVerifier.VerifyManifest(mBytes, sigBytes)
	if err != nil {
		t.Fatalf("Go Verifier REJECTED Node signer output: %v\nsig=%s", err, string(sigBytes))
	}
	if verifiedManifest.Seq != 1 || verifiedManifest.Channels["stable"].Latest != "0.5.0" {
		t.Fatalf("unexpected verified manifest: %+v", verifiedManifest)
	}

	// 3. Node `verify` MUST succeed when given matching pinned --root-key.
	verifyOK := exec.Command("node", scriptPath, "verify",
		"--manifest", manifestPath,
		"--sig", sigPath,
		"--root-key", "fdbase-root-test="+hex.EncodeToString(rootPub),
		"--now", now.Add(time.Hour).Format(time.RFC3339),
	)
	if out, err := verifyOK.CombinedOutput(); err != nil {
		t.Fatalf("node verify with pinned root key failed: %v\n%s", err, string(out))
	}

	// 4. Node `verify` MUST exit NON-ZERO when .sig is missing (no unsigned exit-0!).
	missingSigManifest := filepath.Join(tmpDir, "unsigned-manifest.json")
	if err := os.WriteFile(missingSigManifest, mBytes, 0o644); err != nil {
		t.Fatal(err)
	}
	verifyMissingSig := exec.Command("node", scriptPath, "verify",
		"--manifest", missingSigManifest,
		"--now", now.Add(time.Hour).Format(time.RFC3339),
	)
	if out, err := verifyMissingSig.CombinedOutput(); err == nil {
		t.Fatalf("SECURITY BUG: node verify exited 0 on missing .sig! output:\n%s", string(out))
	}

	// 5. Node `verify` MUST exit NON-ZERO on self-signed/untrusted key without matching pinned root!
	verifyUntrusted := exec.Command("node", scriptPath, "verify",
		"--manifest", manifestPath,
		"--sig", sigPath,
		"--now", now.Add(time.Hour).Format(time.RFC3339),
	)
	if out, err := verifyUntrusted.CombinedOutput(); err == nil {
		t.Fatalf("SECURITY BUG: node verify exited 0 on untrusted/self-signed root key! output:\n%s", string(out))
	}

	// 6. Node `sign-file` on SHA256SUMS must attach key_cert and pass Go verification + Node verify-file.
	sumsPath := filepath.Join(tmpDir, "SHA256SUMS")
	sumsSigPath := filepath.Join(tmpDir, "SHA256SUMS.sig")
	if err := os.WriteFile(sumsPath, []byte(strings.Repeat("a", 64)+"  fdbase_0.5.0_linux_amd64.tar.gz\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	signFileCmd := exec.Command("node", scriptPath, "sign-file",
		"--file", sumsPath,
		"--out", sumsSigPath,
		"--key-id", "fdbase-rel-crosslang-1",
		"--private-key", relSeedPath,
		"--key-cert", certPath,
		"--now", now.Format(time.RFC3339),
	)
	if out, err := signFileCmd.CombinedOutput(); err != nil {
		t.Fatalf("node sign-file failed: %v\n%s", err, string(out))
	}
	sumsSigRaw, err := os.ReadFile(sumsSigPath)
	if err != nil {
		t.Fatal(err)
	}
	var sumsEnv SignatureEnvelope
	if err := json.Unmarshal(sumsSigRaw, &sumsEnv); err != nil {
		t.Fatalf("parse SHA256SUMS.sig: %v", err)
	}
	if sumsEnv.KeyCert == nil {
		t.Fatalf("SECURITY BUG: sign-file did not embed key_cert in SHA256SUMS.sig: %s", string(sumsSigRaw))
	}
	sumsRaw, err := os.ReadFile(sumsPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := goVerifier.VerifyDetachedFile(sumsRaw, sumsSigRaw); err != nil {
		t.Fatalf("Go VerifyDetachedFile rejected Node sign-file SHA256SUMS.sig: %v", err)
	}

	// 7. Reverse direction: Go SignManifest verified by Node `verify`, AND Node `sign-key-cert` verified by Go!
	nodeCertPath := filepath.Join(tmpDir, "node-key-cert.json")
	rootSeedPath := filepath.Join(tmpDir, "root.key")
	if err := os.WriteFile(rootSeedPath, []byte(hex.EncodeToString(rootPriv.Seed())), 0o600); err != nil {
		t.Fatal(err)
	}
	signCertCmd := exec.Command("node", scriptPath, "sign-key-cert",
		"--root-key-id", "fdbase-root-test",
		"--root-private-key", rootSeedPath,
		"--key-id", "fdbase-rel-nodecert-1",
		"--public-key", hex.EncodeToString(relPub),
		"--not-before", now.Add(-time.Hour).Format(time.RFC3339),
		"--not-after", now.Add(30*24*time.Hour).Format(time.RFC3339),
		"--out", nodeCertPath,
	)
	if out, err := signCertCmd.CombinedOutput(); err != nil {
		t.Fatalf("node sign-key-cert failed: %v\n%s", err, string(out))
	}
	nodeCertBytes, err := os.ReadFile(nodeCertPath)
	if err != nil {
		t.Fatal(err)
	}
	var parsedNodeCert ReleaseKeyCert
	if err := json.Unmarshal(nodeCertBytes, &parsedNodeCert); err != nil {
		t.Fatal(err)
	}
	goM := sampleManifest(2, now.Add(15*24*time.Hour), "fdbase-rel-nodecert-1")
	goMBytes, _ := json.MarshalIndent(goM, "", "  ")
	goSigBytes, err := SignManifest(goMBytes, relPriv, parsedNodeCert, now)
	if err != nil {
		t.Fatalf("Go SignManifest with Node-minted cert: %v", err)
	}
	if _, err := goVerifier.VerifyManifest(goMBytes, goSigBytes); err != nil {
		t.Fatalf("Go Verifier rejected Node-minted key_cert: %v", err)
	}
	goMPath := filepath.Join(tmpDir, "go-manifest.json")
	goSPath := filepath.Join(tmpDir, "go-manifest.json.sig")
	_ = os.WriteFile(goMPath, goMBytes, 0o644)
	_ = os.WriteFile(goSPath, goSigBytes, 0o644)
	verifyGoByNode := exec.Command("node", scriptPath, "verify",
		"--manifest", goMPath,
		"--sig", goSPath,
		"--root-key", "fdbase-root-test="+hex.EncodeToString(rootPub),
		"--now", now.Add(time.Hour).Format(time.RFC3339),
	)
	if out, err := verifyGoByNode.CombinedOutput(); err != nil {
		t.Fatalf("Node verify rejected Go-signed manifest: %v\n%s", err, string(out))
	}

	// 8. Node verify MUST reject self-signed envelope without key_cert (even with attacker public_key embedded).
	selfSignedPath := filepath.Join(tmpDir, "self-signed.sig")
	selfSignedEnv := map[string]any{
		"schema_version": 1,
		"algorithm":      "ed25519",
		"key_id":         "attacker-key",
		"public_key":     hex.EncodeToString(relPub),
		"signature":      hex.EncodeToString(ed25519.Sign(relPriv, mBytes)),
	}
	selfSignedRaw, _ := json.Marshal(selfSignedEnv)
	_ = os.WriteFile(selfSignedPath, selfSignedRaw, 0o644)
	verifySelfSigned := exec.Command("node", scriptPath, "verify",
		"--manifest", manifestPath,
		"--sig", selfSignedPath,
		"--root-key", "fdbase-root-test="+hex.EncodeToString(rootPub),
		"--now", now.Add(time.Hour).Format(time.RFC3339),
	)
	if out, err := verifySelfSigned.CombinedOutput(); err == nil {
		t.Fatalf("SECURITY BUG: Node verify accepted self-signed envelope without key_cert! output:\n%s", string(out))
	}
}

func TestCrossLanguage_HostUpgradeScriptsRequireEd25519Verification(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("node binary not installed on PATH")
	}
	if _, err := exec.LookPath("bash"); err != nil {
		t.Skip("bash not installed on PATH")
	}

	rootDir := repoRootForUpdaterTest(t)
	buildScript := filepath.Join(rootDir, "scripts", "build-release-manifest.mjs")
	installScript := filepath.Join(rootDir, "deploy", "systemd", "install.sh")
	dockerScript := filepath.Join(rootDir, "deploy", "compose", "upgrade-docker.sh")
	tmpDir := t.TempDir()

	rootPub, rootPriv, _ := ed25519.GenerateKey(rand.Reader)
	relPub, relPriv, _ := ed25519.GenerateKey(rand.Reader)
	now := time.Now().UTC()
	cert, err := SignKeyCert("fdbase-root-hosttest", rootPriv, ReleaseKeyCert{
		KeyID:     "fdbase-rel-hosttest",
		PublicKey: hex.EncodeToString(relPub),
		NotBefore: now.Add(-time.Hour),
		NotAfter:  now.Add(24 * time.Hour),
	})
	if err != nil {
		t.Fatal(err)
	}
	certPath := filepath.Join(tmpDir, "cert.json")
	certRaw, _ := json.Marshal(cert)
	_ = os.WriteFile(certPath, certRaw, 0o600)
	relKeyPath := filepath.Join(tmpDir, "rel.key")
	_ = os.WriteFile(relKeyPath, []byte(hex.EncodeToString(relPriv.Seed())), 0o600)
	rootPin := "fdbase-root-hosttest=" + hex.EncodeToString(rootPub)

	// 1. Test deploy/systemd/install.sh Ed25519 verification on SHA256SUMS + SHA256SUMS.sig.
	sumsPath := filepath.Join(tmpDir, "SHA256SUMS")
	sumsSigPath := filepath.Join(tmpDir, "SHA256SUMS.sig")
	_ = os.WriteFile(sumsPath, []byte(strings.Repeat("b", 64)+"  fdbase_0.5.0_linux_amd64.tar.gz\n"), 0o644)
	if out, err := exec.Command("node", buildScript, "sign-file",
		"--file", sumsPath, "--out", sumsSigPath,
		"--key-id", "fdbase-rel-hosttest", "--private-key", relKeyPath, "--key-cert", certPath,
	).CombinedOutput(); err != nil {
		t.Fatalf("sign SHA256SUMS: %v\n%s", err, string(out))
	}

	if out, err := exec.Command("bash", installScript, "--root-key", rootPin, "--verify-sig", sumsPath, sumsSigPath).CombinedOutput(); err != nil {
		t.Fatalf("install.sh --verify-sig rejected valid signed SHA256SUMS: %v\n%s", err, string(out))
	}
	// Reject untrusted root (default production roots must reject hosttest root).
	if out, err := exec.Command("bash", installScript, "--verify-sig", sumsPath, sumsSigPath).CombinedOutput(); err == nil {
		t.Fatalf("SECURITY BUG: install.sh accepted untrusted root key! output:\n%s", string(out))
	}
	// Reject tampered SHA256SUMS.
	tamperedSums := filepath.Join(tmpDir, "SHA256SUMS.tampered")
	_ = os.WriteFile(tamperedSums, []byte(strings.Repeat("c", 64)+"  fdbase_0.5.0_linux_amd64.tar.gz\n"), 0o644)
	if out, err := exec.Command("bash", installScript, "--root-key", rootPin, "--verify-sig", tamperedSums, sumsSigPath).CombinedOutput(); err == nil {
		t.Fatalf("SECURITY BUG: install.sh accepted tampered SHA256SUMS! output:\n%s", string(out))
	}

	// 2. Test deploy/compose/upgrade-docker.sh Ed25519 manifest + OCI digest verification.
	outDir := filepath.Join(tmpDir, "manifest")
	wantDigest := "sha256:" + strings.Repeat("d", 64)
	if out, err := exec.Command("node", buildScript, "generate",
		"--version", "0.5.0", "--channel", "stable",
		"--docker-full-digest", wantDigest,
		"--key-id", "fdbase-rel-hosttest", "--private-key", relKeyPath, "--key-cert", certPath,
		"--out-dir", outDir,
	).CombinedOutput(); err != nil {
		t.Fatalf("generate manifest for docker test: %v\n%s", err, string(out))
	}
	mPath := filepath.Join(outDir, "manifest.json")
	sPath := filepath.Join(outDir, "manifest.json.sig")
	composePath := filepath.Join(rootDir, "deploy", "compose", "docker-compose.prod.yml")

	if out, err := exec.Command("bash", dockerScript,
		"--version", "0.5.0", "--compose-file", composePath,
		"--manifest", mPath, "--sig", sPath, "--root-key", rootPin, "--verify-manifest-only",
	).CombinedOutput(); err != nil {
		t.Fatalf("upgrade-docker.sh rejected valid signed manifest: %v\n%s", err, string(out))
	}
	// Reject wrong --digest vs signed manifest.
	if out, err := exec.Command("bash", dockerScript,
		"--version", "0.5.0", "--compose-file", composePath,
		"--manifest", mPath, "--sig", sPath, "--root-key", rootPin,
		"--digest", "sha256:"+strings.Repeat("e", 64), "--verify-manifest-only",
	).CombinedOutput(); err == nil {
		t.Fatalf("SECURITY BUG: upgrade-docker.sh accepted mismatched --digest! output:\n%s", string(out))
	}
	// Reject untrusted root key.
	if out, err := exec.Command("bash", dockerScript,
		"--version", "0.5.0", "--compose-file", composePath,
		"--manifest", mPath, "--sig", sPath, "--verify-manifest-only",
	).CombinedOutput(); err == nil {
		t.Fatalf("SECURITY BUG: upgrade-docker.sh accepted untrusted root key! output:\n%s", string(out))
	}
}
