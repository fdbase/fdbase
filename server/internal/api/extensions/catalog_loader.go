package extensions

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/sync/singleflight"

	"github.com/fdbase/fdbase/server/internal/ext/imcard"
	extmanifest "github.com/fdbase/fdbase/server/internal/ext/manifest"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	// DefaultRegistryIndexURL is the official FDBase signed extension registry feed.
	DefaultRegistryIndexURL = "https://fdbase.com/registry/index.json"

	defaultCatalogCacheTTL    = 5 * time.Minute
	defaultRegistryTimeout    = 5 * time.Second
	defaultCatalogBackoffBase = 15 * time.Second
	defaultCatalogBackoffMax  = 5 * time.Minute
	maxRegistryIndexBodySize  = 4 << 20 // 4 MiB hard ceiling
	maxRegistrySigBodySize    = 16384   // 16 KiB hard ceiling for detached .sig / two-tier SignatureEnvelope
)

var (
	// ErrRegistryInvalidPublicKey is returned when configured Ed25519 public key material cannot be parsed.
	ErrRegistryInvalidPublicKey = errors.New("registry: invalid Ed25519 public key")
	// ErrRegistrySignatureMissing is returned when signature verification is required but <url>.sig cannot be fetched.
	ErrRegistrySignatureMissing = errors.New("registry: detached signature missing or unreadable")
	// ErrRegistryInvalidSignature is returned when Ed25519 verification fails against trusted public keys.
	ErrRegistryInvalidSignature = errors.New("registry: Ed25519 signature verification failed")
)

// RegistryArtifactFile describes a downloadable .fdbpkg or theme.json artifact from the official registry.
type RegistryArtifactFile struct {
	URL          string `json:"url"`
	SHA256       string `json:"sha256,omitempty"`
	SizeBytes    int64  `json:"size_bytes,omitempty"`
	MaxSizeBytes int64  `json:"max_size_bytes,omitempty"`
}

// RegistryOCIArtifact describes a container image reference from the official registry.
type RegistryOCIArtifact struct {
	Image  string `json:"image"`
	Digest string `json:"digest,omitempty"`
}

// RegistryArtifacts preserves Tier-1 (single fdbpkg/themeJson) and Tier-2/3 (per-arch fdbpkg + OCI) artifacts.
type RegistryArtifacts struct {
	Fdbpkg       *RegistryArtifactFile           `json:"fdbpkg,omitempty"`
	FdbpkgByArch map[string]RegistryArtifactFile `json:"fdbpkg_by_arch,omitempty"`
	OCI          *RegistryOCIArtifact            `json:"oci,omitempty"`
	ThemeJSON    *RegistryArtifactFile           `json:"theme_json,omitempty"`
	ManifestURL  string                          `json:"manifest_url,omitempty"`
}

// RegistryEntryMeta carries official fdbase.registry.entry/v1 metadata preserved for catalog API responses.
type RegistryEntryMeta struct {
	Species         string
	Category        string
	Certification   string
	MinHostVersion  string
	Repository      string
	License         string
	Platforms       []string
	EgressDomains   []string
	Artifacts       *RegistryArtifacts
	Status          string
	Scope           string
	RequiresPlugins []string
	Yanked          bool
	YankReason      string
	RenderMode      string
}

// ExtensionCatalogSidecarItem describes a non-channel Tier C sidecar/connector plugin discovered from plugins/ or registry.
type ExtensionCatalogSidecarItem struct {
	Manifest     *extsdk.ManifestV2
	SecretFields []string
	Meta         RegistryEntryMeta
}

// ExtensionCatalogThemeItem describes a declarative UI/brand theme discovered from the registry.
type ExtensionCatalogThemeItem struct {
	Manifest *extsdk.ManifestV2
	Meta     RegistryEntryMeta
}

type discoveredPluginCatalog struct {
	channels              []ExtensionCatalogChannelItem
	packs                 []ExtensionCatalogPackItem
	sidecars              []ExtensionCatalogSidecarItem
	themes                []ExtensionCatalogThemeItem
	presets               []RegistryPreset
	seq                   uint64
	revokedKeyIDs         []string
	revokedPackageSHA256s []string
}

type catalogEnvFingerprint struct {
	pluginsDir       string
	registryIndexURL string
	registryOffline  string
	offlineMode      string
	registryPubKey   string
}

func (f catalogEnvFingerprint) singleflightKey() string {
	return f.pluginsDir + "|" + f.registryIndexURL + "|" + f.registryOffline + "|" + f.offlineMode + "|" + f.registryPubKey
}

type catalogSnapshot struct {
	env        catalogEnvFingerprint
	catalog    discoveredPluginCatalog
	expiresAt  time.Time
	hasRemote  bool
	remoteETag string
	remoteCat  discoveredPluginCatalog
	failures   int
}

type cachedHTTPClient struct {
	allowLoopback     bool
	allowPrivateLocal bool
	allowProxy        bool
	disableProxy      bool
	maxRedirects      int
	client            *http.Client
}

var (
	catalogCacheMu sync.RWMutex
	// catalogSnap stores the latest immutable catalog snapshot for lock-free/zero-alloc hot reads.
	catalogSnap atomic.Pointer[catalogSnapshot]
	// catalogRefreshGroup deduplicates concurrent refreshes across goroutines (anti-thundering-herd).
	catalogRefreshGroup singleflight.Group

	catalogCacheTTL     = defaultCatalogCacheTTL
	catalogBackoffBase  = defaultCatalogBackoffBase
	catalogBackoffMax   = defaultCatalogBackoffMax
	catalogNetsecPolicy = netsec.Policy{DisableProxy: true}
	catalogNowFn        = time.Now
	catalogIsTestFn     = testing.Testing

	// catalogPinnedOfficialPublicKey pins the official FDBase registry RFC 8410 SPKI PEM Ed25519
	// public key (matching https://fdbase.com/registry/public.key) so DefaultRegistryIndexURL enforces
	// fail-closed detached signature verification out of the box when FDBASE_REGISTRY_PUBLIC_KEY is unset.
	catalogPinnedOfficialPublicKey = "-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAxhBFruGS9/M7uPjR3jxFaMFGpMcl0N7BuRGupbsRelc=\n-----END PUBLIC KEY-----\n"

	catalogHTTPClientMu sync.Mutex
	catalogHTTPClient   *cachedHTTPClient
)

// ResetCatalogCacheForTest clears the in-memory extension catalog cache (intended for tests).
func ResetCatalogCacheForTest() {
	catalogSnap.Store(nil)
	resetRegistrySupplyChainStateForTest()
	catalogHTTPClientMu.Lock()
	catalogHTTPClient = nil
	catalogHTTPClientMu.Unlock()
}

