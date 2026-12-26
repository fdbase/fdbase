package httpx

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

const (
	trustedESMMetadataFile   = "metadata.json"
	trustedESMChecksumsFile  = "checksums.json"
	trustedESMMaxAssetBytes  = 16 << 20
	trustedESMMaxMetaBytes   = 1 << 20
)

// ResolveTrustedESMDir returns <dataDir>/trusted-esm when dataDir is set,
// otherwise falls back to <FDBASE_DATA_DIR>/trusted-esm, or "" when unconfigured.
func ResolveTrustedESMDir(dataDir string) string {
	if d := strings.TrimSpace(dataDir); d != "" {
		return filepath.Join(d, "trusted-esm")
	}
	if env := strings.TrimSpace(os.Getenv("FDBASE_DATA_DIR")); env != "" {
		return filepath.Join(env, "trusted-esm")
	}
	return ""
}

// LoadVerifiedTrustedESMDescriptors scans baseDir (<DataDir>/trusted-esm) inside an os.Root jail,
// reads each installed plugin's metadata.json, and cryptographically re-verifies the on-disk
// entry asset SHA-256 (and checksums.json digest when present) fail-closed before exposing it
// in GET /api/v1/shell/bootstrap or GET /api/v1/extensions/ui-manifest.
func LoadVerifiedTrustedESMDescriptors(baseDir string) []UIManifestTrustedESMPlugin {
	baseDir = strings.TrimSpace(baseDir)
	if baseDir == "" {
		return []UIManifestTrustedESMPlugin{}
	}
	entries, err := os.ReadDir(baseDir)
	if err != nil {
		return []UIManifestTrustedESMPlugin{}
	}
	root, err := os.OpenRoot(baseDir)
	if err != nil {
		return []UIManifestTrustedESMPlugin{}
	}
	defer root.Close()

	out := make([]UIManifestTrustedESMPlugin, 0, len(entries))
	for _, entry := range entries {
		pluginID := entry.Name()
		if !isSafeTrustedESMPluginID(pluginID) {
			continue
		}
		if err := checkNonSymlinkDirInRoot(root, pluginID); err != nil {
			continue
		}
		pluginRoot, err := root.OpenRoot(pluginID)
		if err != nil {
			continue
		}
		rawMeta, metaErr := readRegularFileInRootBounded(pluginRoot, trustedESMMetadataFile, trustedESMMaxMetaBytes)
		if metaErr != nil {
			_ = pluginRoot.Close()
			continue
		}
		var desc UIManifestTrustedESMPlugin
		if err := json.Unmarshal(rawMeta, &desc); err != nil {
			_ = pluginRoot.Close()
			continue
		}
		if desc.PluginID != pluginID || (!desc.OfficialSigned && !desc.EnterpriseSigned) {
			_ = pluginRoot.Close()
			continue
		}
		if !isSafeTrustedESMSHA256(desc.SHA256) || !isSafeTrustedESMAssetName(desc.Entry) {
			_ = pluginRoot.Close()
			continue
		}
		if !verifyTrustedESMEntryInPluginRoot(pluginRoot, desc.SHA256, desc.Entry) {
			_ = pluginRoot.Close()
			continue
		}
		_ = pluginRoot.Close()

		desc.EntryURL = "/api/v1/ext/trusted-esm/" + desc.PluginID + "/" + desc.SHA256 + "/" + desc.Entry
		if desc.Slots == nil {
			desc.Slots = []string{}
		}
		if strings.TrimSpace(desc.RenderMode) == "" {
			desc.RenderMode = "trusted_esm"
		}
		out = append(out, desc)
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].PluginID < out[j].PluginID
	})
	return out
}

func verifyTrustedESMEntryInPluginRoot(pluginRoot *os.Root, digest, entry string) bool {
	if err := checkNonSymlinkDirInRoot(pluginRoot, digest); err != nil {
		return false
	}
	bundleRoot, err := pluginRoot.OpenRoot(digest)
	if err != nil {
		return false
	}
	defer bundleRoot.Close()

	expectedAssetHash := digest
	if csBytes, csErr := readRegularFileInRootBounded(bundleRoot, trustedESMChecksumsFile, trustedESMMaxMetaBytes); csErr == nil {
		csSum := sha256.Sum256(csBytes)
		if hex.EncodeToString(csSum[:]) != digest {
			return false
		}
		var checksums map[string]string
		if err := json.Unmarshal(csBytes, &checksums); err != nil {
			return false
		}
		mapped, ok := checksums[entry]
		if !ok || !isSafeTrustedESMSHA256(mapped) {
			return false
		}
		expectedAssetHash = mapped
	} else if !errors.Is(csErr, os.ErrNotExist) {
		return false
	}

	data, err := readRegularFileInRootBounded(bundleRoot, entry, trustedESMMaxAssetBytes)
	if err != nil {
		return false
	}
	actualSum := sha256.Sum256(data)
	return hex.EncodeToString(actualSum[:]) == expectedAssetHash
}

func checkNonSymlinkDirInRoot(parent *os.Root, name string) error {
	info, err := parent.Lstat(name)
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return os.ErrNotExist
	}
	return nil
}

func readRegularFileInRootBounded(root *os.Root, name string, maxBytes int64) ([]byte, error) {
	linfo, err := root.Lstat(name)
	if err != nil {
		return nil, err
	}
	if linfo.Mode()&os.ModeSymlink != 0 || !linfo.Mode().IsRegular() || linfo.Size() > maxBytes {
		return nil, os.ErrNotExist
	}
	f, err := root.Open(name)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	finfo, err := f.Stat()
	if err != nil || !finfo.Mode().IsRegular() {
		return nil, os.ErrNotExist
	}
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil || int64(len(data)) > maxBytes {
		return nil, os.ErrNotExist
	}
	return data, nil
}

func isSafeTrustedESMPluginID(pluginID string) bool {
	n := len(pluginID)
	if n < 2 || n > 64 || strings.Contains(pluginID, "..") || strings.Contains(pluginID, "--") {
		return false
	}
	isAlnum := func(c byte) bool { return (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') }
	if !isAlnum(pluginID[0]) || !isAlnum(pluginID[n-1]) {
		return false
	}
	for i := 0; i < n; i++ {
		c := pluginID[i]
		if !isAlnum(c) && c != '-' && c != '_' && c != '.' {
			return false
		}
	}
	return true
}

func isSafeTrustedESMSHA256(digest string) bool {
	if len(digest) != 64 {
		return false
	}
	for i := 0; i < 64; i++ {
		c := digest[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func isSafeTrustedESMAssetName(asset string) bool {
	n := len(asset)
	if n < 4 || n > 128 {
		return false
	}
	if strings.Contains(asset, "/") || strings.Contains(asset, "\\") || strings.Contains(asset, "..") || strings.ContainsRune(asset, '\x00') {
		return false
	}
	if filepath.Base(asset) != asset || asset[0] == '.' {
		return false
	}
	for i := 0; i < n; i++ {
		c := asset[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '-' || c == '_') {
			return false
		}
	}
	lower := strings.ToLower(asset)
	return strings.HasSuffix(lower, ".js") || strings.HasSuffix(lower, ".mjs") || strings.HasSuffix(lower, ".css") || strings.HasSuffix(lower, ".map")
}
