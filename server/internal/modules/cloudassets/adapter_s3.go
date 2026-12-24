package cloudassets

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/md5"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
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

	"github.com/aws/aws-sdk-go-v2/aws"
	awsmiddleware "github.com/aws/aws-sdk-go-v2/aws/middleware"
	v4 "github.com/aws/aws-sdk-go-v2/aws/signer/v4"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	s3types "github.com/aws/aws-sdk-go-v2/service/s3/types"
	smithyhttp "github.com/aws/smithy-go/transport/http"

	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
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
// Shared SSRF Endpoint Guard (delegates to internal/platform/netsec)
// ============================================================================

type endpointSSRFOptions struct {
	AllowLoopback   bool
	AllowPrivateLAN bool
	LookupIP        func(ctx context.Context, host string) ([]net.IP, error)
}

func (o endpointSSRFOptions) toNetsecPolicy() netsec.Policy {
	p := netsec.Policy{
		AllowLoopback:   o.AllowLoopback,
		AllowPrivateLAN: o.AllowPrivateLAN,
	}
	if o.LookupIP != nil {
		p.LookupNetIP = func(ctx context.Context, _, host string) ([]netip.Addr, error) {
			ips, err := o.LookupIP(ctx, host)
			if err != nil {
				return nil, err
			}
			out := make([]netip.Addr, 0, len(ips))
			for _, ip := range ips {
				if addr, ok := netip.AddrFromSlice(ip); ok {
					out = append(out, addr.Unmap())
				}
			}
			return out, nil
		}
	}
	return p
}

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
	policy := opts.toNetsecPolicy()
	parsed, err := policy.ValidateURL(trimmed)
	if err != nil {
		if errors.Is(err, netsec.ErrSSRFBlocked) {
			return nil, fmt.Errorf("%w: %v", ErrSSRFBlocked, err)
		}
		if u, uErr := url.Parse(trimmed); uErr == nil && u.Scheme != "" {
			scheme := strings.ToLower(u.Scheme)
			if scheme != "http" && scheme != "https" {
				return nil, fmt.Errorf("%w: unsupported scheme %q (only http/https allowed)", ErrSSRFBlocked, u.Scheme)
			}
			if strings.TrimSpace(u.Hostname()) == "" {
				return nil, fmt.Errorf("%w: endpoint host is required", ErrSSRFBlocked)
			}
		}
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}

	// Pre-flight DNS validation when hostname is not an IP literal.
	hostLower := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(parsed.Hostname()), "."))
	if _, ok := netsec.ParseIPOrObfuscated(hostLower); !ok && !netsec.IsLoopbackHost(hostLower) {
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
		if ips, lErr := lookup(resolveCtx, hostLower); lErr == nil {
			for _, ip := range ips {
				if addr, ok := netip.AddrFromSlice(ip); ok {
					if vErr := policy.ValidateAddr(addr); vErr != nil {
						return nil, fmt.Errorf("%w: host %q resolved to %s: %v", ErrSSRFBlocked, parsed.Hostname(), addr.Unmap(), vErr)
					}
				}
			}
		}
	}
	return parsed, nil
}

func newSSRFSafeTransport(opts endpointSSRFOptions) *http.Transport {
	policy := opts.toNetsecPolicy()
	tr := netsec.NewSafeTransport(policy)
	tr.MaxIdleConns = 32
	tr.IdleConnTimeout = 60 * time.Second
	baseDial := tr.DialContext
	tr.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		conn, err := baseDial(ctx, network, address)
		if err != nil && errors.Is(err, netsec.ErrSSRFBlocked) {
			return nil, fmt.Errorf("%w: %v", ErrSSRFBlocked, err)
		}
		return conn, err
	}
	return tr
}