func currentCatalogEnvFingerprint() catalogEnvFingerprint {
	return catalogEnvFingerprint{
		pluginsDir:       os.Getenv("FDBASE_PLUGINS_DIR"),
		registryIndexURL: os.Getenv("FDBASE_REGISTRY_INDEX_URL"),
		registryOffline:  os.Getenv("FDBASE_REGISTRY_OFFLINE"),
		offlineMode:      os.Getenv("FDBASE_OFFLINE_MODE"),
		registryPubKey:   os.Getenv("FDBASE_REGISTRY_PUBLIC_KEY"),
	}
}

func parseEnvTruthy(raw string) bool {
	v := strings.ToLower(strings.TrimSpace(raw))
	return v == "1" || v == "true" || v == "yes"
}

func isRegistryOfflineEnv(env catalogEnvFingerprint) bool {
	return parseEnvTruthy(env.registryOffline) || parseEnvTruthy(env.offlineMode)
}

func resolveRegistryIndexURL(env catalogEnvFingerprint, isTestProcess bool) string {
	if isRegistryOfflineEnv(env) {
		return ""
	}
	if regURL := strings.TrimSpace(env.registryIndexURL); regURL != "" {
		return regURL
	}
	if isTestProcess {
		return ""
	}
	return DefaultRegistryIndexURL
}

func isOfficialRegistryURL(rawURL string) bool {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return false
	}
	host := strings.ToLower(u.Hostname())
	return strings.EqualFold(u.Scheme, "https") && host == "fdbase.com" && strings.HasPrefix(u.Path, "/registry/")
}

func getRegistryHTTPClient(policy netsec.Policy) *http.Client {
	// Custom hooks or non-default timeouts/blocked ports bypass cache to preserve exact policy behavior.
	if policy.LookupNetIP != nil || policy.DialTimeout != 0 || policy.KeepAlive != 0 || len(policy.BlockedPorts) > 0 || policy.AllowPrivateLAN || policy.LocalOnly {
		return netsec.NewSafeHTTPClient(policy, defaultRegistryTimeout)
	}
	catalogHTTPClientMu.Lock()
	defer catalogHTTPClientMu.Unlock()
	if catalogHTTPClient != nil &&
		catalogHTTPClient.allowLoopback == policy.AllowLoopback &&
		catalogHTTPClient.allowPrivateLocal == policy.AllowPrivateLocal &&
		catalogHTTPClient.allowProxy == policy.AllowProxy &&
		catalogHTTPClient.disableProxy == policy.DisableProxy &&
		catalogHTTPClient.maxRedirects == policy.MaxRedirects {
		return catalogHTTPClient.client
	}
	c := netsec.NewSafeHTTPClient(policy, defaultRegistryTimeout)
	catalogHTTPClient = &cachedHTTPClient{
		allowLoopback:     policy.AllowLoopback,
		allowPrivateLocal: policy.AllowPrivateLocal,
		allowProxy:        policy.AllowProxy,
		disableProxy:      policy.DisableProxy,
		maxRedirects:      policy.MaxRedirects,
		client:            c,
	}
	return c
}

func computeCatalogBackoff(failures int, base, maxBackoff time.Duration) time.Duration {
	if base <= 0 {
		base = defaultCatalogBackoffBase
	}
	if maxBackoff <= 0 {
		maxBackoff = defaultCatalogBackoffMax
	}
	if maxBackoff < base {
		maxBackoff = base
	}
	d := base
	for i := 1; i < failures && d < maxBackoff; i++ {
		if d > maxBackoff/2 {
			return maxBackoff
		}
		d *= 2
	}
	if d > maxBackoff {
		return maxBackoff
	}
	return d
}

// loadDiscoveredPluginCatalogSnapshot returns an immutable pointer to the cached plugin catalog.
// Callers MUST treat all returned slices and structs as read-only.
func loadDiscoveredPluginCatalogSnapshot() *discoveredPluginCatalog {
	env := currentCatalogEnvFingerprint()

	catalogCacheMu.RLock()
	nowFn := catalogNowFn
	catalogCacheMu.RUnlock()
	now := nowFn()

	if snap := catalogSnap.Load(); snap != nil && snap.env == env && now.Before(snap.expiresAt) {
		return &snap.catalog
	}

	sfKey := env.singleflightKey()
	res, _, _ := catalogRefreshGroup.Do(sfKey, func() (any, error) {
		catalogCacheMu.RLock()
		nowFn := catalogNowFn
		ttl := catalogCacheTTL
		backoffBase := catalogBackoffBase
		backoffMax := catalogBackoffMax
		policy := catalogNetsecPolicy
		isTestFn := catalogIsTestFn
		pinnedPubKey := catalogPinnedOfficialPublicKey
		catalogCacheMu.RUnlock()

		now := nowFn()
		prev := catalogSnap.Load()
		if prev != nil && prev.env == env && now.Before(prev.expiresAt) {
			return &prev.catalog, nil
		}

		var prevETag string
		var prevRemote discoveredPluginCatalog
		var prevHasRemote bool
		var prevFailures int
		if prev != nil && prev.env == env {
			prevETag = prev.remoteETag
			prevRemote = prev.remoteCat
			prevHasRemote = prev.hasRemote
			prevFailures = prev.failures
		}

		localCat := scanPluginsCatalog(imcard.DiscoverPluginsDir())
		regURL := resolveRegistryIndexURL(env, isTestFn != nil && isTestFn())

		if regURL == "" {
			next := &catalogSnapshot{
				env:       env,
				catalog:   localCat,
				expiresAt: now.Add(ttl),
			}
			catalogSnap.Store(next)
			return &next.catalog, nil
		}

		keys, requireSig, keyErr := resolveRegistryTrustedKeys(regURL, env.registryPubKey, pinnedPubKey)
		if keyErr != nil {
			// Fail-closed: malformed public key rejects remote catalog completely (never falls back to stale).
			failures := prevFailures + 1
			backoff := computeCatalogBackoff(failures, backoffBase, backoffMax)
			if ttl > 0 && backoff > ttl {
				backoff = ttl
			}
			next := &catalogSnapshot{
				env:       env,
				catalog:   localCat,
				expiresAt: now.Add(backoff),
				failures:  failures,
			}
			catalogSnap.Store(next)
			return &next.catalog, nil
		}

		remote, newETag, notModified, err := fetchRegistryCatalogConditional(regURL, prevETag, keys, requireSig, policy)
		if err == nil {
			if notModified && prevHasRemote {
				effectiveETag := newETag
				if effectiveETag == "" {
					effectiveETag = prevETag
				}
				merged := mergeDiscoveredCatalogs(localCat, prevRemote)
				next := &catalogSnapshot{
					env:        env,
					catalog:    merged,
					expiresAt:  now.Add(ttl),
					hasRemote:  true,
					remoteETag: effectiveETag,
					remoteCat:  prevRemote,
					failures:   0,
				}
				catalogSnap.Store(next)
				return &next.catalog, nil
			}
			merged := mergeDiscoveredCatalogs(localCat, remote)
			next := &catalogSnapshot{
				env:        env,
				catalog:    merged,
				expiresAt:  now.Add(ttl),
				hasRemote:  true,
				remoteETag: newETag,
				remoteCat:  remote,
				failures:   0,
			}
			catalogSnap.Store(next)
			return &next.catalog, nil
		}

		// Upstream error or signature verification failure: apply bounded exponential backoff.
		failures := prevFailures + 1
		backoff := computeCatalogBackoff(failures, backoffBase, backoffMax)
		if ttl > 0 && backoff > ttl {
			backoff = ttl
		}

		// Stale-while-error fallback: keep serving previously verified remote catalog during transient outages,
		// EXCEPT if signature verification actively failed on a newly fetched response, fail-closed on new data
		// while preserving the last verified snapshot only for transient transport/HTTP errors.
		if prevHasRemote && !isRegistrySecurityFailure(err) {
			merged := mergeDiscoveredCatalogs(localCat, prevRemote)
			next := &catalogSnapshot{
				env:        env,
				catalog:    merged,
				expiresAt:  now.Add(backoff),
				hasRemote:  true,
				remoteETag: prevETag,
				remoteCat:  prevRemote,
				failures:   failures,
			}
			catalogSnap.Store(next)
			return &next.catalog, nil
		}

		next := &catalogSnapshot{
			env:       env,
			catalog:   localCat,
			expiresAt: now.Add(backoff),
			failures:  failures,
		}
		catalogSnap.Store(next)
		return &next.catalog, nil
	})

	if cat, ok := res.(*discoveredPluginCatalog); ok && cat != nil {
		return cat
	}
	return &discoveredPluginCatalog{}
}

