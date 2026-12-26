package wireclient

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const (
	// DefaultCASMaxObjectBytes caps a single L2-CAS-01 streaming upload/download (128 MiB).
	DefaultCASMaxObjectBytes int64 = 128 << 20
)

// CASClient provides origin-pinned, streaming SHA-256 access to FDBase's L2-CAS-01
// plugin-scoped Content-Addressed Storage API (`HEAD/PUT/GET/DELETE /api/v1/ext/cas/{org_id}/{sha256}`).
// It refuses cross-origin redirects so X-FDBase-Plugin-Token can never leak to third parties.
type CASClient struct {
	baseURL  *url.URL
	token    string
	client   *http.Client
	maxBytes int64
}

// CASClientConfig configures a CASClient.
type CASClientConfig struct {
	BaseURL    string        // Pinned FDBase internal gateway URL (e.g. http://fdbase:8080)
	Token      string        // X-FDBase-Plugin-Token
	HTTPClient *http.Client  // Optional transport override; redirect guard is always enforced
	Timeout    time.Duration // Default 60s
	MaxBytes   int64         // Default 128 MiB
}

// CASStatResult describes metadata returned by CASClient.Head.
type CASStatResult struct {
	Exists        bool
	SHA256        string
	SizeBytes     int64
	ContentType   string
}

// NewCASClient builds an origin-pinned L2-CAS-01 client.
func NewCASClient(cfg CASClientConfig) (*CASClient, error) {
	rawBase := strings.TrimSpace(cfg.BaseURL)
	if rawBase == "" {
		return nil, errors.New("wireclient: CASClient requires non-empty BaseURL")
	}
	u, err := url.Parse(rawBase)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || strings.TrimSpace(u.Host) == "" {
		return nil, fmt.Errorf("wireclient: invalid CAS BaseURL %q", cfg.BaseURL)
	}
	u.Path = strings.TrimRight(u.Path, "/")
	u.RawQuery = ""
	u.Fragment = ""

	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = 60 * time.Second
	}
	maxBytes := cfg.MaxBytes
	if maxBytes <= 0 {
		maxBytes = DefaultCASMaxObjectBytes
	}

	var transport http.RoundTripper
	if cfg.HTTPClient != nil && cfg.HTTPClient.Transport != nil {
		transport = cfg.HTTPClient.Transport
	} else {
		// Bypass ambient HTTP_PROXY for internal FDBase gateway traffic so X-FDBase-Plugin-Token never leaks.
		transport = &http.Transport{
			Proxy:               nil,
			MaxIdleConns:        16,
			IdleConnTimeout:     60 * time.Second,
			TLSHandshakeTimeout: 10 * time.Second,
		}
	}
	pinnedOrigin := strings.ToLower(u.Scheme) + "://" + strings.ToLower(u.Host)
	hc := &http.Client{
		Transport: transport,
		Timeout:   timeout,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			reqOrigin := strings.ToLower(req.URL.Scheme) + "://" + strings.ToLower(req.URL.Host)
			if reqOrigin != pinnedOrigin {
				return errors.New("wireclient: CASClient blocked cross-origin redirect")
			}
			if len(via) >= 3 {
				return errors.New("wireclient: CASClient too many redirects")
			}
			return nil
		},
	}

	return &CASClient{
		baseURL:  u,
		token:    strings.TrimSpace(cfg.Token),
		client:   hc,
		maxBytes: maxBytes,
	}, nil
}

func (c *CASClient) objectURL(orgID, sumHex string) (string, error) {
	org := strings.TrimSpace(orgID)
	if org == "" || strings.ContainsAny(org, "/\\?# ") || strings.Contains(org, "..") {
		return "", fmt.Errorf("wireclient: invalid CAS org_id %q", orgID)
	}
	h := strings.ToLower(strings.TrimSpace(sumHex))
	if len(h) != sha256.Size*2 {
		return "", fmt.Errorf("wireclient: invalid CAS sha256 %q", sumHex)
	}
	if _, err := hex.DecodeString(h); err != nil {
		return "", fmt.Errorf("wireclient: invalid CAS sha256 hex %q", sumHex)
	}
	return c.baseURL.String() + "/api/v1/ext/cas/" + url.PathEscape(org) + "/" + h, nil
}

func (c *CASClient) newRequest(ctx context.Context, method, targetURL string, body io.Reader) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, method, targetURL, body)
	if err != nil {
		return nil, err
	}
	if c.token != "" {
		req.Header.Set(HeaderPluginToken, c.token)
	}
	return req, nil
}

