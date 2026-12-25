package supervisor

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/fdbase/fdbase/server/internal/ext/fitout"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func buildTestManifestJSON(slug string, withAppSchema bool, schemaName string) []byte {
	m := extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "test." + slug,
		Slug:          slug,
		Version:       "1.0.0",
		Name:          map[string]string{"en": "Test Plugin " + slug},
		License:       "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:      extsdk.TierSidecar,
			Transport: extsdk.TransportReverseWS,
		},
	}
	if withAppSchema {
		m.Storage = &extsdk.StorageSpec{
			PGIsolation: extsdk.IsolationAppSchema,
			SchemaName:  schemaName,
		}
	}
	raw, _ := json.MarshalIndent(m, "", "  ")
	return raw
}

// buildMinimalELFHeader returns a syntactically valid 64-byte ELF64 header for the given machine
// (e.g. 62 = EM_X86_64, 183 = EM_AARCH64) so debug/elf.NewFile parses it cleanly.
func buildMinimalELFHeader(machine uint16) []byte {
	hdr := make([]byte, 64)
	copy(hdr[0:4], []byte{0x7f, 'E', 'L', 'F'})
	hdr[4] = 2 // ELFCLASS64
	hdr[5] = 1 // ELFDATA2LSB
	hdr[6] = 1 // EV_CURRENT
	binary.LittleEndian.PutUint16(hdr[16:18], 2)       // ET_EXEC
	binary.LittleEndian.PutUint16(hdr[18:20], machine) // e_machine
	binary.LittleEndian.PutUint32(hdr[20:24], 1)       // EV_CURRENT
	binary.LittleEndian.PutUint16(hdr[52:54], 64)      // e_ehsize
	return hdr
}

func buildTestPackageBytes(t *testing.T, kp *fitout.KeyPair, files map[string][]byte) []byte {
	t.Helper()
	srcDir := t.TempDir()
	for rel, content := range files {
		full := filepath.Join(srcDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatalf("mkdir %s: %v", rel, err)
		}
		perm := os.FileMode(0o644)
		if strings.HasPrefix(rel, "bin/") {
			perm = 0o755
		}
		if err := os.WriteFile(full, content, perm); err != nil {
			t.Fatalf("write %s: %v", rel, err)
		}
	}
	var out bytes.Buffer
	var packOpts fitout.PackOptions
	if kp != nil {
		packOpts.PrivateKey = kp.PrivateKey
		packOpts.KeyID = kp.KeyID
	}
	if _, err := fitout.PackDir(srcDir, &out, packOpts); err != nil {
		t.Fatalf("fitout.PackDir: %v", err)
	}
	return out.Bytes()
}

func buildRawTarGz(t *testing.T, entries []struct {
	name     string
	typeflag byte
	linkname string
	data     []byte
}) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	for _, e := range entries {
		tf := e.typeflag
		if tf == 0 {
			tf = tar.TypeReg
		}
		hdr := &tar.Header{
			Name:     e.name,
			Typeflag: tf,
			Linkname: e.linkname,
			Mode:     0o644,
			Size:     int64(len(e.data)),
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatalf("WriteHeader %s: %v", e.name, err)
		}
		if len(e.data) > 0 {
			if _, err := tw.Write(e.data); err != nil {
				t.Fatalf("Write %s: %v", e.name, err)
			}
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatalf("tar close: %v", err)
	}
	if err := gz.Close(); err != nil {
		t.Fatalf("gzip close: %v", err)
	}
	return buf.Bytes()
}