func loadOfficialChannelCatalog() []ExtensionCatalogChannelItem {
	cat := loadDiscoveredPluginCatalogSnapshot()
	out := make([]ExtensionCatalogChannelItem, len(cat.channels))
	copy(out, cat.channels)
	return out
}

func loadOfficialPackCatalog() []ExtensionCatalogPackItem {
	cat := loadDiscoveredPluginCatalogSnapshot()
	out := make([]ExtensionCatalogPackItem, len(cat.packs))
	copy(out, cat.packs)
	return out
}

func loadOfficialSidecarCatalog() []ExtensionCatalogSidecarItem {
	cat := loadDiscoveredPluginCatalogSnapshot()
	out := make([]ExtensionCatalogSidecarItem, len(cat.sidecars))
	copy(out, cat.sidecars)
	return out
}

func loadOfficialThemeCatalog() []ExtensionCatalogThemeItem {
	cat := loadDiscoveredPluginCatalogSnapshot()
	out := make([]ExtensionCatalogThemeItem, len(cat.themes))
	copy(out, cat.themes)
	return out
}

// --- Ed25519 Key & Detached Signature Verification (matches fdbase/registry/scripts/build_index.py) ---

func resolveRegistryTrustedKeys(rawURL, envPubKey, pinnedOfficialPubKey string) ([]ed25519.PublicKey, bool, error) {
	if trimmed := strings.TrimSpace(envPubKey); trimmed != "" {
		keys, err := ParseEd25519PublicKeys(trimmed)
		if err != nil {
			return nil, true, err
		}
		return keys, true, nil
	}
	if trimmed := strings.TrimSpace(pinnedOfficialPubKey); trimmed != "" && isOfficialRegistryURL(rawURL) {
		keys, err := ParseEd25519PublicKeys(trimmed)
		if err != nil {
			return nil, true, err
		}
		return keys, true, nil
	}
	return nil, false, nil
}

// ParseEd25519PublicKeys parses one or more Ed25519 public keys from:
//   - RFC 8410 SPKI PEM ("-----BEGIN PUBLIC KEY-----...-----END PUBLIC KEY-----"),
//   - 64-char hex raw 32-byte Ed25519 key, or
//   - Base64 (standard or raw) of raw 32-byte key or SPKI DER bytes.
//
// Multiple keys may be concatenated as PEM blocks or separated by commas.
func ParseEd25519PublicKeys(raw string) ([]ed25519.PublicKey, error) {
	cleaned := strings.TrimSpace(raw)
	if cleaned == "" {
		return nil, fmt.Errorf("%w: empty public key", ErrRegistryInvalidPublicKey)
	}
	// Support literal "\n" escapes commonly found in single-line env files.
	if strings.Contains(cleaned, `\n`) && strings.Contains(cleaned, "BEGIN PUBLIC KEY") {
		cleaned = strings.ReplaceAll(cleaned, `\n`, "\n")
	}

	var keys []ed25519.PublicKey
	if strings.Contains(cleaned, "-----BEGIN ") {
		rest := []byte(cleaned)
		for {
			block, next := pem.Decode(rest)
			if block == nil {
				if strings.TrimSpace(string(rest)) != "" && len(keys) == 0 {
					return nil, fmt.Errorf("%w: failed to decode PEM block", ErrRegistryInvalidPublicKey)
				}
				break
			}
			pubAny, err := x509.ParsePKIXPublicKey(block.Bytes)
			if err != nil {
				return nil, fmt.Errorf("%w: parse SPKI PEM: %v", ErrRegistryInvalidPublicKey, err)
			}
			pub, ok := pubAny.(ed25519.PublicKey)
			if !ok || len(pub) != ed25519.PublicKeySize {
				return nil, fmt.Errorf("%w: PEM key is not Ed25519", ErrRegistryInvalidPublicKey)
			}
			keys = append(keys, pub)
			rest = next
		}
		if len(keys) == 0 {
			return nil, fmt.Errorf("%w: no Ed25519 PEM public key found", ErrRegistryInvalidPublicKey)
		}
		return keys, nil
	}

	for _, part := range strings.Split(cleaned, ",") {
		tok := strings.TrimSpace(part)
		if tok == "" {
			continue
		}
		pub, err := parseSingleNonPEMPublicKey(tok)
		if err != nil {
			return nil, err
		}
		keys = append(keys, pub)
	}
	if len(keys) == 0 {
		return nil, fmt.Errorf("%w: no valid public key entries", ErrRegistryInvalidPublicKey)
	}
	return keys, nil
}

