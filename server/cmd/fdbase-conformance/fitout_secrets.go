package main

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

const (
	maxFitoutScanFileBytes       = 2 << 20                   // 2 MiB per general scanned bundle file
	maxFitoutBinaryScanFileBytes = maxFitoutArchiveFileBytes // 32 MiB streaming scan cap for sidecar/bin/* executables (aligned with fitout_archive.go)
	fitoutBinaryScanChunkBytes   = 1 << 20                   // 1 MiB streaming chunk size
	fitoutBinaryScanOverlapBytes = 4096                      // 4 KiB overlap window so secrets straddling chunk boundaries are always caught
	maxFitoutArchiveEntries      = 256                       // safety cap for embedded archive entries
	maxFitoutArchiveTotal        = 8 << 20                   // 8 MiB max total decompressed bytes per embedded archive
)

var forbiddenBundleFileNames = map[string]bool{
	".env":             true,
	".master.key":      true,
	"id_rsa":           true,
	"id_ed25519":       true,
	"id_ecdsa":         true,
	"credentials.json": true,
}

var allowedEnvTemplateNames = map[string]bool{
	".env.example":  true,
	".env.sample":   true,
	".env.template": true,
}

var forbiddenBundleFileExts = map[string]bool{
	".pem": true,
	".key": true,
	".p12": true,
	".pfx": true,
}

type secretScanRule struct {
	id          string
	description string
	hints       [][]byte // fast lowercase ASCII pre-filters for Aho-Corasick DFA
	pattern     *regexp.Regexp
}

var bundleSecretRules = []secretScanRule{
	{
		id:          "SECRET-PEM-001",
		description: "PEM private key material",
		hints:       [][]byte{[]byte("private key")},
		pattern:     regexp.MustCompile(`-----BEGIN\s+(?:[A-Z0-9 ]+\s+)?PRIVATE KEY-----`),
	},
	{
		id:          "SECRET-AWS-001",
		description: "AWS access key ID",
		hints:       [][]byte{[]byte("akia")},
		pattern:     regexp.MustCompile(`\bAKIA[0-9A-Z]{16}\b`),
	},
	{
		id:          "SECRET-GH-001",
		description: "GitHub personal access token",
		hints:       [][]byte{[]byte("ghp_"), []byte("gho_"), []byte("ghu_"), []byte("ghs_"), []byte("ghr_")},
		pattern:     regexp.MustCompile(`\bgh[pousr]_[A-Za-z0-9]{20,}\b`),
	},
	{
		id:          "SECRET-LLM-001",
		description: "LLM provider API key (sk-...)",
		hints:       [][]byte{[]byte("sk-")},
		pattern:     regexp.MustCompile(`\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b`),
	},
	{
		id:          "SECRET-SLACK-001",
		description: "Slack API token",
		hints:       [][]byte{[]byte("xox")},
		pattern:     regexp.MustCompile(`\bxox[baprs]-[A-Za-z0-9-]{12,}\b`),
	},
	{
		id:          "SECRET-FDB-001",
		description: "Hardcoded FDBase API/PAT token",
		hints:       [][]byte{[]byte("fdb_")},
		pattern:     regexp.MustCompile(`\bfdb_[A-Za-z0-9_-]{16,}\b`),
	},
	{
		id:          "SECRET-DSN-001",
		description: "Database connection string with embedded plaintext password",
		hints:       [][]byte{[]byte("://")},
		pattern:     regexp.MustCompile(`(?i)\bpostgres(?:ql)?://[^/\s:@]+:([^/\s@]{4,})@[^/\s]+`),
	},
	{
		id:          "SECRET-KV-001",
		description: "Hardcoded API key, secret, or password literal",
		hints: [][]byte{
			[]byte("api_key"), []byte("api-key"), []byte("apikey"),
			[]byte("secret_key"), []byte("secret-key"), []byte("secretkey"),
			[]byte("client_secret"), []byte("client-secret"), []byte("clientsecret"),
			[]byte("access_token"), []byte("access-token"), []byte("accesstoken"),
			[]byte("private_key"), []byte("private-key"), []byte("privatekey"),
			[]byte("db_password"),
		},
		pattern: regexp.MustCompile(`(?i)\b(?:api[_-]?key|secret[_-]?key|client[_-]?secret|access[_-]?token|private[_-]?key|db_password)\b["']?\s*[:=]\s*(?:["']([^"'\s]{12,})["']|([^\s"'#,;{}[\]]{12,}))`),
	},
}