func TestVerifyAndStagePackage_SignedValidAndTamperRejection(t *testing.T) {
	kp, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	otherKP, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair other: %v", err)
	}

	pkgFiles := map[string][]byte{
		ManifestFileName: buildTestManifestJSON("ext-demo", true, "app_demo"),
		PackageMetaFileName: []byte(`{"os":"linux","arch":"amd64","entrypoint":"bin/ext-demo"}`),
		"bin/ext-demo":   buildMinimalELFHeader(62), // EM_X86_64
	}
	signedArchive := buildTestPackageBytes(t, kp, pkgFiles)
	unsignedArchive := buildTestPackageBytes(t, nil, pkgFiles)

	// 1. Valid signed single-arch package succeeds and extracts atomically.
	installRoot := t.TempDir()
	vp, err := VerifyAndStagePackage(bytes.NewReader(signedArchive), PackageVerifyOptions{
		InstallRoot:       installRoot,
		TrustedPublicKeys: []ed25519.PublicKey{kp.PublicKey},
		RequireSignature:  true,
		TargetGOOS:        "linux",
		TargetGOARCH:      "amd64",
	})
	if err != nil {
		t.Fatalf("VerifyAndStagePackage valid failed: %v", err)
	}
	if vp.Slug != "ext-demo" || vp.PlatformOS != "linux" || vp.PlatformArch != "amd64" || !vp.SignatureVerified {
		t.Fatalf("unexpected VerifiedPackage: %+v", vp)
	}
	fi, err := os.Stat(vp.EntrypointAbs)
	if err != nil {
		t.Fatalf("stat staged entrypoint: %v", err)
	}
	if fi.Mode().Perm()&0o111 == 0 {
		t.Fatalf("expected executable bit on staged binary, got %04o", fi.Mode().Perm())
	}

	// 2. Unsigned archive MUST be hard-rejected when RequireSignature=true or TrustedPublicKeys is set.
	noExtractRoot := t.TempDir()
	if _, err := VerifyAndStagePackage(bytes.NewReader(unsignedArchive), PackageVerifyOptions{
		InstallRoot:       noExtractRoot,
		TrustedPublicKeys: []ed25519.PublicKey{kp.PublicKey},
		RequireSignature:  true,
		TargetGOOS:        "linux",
		TargetGOARCH:      "amd64",
	}); !errors.Is(err, ErrSignatureRequired) {
		t.Fatalf("unsigned archive expected ErrSignatureRequired, got %v", err)
	}
	if entries, _ := os.ReadDir(noExtractRoot); len(entries) != 0 {
		t.Fatalf("rejected unsigned archive must leave 0 files on disk, found %d", len(entries))
	}

	// 3. Untrusted signing key MUST be hard-rejected with ErrUntrustedKey.
	if _, err := VerifyAndStagePackage(bytes.NewReader(signedArchive), PackageVerifyOptions{
		InstallRoot:       noExtractRoot,
		TrustedPublicKeys: []ed25519.PublicKey{otherKP.PublicKey},
		RequireSignature:  true,
		TargetGOOS:        "linux",
		TargetGOARCH:      "amd64",
	}); !errors.Is(err, ErrUntrustedKey) {
		t.Fatalf("untrusted key expected ErrUntrustedKey, got %v", err)
	}

	// 4. Tampered binary payload inside signed archive MUST be hard-rejected with ErrChecksumMismatch (and 0 files on disk).
	checksums := map[string]string{}
	for p, b := range pkgFiles {
		sum := sha256.Sum256(b)
		checksums[p] = hex.EncodeToString(sum[:])
	}
	checksumsRaw, _ := json.Marshal(checksums)
	sigRaw, _, err := fitout.SignChecksums(checksumsRaw, kp.PrivateKey, kp.KeyID)
	if err != nil {
		t.Fatalf("SignChecksums: %v", err)
	}
	tamperedBin := append([]byte(nil), pkgFiles["bin/ext-demo"]...)
	tamperedBin[len(tamperedBin)-1] ^= 0xff
	tamperedArchive := buildRawTarGz(t, []struct {
		name     string
		typeflag byte
		linkname string
		data     []byte
	}{
		{name: ManifestFileName, data: pkgFiles[ManifestFileName]},
		{name: PackageMetaFileName, data: pkgFiles[PackageMetaFileName]},
		{name: "bin/ext-demo", data: tamperedBin},
		{name: fitout.ChecksumsFileName, data: checksumsRaw},
		{name: fitout.SignatureFileName, data: sigRaw},
	})
	if _, err := VerifyAndStagePackage(bytes.NewReader(tamperedArchive), PackageVerifyOptions{
		InstallRoot:       noExtractRoot,
		TrustedPublicKeys: []ed25519.PublicKey{kp.PublicKey},
		RequireSignature:  true,
		TargetGOOS:        "linux",
		TargetGOARCH:      "amd64",
	}); !errors.Is(err, ErrChecksumMismatch) {
		t.Fatalf("tampered payload expected ErrChecksumMismatch, got %v", err)
	}

	// 5. Tampered checksums.json with original signature MUST fail Verify-Before-Parse with ErrInvalidSignature!
	tamperedChecksums := append([]byte(nil), checksumsRaw...)
	tamperedChecksums = append(tamperedChecksums, ' ')
	tamperedSigArchive := buildRawTarGz(t, []struct {
		name     string
		typeflag byte
		linkname string
		data     []byte
	}{
		{name: ManifestFileName, data: pkgFiles[ManifestFileName]},
		{name: "bin/ext-demo", data: pkgFiles["bin/ext-demo"]},
		{name: fitout.ChecksumsFileName, data: tamperedChecksums},
		{name: fitout.SignatureFileName, data: sigRaw},
	})
	if _, err := VerifyAndStagePackage(bytes.NewReader(tamperedSigArchive), PackageVerifyOptions{
		InstallRoot:       noExtractRoot,
		TrustedPublicKeys: []ed25519.PublicKey{kp.PublicKey},
		RequireSignature:  true,
		TargetGOOS:        "linux",
		TargetGOARCH:      "amd64",
	}); !errors.Is(err, ErrInvalidSignature) {
		t.Fatalf("tampered checksums expected ErrInvalidSignature, got %v", err)
	}
}

