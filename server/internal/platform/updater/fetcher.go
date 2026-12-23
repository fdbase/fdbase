package updater

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
)

const (
	// UpdaterUserAgent is the fixed zero-telemetry User-Agent sent on outbound manifest requests.
	// It intentionally carries NO instance ID, version, OS, or deployment metadata.
	UpdaterUserAgent = "FDBase-Updater/1"

	// DefaultPrimaryManifestURL is the Cloudflare edge global static manifest URL.
	DefaultPrimaryManifestURL = "https://fdbase.com/releases/manifest.json"
	// DefaultCNMirrorManifestURL is the China Mainland mirror static manifest URL.
	DefaultCNMirrorManifestURL = "https://cn-releases.fdbase.com/releases/manifest.json"
	// DefaultGitHubFallbackManifestURL is the GitHub Releases fixed-tag fallback URL (bypasses api.github.com 60 req/h limit).
	DefaultGitHubFallbackManifestURL = "https://github.com/realchendahuang/fdbase/releases/download/release-manifest/manifest.json"

	// DefaultFetchTimeout bounds each upstream mirror attempt.
	DefaultFetchTimeout = 5 * time.Second
	// MaxManifestBytes caps downloaded manifest.json size (2 MiB).
	MaxManifestBytes = 2 << 20
	// MaxSignatureBytes caps downloaded manifest.json.sig size (64 KiB).
	MaxSignatureBytes = 64 << 10
)

var (
	ErrOfflineMode         = errors.New("updater: offline mode is enabled; outbound network requests are disabled")
	ErrUnexpectedMediaType = errors.New("updater: upstream returned non-JSON content-type (possible SPA fallback or proxy error)")
	ErrResponseTooLarge    = errors.New("updater: upstream response exceeds safety cap")
)

// FetchResult holds the raw manifest and detached signature bytes fetched from an upstream source.
type FetchResult struct {
	NotModified   bool
	ManifestBytes []byte
	SigBytes      []byte
	Manifest      *Manifest
	ETag          string
	SourceURL     string
	FetchedAt     time.Time
}

// ManifestFetcher retrieves signed static release manifests.
type ManifestFetcher interface {
	Fetch(ctx context.Context, etag string) (*FetchResult, error)
}

// VerifiedManifestFetcher extends ManifestFetcher with cryptographic verification during mirror failover
// so a tampered HTTP 200 primary mirror automatically fails over to secondary mirrors.
type VerifiedManifestFetcher interface {
	ManifestFetcher
	FetchVerified(ctx context.Context, etag string, verifier *Verifier) (*FetchResult, error)
}

// NoopFetcher is strictly injected whenever OfflineMode == true or UpdateCheckEnabled == false.
// It performs ZERO DNS resolutions and ZERO socket connections across the entire process lifetime.
type NoopFetcher struct{}

// Fetch always returns ErrOfflineMode without touching the network.
func (NoopFetcher) Fetch(context.Context, string) (*FetchResult, error) {
	return nil, ErrOfflineMode
}

// FetchVerified always returns ErrOfflineMode without touching the network.
func (NoopFetcher) FetchVerified(context.Context, string, *Verifier) (*FetchResult, error) {
	return nil, ErrOfflineMode
}

// HTTPFetcherConfig configures the zero-telemetry multi-source HTTPFetcher.
type HTTPFetcherConfig struct {
	PrimaryURL      string
	MirrorURL       string
	FallbackURL     string
	DisableFallback bool
	Timeout         time.Duration
	HTTPClient      *http.Client
	NetPolicy       *netsec.Policy
	Verifier        *Verifier
}

// HTTPFetcher fetches manifest.json + manifest.json.sig with zero telemetry, ETag 304 support,
// strict JSON Content-Type enforcement, netsec SSRF protection, and automatic Ed25519-verified
// CDN -> CN Mirror -> GitHub fallback.
type HTTPFetcher struct {
	sources       []string
	timeout       time.Duration
	client        *http.Client
	policy        netsec.Policy
	enforcePolicy bool
	verifier      *Verifier
}

