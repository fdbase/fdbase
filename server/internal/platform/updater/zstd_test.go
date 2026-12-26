package updater

import (
	"archive/tar"
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os/exec"
	"strings"
	"testing"
	"time"
)

func buildRawZstdFrameWithRawBlock(payload []byte, includeChecksum bool) []byte {
	var out bytes.Buffer
	var magic [4]byte
	binary.LittleEndian.PutUint32(magic[:], zstdFrameMagic)
	out.Write(magic[:])

	// Single_Segment_Flag=1 (bit 5), FCS_Flag=2 (4-byte FCS, bits 6..7 = 2 -> 0x80), Content_Checksum_Flag (bit 2).
	fhd := byte(0x80 | 0x20)
	if includeChecksum {
		fhd |= 0x04
	}
	out.WriteByte(fhd)

	var fcs [4]byte
	binary.LittleEndian.PutUint32(fcs[:], uint32(len(payload)))
	out.Write(fcs[:])

	// Split payload into <= 128 KiB RFC 8878 Raw_Blocks.
	rem := payload
	for {
		chunkLen := len(rem)
		last := uint32(1)
		if chunkLen > zstdMaxBlockSize {
			chunkLen = zstdMaxBlockSize
			last = 0
		}
		bh := last | (uint32(chunkLen) << 3)
		out.WriteByte(byte(bh))
		out.WriteByte(byte(bh >> 8))
		out.WriteByte(byte(bh >> 16))
		out.Write(rem[:chunkLen])
		rem = rem[chunkLen:]
		if last == 1 {
			break
		}
	}

	if includeChecksum {
		var x xxh64State
		x.reset(0)
		x.update(payload)
		var csum [4]byte
		binary.LittleEndian.PutUint32(csum[:], uint32(x.sum64()))
		out.Write(csum[:])
	}
	return out.Bytes()
}

func TestPureGoZstdReader_SyntheticSkippableConcatenatedAndChecksumCorruption(t *testing.T) {
	part1 := []byte("FDBase air-gapped offline bundle frame 1 — ")
	part2 := []byte(strings.Repeat("Zstandard RFC 8878 pure-Go streaming verification! ", 64))

	var stream bytes.Buffer
	// Prepend a skippable metadata frame (0x184D2A53)
	var skipHdr [8]byte
	binary.LittleEndian.PutUint32(skipHdr[0:4], 0x184D2A53)
	binary.LittleEndian.PutUint32(skipHdr[4:8], 6)
	stream.Write(skipHdr[:])
	stream.WriteString("META01")
	stream.Write(buildRawZstdFrameWithRawBlock(part1, true))
	stream.Write(buildRawZstdFrameWithRawBlock(part2, true))

	zr, err := NewZstdReader(bytes.NewReader(stream.Bytes()))
	if err != nil {
		t.Fatalf("NewZstdReader: %v", err)
	}
	got, err := io.ReadAll(zr)
	_ = zr.Close()
	if err != nil {
		t.Fatalf("ReadAll zstd: %v", err)
	}
	want := append(append([]byte(nil), part1...), part2...)
	if !bytes.Equal(got, want) {
		t.Fatalf("decoded zstd mismatch: got %d bytes, want %d bytes", len(got), len(want))
	}

	// Flip 1 bit in trailing XXH64 checksum -> must fail closed with ErrBundleInvalidFormat!
	corrupt := append([]byte(nil), buildRawZstdFrameWithRawBlock(part1, true)...)
	corrupt[len(corrupt)-1] ^= 0xFF
	zrBad, _ := NewZstdReader(bytes.NewReader(corrupt))
	if _, err := io.ReadAll(zrBad); !errors.Is(err, ErrBundleInvalidFormat) {
		t.Fatalf("expected ErrBundleInvalidFormat on corrupt XXH64 checksum, got %v", err)
	}
}