func newSSRFSafeHTTPClient(timeout time.Duration, opts endpointSSRFOptions) *http.Client {
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	return &http.Client{
		Timeout:   timeout,
		Transport: newSSRFSafeTransport(opts),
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
// AWS SDK Go v2 S3 / RustFS / SeaweedFS / MinIO / R2 / COS / OSS Adapter
// ============================================================================

const (
	emptyPayloadSHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
	s3ServiceName      = "s3"
	// DefaultS3MultipartPartBytes is the S3/RustFS minimum non-final part size (5 MiB).
	DefaultS3MultipartPartBytes int64 = 5 * 1024 * 1024
)

// S3Config configures the S3-compatible ProviderAdapter backed by aws-sdk-go-v2/service/s3.
type S3Config struct {
	Endpoint               string           `json:"endpoint"`
	Region                 string           `json:"region,omitempty"`
	Bucket                 string           `json:"bucket,omitempty"`
	Prefix                 string           `json:"prefix,omitempty"`
	AccessKeyID            string           `json:"access_key_id"`
	SecretAccessKey        string           `json:"secret_access_key"`
	SessionToken           string           `json:"session_token,omitempty"`
	UsePathStyle           *bool            `json:"use_path_style,omitempty"`
	AllowLoopback          bool             `json:"allow_loopback,omitempty"`
	AllowPrivateLAN        bool             `json:"allow_private_lan,omitempty"`
	MultipartPartSizeBytes int64            `json:"multipart_part_size_bytes,omitempty"`
	HTTPClient             *http.Client                                             `json:"-"`
	Now                    func() time.Time                                         `json:"-"`
	lookupIP               func(ctx context.Context, host string) ([]net.IP, error) // package-private deterministic DNS hook for unit tests
}

var (
	_ ProviderAdapter  = (*S3Adapter)(nil)
	_ ConnectionTester = (*S3Adapter)(nil)
)

type s3UploadSession struct {
	mu            sync.Mutex
	id            string
	rootRef       string
	bucket        string
	relPath       string
	externalID    string
	mimeType      string
	uploadID      string // S3 Multipart UploadId (empty until first full part flushes)
	partNumber    int32
	parts         []s3types.CompletedPart
	pending       []byte    // Bounded strictly to < partSizeBytes; flushed as S3 parts immediately
	receivedBytes int64     // Total contiguous bytes received so far
	shaHasher     hash.Hash // Incremental full-object SHA-256 without retaining full payload
	updatedAt     time.Time
}

// S3Adapter implements ProviderAdapter and ConnectionTester using aws-sdk-go-v2/service/s3
// with static credentials and an SSRF-safe netsec HTTPClient.
// Compatible with AWS S3, RustFS, MinIO, SeaweedFS, Cloudflare R2, Tencent COS, and Aliyun OSS.
type S3Adapter struct {
	cfg           S3Config
	baseURL       *url.URL
	usePathStyle  bool
	partSizeBytes int64
	httpClient    *http.Client
	s3Client      *s3.Client
	nowFn         func() time.Time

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
		LookupIP:        cfg.lookupIP,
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

	baseEndpoint := strings.TrimRight(parsedURL.String(), "/")
	s3Client := s3.New(s3.Options{
		Region:                     cfg.Region,
		BaseEndpoint:               aws.String(baseEndpoint),
		UsePathStyle:               usePathStyle,
		Credentials:                credentials.NewStaticCredentialsProvider(cfg.AccessKeyID, cfg.SecretAccessKey, cfg.SessionToken),
		HTTPClient:                 client,
		RetryMaxAttempts:           1,
		RequestChecksumCalculation: aws.RequestChecksumCalculationWhenRequired,
		ResponseChecksumValidation: aws.ResponseChecksumValidationWhenRequired,
	})

	partSize := cfg.MultipartPartSizeBytes
	if partSize <= 0 {
		partSize = DefaultS3MultipartPartBytes
	}

	return &S3Adapter{
		cfg:           cfg,
		baseURL:       parsedURL,
		usePathStyle:  usePathStyle,
		partSizeBytes: partSize,
		httpClient:    client,
		s3Client:      s3Client,
		nowFn:         nowFn,
		sessions:      make(map[string]*s3UploadSession),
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

	_, err = a.s3Client.HeadBucket(ctx, &s3.HeadBucketInput{
		Bucket: aws.String(bucket),
	})
	latency := time.Since(started).Milliseconds()
	checkedAt := time.Now().UTC()
	if err == nil {
		return &ConnectionTestResult{
			Provider:  ProviderS3,
			OK:        true,
			LatencyMS: latency,
			Endpoint:  sanitizeEndpoint(a.baseURL),
			Message:   fmt.Sprintf("connected to s3 bucket %q", bucket),
			CheckedAt: checkedAt,
		}, nil
	}

	mappedErr := mapS3Error("s3 head bucket", bucket, err)
	return &ConnectionTestResult{
		Provider:  ProviderS3,
		OK:        false,
		LatencyMS: latency,
		Endpoint:  sanitizeEndpoint(a.baseURL),
		Message:   mappedErr.Error(),
		CheckedAt: checkedAt,
	}, mappedErr
}

// ListDelta lists objects via S3 ListObjectsV2 with continuation-token pagination support.
func (a *S3Adapter) ListDelta(ctx context.Context, rootRef string, cursor map[string]any) (DeltaPage, error) {
	bucket, prefix, err := a.resolveBucketAndPrefix(rootRef)
	if err != nil {
		return DeltaPage{}, err
	}

	input := &s3.ListObjectsV2Input{
		Bucket:  aws.String(bucket),
		MaxKeys: aws.Int32(1000),
	}
	if prefix != "" {
		input.Prefix = aws.String(prefix)
	}
	if cursor != nil {
		if token := strings.TrimSpace(stringFromMap(cursor, "continuation_token")); token != "" {
			input.ContinuationToken = aws.String(token)
		}
	}

	out, err := a.s3Client.ListObjectsV2(ctx, input)
	if err != nil {
		return DeltaPage{}, mapS3Error("s3 list", bucket, err)
	}

	items := make([]RemoteItem, 0, len(out.Contents))
	var maxMod time.Time
	for _, obj := range out.Contents {
		key := aws.ToString(obj.Key)
		isDir := strings.HasSuffix(key, "/")
		rel := strings.TrimPrefix(key, prefix)
		rel = strings.TrimPrefix(rel, "/")
		if rel == "" && isDir {
			continue
		}
		var modTime time.Time
		if obj.LastModified != nil {
			modTime = obj.LastModified.UTC()
			if modTime.After(maxMod) {
				maxMod = modTime
			}
		}
		etag := cleanETag(aws.ToString(obj.ETag))
		items = append(items, RemoteItem{
			ExternalID:  key,
			ExternalRev: etag,
			RelPath:     strings.TrimSuffix(rel, "/"),
			SizeBytes:   aws.ToInt64(obj.Size),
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
	nextToken := strings.TrimSpace(aws.ToString(out.NextContinuationToken))
	hasMore := aws.ToBool(out.IsTruncated) && nextToken != ""
	if hasMore {
		nextCursor["continuation_token"] = nextToken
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

	out, err := a.s3Client.HeadObject(ctx, &s3.HeadObjectInput{
		Bucket: aws.String(bucket),
		Key:    aws.String(key),
	})
	if err != nil {
		if status, ok := s3HTTPStatus(err); ok && status == http.StatusNotFound {
			return RemoteItem{}, ErrNotFound
		}
		return RemoteItem{}, mapS3Error("s3 stat", bucket, err)
	}

	etag := cleanETag(aws.ToString(out.ETag))
	var modTime time.Time
	if out.LastModified != nil {
		modTime = out.LastModified.UTC()
	}
	mimeType := strings.TrimSpace(aws.ToString(out.ContentType))
	if mimeType == "" {
		mimeType = "application/octet-stream"
	}
	rel := strings.TrimPrefix(strings.TrimPrefix(key, prefix), "/")

	return RemoteItem{
		ExternalID:  key,
		ExternalRev: etag,
		RelPath:     rel,
		SizeBytes:   aws.ToInt64(out.ContentLength),
		SHA256:      strings.TrimSpace(aws.ToString(out.ChecksumSHA256)),
		MimeType:    mimeType,
		ModifiedAt:  modTime,
		Metadata: map[string]any{
			"provider": ProviderS3,
			"bucket":   bucket,
			"etag":     etag,
		},
	}, nil
}

// RangeRead performs a SigV4-signed GET request with optional Range header (`bytes=start-end`).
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

	input := &s3.GetObjectInput{
		Bucket: aws.String(bucket),
		Key:    aws.String(key),
	}
	if length > 0 {
		input.Range = aws.String(fmt.Sprintf("bytes=%d-%d", offset, offset+length-1))
	} else if offset > 0 {
		input.Range = aws.String(fmt.Sprintf("bytes=%d-", offset))
	}

	out, err := a.s3Client.GetObject(ctx, input)
	if err != nil {
		if status, ok := s3HTTPStatus(err); ok {
			switch status {
			case http.StatusNotFound:
				return nil, ErrNotFound
			case http.StatusRequestedRangeNotSatisfiable:
				return []byte{}, nil
			}
		}
		return nil, mapS3Error("s3 get", bucket, err)
	}
	defer out.Body.Close()

	data, err := io.ReadAll(out.Body)
	if err != nil {
		return nil, fmt.Errorf("cloudassets: s3 read body: %w", err)
	}

	statusCode := http.StatusOK
	if rawResp, ok := awsmiddleware.GetRawResponse(out.ResultMetadata).(*smithyhttp.Response); ok && rawResp != nil {
		statusCode = rawResp.StatusCode
	}
	if statusCode == http.StatusOK && (offset > 0 || length > 0) {
		return sliceRangeBytes(data, offset, length), nil
	}
	return data, nil
}

// ResumableWrite streams multi-chunk uploads with bounded O(partSize) memory.
//   - Small objects (< MultipartPartSizeBytes when Final=true and not yet promoted) commit via single PutObject with MD5 ETag verification.
//   - Large objects (>= MultipartPartSizeBytes) automatically promote to S3 Multipart Upload
//     (CreateMultipartUpload -> UploadPart -> CompleteMultipartUpload), flushing each full part
//     immediately and aborting remote multipart state via AbortMultipartUpload on any failure.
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

	now := a.nowFn().UTC()

	a.mu.Lock()
	sessID := strings.TrimSpace(req.UploadSessionID)
	var sess *s3UploadSession
	if sessID != "" {
		sess = a.sessions[sessID]
	}
	if sess == nil {
		a.seq++
		if sessID == "" {
			sessID = fmt.Sprintf("up-s3-%d", a.seq)
		}
		mimeType := strings.TrimSpace(req.MimeType)
		if mimeType == "" {
			mimeType = "application/octet-stream"
		}
		sess = &s3UploadSession{
			id:         sessID,
			rootRef:    rootRef,
			bucket:     bucket,
			relPath:    cleanRel,
			externalID: key,
			mimeType:   mimeType,
			shaHasher:  sha256.New(),
			updatedAt:  now,
		}
		a.sessions[sessID] = sess
	}
	a.mu.Unlock()

	sess.mu.Lock()
	defer sess.mu.Unlock()

	if sess.externalID != "" {
		key = sess.externalID
	}
	if sess.bucket != "" {
		bucket = sess.bucket
	}

	if req.ChunkOffset != sess.receivedBytes {
		return ResumableWriteResult{}, fmt.Errorf(
			"%w: non-contiguous chunk_offset=%d (expected %d)",
			ErrInvalidInput, req.ChunkOffset, sess.receivedBytes,
		)
	}

	if len(req.Data) > 0 {
		_, _ = sess.shaHasher.Write(req.Data)
		sess.pending = append(sess.pending, req.Data...)
		sess.receivedBytes += int64(len(req.Data))
	}
	sess.updatedAt = now

	// Helper to abort and remove session on irrecoverable multipart failure.
	abortSession := func() {
		if sess.uploadID != "" {
			abortCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
			defer cancel()
			_, _ = a.s3Client.AbortMultipartUpload(abortCtx, &s3.AbortMultipartUploadInput{
				Bucket:   aws.String(bucket),
				Key:      aws.String(key),
				UploadId: aws.String(sess.uploadID),
			})
		}
		a.deleteSession(sess.id)
		sess.pending = nil
		sess.parts = nil
	}

	// Flush full parts while pending reaches partSizeBytes.
	// Note: when Final=true and uploadID=="" and len(pending) < partSizeBytes, we skip multipart
	// and use single-request PutObject below. When len(pending) >= partSizeBytes (even on Final=true
	// with multiple parts), streaming via multipart keeps memory bounded and avoids huge PutObject.
	shouldPromoteToMultipart := sess.uploadID != "" ||
		int64(len(sess.pending)) > a.partSizeBytes ||
		(!req.Final && int64(len(sess.pending)) >= a.partSizeBytes)

	if shouldPromoteToMultipart {
		if sess.uploadID == "" {
			createOut, createErr := a.s3Client.CreateMultipartUpload(ctx, &s3.CreateMultipartUploadInput{
				Bucket:      aws.String(bucket),
				Key:         aws.String(key),
				ContentType: aws.String(sess.mimeType),
			})
			if createErr != nil {
				a.deleteSession(sess.id)
				return ResumableWriteResult{}, mapS3Error("s3 create multipart upload", bucket, createErr)
			}
			uploadID := strings.TrimSpace(aws.ToString(createOut.UploadId))
			if uploadID == "" {
				a.deleteSession(sess.id)
				return ResumableWriteResult{}, fmt.Errorf("cloudassets: s3 create multipart upload returned empty upload_id")
			}
			sess.uploadID = uploadID
		}

		for int64(len(sess.pending)) >= a.partSizeBytes {
			partBytes := sess.pending[:a.partSizeBytes]
			if err := a.uploadPartLocked(ctx, sess, bucket, key, partBytes); err != nil {
				abortSession()
				return ResumableWriteResult{}, err
			}
			// Re-slice and shrink backing array when drained so memory stays O(partSizeBytes).
			rem := len(sess.pending) - int(a.partSizeBytes)
			if rem == 0 {
				sess.pending = nil
			} else {
				next := make([]byte, rem)
				copy(next, sess.pending[a.partSizeBytes:])
				sess.pending = next
			}
		}
	}

	if !req.Final {
		return ResumableWriteResult{
			UploadSessionID: sess.id,
			ExternalID:      key,
			SizeBytes:       sess.receivedBytes,
			Completed:       false,
			UpdatedAt:       now,
		}, nil
	}

	// Final=true: either finalize multipart upload or execute single-part PutObject.
	if sess.uploadID != "" {
		if len(sess.pending) > 0 {
			if err := a.uploadPartLocked(ctx, sess, bucket, key, sess.pending); err != nil {
				abortSession()
				return ResumableWriteResult{}, err
			}
			sess.pending = nil
		}

		sort.Slice(sess.parts, func(i, j int) bool {
			return aws.ToInt32(sess.parts[i].PartNumber) < aws.ToInt32(sess.parts[j].PartNumber)
		})
		compOut, compErr := a.s3Client.CompleteMultipartUpload(ctx, &s3.CompleteMultipartUploadInput{
			Bucket:   aws.String(bucket),
			Key:      aws.String(key),
			UploadId: aws.String(sess.uploadID),
			MultipartUpload: &s3types.CompletedMultipartUpload{
				Parts: sess.parts,
			},
		})
		if compErr != nil {
			abortSession()
			return ResumableWriteResult{}, mapS3Error("s3 complete multipart upload", bucket, compErr)
		}

		etag := cleanETag(aws.ToString(compOut.ETag))
		shaHex := hex.EncodeToString(sess.shaHasher.Sum(nil))
		totalSize := sess.receivedBytes
		a.deleteSession(sess.id)

		return ResumableWriteResult{
			UploadSessionID: sess.id,
			ExternalID:      key,
			ExternalRev:     etag,
			SizeBytes:       totalSize,
			SHA256:          shaHex,
			Completed:       true,
			UpdatedAt:       a.nowFn().UTC(),
		}, nil
	}

	// Single-part PutObject fast path for small objects (< partSizeBytes).
	finalData := sess.pending
	sess.pending = nil
	shaHex := hex.EncodeToString(sess.shaHasher.Sum(nil))
	totalSize := sess.receivedBytes
	a.deleteSession(sess.id)

	out, err := a.s3Client.PutObject(ctx, &s3.PutObjectInput{
		Bucket:        aws.String(bucket),
		Key:           aws.String(key),
		Body:          bytes.NewReader(finalData),
		ContentLength: aws.Int64(int64(len(finalData))),
		ContentType:   aws.String(sess.mimeType),
	})
	if err != nil {
		return ResumableWriteResult{}, mapS3Error("s3 put", bucket, err)
	}

	// Verify single-part MD5 ETag when returned by S3-compatible server.
	expectedMD5 := md5.Sum(finalData)
	expectedMD5Hex := hex.EncodeToString(expectedMD5[:])
	etag := cleanETag(aws.ToString(out.ETag))
	if etag != "" && len(etag) == 32 && isLowerHex(strings.ToLower(etag)) {
		if !strings.EqualFold(etag, expectedMD5Hex) {
			return ResumableWriteResult{}, fmt.Errorf("cloudassets: s3 put ETag mismatch: got %q, want %q", etag, expectedMD5Hex)
		}
	}
	if etag == "" {
		etag = expectedMD5Hex
	}

	return ResumableWriteResult{
		UploadSessionID: sess.id,
		ExternalID:      key,
		ExternalRev:     etag,
		SizeBytes:       totalSize,
		SHA256:          shaHex,
		Completed:       true,
		UpdatedAt:       a.nowFn().UTC(),
	}, nil
}

// AbortUpload cancels an active upload session, calling S3 AbortMultipartUpload if promoted.
func (a *S3Adapter) AbortUpload(ctx context.Context, uploadSessionID string) error {
	sessID := strings.TrimSpace(uploadSessionID)
	if sessID == "" {
		return nil
	}
	a.mu.Lock()
	sess := a.sessions[sessID]
	delete(a.sessions, sessID)
	a.mu.Unlock()
	if sess == nil {
		return nil
	}
	sess.mu.Lock()
	defer sess.mu.Unlock()
	sess.pending = nil
	sess.parts = nil
	if sess.uploadID == "" {
		return nil
	}
	_, err := a.s3Client.AbortMultipartUpload(ctx, &s3.AbortMultipartUploadInput{
		Bucket:   aws.String(sess.bucket),
		Key:      aws.String(sess.externalID),
		UploadId: aws.String(sess.uploadID),
	})
	if err != nil {
		return mapS3Error("s3 abort multipart upload", sess.bucket, err)
	}
	return nil
}

func (a *S3Adapter) uploadPartLocked(ctx context.Context, sess *s3UploadSession, bucket, key string, data []byte) error {
	nextPart := sess.partNumber + 1
	out, err := a.s3Client.UploadPart(ctx, &s3.UploadPartInput{
		Bucket:        aws.String(bucket),
		Key:           aws.String(key),
		UploadId:      aws.String(sess.uploadID),
		PartNumber:    aws.Int32(nextPart),
		Body:          bytes.NewReader(data),
		ContentLength: aws.Int64(int64(len(data))),
	})
	if err != nil {
		return mapS3Error("s3 upload part", bucket, err)
	}

	expectedMD5 := md5.Sum(data)
	expectedMD5Hex := hex.EncodeToString(expectedMD5[:])
	etag := cleanETag(aws.ToString(out.ETag))
	if etag != "" && len(etag) == 32 && isLowerHex(strings.ToLower(etag)) {
		if !strings.EqualFold(etag, expectedMD5Hex) {
			return fmt.Errorf("cloudassets: s3 upload part %d ETag mismatch: got %q, want %q", nextPart, etag, expectedMD5Hex)
		}
	}
	if etag == "" {
		etag = expectedMD5Hex
	}

	sess.partNumber = nextPart
	sess.parts = append(sess.parts, s3types.CompletedPart{
		PartNumber: aws.Int32(nextPart),
		ETag:       aws.String(`"` + etag + `"`),
	})
	return nil
}

func (a *S3Adapter) deleteSession(sessID string) {
	a.mu.Lock()
	delete(a.sessions, sessID)
	a.mu.Unlock()
}

// ExportNative is not supported on raw object storage S3 backends.
func (a *S3Adapter) ExportNative(_ context.Context, _, _, targetFormat string) (ExportResult, error) {
	return ExportResult{}, fmt.Errorf("%w: s3 does not support native document export (%q)", ErrUnsupportedExport, targetFormat)
}

func s3HTTPStatus(err error) (int, bool) {
	var respErr *smithyhttp.ResponseError
	if errors.As(err, &respErr) {
		return respErr.HTTPStatusCode(), true
	}
	return 0, false
}

func mapS3Error(op, bucket string, err error) error {
	if errors.Is(err, ErrSSRFBlocked) || errors.Is(err, netsec.ErrSSRFBlocked) {
		return fmt.Errorf("%w: %v", ErrSSRFBlocked, err)
	}
	if status, ok := s3HTTPStatus(err); ok {
		switch status {
		case http.StatusUnauthorized, http.StatusForbidden:
			return fmt.Errorf("%w: %s bucket %q returned HTTP %d", ErrAuthFailed, op, bucket, status)
		case http.StatusNotFound:
			return fmt.Errorf("%w: %s bucket %q not found", ErrNotFound, op, bucket)
		default:
			return fmt.Errorf("cloudassets: %s returned HTTP %d", op, status)
		}
	}
	return fmt.Errorf("cloudassets: %s: %w", op, err)
}

// VerifyS3SigV4 verifies the AWS4-HMAC-SHA256 Authorization header on an incoming HTTP request
// by delegating canonical signing to aws-sdk-go-v2/aws/signer/v4.
func VerifyS3SigV4(req *http.Request, payload []byte, accessKey, secretKey, region string) error {
	auth := strings.TrimSpace(req.Header.Get("Authorization"))
	if !strings.HasPrefix(auth, "AWS4-HMAC-SHA256 ") {
		return fmt.Errorf("%w: missing AWS4-HMAC-SHA256 Authorization header", ErrAuthFailed)
	}
	amzDate := strings.TrimSpace(req.Header.Get("X-Amz-Date"))
	signTime, err := time.Parse("20060102T150405Z", amzDate)
	if err != nil {
		return fmt.Errorf("%w: invalid X-Amz-Date header", ErrAuthFailed)
	}
	dateStamp := amzDate[:8]

	payloadHash := emptyPayloadSHA256
	if len(payload) > 0 {
		sum := sha256.Sum256(payload)
		payloadHash = hex.EncodeToString(sum[:])
	}
	signedPayloadHash := payloadHash
	if gotHash := strings.TrimSpace(req.Header.Get("X-Amz-Content-Sha256")); gotHash != "" {
		if gotHash == "UNSIGNED-PAYLOAD" {
			signedPayloadHash = gotHash
		} else if gotHash != payloadHash {
			return fmt.Errorf("%w: X-Amz-Content-Sha256 mismatch", ErrAuthFailed)
		}
	}

	kv := parseSigV4AuthParams(strings.TrimPrefix(auth, "AWS4-HMAC-SHA256 "))
	expectedScope := fmt.Sprintf("%s/%s/%s/aws4_request", dateStamp, region, s3ServiceName)
	expectedCred := accessKey + "/" + expectedScope
	if kv["Credential"] != expectedCred {
		return fmt.Errorf("%w: credential mismatch: got %q, want %q", ErrAuthFailed, kv["Credential"], expectedCred)
	}

	cloneURL := *req.URL
	clone := &http.Request{
		Method: req.Method,
		URL:    &cloneURL,
		Host:   req.Host,
		Header: make(http.Header),
	}
	if clone.Host == "" && req.URL != nil {
		clone.Host = req.URL.Host
	}
	for _, h := range strings.Split(kv["SignedHeaders"], ";") {
		lh := strings.ToLower(strings.TrimSpace(h))
		if lh == "" || lh == "host" {
			continue
		}
		if lh == "content-length" {
			clone.ContentLength = req.ContentLength
		}
		for _, v := range req.Header.Values(lh) {
			clone.Header.Add(lh, v)
		}
	}

	signer := v4.NewSigner(func(o *v4.SignerOptions) {
		o.DisableURIPathEscaping = true
	})
	creds := aws.Credentials{
		AccessKeyID:     accessKey,
		SecretAccessKey: secretKey,
		SessionToken:    req.Header.Get("X-Amz-Security-Token"),
	}
	if err := signer.SignHTTP(context.Background(), creds, clone, signedPayloadHash, s3ServiceName, region, signTime); err != nil {
		return fmt.Errorf("%w: sigv4 verify sign failed: %v", ErrAuthFailed, err)
	}

	expectedKV := parseSigV4AuthParams(strings.TrimPrefix(clone.Header.Get("Authorization"), "AWS4-HMAC-SHA256 "))
	if !hmac.Equal([]byte(kv["Signature"]), []byte(expectedKV["Signature"])) {
		return fmt.Errorf("%w: sigv4 signature mismatch", ErrAuthFailed)
	}
	return nil
}

func parseSigV4AuthParams(raw string) map[string]string {
	parts := strings.Split(raw, ",")
	kv := make(map[string]string, len(parts))
	for _, p := range parts {
		if k, v, ok := strings.Cut(strings.TrimSpace(p), "="); ok {
			kv[strings.TrimSpace(k)] = strings.TrimSpace(v)
		}
	}
	return kv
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
