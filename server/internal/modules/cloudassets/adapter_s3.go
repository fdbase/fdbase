package cloudassets

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/md5"
	"crypto/sha256"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"path"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Sentinel errors for real external storage adapters.
var (
	ErrSSRFBlocked = errors.New("cloudassets: endpoint blocked by SSRF policy")
	ErrAuthFailed  = errors.New("cloudassets: remote authentication failed")
)

// ConnectionTestResult reports the outcome of a live probe against an AssetStore backend.
// Security invariant: credentials, secrets, and bearer tokens MUST NEVER appear in any field.
type ConnectionTestResult struct {
	StoreID   string    `json:"store_id,omitempty"`
	Provider  string    `json:"provider"`
	OK        bool      `json:"ok"`
	LatencyMS int64     `json:"latency_ms"`
	Endpoint  string    `json:"endpoint,omitempty"`
	Message   string    `json:"message,omitempty"`
	CheckedAt time.Time `json:"checked_at"`
}

// ConnectionTester is an optional capability interface implemented by real ProviderAdapters
// to support lightweight credential and connectivity verification.
type ConnectionTester interface {
	TestConnection(ctx context.Context, rootRef string) (*ConnectionTestResult, error)
}

// AdapterFactoryOptions configures SSRF rules and HTTP transport injection for adapters built
// dynamically from decrypted AssetStore credentials.
type AdapterFactoryOptions struct {
	AllowLoopback   bool
	AllowPrivateLAN bool
	HTTPClient      *http.Client
	Now             func() time.Time
}

// ============================================================================
// Shared SSRF Endpoint Guard (zero external dependencies)
// ============================================================================

type endpointSSRFOptions struct {
	AllowLoopback   bool
	AllowPrivateLAN bool
	LookupIP        func(ctx context.Context, host string) ([]net.IP, error)
}

var (
	ssrfMetadataPrefixes = []netip.Prefix{
		netip.MustParsePrefix("169.254.0.0/16"), // AWS/GCP/Azure/Alibaba IMDS & link-local
		netip.MustParsePrefix("fe80::/10"),      // IPv6 link-local
		netip.MustParsePrefix("0.0.0.0/8"),      // Unspecified / current network
		netip.MustParsePrefix("::/128"),         // IPv6 unspecified
		netip.MustParsePrefix("224.0.0.0/4"),    // IPv4 multicast
		netip.MustParsePrefix("ff00::/8"),       // IPv6 multicast
	}
	ssrfPrivatePrefixes = []netip.Prefix{
		netip.MustParsePrefix("10.0.0.0/8"),     // RFC1918
		netip.MustParsePrefix("172.16.0.0/12"),  // RFC1918
		netip.MustParsePrefix("192.168.0.0/16"), // RFC1918
		netip.MustParsePrefix("100.64.0.0/10"),  // RFC6598 CGNAT
		netip.MustParsePrefix("fc00::/7"),       // RFC4193 ULA
	}
)

func validateEndpointURL(rawURL string, opts endpointSSRFOptions) (*url.URL, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return nil, fmt.Errorf("%w: endpoint URL is required", ErrInvalidInput)
	}
	for i := 0; i < len(trimmed); i++ {
		if trimmed[i] <= 0x20 || trimmed[i] == 0x7f {
			return nil, fmt.Errorf("%w: endpoint URL contains whitespace or control characters", ErrSSRFBlocked)
		}
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return nil, fmt.Errorf("%w: malformed endpoint URL: %v", ErrInvalidInput, err)
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil, fmt.Errorf("%w: unsupported scheme %q (only http/https allowed)", ErrSSRFBlocked, parsed.Scheme)
	}
	host := strings.TrimSpace(parsed.Hostname())
	if host == "" {
		return nil, fmt.Errorf("%w: endpoint host is required", ErrSSRFBlocked)
	}
	hostLower := strings.ToLower(strings.TrimSuffix(host, "."))

	// Unconditionally block cloud metadata hostnames even if AllowLoopback is true.
	if isBlockedMetadataHost(hostLower) {
		return nil, fmt.Errorf("%w: cloud metadata host %q is forbidden", ErrSSRFBlocked, host)
	}

	// Block localhost aliases unless explicitly enabled for unit tests.
	if hostLower == "localhost" || strings.HasSuffix(hostLower, ".localhost") {
		if !opts.AllowLoopback {
			return nil, fmt.Errorf("%w: loopback host %q is forbidden", ErrSSRFBlocked, host)
		}
		return parsed, nil
	}

	if addr, err := netip.ParseAddr(hostLower); err == nil {
		if err := checkEndpointIP(addr, opts.AllowLoopback, opts.AllowPrivateLAN); err != nil {
			return nil, err
		}
		return parsed, nil
	}

	lookup := opts.LookupIP
	if lookup == nil {
		lookup = func(ctx context.Context, h string) ([]net.IP, error) {
			addrs, err := net.DefaultResolver.LookupIPAddr(ctx, h)
			if err != nil {
				return nil, err
			}
			ips := make([]net.IP, 0, len(addrs))
			for _, a := range addrs {
				ips = append(ips, a.IP)
			}
			return ips, nil
		}
	}

	resolveCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if ips, err := lookup(resolveCtx, hostLower); err == nil {
		for _, ip := range ips {
			if addr, ok := netip.AddrFromSlice(ip); ok {
				if err := checkEndpointIP(addr, opts.AllowLoopback, opts.AllowPrivateLAN); err != nil {
					return nil, fmt.Errorf("%w: host %q resolved to %s", err, host, addr.Unmap())
				}
			}
		}
	}

	return parsed, nil
}

