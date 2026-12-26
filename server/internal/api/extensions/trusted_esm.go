package extensions

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
)

const (
	// MaxTrustedESMAssetBytes bounds the maximum size of a single Tier 1.5 ESM asset (16 MiB).
	MaxTrustedESMAssetBytes = 16 << 20
	// TrustedESMChecksumsFile is the optional per-bundle SHA-256 index stored under <plugin_id>/<sha256>/.
	TrustedESMChecksumsFile = "checksums.json"
	// TrustedESMMetadataFile stores verified installation metadata under <plugin_id>/metadata.json.
	TrustedESMMetadataFile = "metadata.json"
)

// Sentinel errors for TrustedESMStore operations.
var (
	ErrTrustedESMInvalidParam   = errors.New("trusted_esm: invalid plugin_id, sha256, or asset name")
	ErrTrustedESMNotFound       = errors.New("trusted_esm: asset not found")
	ErrTrustedESMIntegrityError = errors.New("trusted_esm: sha256 integrity verification failed")
	ErrTrustedESMTooLarge       = errors.New("trusted_esm: asset exceeds maximum size limit")
)

// TrustedESMAsset represents a verified immutable asset loaded from an os.Root jail.
type TrustedESMAsset struct {
	PluginID    string
	Digest      string
	AssetName   string
	AssetSHA256 string
	ContentType string
	Data        []byte
}

// TrustedESMStore hosts official Ed25519-signed Tier 1.5 ESM assets inside
// <DataDir>/trusted-esm/<plugin-id>/<sha256>/<asset> using Go os.Root confinement.
type TrustedESMStore struct {
	baseDir string
}

// NewTrustedESMStore creates a TrustedESMStore rooted at baseDir (<DataDir>/trusted-esm).
func NewTrustedESMStore(baseDir string) *TrustedESMStore {
	return &TrustedESMStore{baseDir: strings.TrimSpace(baseDir)}
}

// BaseDir returns the configured root directory for trusted ESM bundles.
func (s *TrustedESMStore) BaseDir() string {
	if s == nil {
		return ""
	}
	return s.baseDir
}

// ValidateTrustedESMPluginID validates a lowercase plugin identifier / slug segment.
func ValidateTrustedESMPluginID(pluginID string) bool {
	n := len(pluginID)
	if n < 2 || n > 64 {
		return false
	}
	if strings.Contains(pluginID, "..") || strings.Contains(pluginID, "--") {
		return false
	}
	if !isLowerAlnumASCII(pluginID[0]) || !isLowerAlnumASCII(pluginID[n-1]) {
		return false
	}
	for i := 0; i < n; i++ {
		c := pluginID[i]
		if !isLowerAlnumASCII(c) && c != '-' && c != '_' && c != '.' {
			return false
		}
	}
	return true
}

// ValidateTrustedESMSHA256 validates a canonical 64-character lowercase hexadecimal SHA-256 digest.
func ValidateTrustedESMSHA256(digest string) bool {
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

// ValidateTrustedESMAssetName validates a single-segment safe asset filename with an allowlisted extension.
func ValidateTrustedESMAssetName(asset string) bool {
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
		isValid := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '-' || c == '_'
		if !isValid {
			return false
		}
	}
	return trustedESMContentType(asset) != ""
}

func trustedESMContentType(asset string) string {
	lower := strings.ToLower(asset)
	switch {
	case strings.HasSuffix(lower, ".js"), strings.HasSuffix(lower, ".mjs"):
		return "application/javascript; charset=utf-8"
	case strings.HasSuffix(lower, ".css"):
		return "text/css; charset=utf-8"
	case strings.HasSuffix(lower, ".map"):
		return "application/json; charset=utf-8"
	default:
		return ""
	}
}

func isLowerAlnumASCII(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')
}