// NewFetcher constructs a ManifestFetcher. When offlineMode is true, it strictly returns NoopFetcher.
func NewFetcher(offlineMode bool, cfg HTTPFetcherConfig) ManifestFetcher {
	if offlineMode {
		return NoopFetcher{}
	}
	return NewHTTPFetcher(cfg)
}

// NewHTTPFetcher constructs a multi-source zero-telemetry HTTPFetcher hardened with netsec.NewSafeHTTPClient.
func NewHTTPFetcher(cfg HTTPFetcherConfig) *HTTPFetcher {
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = DefaultFetchTimeout
	}
	policy := netsec.Policy{
		DisableProxy: true,
		DialTimeout:  timeout,
	}
	if cfg.NetPolicy != nil {
		policy = *cfg.NetPolicy
	}
	enforcePolicy := cfg.HTTPClient == nil || cfg.NetPolicy != nil
	client := cfg.HTTPClient
	if client == nil {
		client = netsec.NewSafeHTTPClient(policy, timeout)
	}

	var sources []string
	addSource := func(raw string) {
		u := strings.TrimSpace(raw)
		if u == "" {
			return
		}
		for _, existing := range sources {
			if existing == u {
				return
			}
		}
		sources = append(sources, u)
	}

	primary := strings.TrimSpace(cfg.PrimaryURL)
	if primary == "" {
		primary = DefaultPrimaryManifestURL
	}
	addSource(primary)

	if strings.TrimSpace(cfg.MirrorURL) != "" {
		addSource(cfg.MirrorURL)
	} else if !cfg.DisableFallback && primary == DefaultPrimaryManifestURL {
		addSource(DefaultCNMirrorManifestURL)
	}

	if strings.TrimSpace(cfg.FallbackURL) != "" {
		addSource(cfg.FallbackURL)
	} else if !cfg.DisableFallback && primary == DefaultPrimaryManifestURL {
		addSource(DefaultGitHubFallbackManifestURL)
	}

	return &HTTPFetcher{
		sources:       sources,
		timeout:       timeout,
		client:        client,
		policy:        policy,
		enforcePolicy: enforcePolicy,
		verifier:      cfg.Verifier,
	}
}

// Sources returns the ordered list of upstream manifest URLs.
func (f *HTTPFetcher) Sources() []string {
	if f == nil {
		return nil
	}
	out := make([]string, len(f.sources))
	copy(out, f.sources)
	return out
}

// Fetch attempts each configured source in order (Primary -> Mirror -> GitHub fallback)
// until one returns HTTP 304 or a valid manifest.json + manifest.json.sig pair
// (verified via Ed25519 when Verifier is configured).
func (f *HTTPFetcher) Fetch(ctx context.Context, etag string) (*FetchResult, error) {
	if f == nil {
		return nil, errors.New("updater: no manifest sources configured")
	}
	return f.FetchVerified(ctx, etag, f.verifier)
}

// FetchVerified attempts each configured source in order, running verifier.VerifyManifest
// on every HTTP 200 response so a tampered or stale primary mirror automatically fails over
// to the next mirror.
func (f *HTTPFetcher) FetchVerified(ctx context.Context, etag string, verifier *Verifier) (*FetchResult, error) {
	if f == nil || len(f.sources) == 0 {
		return nil, errors.New("updater: no manifest sources configured")
	}
	if verifier == nil {
		verifier = f.verifier
	}

	var errs []string
	for _, src := range f.sources {
		res, err := f.fetchFromSource(ctx, src, etag)
		if err != nil {
			errs = append(errs, fmt.Sprintf("%s: %v", src, err))
			continue
		}
		if res.NotModified {
			if strings.TrimSpace(etag) == "" {
				errs = append(errs, fmt.Sprintf("%s: unexpected HTTP 304 without ETag", src))
				continue
			}
			return res, nil
		}
		if verifier != nil {
			m, vErr := verifier.VerifyManifest(res.ManifestBytes, res.SigBytes)
			if vErr != nil {
				errs = append(errs, fmt.Sprintf("%s: verify failed: %v", src, vErr))
				continue
			}
			res.Manifest = m
		}
		return res, nil
	}
	return nil, fmt.Errorf("updater: all manifest sources failed (%s)", strings.Join(errs, "; "))
}