func isBlockedMetadataHost(hostLower string) bool {
	switch hostLower {
	case "metadata.google.internal", "metadata.goog", "metadata.azure.internal", "instance-data", "169.254.169.254":
		return true
	default:
		return false
	}
}

func checkEndpointIP(addr netip.Addr, allowLoopback, allowPrivateLAN bool) error {
	addr = addr.Unmap()
	if !addr.IsValid() {
		return fmt.Errorf("%w: invalid IP address", ErrSSRFBlocked)
	}
	for _, p := range ssrfMetadataPrefixes {
		if p.Contains(addr) {
			return fmt.Errorf("%w: link-local/metadata/reserved IP %s is forbidden", ErrSSRFBlocked, addr)
		}
	}
	if addr.IsLoopback() {
		if !allowLoopback {
			return fmt.Errorf("%w: loopback IP %s is forbidden", ErrSSRFBlocked, addr)
		}
		return nil
	}
	for _, p := range ssrfPrivatePrefixes {
		if p.Contains(addr) {
			if !allowPrivateLAN {
				return fmt.Errorf("%w: private/LAN IP %s is forbidden", ErrSSRFBlocked, addr)
			}
			return nil
		}
	}
	return nil
}

func newSSRFSafeHTTPClient(timeout time.Duration, opts endpointSSRFOptions) *http.Client {
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	dialer := &net.Dialer{
		Timeout:   10 * time.Second,
		KeepAlive: 30 * time.Second,
	}
	transport := &http.Transport{
		Proxy: http.ProxyFromEnvironment,
		DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(address)
			if err != nil {
				return nil, fmt.Errorf("%w: invalid dial address %q", ErrSSRFBlocked, address)
			}
			hostLower := strings.ToLower(strings.TrimSuffix(host, "."))
			if isBlockedMetadataHost(hostLower) {
				return nil, fmt.Errorf("%w: cloud metadata host %q is forbidden", ErrSSRFBlocked, host)
			}
			if addr, parseErr := netip.ParseAddr(hostLower); parseErr == nil {
				if err := checkEndpointIP(addr, opts.AllowLoopback, opts.AllowPrivateLAN); err != nil {
					return nil, err
				}
				return dialer.DialContext(ctx, network, net.JoinHostPort(addr.Unmap().String(), port))
			}
			ips, lookupErr := net.DefaultResolver.LookupIPAddr(ctx, hostLower)
			if lookupErr != nil {
				return nil, lookupErr
			}
			if len(ips) == 0 {
				return nil, fmt.Errorf("cloudassets: dns lookup returned no addresses for %q", host)
			}
			for _, ipAddr := range ips {
				if addr, ok := netip.AddrFromSlice(ipAddr.IP); ok {
					if err := checkEndpointIP(addr, opts.AllowLoopback, opts.AllowPrivateLAN); err != nil {
						return nil, err
					}
				}
			}
			// Connect directly to the first validated IP to prevent DNS rebinding TOCTOU.
			return dialer.DialContext(ctx, network, net.JoinHostPort(ips[0].IP.String(), port))
		},
		MaxIdleConns:          32,
		IdleConnTimeout:       60 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
	}
	return &http.Client{
		Timeout:   timeout,
		Transport: transport,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 5 {
				return errors.New("cloudassets: stopped after 5 redirects")
			}
			if _, err := validateEndpointURL(req.URL.String(), opts); err != nil {
				return err
			}
			return nil
		},
	}
}

// ============================================================================
// Pure Go S3 / RustFS / SeaweedFS / MinIO SigV4 Adapter
// ============================================================================

const (
	emptyPayloadSHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
	s3ServiceName      = "s3"
)

// S3Config configures the pure Go S3/MinIO/RustFS/SeaweedFS SigV4 adapter.
type S3Config struct {
	Endpoint        string           `json:"endpoint"`
	Region          string           `json:"region,omitempty"`
	Bucket          string           `json:"bucket,omitempty"`
	Prefix          string           `json:"prefix,omitempty"`
	AccessKeyID     string           `json:"access_key_id"`
	SecretAccessKey string           `json:"secret_access_key"`
	SessionToken    string           `json:"session_token,omitempty"`
	UsePathStyle    *bool            `json:"use_path_style,omitempty"`
	AllowLoopback   bool             `json:"allow_loopback,omitempty"`
	AllowPrivateLAN bool             `json:"allow_private_lan,omitempty"`
	HTTPClient      *http.Client     `json:"-"`
	Now             func() time.Time `json:"-"`
}

var (
	_ ProviderAdapter  = (*S3Adapter)(nil)
	_ ConnectionTester = (*S3Adapter)(nil)
)

type s3UploadSession struct {
	id         string
	rootRef    string
	relPath    string
	externalID string
	mimeType   string
	buf        []byte
}