// StoreAsset atomically persists a single verified asset at <baseDir>/<pluginID>/<sha256>/<asset>
// inside an os.Root jail and returns its canonical lowercase hex SHA-256 digest.
func (s *TrustedESMStore) StoreAsset(pluginID, asset string, data []byte) (string, error) {
	if s == nil || s.baseDir == "" {
		return "", fmt.Errorf("%w: store base directory not configured", ErrTrustedESMNotFound)
	}
	if !ValidateTrustedESMPluginID(pluginID) || !ValidateTrustedESMAssetName(asset) {
		return "", ErrTrustedESMInvalidParam
	}
	if int64(len(data)) > MaxTrustedESMAssetBytes {
		return "", ErrTrustedESMTooLarge
	}
	sum := sha256.Sum256(data)
	digest := hex.EncodeToString(sum[:])

	if err := os.MkdirAll(s.baseDir, 0o750); err != nil {
		return "", err
	}
	root, err := os.OpenRoot(s.baseDir)
	if err != nil {
		return "", err
	}
	defer root.Close()

	if err := ensureRootSubdir(root, pluginID); err != nil {
		return "", err
	}
	pluginRoot, err := root.OpenRoot(pluginID)
	if err != nil {
		return "", err
	}
	defer pluginRoot.Close()

	if err := ensureRootSubdir(pluginRoot, digest); err != nil {
		return "", err
	}
	bundleRoot, err := pluginRoot.OpenRoot(digest)
	if err != nil {
		return "", err
	}
	defer bundleRoot.Close()

	if err := writeFileInRoot(bundleRoot, asset, data); err != nil {
		return "", err
	}
	return digest, nil
}

// StoreBundle persists a multi-file official plugin bundle plus its checksums.json manifest
// inside <baseDir>/<pluginID>/<bundleSHA256>/ and returns bundleSHA256 = sha256(checksums.json).
func (s *TrustedESMStore) StoreBundle(pluginID string, assets map[string][]byte) (string, error) {
	if s == nil || s.baseDir == "" {
		return "", fmt.Errorf("%w: store base directory not configured", ErrTrustedESMNotFound)
	}
	if !ValidateTrustedESMPluginID(pluginID) || len(assets) == 0 {
		return "", ErrTrustedESMInvalidParam
	}
	checksums := make(map[string]string, len(assets))
	for name, content := range assets {
		if !ValidateTrustedESMAssetName(name) {
			return "", fmt.Errorf("%w: asset %q", ErrTrustedESMInvalidParam, name)
		}
		if int64(len(content)) > MaxTrustedESMAssetBytes {
			return "", ErrTrustedESMTooLarge
		}
		sum := sha256.Sum256(content)
		checksums[name] = hex.EncodeToString(sum[:])
	}
	checksumsBytes, err := json.Marshal(checksums)
	if err != nil {
		return "", err
	}
	bundleSum := sha256.Sum256(checksumsBytes)
	bundleDigest := hex.EncodeToString(bundleSum[:])

	if err := os.MkdirAll(s.baseDir, 0o750); err != nil {
		return "", err
	}
	root, err := os.OpenRoot(s.baseDir)
	if err != nil {
		return "", err
	}
	defer root.Close()

	if err := ensureRootSubdir(root, pluginID); err != nil {
		return "", err
	}
	pluginRoot, err := root.OpenRoot(pluginID)
	if err != nil {
		return "", err
	}
	defer pluginRoot.Close()

	if err := ensureRootSubdir(pluginRoot, bundleDigest); err != nil {
		return "", err
	}
	bundleRoot, err := pluginRoot.OpenRoot(bundleDigest)
	if err != nil {
		return "", err
	}
	defer bundleRoot.Close()

	if err := writeFileInRoot(bundleRoot, TrustedESMChecksumsFile, checksumsBytes); err != nil {
		return "", err
	}
	for name, content := range assets {
		if err := writeFileInRoot(bundleRoot, name, content); err != nil {
			return "", err
		}
	}
	return bundleDigest, nil
}