func parseSingleNonPEMPublicKey(tok string) (ed25519.PublicKey, error) {
	if len(tok) == ed25519.PublicKeySize*2 {
		if b, err := hex.DecodeString(tok); err == nil && len(b) == ed25519.PublicKeySize {
			return ed25519.PublicKey(b), nil
		}
	}
	var decoded []byte
	var err error
	for _, enc := range []*base64.Encoding{base64.StdEncoding, base64.RawStdEncoding, base64.URLEncoding, base64.RawURLEncoding} {
		decoded, err = enc.DecodeString(tok)
		if err == nil {
			break
		}
	}
	if err != nil {
		return nil, fmt.Errorf("%w: invalid hex/base64 encoding", ErrRegistryInvalidPublicKey)
	}
	if len(decoded) == ed25519.PublicKeySize {
		return ed25519.PublicKey(decoded), nil
	}
	if pubAny, pkixErr := x509.ParsePKIXPublicKey(decoded); pkixErr == nil {
		if pub, ok := pubAny.(ed25519.PublicKey); ok && len(pub) == ed25519.PublicKeySize {
			return pub, nil
		}
	}
	return nil, fmt.Errorf("%w: expected 32-byte Ed25519 key, got %d bytes", ErrRegistryInvalidPublicKey, len(decoded))
}

func decodeEd25519Signature(raw []byte) ([]byte, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return nil, fmt.Errorf("%w: empty signature", ErrRegistryInvalidSignature)
	}
	// Canonical format from build_index.py: standard RFC 4648 base64 of 64-byte signature + optional trailing newline.
	if sig, err := base64.StdEncoding.DecodeString(trimmed); err == nil && len(sig) == ed25519.SignatureSize {
		return sig, nil
	}
	if sig, err := base64.RawStdEncoding.DecodeString(trimmed); err == nil && len(sig) == ed25519.SignatureSize {
		return sig, nil
	}
	if len(trimmed) == ed25519.SignatureSize*2 {
		if sig, err := hex.DecodeString(trimmed); err == nil && len(sig) == ed25519.SignatureSize {
			return sig, nil
		}
	}
	if len(raw) == ed25519.SignatureSize {
		return append([]byte(nil), raw...), nil
	}
	return nil, fmt.Errorf("%w: invalid Ed25519 signature encoding or length", ErrRegistryInvalidSignature)
}

// VerifyRegistryIndexSignature verifies raw index.json bytes against detached .sig bytes using
// either a two-tier Root -> ReleaseKeyCert envelope or pure single-tier Ed25519.
func VerifyRegistryIndexSignature(indexPayload, sigRaw []byte, trustedKeys []ed25519.PublicKey) error {
	catalogCacheMu.RLock()
	nowFn := catalogNowFn
	catalogCacheMu.RUnlock()
	now := time.Now().UTC()
	if nowFn != nil {
		now = nowFn()
	}
	return verifyRegistryIndexSignatureWithTwoTierSupport(indexPayload, sigRaw, trustedKeys, now)
}

func deriveRegistrySignatureURL(indexURL *url.URL) string {
	cloned := *indexURL
	if cloned.Path == "" {
		cloned.Path = "/index.json.sig"
	} else {
		cloned.Path += ".sig"
	}
	return cloned.String()
}

// --- Official fdbase.registry.index/v1 + Legacy Registry Schema Parsing ---

type localizedText map[string]string

func (lt *localizedText) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil
	}
	if trimmed[0] == '"' {
		var s string
		if err := json.Unmarshal(trimmed, &s); err != nil {
			return err
		}
		if strings.TrimSpace(s) != "" {
			*lt = localizedText{"en": s}
		}
		return nil
	}
	var m map[string]string
	if err := json.Unmarshal(trimmed, &m); err != nil {
		return err
	}
	*lt = localizedText(m)
	return nil
}

type rawArtifactFile struct {
	URL          string `json:"url"`
	SHA256       string `json:"sha256"`
	SizeBytes    int64  `json:"sizeBytes"`
	SizeBytesAlt int64  `json:"size_bytes"`
	MaxSizeBytes int64  `json:"maxSizeBytes"`
	MaxSizeAlt   int64  `json:"max_size_bytes"`
}

func (r rawArtifactFile) toRegistryArtifactFile() *RegistryArtifactFile {
	u := strings.TrimSpace(r.URL)
	if u == "" {
		return nil
	}
	sz := r.SizeBytes
	if sz == 0 {
		sz = r.SizeBytesAlt
	}
	maxSz := r.MaxSizeBytes
	if maxSz == 0 {
		maxSz = r.MaxSizeAlt
	}
	return &RegistryArtifactFile{
		URL:          u,
		SHA256:       strings.TrimSpace(r.SHA256),
		SizeBytes:    sz,
		MaxSizeBytes: maxSz,
	}
}

type rawRegistryArtifacts struct {
	Fdbpkg      json.RawMessage  `json:"fdbpkg"`
	OCI         *rawOCIArtifact  `json:"oci"`
	ThemeJSON   *rawArtifactFile `json:"themeJson"`
	ThemeAlt    *rawArtifactFile `json:"theme_json"`
	ManifestURL string           `json:"manifestUrl"`
	ManifestAlt string           `json:"manifest_url"`
}

type rawOCIArtifact struct {
	Image  string `json:"image"`
	Digest string `json:"digest"`
}

func parseRegistryArtifacts(raw *rawRegistryArtifacts) *RegistryArtifacts {
	if raw == nil {
		return nil
	}
	out := &RegistryArtifacts{}
	hasAny := false

	if trimmed := bytes.TrimSpace(raw.Fdbpkg); len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null")) {
		// Tier-1 single file artifact has top-level "url"; Tier-2 has per-arch map (darwin-arm64, linux-amd64, linux-arm64).
		var single rawArtifactFile
		if err := json.Unmarshal(trimmed, &single); err == nil && strings.TrimSpace(single.URL) != "" {
			if af := single.toRegistryArtifactFile(); af != nil {
				out.Fdbpkg = af
				hasAny = true
			}
		} else {
			var byArch map[string]rawArtifactFile
			if err := json.Unmarshal(trimmed, &byArch); err == nil && len(byArch) > 0 {
				parsed := make(map[string]RegistryArtifactFile, len(byArch))
				for arch, file := range byArch {
					if af := file.toRegistryArtifactFile(); af != nil {
						parsed[arch] = *af
					}
				}
				if len(parsed) > 0 {
					out.FdbpkgByArch = parsed
					hasAny = true
				}
			}
		}
	}

	if raw.OCI != nil && strings.TrimSpace(raw.OCI.Image) != "" {
		out.OCI = &RegistryOCIArtifact{
			Image:  strings.TrimSpace(raw.OCI.Image),
			Digest: strings.TrimSpace(raw.OCI.Digest),
		}
		hasAny = true
	}

	themeRaw := raw.ThemeJSON
	if themeRaw == nil {
		themeRaw = raw.ThemeAlt
	}
	if themeRaw != nil {
		if af := themeRaw.toRegistryArtifactFile(); af != nil {
			out.ThemeJSON = af
			hasAny = true
		}
	}

	manifestURL := strings.TrimSpace(raw.ManifestURL)
	if manifestURL == "" {
		manifestURL = strings.TrimSpace(raw.ManifestAlt)
	}
	if manifestURL != "" {
		out.ManifestURL = manifestURL
		hasAny = true
	}

	if !hasAny {
		return nil
	}
	return out
}