// S3Adapter implements ProviderAdapter and ConnectionTester using pure Go AWS Signature Version 4.
// Compatible with AWS S3, RustFS, MinIO, SeaweedFS, and Cloudflare R2.
type S3Adapter struct {
	cfg          S3Config
	baseURL      *url.URL
	usePathStyle bool
	httpClient   *http.Client
	nowFn        func() time.Time

	mu       sync.Mutex
	seq      int64
	sessions map[string]*s3UploadSession
}

// NewS3Adapter validates cfg (including SSRF checks) and constructs an S3Adapter.
func NewS3Adapter(cfg S3Config) (*S3Adapter, error) {
	if strings.TrimSpace(cfg.AccessKeyID) == "" || strings.TrimSpace(cfg.SecretAccessKey) == "" {
		return nil, fmt.Errorf("%w: s3 requires access_key_id and secret_access_key", ErrInvalidInput)
	}
	if strings.TrimSpace(cfg.Region) == "" {
		cfg.Region = "us-east-1"
	}

	ssrfOpts := endpointSSRFOptions{
		AllowLoopback:   cfg.AllowLoopback,
		AllowPrivateLAN: cfg.AllowPrivateLAN,
	}
	parsedURL, err := validateEndpointURL(cfg.Endpoint, ssrfOpts)
	if err != nil {
		return nil, err
	}

	usePathStyle := true
	if cfg.UsePathStyle != nil {
		usePathStyle = *cfg.UsePathStyle
	} else {
		hostLower := strings.ToLower(parsedURL.Hostname())
		if strings.HasSuffix(hostLower, ".amazonaws.com") && !strings.HasPrefix(hostLower, "s3.") {
			usePathStyle = false
		}
	}

	client := cfg.HTTPClient
	if client == nil {
		client = newSSRFSafeHTTPClient(30*time.Second, ssrfOpts)
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}

	return &S3Adapter{
		cfg:          cfg,
		baseURL:      parsedURL,
		usePathStyle: usePathStyle,
		httpClient:   client,
		nowFn:        nowFn,
		sessions:     make(map[string]*s3UploadSession),
	}, nil
}

// Provider returns ProviderS3 ("s3").
func (a *S3Adapter) Provider() string { return ProviderS3 }

// TestConnection performs a SigV4-signed HEAD request against the configured S3 bucket.
func (a *S3Adapter) TestConnection(ctx context.Context, rootRef string) (*ConnectionTestResult, error) {
	started := time.Now()
	bucket, _, err := a.resolveBucketAndPrefix(rootRef)
	if err != nil {
		return &ConnectionTestResult{
			Provider:  ProviderS3,
			OK:        false,
			LatencyMS: time.Since(started).Milliseconds(),
			Endpoint:  sanitizeEndpoint(a.baseURL),
			Message:   err.Error(),
			CheckedAt: time.Now().UTC(),
		}, err
	}

	targetURL, err := a.buildObjectURL(bucket, "", nil)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodHead, targetURL, nil)
	if err != nil {
		return nil, err
	}
	a.signRequest(req, nil)

	resp, err := a.httpClient.Do(req)
	latency := time.Since(started).Milliseconds()
	checkedAt := time.Now().UTC()
	if err != nil {
		return &ConnectionTestResult{
			Provider:  ProviderS3,
			OK:        false,
			LatencyMS: latency,
			Endpoint:  sanitizeEndpoint(a.baseURL),
			Message:   fmt.Sprintf("s3 head bucket request failed: %v", err),
			CheckedAt: checkedAt,
		}, err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))

	switch {
	case resp.StatusCode >= 200 && resp.StatusCode < 300:
		return &ConnectionTestResult{
			Provider:  ProviderS3,
			OK:        true,
			LatencyMS: latency,
			Endpoint:  sanitizeEndpoint(a.baseURL),
			Message:   fmt.Sprintf("connected to s3 bucket %q", bucket),
			CheckedAt: checkedAt,
		}, nil
	case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
		err := fmt.Errorf("%w: s3 bucket %q returned HTTP %d", ErrAuthFailed, bucket, resp.StatusCode)
		return &ConnectionTestResult{
			Provider:  ProviderS3,
			OK:        false,
			LatencyMS: latency,
			Endpoint:  sanitizeEndpoint(a.baseURL),
			Message:   err.Error(),
			CheckedAt: checkedAt,
		}, err
	case resp.StatusCode == http.StatusNotFound:
		err := fmt.Errorf("%w: s3 bucket %q not found", ErrNotFound, bucket)
		return &ConnectionTestResult{
			Provider:  ProviderS3,
			OK:        false,
			LatencyMS: latency,
			Endpoint:  sanitizeEndpoint(a.baseURL),
			Message:   err.Error(),
			CheckedAt: checkedAt,
		}, err
	default:
		err := fmt.Errorf("cloudassets: s3 head bucket returned HTTP %d", resp.StatusCode)
		return &ConnectionTestResult{
			Provider:  ProviderS3,
			OK:        false,
			LatencyMS: latency,
			Endpoint:  sanitizeEndpoint(a.baseURL),
			Message:   err.Error(),
			CheckedAt: checkedAt,
		}, err
	}
}

type s3ListBucketResult struct {
	XMLName               xml.Name       `xml:"ListBucketResult"`
	Name                  string         `xml:"Name"`
	Prefix                string         `xml:"Prefix"`
	KeyCount              int            `xml:"KeyCount"`
	IsTruncated           bool           `xml:"IsTruncated"`
	NextContinuationToken string         `xml:"NextContinuationToken"`
	Contents              []s3ObjectItem `xml:"Contents"`
}