var acSecretHints *asciiAhoCorasick

func init() {
	secHints := make([][][]byte, len(bundleSecretRules))
	for i, r := range bundleSecretRules {
		secHints[i] = r.hints
	}
	acSecretHints = buildASCIIAhoCorasick(secHints)
}

func isForbiddenBundleFileName(name string) bool {
	lower := strings.ToLower(strings.TrimSpace(name))
	if lower == "" {
		return false
	}
	if forbiddenBundleFileNames[lower] {
		return true
	}
	if strings.HasPrefix(lower, ".env.") && !allowedEnvTemplateNames[lower] {
		return true
	}
	return forbiddenBundleFileExts[strings.ToLower(filepath.Ext(lower))]
}

func resolveBundleRoot(bundleDir string) (absRoot, evalRoot string, err error) {
	absRoot, err = filepath.Abs(bundleDir)
	if err != nil {
		return "", "", err
	}
	evalRoot, err = filepath.EvalSymlinks(absRoot)
	if err != nil {
		evalRoot = absRoot
	}
	return absRoot, evalRoot, nil
}

// readBoundedBundleFile safely resolves symlinks against evalRoot, rejects directory targets
// (preventing EISDIR), and reads at most maxBytes+1 bytes via io.LimitReader (preventing OOM).
func readBoundedBundleFile(evalRoot, path string, isSymlink bool, maxBytes int64) (data []byte, isDir bool, oversized bool, escaped bool, err error) {
	targetPath := path
	if isSymlink {
		resolved, rErr := filepath.EvalSymlinks(path)
		if rErr != nil || !isWithinDir(evalRoot, resolved) {
			return nil, false, false, true, nil
		}
		targetPath = resolved
	}
	st, statErr := os.Stat(targetPath)
	if statErr != nil {
		return nil, false, false, false, statErr
	}
	if st.IsDir() {
		return nil, true, false, false, nil
	}
	if st.Size() > maxBytes {
		return nil, false, true, false, nil
	}
	f, openErr := os.Open(targetPath)
	if openErr != nil {
		return nil, false, false, false, openErr
	}
	defer f.Close()
	initCap := int(st.Size()) + 1
	if initCap < 64 {
		initCap = 64
	}
	if int64(initCap) > maxBytes+1 {
		initCap = int(maxBytes) + 1
	}
	buf := bytes.NewBuffer(make([]byte, 0, initCap))
	if _, readErr := buf.ReadFrom(io.LimitReader(f, maxBytes+1)); readErr != nil {
		return nil, false, false, false, readErr
	}
	raw := buf.Bytes()
	if int64(len(raw)) > maxBytes {
		return nil, false, true, false, nil
	}
	return raw, false, false, false, nil
}