type registryIndexPayload struct {
	SchemaVersion            string               `json:"schemaVersion"`
	Seq                      uint64               `json:"seq"`
	Registry                 string               `json:"registry"`
	Repository               string               `json:"repository"`
	SourceRevision           string               `json:"sourceRevision"`
	GeneratedAt              string               `json:"generatedAt"`
	ExpiresAt                string               `json:"expiresAt"`
	ExpiresAtAlt             string               `json:"expires_at"`
	ContentSHA256            string               `json:"contentSha256"`
	RevokedKeyIDs            []string             `json:"revokedKeyIds"`
	RevokedKeyIDsAlt         []string             `json:"revoked_key_ids"`
	RevokedPackageSHA256s    []string             `json:"revokedPackageSha256s"`
	RevokedPackageSHA256sAlt []string             `json:"revoked_package_sha256s"`
	Counts                   map[string]int       `json:"counts"`
	// Official fdbase.registry.index/v1 top-level arrays:
	Plugins   []registryIndexEntry `json:"plugins"`
	Templates []registryIndexEntry `json:"templates"`
	Themes    []registryIndexEntry `json:"themes"`
	Presets   []rawRegistryPreset  `json:"presets"`
}

type registryIndexEntry struct {
	SchemaVersion   string                `json:"schemaVersion"`
	Slug            string                `json:"slug"`
	ID              string                `json:"id"`
	Name            localizedText         `json:"name"`
	NameI18n        map[string]string     `json:"name_i18n"`
	NameZH          string                `json:"name_zh"`
	Description     localizedText         `json:"description"`
	DescI18n        map[string]string     `json:"description_i18n"`
	DescZH          string                `json:"description_zh"`
	Version         string                `json:"version"`
	Category        string                `json:"category"` // channel | connector | parser | office | tool | pack | sidecar | template | theme
	Species         string                `json:"species"`  // plugin | template | theme
	Status          string                `json:"status"`   // published | upcoming
	Tier            string                `json:"tier"`     // tier1 | tier2 | tier3 | sidecar | declarative
	Transport       string                `json:"transport"`
	Provider        string                `json:"provider"`
	CardTier        string                `json:"card_tier"`
	Badge           string                `json:"badge"`
	Highlights      []string              `json:"highlights"`
	SecretFields    []string              `json:"secret_fields"`
	ManifestRaw     json.RawMessage       `json:"manifest"`
	Artifacts       *rawRegistryArtifacts `json:"artifacts"`
	EgressDomains   []string              `json:"egressDomains"`
	EgressAlt       []string              `json:"egress_domains"`
	Certification   string                `json:"certification"`
	MinHostVersion  string                `json:"minHostVersion"`
	MinHostAlt      string                `json:"min_host_version"`
	Repository      string                `json:"repository"`
	License         string                `json:"license"`
	Platforms       []string              `json:"platforms"`
	Scope              string   `json:"scope"`
	RequiresPlugins    []string `json:"requiresPlugins"`
	RequiresPluginsAlt []string `json:"requires_plugins"`
	Yanked             bool     `json:"yanked"`
	YankReason         string   `json:"yankReason"`
	YankReasonAlt      string   `json:"yank_reason"`
	RenderMode         string   `json:"renderMode"`
	RenderModeAlt      string   `json:"render_mode"`
}

func fetchRegistryCatalog(rawURL string, policy netsec.Policy) (discoveredPluginCatalog, error) {
	cat, _, _, err := fetchRegistryCatalogConditional(rawURL, "", nil, false, policy)
	return cat, err
}

func fetchRegistryCatalogConditional(
	rawURL string,
	etag string,
	trustedKeys []ed25519.PublicKey,
	requireSig bool,
	policy netsec.Policy,
) (discoveredPluginCatalog, string, bool, error) {
	u, err := policy.ValidateURL(rawURL)
	if err != nil {
		return discoveredPluginCatalog{}, "", false, err
	}
	client := getRegistryHTTPClient(policy)
	ctx, cancel := context.WithTimeout(context.Background(), defaultRegistryTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return discoveredPluginCatalog{}, "", false, err
	}
	req.Header.Set("Accept", "application/json")
	if trimmedETag := strings.TrimSpace(etag); trimmedETag != "" {
		req.Header.Set("If-None-Match", trimmedETag)
	}

	resp, err := client.Do(req)
	if err != nil {
		return discoveredPluginCatalog{}, "", false, err
	}
	defer func() { _ = resp.Body.Close() }()

	respETag := strings.TrimSpace(resp.Header.Get("ETag"))
	if resp.StatusCode == http.StatusNotModified {
		return discoveredPluginCatalog{}, respETag, true, nil
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return discoveredPluginCatalog{}, "", false, fmt.Errorf("registry HTTP %d", resp.StatusCode)
	}

	body, err := netsec.ReadBodyCapped(resp.Body, maxRegistryIndexBodySize)
	if err != nil {
		return discoveredPluginCatalog{}, "", false, err
	}

	if requireSig {
		sigURL := deriveRegistrySignatureURL(u)
		sigValidatedURL, sigURLErr := policy.ValidateURL(sigURL)
		if sigURLErr != nil {
			return discoveredPluginCatalog{}, "", false, fmt.Errorf("%w: %v", ErrRegistrySignatureMissing, sigURLErr)
		}
		sigReq, reqErr := http.NewRequestWithContext(ctx, http.MethodGet, sigValidatedURL.String(), nil)
		if reqErr != nil {
			return discoveredPluginCatalog{}, "", false, fmt.Errorf("%w: %v", ErrRegistrySignatureMissing, reqErr)
		}
		sigResp, doErr := client.Do(sigReq)
		if doErr != nil {
			return discoveredPluginCatalog{}, "", false, fmt.Errorf("%w: %v", ErrRegistrySignatureMissing, doErr)
		}
		sigBody, readErr := netsec.ReadBodyCapped(sigResp.Body, maxRegistrySigBodySize)
		_ = sigResp.Body.Close()
		if readErr != nil || sigResp.StatusCode < 200 || sigResp.StatusCode >= 300 {
			return discoveredPluginCatalog{}, "", false, fmt.Errorf("%w: status=%d err=%v", ErrRegistrySignatureMissing, sigResp.StatusCode, readErr)
		}
		if verifyErr := VerifyRegistryIndexSignature(body, sigBody, trustedKeys); verifyErr != nil {
			return discoveredPluginCatalog{}, "", false, verifyErr
		}
	}

	cat, err := parseRegistryIndexBytesWithFreshness(rawURL, body)
	if err != nil {
		return discoveredPluginCatalog{}, "", false, err
	}
	return cat, respETag, false, nil
}

