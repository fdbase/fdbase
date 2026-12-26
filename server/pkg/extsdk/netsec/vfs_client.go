package netsec

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const headerPluginToken = "X-FDBase-Plugin-Token"

// VFSStreamConfig configures an origin-pinned VFSStreamClient bound to FDBaseInternalURL.
type VFSStreamConfig struct {
	FDBaseInternalURL string        // Pinned FDBase internal base URL (e.g. http://fdbase:8080)
	PluginToken       string        // X-FDBase-Plugin-Token attached ONLY for pinned origin
	Timeout           time.Duration // Default 60s
	Transport         http.RoundTripper
}

// VFSStreamClient provides SSRF-proof, origin-pinned HTTP streaming for FDBase internal
// VFS and preview stream endpoints (`/api/v1/ext/vfs-stream/{ticket}`, `/api/v1/ext/preview-stream/{ticket}`).
//
// Security invariants:
//   - X-FDBase-Plugin-Token is ONLY attached when target URL matches FDBaseInternalURL's exact origin
//     (scheme + normalized host + effective port).
//   - Ambient HTTP_PROXY / HTTPS_PROXY env vars are bypassed on internal gateway calls so the token
//     can never leak to an external proxy.
//   - Cross-origin redirects are unconditionally rejected.
type VFSStreamClient struct {
	pinnedOrigin string
	token        string
	client       *http.Client
}

// NewVFSStreamClient builds an origin-pinned VFSStreamClient.
func NewVFSStreamClient(cfg VFSStreamConfig) (*VFSStreamClient, error) {
	rawBase := strings.TrimSpace(cfg.FDBaseInternalURL)
	if rawBase == "" {
		return nil, errors.New("netsec: VFSStreamClient requires non-empty FDBaseInternalURL")
	}
	u, err := url.Parse(rawBase)
	if err != nil || (strings.ToLower(u.Scheme) != "http" && strings.ToLower(u.Scheme) != "https") || strings.TrimSpace(u.Hostname()) == "" {
		return nil, fmt.Errorf("netsec: invalid FDBaseInternalURL %q", cfg.FDBaseInternalURL)
	}
	origin := canonicalOrigin(u)
	if origin == "" {
		return nil, fmt.Errorf("netsec: cannot canonicalize origin for %q", cfg.FDBaseInternalURL)
	}

	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = 60 * time.Second
	}
	tr := cfg.Transport
	if tr == nil {
		tr = &http.Transport{
			Proxy:               nil, // NEVER send internal plugin token through ambient HTTP_PROXY
			MaxIdleConns:        16,
			IdleConnTimeout:     60 * time.Second,
			TLSHandshakeTimeout: 10 * time.Second,
		}
	}

	hc := &http.Client{
		Transport: tr,
		Timeout:   timeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if canonicalOrigin(req.URL) != origin {
				return fmt.Errorf("%w: cross-origin redirect to %q blocked", ErrOriginMismatch, req.URL.Redacted())
			}
			if len(via) >= 2 {
				return errors.New("netsec: VFSStreamClient too many redirects")
			}
			return nil
		},
	}

	return &VFSStreamClient{
		pinnedOrigin: origin,
		token:        strings.TrimSpace(cfg.PluginToken),
		client:       hc,
	}, nil
}

// PinnedOrigin returns the canonical scheme://host:port pinned by this client.
func (c *VFSStreamClient) PinnedOrigin() string {
	return c.pinnedOrigin
}

// ValidateTargetURL checks that rawURL is an http(s) URL whose origin matches FDBaseInternalURL
// and carries no embedded userinfo or path traversal.
func (c *VFSStreamClient) ValidateTargetURL(rawURL string) (*url.URL, error) {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return nil, fmt.Errorf("%w: parse target URL: %v", ErrOriginMismatch, err)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil, fmt.Errorf("%w: unsupported scheme %q", ErrOriginMismatch, u.Scheme)
	}
	if u.User != nil {
		return nil, fmt.Errorf("%w: embedded URL credentials forbidden", ErrOriginMismatch)
	}
	if strings.Contains(u.Path, "..") {
		return nil, fmt.Errorf("%w: path traversal forbidden", ErrOriginMismatch)
	}
	if canonicalOrigin(u) != c.pinnedOrigin {
		return nil, fmt.Errorf("%w: got %q want %q", ErrOriginMismatch, canonicalOrigin(u), c.pinnedOrigin)
	}
	return u, nil
}

// Do validates req.URL against the pinned origin, attaches X-FDBase-Plugin-Token ONLY when verified,
// and executes the request.
func (c *VFSStreamClient) Do(req *http.Request) (*http.Response, error) {
	if req == nil || req.URL == nil {
		return nil, errors.New("netsec: nil request")
	}
	if _, err := c.ValidateTargetURL(req.URL.String()); err != nil {
		return nil, err
	}
	cloned := req.Clone(req.Context())
	if c.token != "" {
		cloned.Header.Set(headerPluginToken, c.token)
	}
	return c.client.Do(cloned)
}

// GetStream opens a streaming GET to a pinned FDBase VFS stream URL.
// Callers MUST close the returned response body.
func (c *VFSStreamClient) GetStream(ctx context.Context, streamURL string) (*http.Response, error) {
	u, err := c.ValidateTargetURL(streamURL)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, err
	}
	return c.Do(req)
}

// PutStream writes a stream back to a pinned FDBase VFS stream URL with optimistic-lock headers.
func (c *VFSStreamClient) PutStream(ctx context.Context, streamURL, contentType, expectedSHA256, ifMatch string, body io.Reader) (*http.Response, error) {
	u, err := c.ValidateTargetURL(streamURL)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPut, u.String(), body)
	if err != nil {
		return nil, err
	}
	if ct := strings.TrimSpace(contentType); ct != "" {
		req.Header.Set("Content-Type", ct)
	}
	if sha := strings.TrimSpace(expectedSHA256); sha != "" {
		req.Header.Set("X-Expected-SHA256", sha)
	}
	if etag := strings.TrimSpace(ifMatch); etag != "" {
		req.Header.Set("If-Match", etag)
	}
	return c.Do(req)
}

// PutPreviewStream uploads a rendered preview stream (e.g. application/pdf) to a pinned preview-stream URL.
func (c *VFSStreamClient) PutPreviewStream(ctx context.Context, previewURL, contentType string, body io.Reader) (*http.Response, error) {
	return c.PutStream(ctx, previewURL, contentType, "", "", body)
}