func TestVerifyAndStagePackage_SecurityNegativeCases(t *testing.T) {
	kp, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}

	// 1. Path traversal entry -> ErrUnsafePath
	traversalArc := buildRawTarGz(t, []struct {
		name     string
		typeflag byte
		linkname string
		data     []byte
	}{
		{name: "../evil.sh", data: []byte("#!/bin/sh\necho pwned\n")},
	})
	if _, err := VerifyAndStagePackage(bytes.NewReader(traversalArc), PackageVerifyOptions{}); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("path traversal expected ErrUnsafePath, got %v", err)
	}

	// 2. Symlink entry -> ErrUnsafePath
	symlinkArc := buildRawTarGz(t, []struct {
		name     string
		typeflag byte
		linkname string
		data     []byte
	}{
		{name: "bin/link", typeflag: tar.TypeSymlink, linkname: "/etc/passwd"},
	})
	if _, err := VerifyAndStagePackage(bytes.NewReader(symlinkArc), PackageVerifyOptions{}); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("symlink entry expected ErrUnsafePath, got %v", err)
	}

	// 3. Hardlink entry -> ErrUnsafePath
	hardlinkArc := buildRawTarGz(t, []struct {
		name     string
		typeflag byte
		linkname string
		data     []byte
	}{
		{name: "bin/hard", typeflag: tar.TypeLink, linkname: "/etc/shadow"},
	})
	if _, err := VerifyAndStagePackage(bytes.NewReader(hardlinkArc), PackageVerifyOptions{}); !errors.Is(err, ErrUnsafePath) {
		t.Fatalf("hardlink entry expected ErrUnsafePath, got %v", err)
	}

	// 4. Multi-arch Mach-O Universal Fat binary -> ErrMultiArchFatPackage
	fatHeader := make([]byte, 64)
	binary.BigEndian.PutUint32(fatHeader[0:4], 0xcafebabe) // Mach-O FAT_MAGIC
	fatArc := buildTestPackageBytes(t, kp, map[string][]byte{
		ManifestFileName: buildTestManifestJSON("ext-fat", false, ""),
		"bin/ext-fat":    fatHeader,
	})
	if _, err := VerifyAndStagePackage(bytes.NewReader(fatArc), PackageVerifyOptions{
		TrustedPublicKeys: []ed25519.PublicKey{kp.PublicKey},
		RequireSignature:  true,
		TargetGOOS:        "darwin",
		TargetGOARCH:      "arm64",
	}); !errors.Is(err, ErrMultiArchFatPackage) {
		t.Fatalf("Mach-O fat binary expected ErrMultiArchFatPackage, got %v", err)
	}

	// 5. Multi-arch directory layout inside bin/ -> ErrMultiArchFatPackage
	multiBinArc := buildTestPackageBytes(t, kp, map[string][]byte{
		ManifestFileName:           buildTestManifestJSON("ext-multi", false, ""),
		"bin/linux-amd64/ext-multi": buildMinimalELFHeader(62),
		"bin/linux-arm64/ext-multi": buildMinimalELFHeader(183),
	})
	if _, err := VerifyAndStagePackage(bytes.NewReader(multiBinArc), PackageVerifyOptions{
		TrustedPublicKeys: []ed25519.PublicKey{kp.PublicKey},
		RequireSignature:  true,
		TargetGOOS:        "linux",
		TargetGOARCH:      "amd64",
	}); !errors.Is(err, ErrMultiArchFatPackage) {
		t.Fatalf("multi-binary bin/ expected ErrMultiArchFatPackage, got %v", err)
	}

	// 6. Non-matching GOOS/GOARCH -> ErrArchMismatch
	elfAmd64Arc := buildTestPackageBytes(t, kp, map[string][]byte{
		ManifestFileName: buildTestManifestJSON("ext-arch", false, ""),
		"bin/ext-arch":   buildMinimalELFHeader(62), // linux/amd64
	})
	if _, err := VerifyAndStagePackage(bytes.NewReader(elfAmd64Arc), PackageVerifyOptions{
		TrustedPublicKeys: []ed25519.PublicKey{kp.PublicKey},
		RequireSignature:  true,
		TargetGOOS:        "linux",
		TargetGOARCH:      "arm64",
	}); !errors.Is(err, ErrArchMismatch) {
		t.Fatalf("arch mismatch expected ErrArchMismatch, got %v", err)
	}
	if _, err := VerifyAndStagePackage(bytes.NewReader(elfAmd64Arc), PackageVerifyOptions{
		TrustedPublicKeys: []ed25519.PublicKey{kp.PublicKey},
		RequireSignature:  true,
		TargetGOOS:        "darwin",
		TargetGOARCH:      "amd64",
	}); !errors.Is(err, ErrArchMismatch) {
		t.Fatalf("OS mismatch expected ErrArchMismatch, got %v", err)
	}

	// 7. Gzip decompression bomb -> ErrPackageTooLarge
	bombPayload := bytes.Repeat([]byte("A"), 2*1024*1024) // 2 MiB compresses to a few KiB
	bombArc := buildRawTarGz(t, []struct {
		name     string
		typeflag byte
		linkname string
		data     []byte
	}{
		{name: "bin/bomb", data: bombPayload},
	})
	if _, err := VerifyAndStagePackage(bytes.NewReader(bombArc), PackageVerifyOptions{
		MaxDecompressed: 256 * 1024, // 256 KiB cap
		MaxSingleFile:   256 * 1024,
	}); !errors.Is(err, ErrPackageTooLarge) {
		t.Fatalf("decompression bomb expected ErrPackageTooLarge, got %v", err)
	}

	// 8. Compressed archive size exceeding MaxCompressed -> ErrPackageTooLarge
	if _, err := VerifyAndStagePackage(bytes.NewReader(elfAmd64Arc), PackageVerifyOptions{
		MaxCompressed: 128, // strictly below archive size
	}); !errors.Is(err, ErrPackageTooLarge) {
		t.Fatalf("oversized compressed archive expected ErrPackageTooLarge, got %v", err)
	}

	// 9. Script without package.json os/arch declaration -> ErrArchMismatch (fail-closed)
	scriptNoMetaArc := buildTestPackageBytes(t, kp, map[string][]byte{
		ManifestFileName: buildTestManifestJSON("ext-script", false, ""),
		"bin/ext-script": []byte("#!/bin/sh\nexit 0\n"),
	})
	if _, err := VerifyAndStagePackage(bytes.NewReader(scriptNoMetaArc), PackageVerifyOptions{
		TrustedPublicKeys: []ed25519.PublicKey{kp.PublicKey},
		RequireSignature:  true,
		TargetGOOS:        runtime.GOOS,
		TargetGOARCH:      runtime.GOARCH,
	}); !errors.Is(err, ErrArchMismatch) {
		t.Fatalf("script without package.json os/arch expected ErrArchMismatch, got %v", err)
	}
}