type s3ObjectItem struct {
	Key          string `xml:"Key"`
	LastModified string `xml:"LastModified"`
	ETag         string `xml:"ETag"`
	Size         int64  `xml:"Size"`
}

// ListDelta lists objects via S3 ListObjectsV2 (`GET /<bucket>?list-type=2&prefix=...`)
// with continuation-token pagination support.
func (a *S3Adapter) ListDelta(ctx context.Context, rootRef string, cursor map[string]any) (DeltaPage, error) {
	bucket, prefix, err := a.resolveBucketAndPrefix(rootRef)
	if err != nil {
		return DeltaPage{}, err
	}

	q := url.Values{}
	q.Set("list-type", "2")
	q.Set("max-keys", "1000")
	if prefix != "" {
		q.Set("prefix", prefix)
	}
	if cursor != nil {
		if token := strings.TrimSpace(stringFromMap(cursor, "continuation_token")); token != "" {
			q.Set("continuation-token", token)
		}
	}

	targetURL, err := a.buildObjectURL(bucket, "", q)
	if err != nil {
		return DeltaPage{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return DeltaPage{}, err
	}
	a.signRequest(req, nil)

	resp, err := a.httpClient.Do(req)
	if err != nil {
		return DeltaPage{}, fmt.Errorf("cloudassets: s3 list objects: %w", err)
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, 16*1024*1024))
	if err != nil {
		return DeltaPage{}, fmt.Errorf("cloudassets: s3 read list response: %w", err)
	}
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return DeltaPage{}, fmt.Errorf("%w: s3 list returned HTTP %d", ErrAuthFailed, resp.StatusCode)
	}
	if resp.StatusCode == http.StatusNotFound {
		return DeltaPage{}, fmt.Errorf("%w: s3 bucket %q", ErrNotFound, bucket)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return DeltaPage{}, fmt.Errorf("cloudassets: s3 list returned HTTP %d", resp.StatusCode)
	}

	var parsed s3ListBucketResult
	if err := xml.Unmarshal(body, &parsed); err != nil {
		return DeltaPage{}, fmt.Errorf("cloudassets: s3 parse ListBucketResult XML: %w", err)
	}

	items := make([]RemoteItem, 0, len(parsed.Contents))
	var maxMod time.Time
	for _, obj := range parsed.Contents {
		key := obj.Key
		isDir := strings.HasSuffix(key, "/")
		rel := strings.TrimPrefix(key, prefix)
		rel = strings.TrimPrefix(rel, "/")
		if rel == "" && isDir {
			continue
		}
		modTime := parseRemoteTime(obj.LastModified)
		if modTime.After(maxMod) {
			maxMod = modTime
		}
		etag := cleanETag(obj.ETag)
		items = append(items, RemoteItem{
			ExternalID:  key,
			ExternalRev: etag,
			RelPath:     strings.TrimSuffix(rel, "/"),
			SizeBytes:   obj.Size,
			IsDir:       isDir,
			ModifiedAt:  modTime,
			Metadata: map[string]any{
				"provider": ProviderS3,
				"bucket":   bucket,
				"etag":     etag,
			},
		})
	}

	nextCursor := map[string]any{
		"provider":  ProviderS3,
		"synced_at": a.nowFn().UTC().Format(time.RFC3339Nano),
	}
	if !maxMod.IsZero() {
		nextCursor["max_last_modified"] = maxMod.UTC().Format(time.RFC3339Nano)
	}
	hasMore := parsed.IsTruncated && strings.TrimSpace(parsed.NextContinuationToken) != ""
	if hasMore {
		nextCursor["continuation_token"] = strings.TrimSpace(parsed.NextContinuationToken)
	}

	return DeltaPage{
		Items:      items,
		NextCursor: nextCursor,
		HasMore:    hasMore,
	}, nil
}

// Stat fetches metadata for a single S3 object via HEAD.
func (a *S3Adapter) Stat(ctx context.Context, rootRef, externalID string) (RemoteItem, error) {
	bucket, prefix, err := a.resolveBucketAndPrefix(rootRef)
	if err != nil {
		return RemoteItem{}, err
	}
	key := a.resolveObjectKey(prefix, externalID)
	if key == "" {
		return RemoteItem{}, fmt.Errorf("%w: external_id is required", ErrInvalidInput)
	}

	targetURL, err := a.buildObjectURL(bucket, key, nil)
	if err != nil {
		return RemoteItem{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodHead, targetURL, nil)
	if err != nil {
		return RemoteItem{}, err
	}
	a.signRequest(req, nil)

	resp, err := a.httpClient.Do(req)
	if err != nil {
		return RemoteItem{}, fmt.Errorf("cloudassets: s3 head object: %w", err)
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))

	if resp.StatusCode == http.StatusNotFound {
		return RemoteItem{}, ErrNotFound
	}
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return RemoteItem{}, fmt.Errorf("%w: s3 stat returned HTTP %d", ErrAuthFailed, resp.StatusCode)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return RemoteItem{}, fmt.Errorf("cloudassets: s3 stat returned HTTP %d", resp.StatusCode)
	}

	sizeBytes, _ := strconv.ParseInt(resp.Header.Get("Content-Length"), 10, 64)
	etag := cleanETag(resp.Header.Get("ETag"))
	modTime := parseRemoteTime(resp.Header.Get("Last-Modified"))
	mimeType := strings.TrimSpace(resp.Header.Get("Content-Type"))
	if mimeType == "" {
		mimeType = "application/octet-stream"
	}
	rel := strings.TrimPrefix(strings.TrimPrefix(key, prefix), "/")

	return RemoteItem{
		ExternalID:  key,
		ExternalRev: etag,
		RelPath:     rel,
		SizeBytes:   sizeBytes,
		SHA256:      strings.TrimSpace(resp.Header.Get("X-Amz-Checksum-Sha256")),
		MimeType:    mimeType,
		ModifiedAt:  modTime,
		Metadata: map[string]any{
			"provider": ProviderS3,
			"bucket":   bucket,
			"etag":     etag,
		},
	}, nil
}