func checkFitoutBundleSecrets(bundleDir string) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "fitout.bundle_secrets",
		Category: "security",
		Name:     "Zero Plaintext Secrets, API Keys & Private Keys",
		Required: true,
	}

	absRoot, evalRoot, err := resolveBundleRoot(bundleDir)
	if err != nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("resolve bundle dir: %v", err)
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	var findings []fitoutFinding
	filesScanned := 0

	walkErr := filepath.WalkDir(absRoot, func(path string, d fs.DirEntry, wErr error) error {
		if wErr != nil {
			return wErr
		}
		name := d.Name()
		rel, _ := filepath.Rel(absRoot, path)
		rel = filepath.ToSlash(rel)

		if d.IsDir() {
			// Do NOT silently skip .git or node_modules: flag bundled .git directories fail-closed
			// and continue walking inside both .git and node_modules so hidden secrets are always caught.
			if name == ".git" && path != absRoot {
				findings = append(findings, fitoutFinding{
					RuleID: "SECRET-DIR-001",
					File:   rel,
					Detail: "forbidden .git metadata directory inside bundle",
				})
			}
			return nil
		}

		isSymlink := d.Type()&os.ModeSymlink != 0
		if isForbiddenBundleFileName(name) {
			findings = append(findings, fitoutFinding{
				RuleID: "SECRET-FILE-001",
				File:   rel,
				Detail: fmt.Sprintf("forbidden credential/key file %q in bundle", name),
			})
			return nil
		}

		data, isDir, oversized, escaped, readErr := readBoundedBundleFile(evalRoot, path, isSymlink, maxFitoutScanFileBytes)
		if escaped {
			findings = append(findings, fitoutFinding{
				RuleID: "SECRET-SYMLINK-001",
				File:   rel,
				Detail: "symlink escapes bundle root or is broken",
			})
			return nil
		}
		if isDir {
			// Safe internal symlink to directory: do not attempt os.ReadFile (avoids EISDIR).
			return nil
		}
		if oversized {
			if isSidecarBinaryPath(rel) {
				streamFindings, scannedBinary, binOversized, binErr := scanOversizedSidecarBinaryForSecrets(evalRoot, path, rel, isSymlink)
				if binErr != nil {
					return binErr
				}
				if scannedBinary {
					filesScanned++
					findings = append(findings, streamFindings...)
					return nil
				}
				if binOversized {
					findings = append(findings, fitoutFinding{
						RuleID: "SECRET-SIZE-001",
						File:   rel,
						Detail: fmt.Sprintf("sidecar binary exceeds max streaming scan size (%d bytes) and cannot be verified secret-free", maxFitoutBinaryScanFileBytes),
					})
					return nil
				}
			}
			findings = append(findings, fitoutFinding{
				RuleID: "SECRET-SIZE-001",
				File:   rel,
				Detail: fmt.Sprintf("file exceeds max scan size (%d bytes) and cannot be verified secret-free", maxFitoutScanFileBytes),
			})
			return nil
		}
		if readErr != nil {
			return readErr
		}
		filesScanned++

		// Inspect embedded zip/tar/tar.gz/tgz archives instead of skipping binary blobs.
		if isArchiveFile(name, data) {
			findings = append(findings, scanArchiveForSecrets(rel, name, data)...)
			return nil
		}

		// Skip only verified media/font magic files; otherwise scan text (replacing NUL bytes
		// so a single prepended \x00 can NEVER blind the secret scanner).
		if isKnownSafeMediaBinary(data) {
			return nil
		}
		findings = append(findings, scanBytesForSecrets(rel, data)...)
		return nil
	})
	if walkErr != nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("walk bundle dir: %v", walkErr)
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	if len(findings) > 0 {
		res.Status = StatusFail
		res.Detail = formatFitoutFindings("secret/key violation(s) found", findings)
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	res.Status = StatusPass
	res.Detail = fmt.Sprintf("scanned %d bundle file(s); zero plaintext secrets, API keys, or private keys detected", filesScanned)
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

func scanBytesForSecrets(relFile string, data []byte) []fitoutFinding {
	if len(data) < 8 {
		return nil
	}
	if bytes.IndexByte(data, 0) < 0 {
		// Zero-allocation fast path: run AC DFA directly on []byte before allocating a string copy.
		docMask, _ := acSecretHints.matchMaskBytes(data)
		if docMask.isZero() {
			return nil
		}
		return scanTextForSecretsWithMask(relFile, string(data), docMask)
	}
	docMask, _ := acSecretHints.matchMaskBytesFoldNUL(data)
	if docMask.isZero() {
		return nil
	}
	// Replace NUL bytes with spaces so prepending \x00 to a text file cannot evade scanning.
	cleaned := bytes.ReplaceAll(data, []byte{0}, []byte{' '})
	return scanTextForSecretsWithMask(relFile, string(cleaned), docMask)
}

// scanTextForSecrets scans file text with a single-pass Aho-Corasick DFA pre-filter (O(n), 0 allocs).
// Only rules whose hint bit is set in the document/line bitset invoke regexp matching, and every
// match on a line is checked (preventing placeholder-before-real-secret minified JSON bypasses).
func scanTextForSecrets(relFile, text string) []fitoutFinding {
	if len(text) < 8 {
		return nil
	}
	docMask, _ := acSecretHints.matchMask(text)
	if docMask.isZero() {
		return nil
	}
	return scanTextForSecretsWithMask(relFile, text, docMask)
}

func scanTextForSecretsWithMask(relFile, text string, docMask ruleBitset) []fitoutFinding {

	var findings []fitoutFinding
	lineNum := 0
	for len(text) > 0 {
		lineNum++
		var line string
		if idx := strings.IndexByte(text, '\n'); idx >= 0 {
			line = text[:idx]
			text = text[idx+1:]
		} else {
			line = text
			text = ""
		}
		if len(line) < 8 {
			continue
		}
		lineMask, _ := acSecretHints.matchMask(line)
		lineMask = lineMask.and(docMask)
		if lineMask.isZero() {
			continue
		}
		for i := range bundleSecretRules {
			if !lineMask.has(i) {
				continue
			}
			rule := &bundleSecretRules[i]
			allMatches := rule.pattern.FindAllStringSubmatch(line, -1)
			if len(allMatches) == 0 {
				continue
			}
			for _, m := range allMatches {
				if rule.id == "SECRET-DSN-001" && len(m) > 1 && isSafePlaceholderSecret(m[1]) {
					continue
				}
				if rule.id == "SECRET-KV-001" {
					captured := ""
					if len(m) > 1 && m[1] != "" {
						captured = m[1]
					} else if len(m) > 2 && m[2] != "" {
						captured = m[2]
					}
					if captured != "" && isSafePlaceholderSecret(captured) {
						continue
					}
				}
				findings = append(findings, fitoutFinding{
					RuleID: rule.id,
					File:   relFile,
					Line:   lineNum,
					Detail: rule.description,
				})
				break
			}
		}
	}
	return findings
}

var safePlaceholderSubstrings = [...]string{"example", "placeholder", "your_", "dummy", "redacted", "xxxx"}

func isSafePlaceholderSecret(val string) bool {
	lower := strings.ToLower(strings.TrimSpace(val))
	if lower == "" {
		return true
	}
	if strings.HasPrefix(lower, "${") && strings.HasSuffix(lower, "}") {
		return true
	}
	if strings.HasPrefix(lower, "{{") && strings.HasSuffix(lower, "}}") {
		return true
	}
	if strings.HasPrefix(lower, "<") && strings.HasSuffix(lower, ">") && len(lower) > 2 && !strings.ContainsAny(lower[1:len(lower)-1], " \t\n<>") {
		return true
	}
	if lower == "postgres" || lower == "password" || lower == "changeme" || lower == "change_me" {
		return true
	}
	for _, safe := range safePlaceholderSubstrings {
		if strings.Contains(lower, safe) {
			return true
		}
	}
	return false
}

func isSidecarBinaryPath(rel string) bool {
	slashed := filepath.ToSlash(strings.TrimPrefix(rel, "./"))
	return strings.HasPrefix(slashed, "sidecar/bin/") && len(slashed) > len("sidecar/bin/")
}

func isCompiledExecutableMagic(header []byte) bool {
	if len(header) < 4 {
		return false
	}
	// ELF (\x7fELF)
	if bytes.HasPrefix(header, []byte{0x7f, 'E', 'L', 'F'}) {
		return true
	}
	// Mach-O 32/64-bit & universal fat binaries
	if bytes.HasPrefix(header, []byte{0xfe, 0xed, 0xfa, 0xce}) ||
		bytes.HasPrefix(header, []byte{0xce, 0xfa, 0xed, 0xfe}) ||
		bytes.HasPrefix(header, []byte{0xfe, 0xed, 0xfa, 0xcf}) ||
		bytes.HasPrefix(header, []byte{0xcf, 0xfa, 0xed, 0xfe}) ||
		bytes.HasPrefix(header, []byte{0xca, 0xfe, 0xba, 0xbe}) ||
		bytes.HasPrefix(header, []byte{0xbe, 0xba, 0xfe, 0xca}) {
		return true
	}
	// Windows PE/COFF (MZ)
	if header[0] == 'M' && header[1] == 'Z' {
		return true
	}
	return false
}

// scanOversizedSidecarBinaryForSecrets streams compiled Tier-2 sidecar executables under sidecar/bin/*
// up to maxFitoutBinaryScanFileBytes (32 MiB) in overlapping 1 MiB windows (4 KiB overlap) so large
// static Go binaries are genuinely scanned for leaked secrets without OOM or skipping security checks.
// Returns (findings, scannedBinary=true, oversized=false, nil) when the file is a valid executable <= 32 MiB.
func scanOversizedSidecarBinaryForSecrets(evalRoot, path, rel string, isSymlink bool) (findings []fitoutFinding, scannedBinary bool, oversized bool, err error) {
	targetPath := path
	if isSymlink {
		resolved, rErr := filepath.EvalSymlinks(path)
		if rErr != nil || !isWithinDir(evalRoot, resolved) {
			return nil, false, false, nil
		}
		targetPath = resolved
	}
	st, statErr := os.Stat(targetPath)
	if statErr != nil || st.IsDir() {
		return nil, false, false, statErr
	}
	f, openErr := os.Open(targetPath)
	if openErr != nil {
		return nil, false, false, openErr
	}
	defer f.Close()

	// Inspect header first: non-executables stuffed under sidecar/bin/* still fail closed at 2 MiB.
	var hdr [16]byte
	hn, hErr := io.ReadFull(f, hdr[:])
	if hErr != nil && hErr != io.ErrUnexpectedEOF && hErr != io.EOF {
		return nil, false, false, hErr
	}
	if !isCompiledExecutableMagic(hdr[:hn]) {
		return nil, false, false, nil
	}
	if st.Size() > maxFitoutBinaryScanFileBytes {
		return nil, false, true, nil
	}
	if _, seekErr := f.Seek(0, io.SeekStart); seekErr != nil {
		return nil, false, false, seekErr
	}

	readBuf := make([]byte, fitoutBinaryScanChunkBytes)
	window := make([]byte, 0, fitoutBinaryScanChunkBytes+fitoutBinaryScanOverlapBytes)
	seenRules := make(map[string]bool)
	var totalRead int64

	for {
		n, rErr := f.Read(readBuf)
		if n > 0 {
			totalRead += int64(n)
			if totalRead > maxFitoutBinaryScanFileBytes {
				return nil, false, true, nil
			}
			window = append(window, readBuf[:n]...)
			for _, hit := range scanBytesForSecrets(rel, window) {
				if seenRules[hit.RuleID] {
					continue
				}
				seenRules[hit.RuleID] = true
				hit.Line = 0 // byte-stream offset in compiled binary; line numbers are not meaningful
				findings = append(findings, hit)
			}
			if len(window) > fitoutBinaryScanOverlapBytes {
				keep := window[len(window)-fitoutBinaryScanOverlapBytes:]
				window = append(window[:0], keep...)
			}
		}
		if rErr == io.EOF {
			break
		}
		if rErr != nil {
			return nil, false, false, rErr
		}
	}
	return findings, true, false, nil
}

func isWithinDir(root, candidate string) bool {
	rel, err := filepath.Rel(root, candidate)
	if err != nil {
		return false
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func isKnownSafeMediaBinary(data []byte) bool {
	if len(data) < 4 {
		return false
	}
	// PNG (\x89PNG), JPEG (\xff\xd8\xff), GIF (GIF8), WOFF/WOFF2 (wOFF/wOF2), WebP (RIFF....WEBP)
	if bytes.HasPrefix(data, []byte{0x89, 'P', 'N', 'G'}) ||
		bytes.HasPrefix(data, []byte{0xff, 0xd8, 0xff}) ||
		bytes.HasPrefix(data, []byte("GIF87a")) ||
		bytes.HasPrefix(data, []byte("GIF89a")) ||
		bytes.HasPrefix(data, []byte("wOFF")) ||
		bytes.HasPrefix(data, []byte("wOF2")) {
		return true
	}
	if len(data) >= 12 && bytes.HasPrefix(data, []byte("RIFF")) && bytes.Equal(data[8:12], []byte("WEBP")) {
		return true
	}
	return false
}

func isArchiveFile(name string, data []byte) bool {
	lower := strings.ToLower(name)
	if strings.HasSuffix(lower, ".zip") || strings.HasSuffix(lower, ".tar") || strings.HasSuffix(lower, ".tar.gz") || strings.HasSuffix(lower, ".tgz") {
		return true
	}
	// Magic bytes for ZIP (PK\x03\x04) or GZIP (\x1f\x8b)
	if len(data) >= 4 && data[0] == 'P' && data[1] == 'K' && data[2] == 0x03 && data[3] == 0x04 {
		return true
	}
	if len(data) >= 2 && data[0] == 0x1f && data[1] == 0x8b {
		return true
	}
	// POSIX ustar tar magic at offset 257
	if len(data) >= 263 && string(data[257:262]) == "ustar" {
		return true
	}
	return false
}

func scanArchiveForSecrets(relArchive, name string, data []byte) []fitoutFinding {
	lower := strings.ToLower(name)
	isZip := strings.HasSuffix(lower, ".zip") || (len(data) >= 4 && data[0] == 'P' && data[1] == 'K' && data[2] == 0x03 && data[3] == 0x04)
	if isZip {
		return scanZipArchiveForSecrets(relArchive, data)
	}
	isGzip := strings.HasSuffix(lower, ".tar.gz") || strings.HasSuffix(lower, ".tgz") || (len(data) >= 2 && data[0] == 0x1f && data[1] == 0x8b)
	if isGzip {
		gz, err := gzip.NewReader(bytes.NewReader(data))
		if err != nil {
			return []fitoutFinding{{
				RuleID: "SECRET-ARCHIVE-001",
				File:   relArchive,
				Detail: fmt.Sprintf("unreadable gzip archive: %v", err),
			}}
		}
		defer gz.Close()
		rawTar, rErr := io.ReadAll(io.LimitReader(gz, maxFitoutArchiveTotal+1))
		if rErr != nil {
			return []fitoutFinding{{
				RuleID: "SECRET-ARCHIVE-001",
				File:   relArchive,
				Detail: fmt.Sprintf("read gzip archive: %v", rErr),
			}}
		}
		if int64(len(rawTar)) > maxFitoutArchiveTotal {
			return []fitoutFinding{{
				RuleID: "SECRET-ARCHIVE-001",
				File:   relArchive,
				Detail: "embedded gzip archive exceeds max decompressed scan limit",
			}}
		}
		if strings.HasSuffix(lower, ".tar.gz") || strings.HasSuffix(lower, ".tgz") || (len(rawTar) >= 263 && string(rawTar[257:262]) == "ustar") {
			return scanTarArchiveForSecrets(relArchive, rawTar)
		}
		return scanBytesForSecrets(relArchive, rawTar)
	}
	return scanTarArchiveForSecrets(relArchive, data)
}

func scanZipArchiveForSecrets(relArchive string, data []byte) []fitoutFinding {
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return []fitoutFinding{{
			RuleID: "SECRET-ARCHIVE-001",
			File:   relArchive,
			Detail: fmt.Sprintf("unreadable zip archive: %v", err),
		}}
	}
	var findings []fitoutFinding
	var totalBytes int64
	if len(zr.File) > maxFitoutArchiveEntries {
		findings = append(findings, fitoutFinding{
			RuleID: "SECRET-ARCHIVE-001",
			File:   relArchive,
			Detail: fmt.Sprintf("zip archive entry count %d exceeds limit %d", len(zr.File), maxFitoutArchiveEntries),
		})
		return findings
	}
	var entryBuf bytes.Buffer
	for _, f := range zr.File {
		if f.FileInfo().IsDir() {
			continue
		}
		entryRef := relArchive + "!" + filepath.ToSlash(f.Name)
		if isForbiddenBundleFileName(filepath.Base(f.Name)) {
			findings = append(findings, fitoutFinding{
				RuleID: "SECRET-FILE-001",
				File:   entryRef,
				Detail: fmt.Sprintf("forbidden credential/key file %q inside zip archive", filepath.Base(f.Name)),
			})
			continue
		}
		rc, openErr := f.Open()
		if openErr != nil {
			findings = append(findings, fitoutFinding{
				RuleID: "SECRET-ARCHIVE-001",
				File:   entryRef,
				Detail: fmt.Sprintf("open zip entry: %v", openErr),
			})
			continue
		}
		entryBuf.Reset()
		_, readErr := entryBuf.ReadFrom(io.LimitReader(rc, maxFitoutScanFileBytes+1))
		_ = rc.Close()
		if readErr != nil {
			findings = append(findings, fitoutFinding{
				RuleID: "SECRET-ARCHIVE-001",
				File:   entryRef,
				Detail: fmt.Sprintf("read zip entry: %v", readErr),
			})
			continue
		}
		buf := entryBuf.Bytes()
		if int64(len(buf)) > maxFitoutScanFileBytes {
			findings = append(findings, fitoutFinding{
				RuleID: "SECRET-SIZE-001",
				File:   entryRef,
				Detail: "zip entry exceeds max scan size",
			})
			continue
		}
		totalBytes += int64(len(buf))
		if totalBytes > maxFitoutArchiveTotal {
			findings = append(findings, fitoutFinding{
				RuleID: "SECRET-ARCHIVE-001",
				File:   relArchive,
				Detail: "zip archive exceeds max total decompressed scan limit",
			})
			return findings
		}
		if !isKnownSafeMediaBinary(buf) {
			findings = append(findings, scanBytesForSecrets(entryRef, buf)...)
		}
	}
	return findings
}

func scanTarArchiveForSecrets(relArchive string, data []byte) []fitoutFinding {
	tr := tar.NewReader(bytes.NewReader(data))
	var findings []fitoutFinding
	var totalBytes int64
	entries := 0
	var entryBuf bytes.Buffer
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			findings = append(findings, fitoutFinding{
				RuleID: "SECRET-ARCHIVE-001",
				File:   relArchive,
				Detail: fmt.Sprintf("unreadable tar archive: %v", err),
			})
			return findings
		}
		if hdr.Typeflag == tar.TypeDir {
			continue
		}
		entries++
		if entries > maxFitoutArchiveEntries {
			findings = append(findings, fitoutFinding{
				RuleID: "SECRET-ARCHIVE-001",
				File:   relArchive,
				Detail: fmt.Sprintf("tar archive entry count exceeds limit %d", maxFitoutArchiveEntries),
			})
			return findings
		}
		entryRef := relArchive + "!" + filepath.ToSlash(hdr.Name)
		if isForbiddenBundleFileName(filepath.Base(hdr.Name)) {
			findings = append(findings, fitoutFinding{
				RuleID: "SECRET-FILE-001",
				File:   entryRef,
				Detail: fmt.Sprintf("forbidden credential/key file %q inside tar archive", filepath.Base(hdr.Name)),
			})
			continue
		}
		entryBuf.Reset()
		_, readErr := entryBuf.ReadFrom(io.LimitReader(tr, maxFitoutScanFileBytes+1))
		if readErr != nil {
			findings = append(findings, fitoutFinding{
				RuleID: "SECRET-ARCHIVE-001",
				File:   entryRef,
				Detail: fmt.Sprintf("read tar entry: %v", readErr),
			})
			continue
		}
		buf := entryBuf.Bytes()
		if int64(len(buf)) > maxFitoutScanFileBytes {
			findings = append(findings, fitoutFinding{
				RuleID: "SECRET-SIZE-001",
				File:   entryRef,
				Detail: "tar entry exceeds max scan size",
			})
			continue
		}
		totalBytes += int64(len(buf))
		if totalBytes > maxFitoutArchiveTotal {
			findings = append(findings, fitoutFinding{
				RuleID: "SECRET-ARCHIVE-001",
				File:   relArchive,
				Detail: "tar archive exceeds max total decompressed scan limit",
			})
			return findings
		}
		if !isKnownSafeMediaBinary(buf) {
			findings = append(findings, scanBytesForSecrets(entryRef, buf)...)
		}
	}
	return findings
}