// ReadVerifiedAsset opens <pluginID>/<digest>/<asset> strictly through os.Root (blocking symlinks
// and path traversal at every directory hop) and cryptographically verifies SHA-256 integrity
// before returning the asset payload.
func (s *TrustedESMStore) ReadVerifiedAsset(pluginID, digest, asset string) (*TrustedESMAsset, error) {
	if !ValidateTrustedESMPluginID(pluginID) || !ValidateTrustedESMSHA256(digest) || !ValidateTrustedESMAssetName(asset) {
		return nil, ErrTrustedESMInvalidParam
	}
	if s == nil || s.baseDir == "" {
		return nil, ErrTrustedESMNotFound
	}

	root, err := os.OpenRoot(s.baseDir)
	if err != nil {
		return nil, ErrTrustedESMNotFound
	}
	defer root.Close()

	if err := verifyNonSymlinkDir(root, pluginID); err != nil {
		return nil, ErrTrustedESMNotFound
	}
	pluginRoot, err := root.OpenRoot(pluginID)
	if err != nil {
		return nil, ErrTrustedESMNotFound
	}
	defer pluginRoot.Close()

	if err := verifyNonSymlinkDir(pluginRoot, digest); err != nil {
		return nil, ErrTrustedESMNotFound
	}
	bundleRoot, err := pluginRoot.OpenRoot(digest)
	if err != nil {
		return nil, ErrTrustedESMNotFound
	}
	defer bundleRoot.Close()

	expectedAssetHash := digest
	if csBytes, csErr := readRegularFileInRoot(bundleRoot, TrustedESMChecksumsFile, 1<<20); csErr == nil {
		csSum := sha256.Sum256(csBytes)
		if hex.EncodeToString(csSum[:]) != digest {
			return nil, fmt.Errorf("%w: checksums.json digest mismatch", ErrTrustedESMIntegrityError)
		}
		var checksums map[string]string
		if err := json.Unmarshal(csBytes, &checksums); err != nil {
			return nil, fmt.Errorf("%w: malformed checksums.json", ErrTrustedESMIntegrityError)
		}
		mapped, ok := checksums[asset]
		if !ok || !ValidateTrustedESMSHA256(mapped) {
			return nil, ErrTrustedESMNotFound
		}
		expectedAssetHash = mapped
	} else if !errors.Is(csErr, os.ErrNotExist) {
		return nil, ErrTrustedESMNotFound
	}

	data, err := readRegularFileInRoot(bundleRoot, asset, MaxTrustedESMAssetBytes)
	if err != nil {
		if errors.Is(err, ErrTrustedESMTooLarge) {
			return nil, err
		}
		return nil, ErrTrustedESMNotFound
	}
	actualSum := sha256.Sum256(data)
	actualHex := hex.EncodeToString(actualSum[:])
	if actualHex != expectedAssetHash {
		return nil, fmt.Errorf("%w: asset %q sha256 mismatch", ErrTrustedESMIntegrityError, asset)
	}

	return &TrustedESMAsset{
		PluginID:    pluginID,
		Digest:      digest,
		AssetName:   asset,
		AssetSHA256: actualHex,
		ContentType: trustedESMContentType(asset),
		Data:        data,
	}, nil
}

func ensureRootSubdir(parent *os.Root, name string) error {
	info, err := parent.Lstat(name)
	if err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
			return fmt.Errorf("%w: %q is not a regular directory", ErrTrustedESMIntegrityError, name)
		}
		return nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return parent.Mkdir(name, 0o750)
}

func verifyNonSymlinkDir(parent *os.Root, name string) error {
	info, err := parent.Lstat(name)
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return ErrTrustedESMNotFound
	}
	return nil
}

func writeFileInRoot(root *os.Root, name string, data []byte) error {
	f, err := root.OpenFile(name, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o640)
	if err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		return err
	}
	return f.Close()
}

func readRegularFileInRoot(root *os.Root, name string, maxBytes int64) ([]byte, error) {
	linfo, err := root.Lstat(name)
	if err != nil {
		return nil, err
	}
	if linfo.Mode()&os.ModeSymlink != 0 || !linfo.Mode().IsRegular() {
		return nil, os.ErrNotExist
	}
	if linfo.Size() > maxBytes {
		return nil, ErrTrustedESMTooLarge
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
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, ErrTrustedESMTooLarge
	}
	return data, nil
}