// RangeRead performs a SigV4-signed GET request with `Range: bytes=start-end`.
func (a *S3Adapter) RangeRead(ctx context.Context, rootRef, externalID string, offset, length int64) ([]byte, error) {
	if offset < 0 {
		return nil, fmt.Errorf("%w: offset must be >= 0", ErrInvalidInput)
	}
	bucket, prefix, err := a.resolveBucketAndPrefix(rootRef)
	if err != nil {
		return nil, err
	}
	key := a.resolveObjectKey(prefix, externalID)
	if key == "" {
		return nil, fmt.Errorf("%w: external_id is required", ErrInvalidInput)
	}

	targetURL, err := a.buildObjectURL(bucket, key, nil)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return nil, err
	}
	if length > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", offset, offset+length-1))
	} else if offset > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-", offset))
	}
	a.signRequest(req, nil)

	resp, err := a.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("cloudassets: s3 range read: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return nil, ErrNotFound
	}
	if resp.StatusCode == http.StatusRequestedRangeNotSatisfiable {
		return []byte{}, nil
	}
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return nil, fmt.Errorf("%w: s3 get returned HTTP %d", ErrAuthFailed, resp.StatusCode)
	}
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
		return nil, fmt.Errorf("cloudassets: s3 get returned HTTP %d", resp.StatusCode)
	}

	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("cloudassets: s3 read body: %w", err)
	}
	if resp.StatusCode == http.StatusOK && (offset > 0 || length > 0) {
		return sliceRangeBytes(data, offset, length), nil
	}
	return data, nil
}

// ResumableWrite buffers chunks per upload session and commits via SigV4 PUT with ETag verification when Final=true.
func (a *S3Adapter) ResumableWrite(ctx context.Context, rootRef string, req ResumableWriteRequest) (ResumableWriteResult, error) {
	if strings.TrimSpace(req.RelPath) == "" {
		return ResumableWriteResult{}, fmt.Errorf("%w: rel_path is required", ErrInvalidInput)
	}
	if req.ChunkOffset < 0 {
		return ResumableWriteResult{}, fmt.Errorf("%w: chunk_offset must be >= 0", ErrInvalidInput)
	}
	bucket, prefix, err := a.resolveBucketAndPrefix(rootRef)
	if err != nil {
		return ResumableWriteResult{}, err
	}

	cleanRel, err := normalizeRelPath(req.RelPath)
	if err != nil {
		return ResumableWriteResult{}, err
	}
	key := strings.TrimSpace(req.ExternalID)
	if key == "" {
		if prefix != "" {
			key = strings.TrimSuffix(prefix, "/") + "/" + cleanRel
		} else {
			key = cleanRel
		}
	}

	var finalData []byte
	var sessID, mimeType string
	now := a.nowFn().UTC()

	a.mu.Lock()
	sessID = strings.TrimSpace(req.UploadSessionID)
	var sess *s3UploadSession
	if sessID != "" {
		sess = a.sessions[sessID]
	}
	if sess == nil {
		a.seq++
		if sessID == "" {
			sessID = fmt.Sprintf("up-s3-%d", a.seq)
		}
		mimeType = strings.TrimSpace(req.MimeType)
		if mimeType == "" {
			mimeType = "application/octet-stream"
		}
		sess = &s3UploadSession{
			id:         sessID,
			rootRef:    rootRef,
			relPath:    cleanRel,
			externalID: key,
			mimeType:   mimeType,
		}
		a.sessions[sessID] = sess
	} else {
		mimeType = sess.mimeType
		if sess.externalID != "" {
			key = sess.externalID
		}
	}

	end := int(req.ChunkOffset) + len(req.Data)
	if end > len(sess.buf) {
		grown := make([]byte, end)
		copy(grown, sess.buf)
		sess.buf = grown
	}
	copy(sess.buf[req.ChunkOffset:], req.Data)

	if !req.Final {
		sizeSoFar := int64(len(sess.buf))
		a.mu.Unlock()
		return ResumableWriteResult{
			UploadSessionID: sessID,
			ExternalID:      key,
			SizeBytes:       sizeSoFar,
			Completed:       false,
			UpdatedAt:       now,
		}, nil
	}

	finalData = append([]byte(nil), sess.buf...)
	delete(a.sessions, sessID)
	a.mu.Unlock()

	targetURL, err := a.buildObjectURL(bucket, key, nil)
	if err != nil {
		return ResumableWriteResult{}, err
	}
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPut, targetURL, bytes.NewReader(finalData))
	if err != nil {
		return ResumableWriteResult{}, err
	}
	httpReq.ContentLength = int64(len(finalData))
	httpReq.Header.Set("Content-Type", mimeType)
	a.signRequest(httpReq, finalData)

	resp, err := a.httpClient.Do(httpReq)
	if err != nil {
		return ResumableWriteResult{}, fmt.Errorf("cloudassets: s3 put object: %w", err)
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))

	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return ResumableWriteResult{}, fmt.Errorf("%w: s3 put returned HTTP %d", ErrAuthFailed, resp.StatusCode)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return ResumableWriteResult{}, fmt.Errorf("cloudassets: s3 put returned HTTP %d", resp.StatusCode)
	}

	// Verify single-part MD5 ETag when returned by S3-compatible server.
	expectedMD5 := md5.Sum(finalData)
	expectedMD5Hex := hex.EncodeToString(expectedMD5[:])
	etag := cleanETag(resp.Header.Get("ETag"))
	if etag != "" && len(etag) == 32 && isLowerHex(strings.ToLower(etag)) {
		if !strings.EqualFold(etag, expectedMD5Hex) {
			return ResumableWriteResult{}, fmt.Errorf("cloudassets: s3 put ETag mismatch: got %q, want %q", etag, expectedMD5Hex)
		}
	}
	if etag == "" {
		etag = expectedMD5Hex
	}

	shaSum := sha256.Sum256(finalData)
	return ResumableWriteResult{
		UploadSessionID: sessID,
		ExternalID:      key,
		ExternalRev:     etag,
		SizeBytes:       int64(len(finalData)),
		SHA256:          hex.EncodeToString(shaSum[:]),
		Completed:       true,
		UpdatedAt:       a.nowFn().UTC(),
	}, nil
}