// Head checks whether a content-addressed object already exists in L2-CAS-01.
func (c *CASClient) Head(ctx context.Context, orgID, sumHex string) (CASStatResult, error) {
	target, err := c.objectURL(orgID, sumHex)
	if err != nil {
		return CASStatResult{}, err
	}
	req, err := c.newRequest(ctx, http.MethodHead, target, nil)
	if err != nil {
		return CASStatResult{}, err
	}
	resp, err := c.client.Do(req)
	if err != nil {
		return CASStatResult{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return CASStatResult{Exists: false, SHA256: strings.ToLower(sumHex)}, nil
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return CASStatResult{}, fmt.Errorf("wireclient: CAS HEAD failed with HTTP %d", resp.StatusCode)
	}
	return CASStatResult{
		Exists:      true,
		SHA256:      strings.ToLower(sumHex),
		SizeBytes:   resp.ContentLength,
		ContentType: resp.Header.Get("Content-Type"),
	}, nil
}

// Put streams r directly into L2-CAS-01 for the expected lowercase hex SHA-256 digest.
// It verifies the streamed digest locally before finalizing and enforces the configured MaxBytes cap.
func (c *CASClient) Put(ctx context.Context, orgID, sumHex, contentType string, r io.Reader) (int64, error) {
	if r == nil {
		return 0, errors.New("wireclient: CAS Put body reader is nil")
	}
	target, err := c.objectURL(orgID, sumHex)
	if err != nil {
		return 0, err
	}
	wantHash := strings.ToLower(strings.TrimSpace(sumHex))
	hasher := sha256.New()
	limited := &io.LimitedReader{R: r, N: c.maxBytes + 1}
	pr, pw := io.Pipe()

	var written int64
	errCh := make(chan error, 1)
	go func() {
		n, cpErr := io.Copy(io.MultiWriter(pw, hasher), limited)
		written = n
		if cpErr != nil {
			_ = pw.CloseWithError(cpErr)
			errCh <- cpErr
			return
		}
		if n > c.maxBytes {
			szErr := fmt.Errorf("wireclient: CAS object exceeds limit %d bytes", c.maxBytes)
			_ = pw.CloseWithError(szErr)
			errCh <- szErr
			return
		}
		gotHash := hex.EncodeToString(hasher.Sum(nil))
		if gotHash != wantHash {
			hErr := fmt.Errorf("wireclient: CAS Put sha256 mismatch: expected %s got %s", wantHash, gotHash)
			_ = pw.CloseWithError(hErr)
			errCh <- hErr
			return
		}
		_ = pw.Close()
		errCh <- nil
	}()

	req, err := c.newRequest(ctx, http.MethodPut, target, pr)
	if err != nil {
		_ = pr.Close()
		<-errCh
		return 0, err
	}
	if ct := strings.TrimSpace(contentType); ct != "" {
		req.Header.Set("Content-Type", ct)
	} else {
		req.Header.Set("Content-Type", "application/octet-stream")
	}
	resp, doErr := c.client.Do(req)
	pipeErr := <-errCh
	if pipeErr != nil {
		if resp != nil {
			_ = resp.Body.Close()
		}
		return 0, pipeErr
	}
	if doErr != nil {
		return 0, doErr
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		return 0, fmt.Errorf("wireclient: CAS PUT failed with HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(msg)))
	}
	return written, nil
}

// Get returns a streaming ReadCloser for a CAS object along with its Content-Type.
// Callers MUST close the returned reader.
func (c *CASClient) Get(ctx context.Context, orgID, sumHex string) (io.ReadCloser, string, error) {
	target, err := c.objectURL(orgID, sumHex)
	if err != nil {
		return nil, "", err
	}
	req, err := c.newRequest(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, "", err
	}
	resp, err := c.client.Do(req)
	if err != nil {
		return nil, "", err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
		_ = resp.Body.Close()
		return nil, "", fmt.Errorf("wireclient: CAS GET failed with HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(msg)))
	}
	return resp.Body, resp.Header.Get("Content-Type"), nil
}

// Delete removes a plugin-scoped CAS object (subject to host grace-period GC semantics).
func (c *CASClient) Delete(ctx context.Context, orgID, sumHex string) error {
	target, err := c.objectURL(orgID, sumHex)
	if err != nil {
		return err
	}
	req, err := c.newRequest(ctx, http.MethodDelete, target, nil)
	if err != nil {
		return err
	}
	resp, err := c.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound || (resp.StatusCode >= 200 && resp.StatusCode < 300) {
		return nil
	}
	msg, _ := io.ReadAll(io.LimitReader(resp.Body, 1024))
	return fmt.Errorf("wireclient: CAS DELETE failed with HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(msg)))
}