// TrustedESMHandler returns a read-only same-origin HTTP handler serving verified Tier 1.5
// official signed ESM bundles at GET /api/v1/ext/trusted-esm/{plugin_id}/{sha256}/{asset}.
func TrustedESMHandler(store *TrustedESMStore) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			httpx.WriteJSONStatusError(w, http.StatusMethodNotAllowed, "method not allowed")
			return
		}
		pluginID := chi.URLParam(r, "plugin_id")
		digest := chi.URLParam(r, "sha256")
		asset := chi.URLParam(r, "asset")

		if !ValidateTrustedESMPluginID(pluginID) || !ValidateTrustedESMSHA256(digest) || !ValidateTrustedESMAssetName(asset) {
			httpx.WriteCodedStatusError(w, http.StatusBadRequest, "INVALID_TRUSTED_ESM_PATH", "invalid trusted-esm plugin_id, sha256, or asset name")
			return
		}
		if store == nil || store.BaseDir() == "" {
			httpx.WriteJSONStatusError(w, http.StatusNotFound, "trusted esm asset not found")
			return
		}
		if ok, activeErr := store.IsDigestActiveOrUnregistered(pluginID, digest); activeErr != nil || !ok {
			httpx.WriteJSONStatusError(w, http.StatusNotFound, "trusted esm asset not found")
			return
		}

		res, err := store.ReadVerifiedAsset(pluginID, digest, asset)
		if err != nil {
			switch {
			case errors.Is(err, ErrTrustedESMInvalidParam):
				httpx.WriteCodedStatusError(w, http.StatusBadRequest, "INVALID_TRUSTED_ESM_PATH", "invalid trusted-esm request path")
			case errors.Is(err, ErrTrustedESMIntegrityError):
				httpx.WriteCodedStatusError(w, http.StatusConflict, "TRUSTED_ESM_INTEGRITY_FAILED", "trusted esm sha256 integrity verification failed")
			case errors.Is(err, ErrTrustedESMTooLarge):
				httpx.WriteCodedStatusError(w, http.StatusRequestEntityTooLarge, "TRUSTED_ESM_TOO_LARGE", "trusted esm asset exceeds maximum allowed size")
			default:
				httpx.WriteJSONStatusError(w, http.StatusNotFound, "trusted esm asset not found")
			}
			return
		}

		etag := `"` + res.AssetSHA256 + `"`
		h := w.Header()
		h.Set("Content-Type", res.ContentType)
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Cache-Control", "public, max-age=31536000, immutable")
		h.Set("Cross-Origin-Resource-Policy", "same-origin")
		h.Set("ETag", etag)

		if httpx.ETagMatches(r.Header.Get("If-None-Match"), etag) {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.WriteHeader(http.StatusOK)
		if r.Method == http.MethodHead {
			return
		}
		_, _ = w.Write(res.Data)
	}
}

// TrustedESMPluginRecord captures verified installation metadata for an official Tier 1.5 ESM plugin.
type TrustedESMPluginRecord struct {
	PluginID         string   `json:"plugin_id"`
	Version          string   `json:"version"`
	SHA256           string   `json:"sha256"`
	Entry            string   `json:"entry"`
	EntryURL         string   `json:"entry_url"`
	Slots            []string `json:"slots"`
	SDKVersion       string   `json:"sdk_version"`
	MobileFallback   string   `json:"mobile_fallback,omitempty"`
	OfficialSigned   bool     `json:"official_signed"`
	EnterpriseSigned bool     `json:"enterprise_signed,omitempty"`
	RenderMode       string   `json:"render_mode"`
	SignerKeyID      string   `json:"signer_key_id,omitempty"`
	InstalledAt      string   `json:"installed_at,omitempty"`
}

// TrustedESMEntryURL constructs the canonical immutable same-origin URL for a verified Trusted ESM asset.
func TrustedESMEntryURL(pluginID, digest, asset string) string {
	return "/api/v1/ext/trusted-esm/" + pluginID + "/" + digest + "/" + asset
}