// ExportNative is not supported on raw object storage S3 backends.
func (a *S3Adapter) ExportNative(_ context.Context, _, _, targetFormat string) (ExportResult, error) {
	return ExportResult{}, fmt.Errorf("%w: s3 does not support native document export (%q)", ErrUnsupportedExport, targetFormat)
}

// ============================================================================
// AWS Signature Version 4 Implementation & Verification Helpers
// ============================================================================

// SignS3Request signs an HTTP request in-place using AWS Signature Version 4 for S3.
func SignS3Request(req *http.Request, payload []byte, accessKey, secretKey, sessionToken, region string, now time.Time) {
	if region == "" {
		region = "us-east-1"
	}
	amzDate := now.UTC().Format("20060102T150405Z")
	dateStamp := amzDate[:8]

	payloadHash := emptyPayloadSHA256
	if len(payload) > 0 {
		sum := sha256.Sum256(payload)
		payloadHash = hex.EncodeToString(sum[:])
	}

	if req.Host == "" && req.URL != nil {
		req.Host = req.URL.Host
	}
	req.Header.Set("X-Amz-Date", amzDate)
	req.Header.Set("X-Amz-Content-Sha256", payloadHash)
	if sessionToken != "" {
		req.Header.Set("X-Amz-Security-Token", sessionToken)
	}

	canonicalReq, signedHeaders := buildS3CanonicalRequest(req, payloadHash)
	credentialScope := fmt.Sprintf("%s/%s/%s/aws4_request", dateStamp, region, s3ServiceName)
	reqHash := sha256.Sum256([]byte(canonicalReq))
	stringToSign := fmt.Sprintf("AWS4-HMAC-SHA256\n%s\n%s\n%s",
		amzDate,
		credentialScope,
		hex.EncodeToString(reqHash[:]),
	)

	signingKey := deriveAWS4SigningKey(secretKey, dateStamp, region, s3ServiceName)
	sig := hex.EncodeToString(hmacSHA256(signingKey, []byte(stringToSign)))

	authHeader := fmt.Sprintf("AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s",
		accessKey, credentialScope, signedHeaders, sig)
	req.Header.Set("Authorization", authHeader)
}