func extractRegistryMeta(e registryIndexEntry, defaultSpecies, effectiveCategory string) RegistryEntryMeta {
	species := strings.ToLower(strings.TrimSpace(e.Species))
	if species == "" {
		species = defaultSpecies
	}
	egress := e.EgressDomains
	if len(egress) == 0 {
		egress = e.EgressAlt
	}
	minHost := strings.TrimSpace(e.MinHostVersion)
	if minHost == "" {
		minHost = strings.TrimSpace(e.MinHostAlt)
	}
	reqPlugins := e.RequiresPlugins
	if len(reqPlugins) == 0 {
		reqPlugins = e.RequiresPluginsAlt
	}
	yankReason := strings.TrimSpace(e.YankReason)
	if yankReason == "" {
		yankReason = strings.TrimSpace(e.YankReasonAlt)
	}
	renderMode := strings.TrimSpace(e.RenderMode)
	if renderMode == "" {
		renderMode = strings.TrimSpace(e.RenderModeAlt)
	}
	return RegistryEntryMeta{
		Species:         species,
		Category:        effectiveCategory,
		Certification:   strings.ToLower(strings.TrimSpace(e.Certification)),
		MinHostVersion:  minHost,
		Repository:      strings.TrimSpace(e.Repository),
		License:         strings.TrimSpace(e.License),
		Platforms:       cloneNonEmptyStrings(e.Platforms),
		EgressDomains:   cloneNonEmptyStrings(egress),
		Artifacts:       parseRegistryArtifacts(e.Artifacts),
		Status:          strings.ToLower(strings.TrimSpace(e.Status)),
		Scope:           strings.ToLower(strings.TrimSpace(e.Scope)),
		RequiresPlugins: cloneNonEmptyStrings(reqPlugins),
		Yanked:          e.Yanked || strings.EqualFold(strings.TrimSpace(e.Status), "yanked"),
		YankReason:      yankReason,
		RenderMode:      renderMode,
	}
}