func TestVerifyAndExtractBundle_RealZstdCompressedTarZstSeekableAndStreaming(t *testing.T) {
	now := time.Date(2026, 8, 1, 12, 0, 0, 0, time.UTC)
	rootPub, _, _, relPriv, cert := makeTestKeyChain(t, now)
	verifier := NewVerifier(VerifierConfig{
		RootKeys: []RootKey{{ID: "root-cov-1", PublicKey: rootPub}},
		Now:      func() time.Time { return now },
	})

	// Build a realistic multi-hundred-KB binary+text artifact so real zstd exercises
	// Huffman 4-stream literals, FSE sequence tables, repeat offsets, and multi-block sliding windows.
	var payloadBuf bytes.Buffer
	for i := 0; i < 4000; i++ {
		payloadBuf.WriteString("fdbased-release-segment-")
		payloadBuf.WriteByte(byte('A' + (i % 26)))
		payloadBuf.WriteString("-0123456789abcdef\n")
	}
	artBytes := payloadBuf.Bytes()
	artSum := sha256.Sum256(artBytes)
	artHex := hex.EncodeToString(artSum[:])

	m := Manifest{
		SchemaVersion: ManifestSchemaVersionV1,
		Seq:           42,
		PublishedAt:   now.Add(-time.Minute),
		ExpiresAt:     now.Add(24 * time.Hour),
		SigningKeyID:  cert.KeyID,
		Channels:      map[string]ChannelInfo{"stable": {Latest: "0.9.0"}},
		Releases: map[string]ReleaseInfo{
			"0.9.0": {
				Version: "0.9.0",
				Artifacts: &ReleaseArtifacts{
					LinuxTarball: map[string]FileArtifact{
						"amd64": {
							Filename: "fdbase_0.9.0_linux_amd64.tar.gz",
							Size:     int64(len(artBytes)),
							SHA256:   artHex,
						},
					},
				},
			},
		},
	}
	mBytes, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	sigBytes, err := SignManifest(mBytes, relPriv, cert, now)
	if err != nil {
		t.Fatal(err)
	}

	// Build uncompressed tar with manifest.json + manifest.json.sig first, followed by payload.
	var rawTar bytes.Buffer
	tw := tar.NewWriter(&rawTar)
	writeTarFile := func(name string, data []byte) {
		if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0o640, Size: int64(len(data))}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	writeTarFile("manifest.json", mBytes)
	writeTarFile("manifest.json.sig", sigBytes)
	writeTarFile("fdbase_0.9.0_linux_amd64.tar.gz", artBytes)
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}

	var zstBundles [][]byte
	// Always test synthetic zstd frame; if CLI `zstd` is installed on host, test levels -1, -3, -9 --check!
	zstBundles = append(zstBundles, buildRawZstdFrameWithRawBlock(rawTar.Bytes(), true))
	if zstdBin, lookErr := exec.LookPath("zstd"); lookErr == nil {
		for _, lvl := range []string{"-1", "-3", "-9"} {
			cmd := exec.Command(zstdBin, lvl, "--check", "-c")
			cmd.Stdin = bytes.NewReader(rawTar.Bytes())
			compressed, cErr := cmd.Output()
			if cErr != nil {
				t.Fatalf("zstd %s failed: %v", lvl, cErr)
			}
			zstBundles = append(zstBundles, compressed)
		}
	}

	for idx, bundleBytes := range zstBundles {
		// 1. Seekable (Pass 1 in-memory Ed25519 verify -> Pass 2 extract)
		resSeek, err := VerifyAndExtractBundle(bytes.NewReader(bundleBytes), OfflineBundleOptions{
			StagingRoot: t.TempDir(),
			Verifier:    verifier,
		})
		if err != nil {
			t.Fatalf("case %d seekable tar.zst VerifyAndExtractBundle failed: %v", idx, err)
		}
		if resSeek.ExtractedFiles["fdbase_0.9.0_linux_amd64.tar.gz"] != artHex {
			t.Fatalf("case %d seekable sha256 mismatch: got %s, want %s", idx, resSeek.ExtractedFiles["fdbase_0.9.0_linux_amd64.tar.gz"], artHex)
		}

		// 2. Non-seekable streaming reader (io.NopCloser hides io.ReadSeeker)
		resStream, err := VerifyAndExtractBundle(io.NopCloser(bytes.NewReader(bundleBytes)), OfflineBundleOptions{
			StagingRoot: t.TempDir(),
			Verifier:    verifier,
		})
		if err != nil {
			t.Fatalf("case %d streaming tar.zst VerifyAndExtractBundle failed: %v", idx, err)
		}
		if resStream.ExtractedFiles["fdbase_0.9.0_linux_amd64.tar.gz"] != artHex {
			t.Fatalf("case %d streaming sha256 mismatch: got %s, want %s", idx, resStream.ExtractedFiles["fdbase_0.9.0_linux_amd64.tar.gz"], artHex)
		}
	}
}