// buildMinimalPEHeader returns a syntactically valid minimal PE/COFF header for the given machine
// (e.g. 0x8664 = IMAGE_FILE_MACHINE_AMD64) so debug/pe.NewFile parses it cleanly.
func buildMinimalPEHeader(machine uint16) []byte {
	// Go's debug/pe reads a 96-byte DOS header before seeking to e_lfanew; place PE header at 0x80.
	buf := make([]byte, 0x80+4+20)
	buf[0] = 'M'
	buf[1] = 'Z'
	binary.LittleEndian.PutUint32(buf[0x3c:0x40], 0x80)
	copy(buf[0x80:0x84], []byte{'P', 'E', 0, 0})
	binary.LittleEndian.PutUint16(buf[0x84:0x86], machine)
	return buf
}

func buildCustomChecksumsPackage(t *testing.T, kp *fitout.KeyPair, files map[string][]byte, checksumsRaw []byte) []byte {
	t.Helper()
	entries := make([]struct {
		name     string
		typeflag byte
		linkname string
		data     []byte
	}, 0, len(files)+2)
	for name, data := range files {
		entries = append(entries, struct {
			name     string
			typeflag byte
			linkname string
			data     []byte
		}{name: name, data: data})
	}
	entries = append(entries, struct {
		name     string
		typeflag byte
		linkname string
		data     []byte
	}{name: fitout.ChecksumsFileName, data: checksumsRaw})
	if kp != nil {
		sigRaw, _, err := fitout.SignChecksums(checksumsRaw, kp.PrivateKey, kp.KeyID)
		if err != nil {
			t.Fatalf("SignChecksums: %v", err)
		}
		entries = append(entries, struct {
			name     string
			typeflag byte
			linkname string
			data     []byte
		}{name: fitout.SignatureFileName, data: sigRaw})
	}
	return buildRawTarGz(t, entries)
}