// VerifyS3SigV4 verifies the AWS4-HMAC-SHA256 Authorization header on an incoming HTTP request.
func VerifyS3SigV4(req *http.Request, payload []byte, accessKey, secretKey, region string) error {
	auth := strings.TrimSpace(req.Header.Get("Authorization"))
	if !strings.HasPrefix(auth, "AWS4-HMAC-SHA256 ") {
		return fmt.Errorf("%w: missing AWS4-HMAC-SHA256 Authorization header", ErrAuthFailed)
	}
	amzDate := strings.TrimSpace(req.Header.Get("X-Amz-Date"))
	if len(amzDate) != 16 {
		return fmt.Errorf("%w: invalid X-Amz-Date header", ErrAuthFailed)
	}
	dateStamp := amzDate[:8]

	payloadHash := emptyPayloadSHA256
	if len(payload) > 0 {
		sum := sha256.Sum256(payload)
		payloadHash = hex.EncodeToString(sum[:])
	}
	if gotHash := strings.TrimSpace(req.Header.Get("X-Amz-Content-Sha256")); gotHash != "" && gotHash != payloadHash {
		return fmt.Errorf("%w: X-Amz-Content-Sha256 mismatch", ErrAuthFailed)
	}

	parts := strings.Split(strings.TrimPrefix(auth, "AWS4-HMAC-SHA256 "), ",")
	kv := make(map[string]string, len(parts))
	for _, p := range parts {
		k, v, ok := strings.Cut(strings.TrimSpace(p), "=")
		if ok {
			kv[strings.TrimSpace(k)] = strings.TrimSpace(v)
		}
	}
	expectedScope := fmt.Sprintf("%s/%s/%s/aws4_request", dateStamp, region, s3ServiceName)
	expectedCred := accessKey + "/" + expectedScope
	if kv["Credential"] != expectedCred {
		return fmt.Errorf("%w: credential mismatch: got %q, want %q", ErrAuthFailed, kv["Credential"], expectedCred)
	}

	signedHeaderList := strings.Split(kv["SignedHeaders"], ";")
	canonicalReq := buildS3CanonicalRequestWithHeaders(req, payloadHash, signedHeaderList)
	reqHash := sha256.Sum256([]byte(canonicalReq))
	stringToSign := fmt.Sprintf("AWS4-HMAC-SHA256\n%s\n%s\n%s",
		amzDate,
		expectedScope,
		hex.EncodeToString(reqHash[:]),
	)
	signingKey := deriveAWS4SigningKey(secretKey, dateStamp, region, s3ServiceName)
	expectedSig := hex.EncodeToString(hmacSHA256(signingKey, []byte(stringToSign)))
	if !hmac.Equal([]byte(kv["Signature"]), []byte(expectedSig)) {
		return fmt.Errorf("%w: sigv4 signature mismatch", ErrAuthFailed)
	}
	return nil
}

func (a *S3Adapter) signRequest(req *http.Request, payload []byte) {
	SignS3Request(req, payload, a.cfg.AccessKeyID, a.cfg.SecretAccessKey, a.cfg.SessionToken, a.cfg.Region, a.nowFn())
}

func buildS3CanonicalRequest(req *http.Request, payloadHash string) (string, string) {
	headerNames := []string{"host", "x-amz-content-sha256", "x-amz-date"}
	if req.Header.Get("X-Amz-Security-Token") != "" {
		headerNames = append(headerNames, "x-amz-security-token")
	}
	if req.Header.Get("Content-Type") != "" {
		headerNames = append(headerNames, "content-type")
	}
	if req.Header.Get("Range") != "" {
		headerNames = append(headerNames, "range")
	}
	sort.Strings(headerNames)
	return buildS3CanonicalRequestWithHeaders(req, payloadHash, headerNames), strings.Join(headerNames, ";")
}

func buildS3CanonicalRequestWithHeaders(req *http.Request, payloadHash string, signedHeaders []string) string {
	canonicalURI := awsCanonicalURI(req.URL.Path)
	canonicalQuery := awsCanonicalQuery(req.URL.Query())

	var canonicalHeaders strings.Builder
	for _, h := range signedHeaders {
		lh := strings.ToLower(strings.TrimSpace(h))
		var val string
		if lh == "host" {
			val = req.Host
			if val == "" && req.URL != nil {
				val = req.URL.Host
			}
		} else {
			vals := req.Header.Values(lh)
			cleaned := make([]string, 0, len(vals))
			for _, v := range vals {
				cleaned = append(cleaned, collapseSpaces(strings.TrimSpace(v)))
			}
			val = strings.Join(cleaned, ",")
		}
		canonicalHeaders.WriteString(lh)
		canonicalHeaders.WriteByte(':')
		canonicalHeaders.WriteString(strings.TrimSpace(val))
		canonicalHeaders.WriteByte('\n')
	}

	return fmt.Sprintf("%s\n%s\n%s\n%s\n%s\n%s",
		req.Method,
		canonicalURI,
		canonicalQuery,
		canonicalHeaders.String(),
		strings.Join(signedHeaders, ";"),
		payloadHash,
	)
}

func deriveAWS4SigningKey(secretKey, dateStamp, region, service string) []byte {
	kDate := hmacSHA256([]byte("AWS4"+secretKey), []byte(dateStamp))
	kRegion := hmacSHA256(kDate, []byte(region))
	kService := hmacSHA256(kRegion, []byte(service))
	return hmacSHA256(kService, []byte("aws4_request"))
}

func hmacSHA256(key, data []byte) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write(data)
	return mac.Sum(nil)
}

func awsCanonicalURI(rawPath string) string {
	if rawPath == "" {
		return "/"
	}
	segs := strings.Split(rawPath, "/")
	for i, seg := range segs {
		segs[i] = awsURIEncode(seg, false)
	}
	out := strings.Join(segs, "/")
	if !strings.HasPrefix(out, "/") {
		out = "/" + out
	}
	return out
}

func awsCanonicalQuery(q url.Values) string {
	if len(q) == 0 {
		return ""
	}
	type pair struct{ k, v string }
	pairs := make([]pair, 0, len(q))
	for k, vals := range q {
		ek := awsURIEncode(k, true)
		if len(vals) == 0 {
			pairs = append(pairs, pair{ek, ""})
			continue
		}
		for _, v := range vals {
			pairs = append(pairs, pair{ek, awsURIEncode(v, true)})
		}
	}
	sort.Slice(pairs, func(i, j int) bool {
		if pairs[i].k != pairs[j].k {
			return pairs[i].k < pairs[j].k
		}
		return pairs[i].v < pairs[j].v
	})
	var b strings.Builder
	for i, p := range pairs {
		if i > 0 {
			b.WriteByte('&')
		}
		b.WriteString(p.k)
		b.WriteByte('=')
		b.WriteString(p.v)
	}
	return b.String()
}