func (f *HTTPFetcher) fetchFromSource(ctx context.Context, manifestURL, etag string) (*FetchResult, error) {
	if f.enforcePolicy {
		if _, err := f.policy.ValidateURL(manifestURL); err != nil {
			return nil, err
		}
	}
	reqCtx, cancel := context.WithTimeout(ctx, f.timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, manifestURL, nil)
	if err != nil {
		return nil, err
	}
	// Strictly zero-telemetry headers only.
	req.Header.Set("User-Agent", UpdaterUserAgent)
	req.Header.Set("Accept", "application/json")
	if trimmedTag := strings.TrimSpace(etag); trimmedTag != "" {
		req.Header.Set("If-None-Match", trimmedTag)
	}

	resp, err := f.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotModified {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1024))
		return &FetchResult{
			NotModified: true,
			ETag:        firstNonEmptyStr(resp.Header.Get("ETag"), etag),
			SourceURL:   manifestURL,
			FetchedAt:   time.Now().UTC(),
		}, nil
	}
	if resp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return nil, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	if err := validateJSONContentType(resp.Header.Get("Content-Type")); err != nil {
		return nil, err
	}

	manifestBytes, err := readAllCapped(resp.Body, MaxManifestBytes)
	if err != nil {
		return nil, err
	}
	newETag := strings.TrimSpace(resp.Header.Get("ETag"))

	// Fetch paired detached signature from the same origin/path + ".sig".
	sigURL := manifestURL + ".sig"
	sigReq, err := http.NewRequestWithContext(reqCtx, http.MethodGet, sigURL, nil)
	if err != nil {
		return nil, err
	}
	sigReq.Header.Set("User-Agent", UpdaterUserAgent)
	sigReq.Header.Set("Accept", "application/json")

	sigResp, err := f.client.Do(sigReq)
	if err != nil {
		return nil, fmt.Errorf("fetch signature: %w", err)
	}
	defer sigResp.Body.Close()

	if sigResp.StatusCode != http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(sigResp.Body, 4096))
		return nil, fmt.Errorf("signature HTTP %d", sigResp.StatusCode)
	}
	if ct := strings.ToLower(strings.TrimSpace(sigResp.Header.Get("Content-Type"))); strings.Contains(ct, "text/html") {
		return nil, fmt.Errorf("%w: signature returned %q", ErrUnexpectedMediaType, ct)
	}
	sigBytes, err := readAllCapped(sigResp.Body, MaxSignatureBytes)
	if err != nil {
		return nil, fmt.Errorf("read signature: %w", err)
	}

	return &FetchResult{
		NotModified:   false,
		ManifestBytes: manifestBytes,
		SigBytes:      sigBytes,
		ETag:          newETag,
		SourceURL:     manifestURL,
		FetchedAt:     time.Now().UTC(),
	}, nil
}

func validateJSONContentType(ct string) error {
	lower := strings.ToLower(strings.TrimSpace(ct))
	if lower == "" {
		return nil
	}
	if strings.Contains(lower, "text/html") || strings.Contains(lower, "application/xhtml") {
		return fmt.Errorf("%w: got %q", ErrUnexpectedMediaType, ct)
	}
	if strings.Contains(lower, "application/json") || strings.Contains(lower, "text/plain") || strings.Contains(lower, "application/octet-stream") {
		return nil
	}
	return fmt.Errorf("%w: got %q", ErrUnexpectedMediaType, ct)
}

func readAllCapped(r io.Reader, limit int64) ([]byte, error) {
	data, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("%w: >%d bytes", ErrResponseTooLarge, limit)
	}
	return data, nil
}