func TestVerifyAndStagePackage_DualChecksumsSchemaAndSidecarBinEntrypoint(t *testing.T) {
	kp, err := fitout.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}

	// 1. Structured checksums.json (package-tier2.sh format) + sidecar/bin/<slug> with NO package.json.
	sidecarFiles := map[string][]byte{
		ManifestFileName:          buildTestManifestJSON("ext-demo", true, "app_demo"),
		"sidecar/bin/ext-demo":    buildMinimalELFHeader(62), // linux/amd64
		"sidecar/README.md":       []byte("# sidecar readme\n"),
		"web/index.html":          []byte("<html></html>\n"),
	}
	fileDigests := make(map[string]string, len(sidecarFiles))
	for p, b := range sidecarFiles {
		sum := sha256.Sum256(b)
		fileDigests[p] = hex.EncodeToString(sum[:])
	}
	structuredRaw, _ := json.Marshal(map[string]any{
		"algorithm": "sha256",
		"files":     fileDigests,
	})
	structuredArc := buildCustomChecksumsPackage(t, kp, sidecarFiles, structuredRaw)

	installRoot := t.TempDir()
	vp, err := VerifyAndStagePackage(bytes.NewReader(structuredArc), PackageVerifyOptions{
		InstallRoot:       installRoot,
		TrustedPublicKeys: []ed25519.PublicKey{kp.PublicKey},
		RequireSignature:  true,
		TargetGOOS:        "linux",
		TargetGOARCH:      "amd64",
	})
	if err != nil {
		t.Fatalf("structured checksums + sidecar/bin/<slug> failed: %v", err)
	}
	if vp.Slug != "ext-demo" || vp.EntrypointRel != "sidecar/bin/ext-demo" || vp.PlatformOS != "linux" || vp.PlatformArch != "amd64" || !vp.SignatureVerified {
		t.Fatalf("unexpected VerifiedPackage: %+v", vp)
	}
	if fi, err := os.Stat(vp.EntrypointAbs); err != nil || fi.Mode().Perm()&0o111 == 0 {
		t.Fatalf("expected executable sidecar/bin/ext-demo, err=%v mode=%v", err, fi)
	}
	// Non-entrypoint files MUST NOT get executable bits.
	if fi, err := os.Stat(filepath.Join(vp.InstallDir, "sidecar", "README.md")); err != nil || fi.Mode().Perm()&0o111 != 0 {
		t.Fatalf("expected non-executable sidecar/README.md, err=%v mode=%v", err, fi)
	}

	// 2. Structured checksums.json with omitted algorithm still succeeds.
	noAlgRaw, _ := json.Marshal(map[string]any{"files": fileDigests})
	noAlgArc := buildCustomChecksumsPackage(t, nil, sidecarFiles, noAlgRaw)
	if _, err := VerifyAndStagePackage(bytes.NewReader(noAlgArc), PackageVerifyOptions{
		TargetGOOS:   "linux",
		TargetGOARCH: "amd64",
	}); err != nil {
		t.Fatalf("structured checksums with omitted algorithm failed: %v", err)
	}

	// 3. Structured checksums.json with unsupported algorithm MUST be rejected.
	badAlgRaw, _ := json.Marshal(map[string]any{
		"algorithm": "md5",
		"files":     fileDigests,
	})
	badAlgArc := buildCustomChecksumsPackage(t, nil, sidecarFiles, badAlgRaw)
	if _, err := VerifyAndStagePackage(bytes.NewReader(badAlgArc), PackageVerifyOptions{
		TargetGOOS:   "linux",
		TargetGOARCH: "amd64",
	}); !errors.Is(err, ErrChecksumMismatch) {
		t.Fatalf("unsupported algorithm expected ErrChecksumMismatch, got %v", err)
	}

	// 4. Structured checksums.json with empty files map MUST be rejected.
	emptyFilesRaw := []byte(`{"algorithm":"sha256","files":{}}`)
	emptyFilesArc := buildCustomChecksumsPackage(t, nil, sidecarFiles, emptyFilesRaw)
	if _, err := VerifyAndStagePackage(bytes.NewReader(emptyFilesArc), PackageVerifyOptions{
		TargetGOOS:   "linux",
		TargetGOARCH: "amd64",
	}); !errors.Is(err, ErrChecksumMismatch) {
		t.Fatalf("empty files map expected ErrChecksumMismatch, got %v", err)
	}

	// 5. Structured checksums.json with path traversal key MUST be rejected.
	traversalDigests := map[string]string{"../escape": fileDigests[ManifestFileName]}
	for k, v := range fileDigests {
		traversalDigests[k] = v
	}
	traversalRaw, _ := json.Marshal(map[string]any{
		"algorithm": "sha256",
		"files":     traversalDigests,
	})
	traversalArc := buildCustomChecksumsPackage(t, nil, sidecarFiles, traversalRaw)
	if _, err := VerifyAndStagePackage(bytes.NewReader(traversalArc), PackageVerifyOptions{
		TargetGOOS:   "linux",
		TargetGOARCH: "amd64",
	}); !errors.Is(err, ErrChecksumMismatch) {
		t.Fatalf("path traversal key in checksums.json expected ErrChecksumMismatch, got %v", err)
	}

	// 6. sidecar/bin/<slug>.exe (Windows PE binary) discovery succeeds.
	winFiles := map[string][]byte{
		ManifestFileName:           buildTestManifestJSON("ext-win", false, ""),
		"sidecar/bin/ext-win.exe":  buildMinimalPEHeader(0x8664),
	}
	winDigests := map[string]string{}
	for p, b := range winFiles {
		sum := sha256.Sum256(b)
		winDigests[p] = hex.EncodeToString(sum[:])
	}
	winChecksums, _ := json.Marshal(map[string]any{"algorithm": "sha256", "files": winDigests})
	winArc := buildCustomChecksumsPackage(t, nil, winFiles, winChecksums)
	vpWin, err := VerifyAndStagePackage(bytes.NewReader(winArc), PackageVerifyOptions{
		TargetGOOS:   "windows",
		TargetGOARCH: "amd64",
	})
	if err != nil {
		t.Fatalf("sidecar/bin/<slug>.exe failed: %v", err)
	}
	if vpWin.EntrypointRel != "sidecar/bin/ext-win.exe" || vpWin.PlatformOS != "windows" || vpWin.PlatformArch != "amd64" {
		t.Fatalf("unexpected Windows VerifiedPackage: %+v", vpWin)
	}

	// 7. Multi-arch directory layout under sidecar/bin/ -> ErrMultiArchFatPackage.
	multiSidecarArc := buildTestPackageBytes(t, kp, map[string][]byte{
		ManifestFileName:                   buildTestManifestJSON("ext-multi-sc", false, ""),
		"sidecar/bin/linux-amd64/ext-multi": buildMinimalELFHeader(62),
		"sidecar/bin/linux-arm64/ext-multi": buildMinimalELFHeader(183),
	})
	if _, err := VerifyAndStagePackage(bytes.NewReader(multiSidecarArc), PackageVerifyOptions{
		TrustedPublicKeys: []ed25519.PublicKey{kp.PublicKey},
		RequireSignature:  true,
		TargetGOOS:        "linux",
		TargetGOARCH:      "amd64",
	}); !errors.Is(err, ErrMultiArchFatPackage) {
		t.Fatalf("multi-arch sidecar/bin/ expected ErrMultiArchFatPackage, got %v", err)
	}

	// 8. Mixing bin/ and sidecar/bin/ executables -> ErrMultiArchFatPackage.
	mixedBinArc := buildTestPackageBytes(t, kp, map[string][]byte{
		ManifestFileName:        buildTestManifestJSON("ext-mixed", false, ""),
		"bin/ext-mixed":         buildMinimalELFHeader(62),
		"sidecar/bin/ext-mixed": buildMinimalELFHeader(62),
	})
	if _, err := VerifyAndStagePackage(bytes.NewReader(mixedBinArc), PackageVerifyOptions{
		TrustedPublicKeys: []ed25519.PublicKey{kp.PublicKey},
		RequireSignature:  true,
		TargetGOOS:        "linux",
		TargetGOARCH:      "amd64",
	}); !errors.Is(err, ErrMultiArchFatPackage) {
		t.Fatalf("mixed bin/ and sidecar/bin/ expected ErrMultiArchFatPackage, got %v", err)
	}
}