// RegisterInstalled atomically persists verified installation metadata at <baseDir>/<plugin_id>/metadata.json.
func (s *TrustedESMStore) RegisterInstalled(rec TrustedESMPluginRecord) error {
	if s == nil || s.baseDir == "" {
		return fmt.Errorf("%w: store base directory not configured", ErrTrustedESMNotFound)
	}
	if !ValidateTrustedESMPluginID(rec.PluginID) || !ValidateTrustedESMSHA256(rec.SHA256) || !ValidateTrustedESMAssetName(rec.Entry) {
		return ErrTrustedESMInvalidParam
	}
	if !rec.OfficialSigned && !rec.EnterpriseSigned {
		return fmt.Errorf("%w: plugin %q is neither officially nor enterprise signed", ErrTrustedESMIntegrityError, rec.PluginID)
	}
	if strings.TrimSpace(rec.EntryURL) == "" {
		rec.EntryURL = TrustedESMEntryURL(rec.PluginID, rec.SHA256, rec.Entry)
	}
	if rec.Slots == nil {
		rec.Slots = []string{}
	}
	if strings.TrimSpace(rec.RenderMode) == "" {
		rec.RenderMode = "trusted_esm"
	}

	// Ensure the referenced entry asset actually exists and passes SHA-256 verification before registering.
	if _, err := s.ReadVerifiedAsset(rec.PluginID, rec.SHA256, rec.Entry); err != nil {
		return err
	}

	raw, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')

	root, err := os.OpenRoot(s.baseDir)
	if err != nil {
		return err
	}
	defer root.Close()

	if err := ensureRootSubdir(root, rec.PluginID); err != nil {
		return err
	}
	pluginRoot, err := root.OpenRoot(rec.PluginID)
	if err != nil {
		return err
	}
	defer pluginRoot.Close()

	tmpName := TrustedESMMetadataFile + ".tmp"
	if err := writeFileInRoot(pluginRoot, tmpName, raw); err != nil {
		return err
	}
	if err := pluginRoot.Rename(tmpName, TrustedESMMetadataFile); err != nil {
		_ = pluginRoot.Remove(tmpName)
		return err
	}
	s.pruneSupersededBundles(rec.PluginID, rec.SHA256)
	return nil
}

// IsDigestActiveOrUnregistered enforces that once a plugin has a registered metadata.json, ONLY its
// currently active SHA-256 bundle digest may be served (superseded digests fail closed with 404).
// Unregistered direct StoreAsset/StoreBundle fixtures (without metadata.json) remain readable in unit tests.
func (s *TrustedESMStore) IsDigestActiveOrUnregistered(pluginID, digest string) (bool, error) {
	if s == nil || s.baseDir == "" {
		return false, ErrTrustedESMNotFound
	}
	if !ValidateTrustedESMPluginID(pluginID) || !ValidateTrustedESMSHA256(digest) {
		return false, ErrTrustedESMInvalidParam
	}
	root, err := os.OpenRoot(s.baseDir)
	if err != nil {
		return false, err
	}
	defer root.Close()
	if err := verifyNonSymlinkDir(root, pluginID); err != nil {
		return false, err
	}
	pluginRoot, err := root.OpenRoot(pluginID)
	if err != nil {
		return false, err
	}
	defer pluginRoot.Close()

	raw, readErr := readRegularFileInRoot(pluginRoot, TrustedESMMetadataFile, 1<<20)
	if readErr != nil {
		if errors.Is(readErr, os.ErrNotExist) {
			return true, nil
		}
		return false, readErr
	}
	var rec TrustedESMPluginRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		return false, err
	}
	return rec.PluginID == pluginID && rec.SHA256 == digest && (rec.OfficialSigned || rec.EnterpriseSigned), nil
}

func (s *TrustedESMStore) pruneSupersededBundles(pluginID, activeSHA256 string) {
	if s == nil || s.baseDir == "" || !ValidateTrustedESMPluginID(pluginID) || !ValidateTrustedESMSHA256(activeSHA256) {
		return
	}
	pluginDir := filepath.Join(s.baseDir, pluginID)
	absBase, err := filepath.Abs(s.baseDir)
	if err != nil {
		return
	}
	absPluginDir, err := filepath.Abs(pluginDir)
	if err != nil || !strings.HasPrefix(absPluginDir, absBase+string(filepath.Separator)) {
		return
	}
	entries, err := os.ReadDir(absPluginDir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		name := entry.Name()
		if !entry.IsDir() || name == activeSHA256 || !ValidateTrustedESMSHA256(name) {
			continue
		}
		oldDir := filepath.Join(absPluginDir, name)
		if absOld, aErr := filepath.Abs(oldDir); aErr == nil && strings.HasPrefix(absOld, absPluginDir+string(filepath.Separator)) {
			_ = os.RemoveAll(absOld)
		}
	}
}