func awsURIEncode(s string, encodeSlash bool) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		isUnreserved := (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
			c == '-' || c == '_' || c == '.' || c == '~'
		if isUnreserved || (!encodeSlash && c == '/') {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

func collapseSpaces(s string) string {
	var b strings.Builder
	inSpace := false
	for i := 0; i < len(s); i++ {
		if s[i] == ' ' || s[i] == '\t' {
			if !inSpace {
				b.WriteByte(' ')
				inSpace = true
			}
			continue
		}
		inSpace = false
		b.WriteByte(s[i])
	}
	return b.String()
}

func (a *S3Adapter) resolveBucketAndPrefix(rootRef string) (string, string, error) {
	ref := strings.TrimSpace(rootRef)
	ref = strings.TrimPrefix(ref, "s3://")
	ref = strings.TrimPrefix(ref, "/")

	bucket := strings.TrimSpace(a.cfg.Bucket)
	prefix := strings.Trim(strings.TrimSpace(a.cfg.Prefix), "/")

	if ref != "" {
		if bucket == "" {
			if idx := strings.IndexByte(ref, '/'); idx >= 0 {
				bucket = ref[:idx]
				refPrefix := strings.Trim(ref[idx+1:], "/")
				if refPrefix != "" {
					prefix = joinCleanPath(prefix, refPrefix)
				}
			} else {
				bucket = ref
			}
		} else {
			// If rootRef begins with "<bucket>/...", strip the redundant bucket prefix.
			if ref == bucket {
				// bucket already matches
			} else if strings.HasPrefix(ref, bucket+"/") {
				refPrefix := strings.Trim(strings.TrimPrefix(ref, bucket+"/"), "/")
				if refPrefix != "" {
					prefix = joinCleanPath(prefix, refPrefix)
				}
			} else {
				prefix = joinCleanPath(prefix, ref)
			}
		}
	}

	if bucket == "" {
		return "", "", fmt.Errorf("%w: s3 bucket is required (via config.bucket or root_ref)", ErrInvalidInput)
	}
	if prefix != "" && !strings.HasSuffix(prefix, "/") {
		prefix += "/"
	}
	return bucket, prefix, nil
}

func (a *S3Adapter) resolveObjectKey(prefix, externalID string) string {
	key := strings.TrimPrefix(strings.TrimSpace(externalID), "/")
	if key == "" {
		return ""
	}
	if prefix != "" && !strings.HasPrefix(key, prefix) {
		return prefix + key
	}
	return key
}

func (a *S3Adapter) buildObjectURL(bucket, key string, query url.Values) (string, error) {
	u := *a.baseURL
	basePath := strings.TrimRight(u.Path, "/")
	cleanKey := strings.TrimPrefix(key, "/")

	if a.usePathStyle {
		if cleanKey != "" {
			u.Path = basePath + "/" + bucket + "/" + cleanKey
		} else {
			u.Path = basePath + "/" + bucket
		}
	} else {
		host := u.Hostname()
		port := u.Port()
		vhost := bucket + "." + host
		if port != "" {
			u.Host = net.JoinHostPort(vhost, port)
		} else {
			u.Host = vhost
		}
		if cleanKey != "" {
			u.Path = basePath + "/" + cleanKey
		} else {
			u.Path = basePath + "/"
		}
	}

	if len(query) > 0 {
		u.RawQuery = query.Encode()
	} else {
		u.RawQuery = ""
	}
	return u.String(), nil
}

// ============================================================================
// Shared Small Helpers for Cloud Adapters
// ============================================================================

func cleanETag(raw string) string {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(s, "W/")
	return strings.Trim(s, `"`)
}

func parseRemoteTime(raw string) time.Time {
	s := strings.TrimSpace(raw)
	if s == "" {
		return time.Time{}
	}
	if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
		return t.UTC()
	}
	if t, err := time.Parse(time.RFC3339, s); err == nil {
		return t.UTC()
	}
	if t, err := http.ParseTime(s); err == nil {
		return t.UTC()
	}
	if secs, err := strconv.ParseInt(s, 10, 64); err == nil && secs > 0 {
		return time.Unix(secs, 0).UTC()
	}
	return time.Time{}
}

func sliceRangeBytes(data []byte, offset, length int64) []byte {
	total := int64(len(data))
	if offset >= total {
		return []byte{}
	}
	end := total
	if length > 0 && offset+length < end {
		end = offset + length
	}
	out := make([]byte, end-offset)
	copy(out, data[offset:end])
	return out
}

func joinCleanPath(parts ...string) string {
	var clean []string
	for _, p := range parts {
		trimmed := strings.Trim(strings.TrimSpace(p), "/")
		if trimmed != "" {
			clean = append(clean, trimmed)
		}
	}
	if len(clean) == 0 {
		return ""
	}
	return path.Clean(strings.Join(clean, "/"))
}

func sanitizeEndpoint(u *url.URL) string {
	if u == nil {
		return ""
	}
	return u.Scheme + "://" + u.Host
}

func isLowerHex(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}