func cloneNonEmptyStrings(in []string) []string {
	if len(in) == 0 {
		return nil
	}
	out := make([]string, 0, len(in))
	for _, s := range in {
		if t := strings.TrimSpace(s); t != "" {
			out = append(out, t)
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func canonicalChannelProvider(slug string) string {
	trimmed := strings.TrimPrefix(strings.TrimSpace(slug), "channel-")
	return strings.ReplaceAll(trimmed, "-", "_")
}

func defaultOfficialChannelCardTierAndBadge(provider string) (string, string) {
	switch strings.ToLower(strings.TrimSpace(provider)) {
	case "dingtalk", "discord", "slack", "teams", "feishu", "wecom":
		return "native", "Native Card"
	case "telegram", "whatsapp_cloud", "whatsapp":
		return "inline", "Inline Buttons"
	case "wechat_clawbot", "wechat":
		return "degraded", "Plaintext + PWA"
	default:
		return "degraded", "External Plugin"
	}
}

func parseRegistryIndexBytes(raw []byte) (discoveredPluginCatalog, error) {
	return parseRegistryIndexBytesWithFreshness("", raw)
}

func parseRegistryIndexBytesWithFreshness(regURL string, raw []byte) (discoveredPluginCatalog, error) {
	var payload registryIndexPayload
	if err := json.Unmarshal(raw, &payload); err != nil {
		return discoveredPluginCatalog{}, err
	}
	catalogCacheMu.RLock()
	nowFn := catalogNowFn
	catalogCacheMu.RUnlock()
	now := time.Now().UTC()
	if nowFn != nil {
		now = nowFn()
	}
	if err := validateAndAdvanceRegistryFreshness(regURL, payload, now, isRegistryOfflineEnv(currentCatalogEnvFingerprint())); err != nil {
		return discoveredPluginCatalog{}, err
	}
	var cat discoveredPluginCatalog
	cat.seq = payload.Seq
	cat.revokedKeyIDs = cloneNonEmptyStrings(append(append([]string(nil), payload.RevokedKeyIDs...), payload.RevokedKeyIDsAlt...))
	cat.revokedPackageSHA256s = cloneNonEmptyStrings(append(append([]string(nil), payload.RevokedPackageSHA256s...), payload.RevokedPackageSHA256sAlt...))
	appendEntries := func(entries []registryIndexEntry, defaultSpecies, forcedCategory string) {
		for _, e := range entries {
			m := registryEntryToManifest(e, defaultSpecies, forcedCategory)
			if m == nil || strings.TrimSpace(m.Slug) == "" {
				continue
			}
			secretPaths := append([]string(nil), e.SecretFields...)
			if len(secretPaths) == 0 && len(m.ConfigSchema) > 0 {
				for _, sf := range extmanifest.ExtractSecretFields(m.ConfigSchema) {
					secretPaths = append(secretPaths, sf.Path)
				}
			}
			species := strings.ToLower(strings.TrimSpace(e.Species))
			if species == "" {
				species = defaultSpecies
			}
			category := strings.ToLower(strings.TrimSpace(forcedCategory))
			if category == "" {
				category = strings.ToLower(strings.TrimSpace(e.Category))
			}
			if category == "" {
				category = species
			}

			switch {
			case species == "theme" || category == "theme":
				meta := extractRegistryMeta(e, "theme", "theme")
				cat.themes = append(cat.themes, ExtensionCatalogThemeItem{
					Manifest: m,
					Meta:     meta,
				})
			case category == "channel" || isChannelManifestV2(m):
				provider := strings.TrimSpace(e.Provider)
				cardTier := strings.TrimSpace(e.CardTier)
				badge := strings.TrimSpace(e.Badge)
				if provider == "" {
					provider = manifestV2ChannelDriver(m)
				}
				if provider == "" {
					provider = canonicalChannelProvider(m.Slug)
				}
				if (cardTier == "" || badge == "") && len(m.Provides) > 0 {
					ct, bd := deriveChannelCardTierAndBadge(m.Provides)
					if cardTier == "" {
						cardTier = ct
					}
					if badge == "" {
						badge = bd
					}
				}
				if cardTier == "" || badge == "" {
					ct, bd := defaultOfficialChannelCardTierAndBadge(provider)
					if cardTier == "" {
						cardTier = ct
					}
					if badge == "" {
						badge = bd
					}
				}
				meta := extractRegistryMeta(e, "plugin", "channel")
				cat.channels = append(cat.channels, ExtensionCatalogChannelItem{
					Manifest:     m,
					Provider:     provider,
					CardTier:     cardTier,
					Badge:        badge,
					SecretFields: secretPaths,
					Meta:         meta,
				})
			case species == "template" || category == "pack" || category == "template" || category == "fitout" || m.Runtime.Tier == extsdk.TierDeclarative:
				highlights := append([]string(nil), e.Highlights...)
				if len(highlights) == 0 {
					highlights = extractPackHighlights(m)
				}
				meta := extractRegistryMeta(e, "template", "pack")
				cat.packs = append(cat.packs, ExtensionCatalogPackItem{
					Manifest:       m,
					InstallKitSlug: m.Slug,
					Category:       "starter_pack",
					Highlights:     highlights,
					Meta:           meta,
				})
			default:
				sidecarCategory := strings.ToLower(strings.TrimSpace(e.Category))
				if sidecarCategory == "" || sidecarCategory == "plugin" {
					sidecarCategory = "sidecar"
				}
				meta := extractRegistryMeta(e, "plugin", sidecarCategory)
				cat.sidecars = append(cat.sidecars, ExtensionCatalogSidecarItem{
					Manifest:     m,
					SecretFields: secretPaths,
					Meta:         meta,
				})
			}
		}
	}

	// Official fdbase.registry.index/v1 sections.
	appendEntries(payload.Plugins, "plugin", "")
	appendEntries(payload.Templates, "template", "pack")
	appendEntries(payload.Themes, "theme", "theme")

	// Declarative ADR-0014 Presets section.
	cat.presets = parseRegistryPresets(payload.Presets)
	return cat, nil
}

func normalizeRegistryRuntimeTier(rawTier, species, category string) extsdk.RuntimeTier {
	t := strings.ToLower(strings.TrimSpace(rawTier))
	switch t {
	case "tier1", "declarative":
		return extsdk.TierDeclarative
	case "tier2", "tier3", "sidecar":
		return extsdk.TierSidecar
	case "in_process":
		return extsdk.TierInProcess
	}
	if t != "" {
		return extsdk.RuntimeTier(rawTier)
	}
	if species == "template" || species == "theme" || category == "pack" || category == "template" || category == "fitout" || category == "theme" {
		return extsdk.TierDeclarative
	}
	return extsdk.TierSidecar
}

func registryEntryToManifest(e registryIndexEntry, defaultSpecies, forcedCategory string) *extsdk.ManifestV2 {
	if len(e.ManifestRaw) > 0 && string(e.ManifestRaw) != "null" {
		if m, err := extmanifest.ValidateBytes(e.ManifestRaw); err == nil && m != nil {
			return m
		}
	}
	slug := strings.TrimSpace(e.Slug)
	if slug == "" {
		return nil
	}
	nameMap := make(map[string]string, 2)
	for k, v := range e.NameI18n {
		if strings.TrimSpace(v) != "" {
			nameMap[k] = v
		}
	}
	for k, v := range e.Name {
		if strings.TrimSpace(v) != "" {
			nameMap[k] = v
		}
	}
	if nameMap["zh-CN"] == "" && strings.TrimSpace(e.NameZH) != "" {
		nameMap["zh-CN"] = strings.TrimSpace(e.NameZH)
	}
	if nameMap["en"] == "" {
		nameMap["en"] = slug
	}

	descMap := make(map[string]string, 2)
	for k, v := range e.DescI18n {
		if strings.TrimSpace(v) != "" {
			descMap[k] = v
		}
	}
	for k, v := range e.Description {
		if strings.TrimSpace(v) != "" {
			descMap[k] = v
		}
	}
	if descMap["zh-CN"] == "" && strings.TrimSpace(e.DescZH) != "" {
		descMap["zh-CN"] = strings.TrimSpace(e.DescZH)
	}

	species := strings.ToLower(strings.TrimSpace(e.Species))
	if species == "" {
		species = defaultSpecies
	}
	cat := strings.ToLower(strings.TrimSpace(forcedCategory))
	if cat == "" {
		cat = strings.ToLower(strings.TrimSpace(e.Category))
	}
	tier := normalizeRegistryRuntimeTier(e.Tier, species, cat)

	id := strings.TrimSpace(e.ID)
	if id == "" {
		id = "fdbase." + slug
	}
	egress := e.EgressDomains
	if len(egress) == 0 {
		egress = e.EgressAlt
	}
	return &extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            id,
		Slug:          slug,
		Name:          nameMap,
		Description:   descMap,
		Version:       strings.TrimSpace(e.Version),
		License:       strings.TrimSpace(e.License),
		Runtime: extsdk.RuntimeSpec{
			Tier:      tier,
			Transport: extsdk.TransportType(strings.TrimSpace(e.Transport)),
		},
		Permissions: extsdk.Permissions{
			EgressDomains: cloneNonEmptyStrings(egress),
		},
	}
}

func mergeDiscoveredCatalogs(base, extra discoveredPluginCatalog) discoveredPluginCatalog {
	out := discoveredPluginCatalog{
		channels:              append([]ExtensionCatalogChannelItem(nil), base.channels...),
		packs:                 append([]ExtensionCatalogPackItem(nil), base.packs...),
		sidecars:              append([]ExtensionCatalogSidecarItem(nil), base.sidecars...),
		themes:                append([]ExtensionCatalogThemeItem(nil), base.themes...),
		presets:               cloneRegistryPresets(base.presets),
		seq:                   extra.seq,
		revokedKeyIDs:         cloneNonEmptyStrings(append(append([]string(nil), base.revokedKeyIDs...), extra.revokedKeyIDs...)),
		revokedPackageSHA256s: cloneNonEmptyStrings(append(append([]string(nil), base.revokedPackageSHA256s...), extra.revokedPackageSHA256s...)),
	}
	seenCh := make(map[string]bool, len(out.channels))
	for _, c := range out.channels {
		if c.Manifest != nil {
			seenCh[c.Manifest.Slug] = true
		}
	}
	for _, c := range extra.channels {
		if c.Manifest != nil && !seenCh[c.Manifest.Slug] {
			seenCh[c.Manifest.Slug] = true
			out.channels = append(out.channels, c)
		}
	}

	seenPk := make(map[string]bool, len(out.packs))
	for _, p := range out.packs {
		if p.Manifest != nil {
			seenPk[p.Manifest.Slug] = true
		}
	}
	for _, p := range extra.packs {
		if p.Manifest != nil && !seenPk[p.Manifest.Slug] {
			seenPk[p.Manifest.Slug] = true
			out.packs = append(out.packs, p)
		}
	}

	seenSc := make(map[string]bool, len(out.sidecars))
	for _, s := range out.sidecars {
		if s.Manifest != nil {
			seenSc[s.Manifest.Slug] = true
		}
	}
	for _, s := range extra.sidecars {
		if s.Manifest != nil && !seenSc[s.Manifest.Slug] {
			seenSc[s.Manifest.Slug] = true
			out.sidecars = append(out.sidecars, s)
		}
	}

	seenTh := make(map[string]bool, len(out.themes))
	for _, th := range out.themes {
		if th.Manifest != nil {
			seenTh[th.Manifest.Slug] = true
		}
	}
	for _, th := range extra.themes {
		if th.Manifest != nil && !seenTh[th.Manifest.Slug] {
			seenTh[th.Manifest.Slug] = true
			out.themes = append(out.themes, th)
		}
	}

	seenPr := make(map[string]bool, len(out.presets))
	for _, pr := range out.presets {
		if pr.ID != "" {
			seenPr[pr.ID] = true
		}
	}
	for _, pr := range extra.presets {
		if pr.ID != "" && !seenPr[pr.ID] {
			seenPr[pr.ID] = true
			out.presets = append(out.presets, cloneRegistryPresets([]RegistryPreset{pr})[0])
		}
	}
	return out
}

func scanPluginsCatalog(pluginsDir string) discoveredPluginCatalog {
	var cat discoveredPluginCatalog
	if pluginsDir == "" {
		return cat
	}

	var manifestPaths []string
	// Top-level plugins/<dir>/fdbase-extension.json
	if entries, err := os.ReadDir(pluginsDir); err == nil {
		for _, e := range entries {
			if !e.IsDir() || strings.HasPrefix(e.Name(), ".") {
				continue
			}
			p := filepath.Join(pluginsDir, e.Name(), "fdbase-extension.json")
			if _, err := os.Stat(p); err == nil {
				manifestPaths = append(manifestPaths, p)
			}
		}
	}
	// Declarative starter packs under plugins/packs/<dir>/fdbase-extension.json
	packsDir := filepath.Join(pluginsDir, "packs")
	if entries, err := os.ReadDir(packsDir); err == nil {
		for _, e := range entries {
			if !e.IsDir() || strings.HasPrefix(e.Name(), ".") {
				continue
			}
			p := filepath.Join(packsDir, e.Name(), "fdbase-extension.json")
			if _, err := os.Stat(p); err == nil {
				manifestPaths = append(manifestPaths, p)
			}
		}
	}
	sort.Strings(manifestPaths)

	for _, path := range manifestPaths {
		raw, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		m, err := extmanifest.ValidateBytes(raw)
		if err != nil || m == nil {
			continue
		}
		rawSecrets := extmanifest.ExtractSecretFields(m.ConfigSchema)
		secretPaths := make([]string, 0, len(rawSecrets))
		for _, sf := range rawSecrets {
			secretPaths = append(secretPaths, sf.Path)
		}

		switch {
		case isChannelManifestV2(m):
			provider := manifestV2ChannelDriver(m)
			if provider == "" {
				provider = canonicalChannelProvider(m.Slug)
			}
			cardTier, badge := deriveChannelCardTierAndBadge(m.Provides)
			if cardTier == "" || badge == "" {
				ct, bd := defaultOfficialChannelCardTierAndBadge(provider)
				if cardTier == "" {
					cardTier = ct
				}
				if badge == "" {
					badge = bd
				}
			}
			cat.channels = append(cat.channels, ExtensionCatalogChannelItem{
				Manifest:     m,
				Provider:     provider,
				CardTier:     cardTier,
				Badge:        badge,
				SecretFields: secretPaths,
			})
		case m.Runtime.Tier == extsdk.TierDeclarative:
			cat.packs = append(cat.packs, ExtensionCatalogPackItem{
				Manifest:       m,
				InstallKitSlug: m.Slug,
				Category:       "starter_pack",
				Highlights:     extractPackHighlights(m),
			})
		default:
			cat.sidecars = append(cat.sidecars, ExtensionCatalogSidecarItem{
				Manifest:     m,
				SecretFields: secretPaths,
			})
		}
	}
	return cat
}

func isChannelManifestV2(m *extsdk.ManifestV2) bool {
	if m == nil {
		return false
	}
	if strings.HasPrefix(m.Slug, "channel-") {
		return true
	}
	for _, p := range m.Provides {
		lp := strings.ToLower(strings.TrimSpace(p))
		if lp == "channel" || strings.HasPrefix(lp, "channel.") || strings.HasPrefix(lp, "cap.channel") {
			return true
		}
	}
	return false
}

func manifestV2ChannelDriver(m *extsdk.ManifestV2) string {
	if m == nil {
		return ""
	}
	for _, p := range m.Provides {
		if strings.HasPrefix(strings.ToLower(p), "channel.driver:") {
			return strings.TrimSpace(p[len("channel.driver:"):])
		}
	}
	return ""
}

func deriveChannelCardTierAndBadge(provides []string) (cardTier, badge string) {
	var supportsCards, supportsButtons bool
	for _, p := range provides {
		lp := strings.ToLower(strings.TrimSpace(p))
		switch {
		case strings.Contains(lp, "native_card") || strings.HasSuffix(lp, ".cards") || lp == "channel.card":
			supportsCards = true
		case strings.Contains(lp, "buttons") || strings.Contains(lp, "inline"):
			supportsButtons = true
		}
	}
	switch {
	case supportsCards:
		return "native", "Native Card"
	case supportsButtons:
		return "inline", "Inline Buttons"
	default:
		return "degraded", "Plaintext + PWA"
	}
}

func extractPackHighlights(m *extsdk.ManifestV2) []string {
	if m == nil {
		return nil
	}
	var out []string
	for _, p := range m.Provides {
		if p != "" {
			out = append(out, p)
		}
	}
	for _, u := range m.UISlots {
		if u.Slot != "" {
			out = append(out, u.Slot)
		}
	}
	return out
}