// ListInstalled returns all installed official Tier 1.5 Trusted ESM plugins whose metadata and
// on-disk entry asset pass full os.Root + SHA-256 verification, sorted by plugin_id.
func (s *TrustedESMStore) ListInstalled() ([]TrustedESMPluginRecord, error) {
	if s == nil || s.baseDir == "" {
		return []TrustedESMPluginRecord{}, nil
	}
	entries, err := os.ReadDir(s.baseDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []TrustedESMPluginRecord{}, nil
		}
		return nil, err
	}

	root, err := os.OpenRoot(s.baseDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return []TrustedESMPluginRecord{}, nil
		}
		return nil, err
	}
	defer root.Close()

	out := make([]TrustedESMPluginRecord, 0, len(entries))
	for _, entry := range entries {
		pluginID := entry.Name()
		if !ValidateTrustedESMPluginID(pluginID) {
			continue
		}
		if err := verifyNonSymlinkDir(root, pluginID); err != nil {
			continue
		}
		pluginRoot, err := root.OpenRoot(pluginID)
		if err != nil {
			continue
		}
		raw, readErr := readRegularFileInRoot(pluginRoot, TrustedESMMetadataFile, 1<<20)
		_ = pluginRoot.Close()
		if readErr != nil {
			continue
		}
		var rec TrustedESMPluginRecord
		if err := json.Unmarshal(raw, &rec); err != nil {
			continue
		}
		if rec.PluginID != pluginID || (!rec.OfficialSigned && !rec.EnterpriseSigned) {
			continue
		}
		if !ValidateTrustedESMSHA256(rec.SHA256) || !ValidateTrustedESMAssetName(rec.Entry) {
			continue
		}
		// Fail-closed: verify the entry asset on disk still matches its cryptographic SHA-256.
		if _, err := s.ReadVerifiedAsset(rec.PluginID, rec.SHA256, rec.Entry); err != nil {
			continue
		}
		rec.EntryURL = TrustedESMEntryURL(rec.PluginID, rec.SHA256, rec.Entry)
		if rec.Slots == nil {
			rec.Slots = []string{}
		}
		if strings.TrimSpace(rec.RenderMode) == "" {
			rec.RenderMode = "trusted_esm"
		}
		out = append(out, rec)
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].PluginID < out[j].PluginID
	})
	return out, nil
}

// DeletePlugin removes an installed Trusted ESM plugin directory and all its bundles safely.
// Returns (true, nil) if the plugin existed and was removed, or (false, nil) if not installed.
func (s *TrustedESMStore) DeletePlugin(pluginID string) (bool, error) {
	if !ValidateTrustedESMPluginID(pluginID) {
		return false, ErrTrustedESMInvalidParam
	}
	if s == nil || s.baseDir == "" {
		return false, ErrTrustedESMNotFound
	}
	root, err := os.OpenRoot(s.baseDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return false, nil
		}
		return false, err
	}
	defer root.Close()

	if err := verifyNonSymlinkDir(root, pluginID); err != nil {
		return false, nil
	}
	targetDir := filepath.Join(s.baseDir, pluginID)
	absBase, err := filepath.Abs(s.baseDir)
	if err != nil {
		return false, err
	}
	absTarget, err := filepath.Abs(targetDir)
	if err != nil || !strings.HasPrefix(absTarget, absBase+string(filepath.Separator)) {
		return false, ErrTrustedESMInvalidParam
	}
	if err := os.RemoveAll(absTarget); err != nil {
		return false, err
	}
	return true, nil
}

func (h *Handler) effectiveTrustedESMStore() *TrustedESMStore {
	if h.TrustedESM != nil {
		return h.TrustedESM
	}
	if dir := strings.TrimSpace(h.TrustedESMDir); dir != "" {
		return NewTrustedESMStore(dir)
	}
	if dataDir := strings.TrimSpace(os.Getenv("FDBASE_DATA_DIR")); dataDir != "" {
		return NewTrustedESMStore(filepath.Join(dataDir, "trusted-esm"))
	}
	return nil
}

func (h *Handler) handleTrustedESMAsset(w http.ResponseWriter, r *http.Request) {
	TrustedESMHandler(h.effectiveTrustedESMStore())(w, r)
}
