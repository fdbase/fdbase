package cloudassets

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"strings"
	"sync"
	"time"

	"github.com/studio-b12/gowebdav"

	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
)

// WebDAVConfig configures the real HTTP WebDAV ProviderAdapter.
type WebDAVConfig struct {
	Endpoint        string           `json:"endpoint"`
	BasePath        string           `json:"base_path,omitempty"`
	Username        string           `json:"username,omitempty"`
	Password        string           `json:"password,omitempty"`
	BearerToken     string           `json:"bearer_token,omitempty"`
	AllowLoopback   bool             `json:"allow_loopback,omitempty"`
	AllowPrivateLAN bool             `json:"allow_private_lan,omitempty"`
	HTTPClient      *http.Client     `json:"-"`
	Now             func() time.Time `json:"-"`
}

var (
	_ ProviderAdapter  = (*WebDAVAdapter)(nil)
	_ ConnectionTester = (*WebDAVAdapter)(nil)
)

type webdavUploadSession struct {
	id         string
	relPath    string
	externalID string
	mimeType   string
	tmpFile    *os.File
	tmpPath    string
	size       int64
}

// WebDAVAdapter implements ProviderAdapter and ConnectionTester over standard RFC 4918 WebDAV
// using github.com/studio-b12/gowebdav backed by a netsec SSRF-safe http.Transport and
// disk-spooled streaming uploads (WriteStream) with zero whole-file RAM buffering.
type WebDAVAdapter struct {
	cfg           WebDAVConfig
	baseURL       *url.URL
	ssrfOpts      endpointSSRFOptions
	baseTransport http.RoundTripper
	timeout       time.Duration
	customClient  bool
	nowFn         func() time.Time

	mu       sync.Mutex
	seq      int64
	sessions map[string]*webdavUploadSession
}

// NewWebDAVAdapter validates cfg (including SSRF checks) and constructs a WebDAVAdapter.
func NewWebDAVAdapter(cfg WebDAVConfig) (*WebDAVAdapter, error) {
	ssrfOpts := endpointSSRFOptions{
		AllowLoopback:   cfg.AllowLoopback,
		AllowPrivateLAN: cfg.AllowPrivateLAN,
	}
	parsedURL, err := validateEndpointURL(cfg.Endpoint, ssrfOpts)
	if err != nil {
		return nil, err
	}

	timeout := 30 * time.Second
	var baseTransport http.RoundTripper
	customClient := false
	if cfg.HTTPClient != nil {
		customClient = true
		if cfg.HTTPClient.Timeout > 0 {
			timeout = cfg.HTTPClient.Timeout
		}
		if cfg.HTTPClient.Transport != nil {
			baseTransport = cfg.HTTPClient.Transport
		} else {
			baseTransport = http.DefaultTransport
		}
	} else {
		baseTransport = newSSRFSafeTransport(ssrfOpts)
	}

	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}

	return &WebDAVAdapter{
		cfg:           cfg,
		baseURL:       parsedURL,
		ssrfOpts:      ssrfOpts,
		baseTransport: baseTransport,
		timeout:       timeout,
		customClient:  customClient,
		nowFn:         nowFn,
		sessions:      make(map[string]*webdavUploadSession),
	}, nil
}

// Provider returns ProviderWebDAV ("webdav").
func (a *WebDAVAdapter) Provider() string { return ProviderWebDAV }

// webdavStaticAuth implements gowebdav.Authenticator for preemptive Bearer / Basic auth
// without extra round-trips or body buffering.
type webdavStaticAuth struct {
	bearer   string
	username string
	password string
}

func (auth *webdavStaticAuth) Authorize(_ *http.Client, rq *http.Request, _ string) error {
	if auth.bearer != "" {
		rq.Header.Set("Authorization", "Bearer "+auth.bearer)
		return nil
	}
	if auth.username != "" {
		rq.SetBasicAuth(auth.username, auth.password)
	}
	return nil
}

func (auth *webdavStaticAuth) Verify(_ *http.Client, rs *http.Response, itemPath string) (bool, error) {
	if rs.StatusCode == http.StatusUnauthorized || rs.StatusCode == http.StatusForbidden {
		return false, gowebdav.NewPathError("Authorize", itemPath, rs.StatusCode)
	}
	return false, nil
}

func (auth *webdavStaticAuth) Clone() gowebdav.Authenticator { return auth }
func (auth *webdavStaticAuth) Close() error                  { return nil }

// webdavRoundTripper attaches request context, enforces SSRF checks on redirects, injects
// per-request Content-Type on PUT, and captures response metadata (ETag / StatusCode).
type webdavRoundTripper struct {
	ctx             context.Context
	base            http.RoundTripper
	ssrfOpts        endpointSSRFOptions
	enforceRedirect bool
	putContentType  string

	mu         sync.Mutex
	lastETag   string
	lastStatus int
}

func (rt *webdavRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	if rt.enforceRedirect && req.URL != nil {
		if _, err := validateEndpointURL(req.URL.String(), rt.ssrfOpts); err != nil {
			return nil, err
		}
	}
	r := req.Clone(rt.ctx)
	if r.Method == http.MethodPut && rt.putContentType != "" && r.Header.Get("Content-Type") == "" {
		r.Header.Set("Content-Type", rt.putContentType)
	}
	resp, err := rt.base.RoundTrip(r)
	if err != nil {
		if errors.Is(err, netsec.ErrSSRFBlocked) {
			return nil, fmt.Errorf("%w: %v", ErrSSRFBlocked, err)
		}
		return nil, err
	}
	rt.mu.Lock()
	rt.lastStatus = resp.StatusCode
	if et := resp.Header.Get("ETag"); et != "" {
		rt.lastETag = et
	}
	rt.mu.Unlock()
	return resp, nil
}

func (rt *webdavRoundTripper) capturedMeta() (etag string, status int) {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	return rt.lastETag, rt.lastStatus
}

func (a *WebDAVAdapter) newDAVClient(ctx context.Context, rootRef, putContentType string) (*gowebdav.Client, *webdavRoundTripper, string) {
	rootURL := a.resolveRootURL(rootRef)
	auth := &webdavStaticAuth{
		bearer:   strings.TrimSpace(a.cfg.BearerToken),
		username: strings.TrimSpace(a.cfg.Username),
		password: a.cfg.Password,
	}
	client := gowebdav.NewAuthClient(rootURL, gowebdav.NewPreemptiveAuth(auth))
	client.SetTimeout(a.timeout)

	rt := &webdavRoundTripper{
		ctx:             ctx,
		base:            a.baseTransport,
		ssrfOpts:        a.ssrfOpts,
		enforceRedirect: !a.customClient,
		putContentType:  putContentType,
	}
	client.SetTransport(rt)
	return client, rt, rootURL
}

// TestConnection probes the WebDAV root via PROPFIND Depth:0 (with fallback to OPTIONS).
func (a *WebDAVAdapter) TestConnection(ctx context.Context, rootRef string) (*ConnectionTestResult, error) {
	started := time.Now()
	client, rt, _ := a.newDAVClient(ctx, rootRef, "")

	_, err := client.Stat("/")
	if err != nil && gowebdav.IsErrCode(err, http.StatusMethodNotAllowed) {
		err = client.Connect()
	}

	latency := time.Since(started).Milliseconds()
	checkedAt := time.Now().UTC()
	_, statusCode := rt.capturedMeta()

	if err == nil {
		if statusCode == 0 {
			statusCode = http.StatusMultiStatus
		}
		return &ConnectionTestResult{
			Provider:  ProviderWebDAV,
			OK:        true,
			LatencyMS: latency,
			Endpoint:  sanitizeEndpoint(a.baseURL),
			Message:   fmt.Sprintf("webdav endpoint ready (HTTP %d)", statusCode),
			CheckedAt: checkedAt,
		}, nil
	}

	mapped := mapWebDAVError("webdav probe", err)
	return &ConnectionTestResult{
		Provider:  ProviderWebDAV,
		OK:        false,
		LatencyMS: latency,
		Endpoint:  sanitizeEndpoint(a.baseURL),
		Message:   mapped.Error(),
		CheckedAt: checkedAt,
	}, mapped
}

// ListDelta issues a PROPFIND Depth:1 via gowebdav.Client.ReadDir and maps entries to RemoteItems.
func (a *WebDAVAdapter) ListDelta(ctx context.Context, rootRef string, _ map[string]any) (DeltaPage, error) {
	client, _, rootURL := a.newDAVClient(ctx, rootRef, "")
	parsedRoot, err := url.Parse(rootURL)
	if err != nil {
		return DeltaPage{}, fmt.Errorf("%w: invalid webdav root URL: %v", ErrInvalidInput, err)
	}
	rootPath := cleanWebDAVPath(parsedRoot.Path)

	entries, err := client.ReadDir("/")
	if err != nil {
		return DeltaPage{}, mapWebDAVError("webdav propfind", err)
	}

	items := make([]RemoteItem, 0, len(entries))
	for _, fi := range entries {
		name := strings.Trim(strings.TrimSpace(fi.Name()), "/")
		if name == "" {
			continue
		}
		isDir := fi.IsDir()
		sizeBytes := fi.Size()
		modTime := fi.ModTime()
		if !modTime.IsZero() {
			modTime = modTime.UTC()
		}
		etag, mimeType := davFileMeta(fi)
		if etag == "" && !modTime.IsZero() {
			etag = fmt.Sprintf("mtime-%d-%d", modTime.Unix(), sizeBytes)
		}
		if mimeType == "" && !isDir {
			mimeType = "application/octet-stream"
		}
		href := cleanWebDAVPath(path.Join(rootPath, name))
		items = append(items, RemoteItem{
			ExternalID:  name,
			ExternalRev: etag,
			RelPath:     name,
			SizeBytes:   sizeBytes,
			MimeType:    mimeType,
			IsDir:       isDir,
			ModifiedAt:  modTime,
			Metadata: map[string]any{
				"provider": ProviderWebDAV,
				"href":     href,
			},
		})
	}

	return DeltaPage{
		Items: items,
		NextCursor: map[string]any{
			"provider":   ProviderWebDAV,
			"synced_at":  a.nowFn().UTC().Format(time.RFC3339Nano),
			"item_count": len(items),
		},
		HasMore: false,
	}, nil
}

// Stat fetches metadata for externalID under rootRef via gowebdav PROPFIND Depth:0.
func (a *WebDAVAdapter) Stat(ctx context.Context, rootRef, externalID string) (RemoteItem, error) {
	rel, err := normalizeRelPath(externalID)
	if err != nil {
		return RemoteItem{}, err
	}
	client, _, _ := a.newDAVClient(ctx, rootRef, "")
	fi, err := client.Stat(rel)
	if err != nil {
		return RemoteItem{}, mapWebDAVError("webdav stat", err)
	}
	if fi == nil {
		return RemoteItem{}, ErrNotFound
	}

	etag, mimeType := davFileMeta(fi)
	if mimeType == "" && !fi.IsDir() {
		mimeType = "application/octet-stream"
	}
	modTime := fi.ModTime()
	if !modTime.IsZero() {
		modTime = modTime.UTC()
	}

	return RemoteItem{
		ExternalID:  rel,
		ExternalRev: etag,
		RelPath:     rel,
		SizeBytes:   fi.Size(),
		MimeType:    mimeType,
		IsDir:       fi.IsDir(),
		ModifiedAt:  modTime,
		Metadata: map[string]any{
			"provider": ProviderWebDAV,
		},
	}, nil
}

// RangeRead streams a full or byte-ranged resource via gowebdav ReadStream / ReadStreamRange.
func (a *WebDAVAdapter) RangeRead(ctx context.Context, rootRef, externalID string, offset, length int64) ([]byte, error) {
	if offset < 0 {
		return nil, fmt.Errorf("%w: offset must be >= 0", ErrInvalidInput)
	}
	rel, err := normalizeRelPath(externalID)
	if err != nil {
		return nil, err
	}
	client, _, _ := a.newDAVClient(ctx, rootRef, "")

	var rc io.ReadCloser
	if offset == 0 && length == 0 {
		rc, err = client.ReadStream(rel)
	} else {
		rc, err = client.ReadStreamRange(rel, offset, length)
	}
	if err != nil {
		if gowebdav.IsErrCode(err, http.StatusRequestedRangeNotSatisfiable) {
			return []byte{}, nil
		}
		return nil, mapWebDAVError("webdav get", err)
	}
	defer rc.Close()

	data, err := io.ReadAll(rc)
	if err != nil {
		return nil, fmt.Errorf("cloudassets: webdav read body: %w", err)
	}
	return data, nil
}

// ResumableWrite spools multi-chunk uploads to a temporary file on disk and streams directly
// to the WebDAV server via gowebdav.Client.WriteStream without buffering the whole file in RAM.
func (a *WebDAVAdapter) ResumableWrite(ctx context.Context, rootRef string, req ResumableWriteRequest) (ResumableWriteResult, error) {
	if strings.TrimSpace(req.RelPath) == "" {
		return ResumableWriteResult{}, fmt.Errorf("%w: rel_path is required", ErrInvalidInput)
	}
	if req.ChunkOffset < 0 {
		return ResumableWriteResult{}, fmt.Errorf("%w: chunk_offset must be >= 0", ErrInvalidInput)
	}
	cleanRel, err := normalizeRelPath(req.RelPath)
	if err != nil {
		return ResumableWriteResult{}, err
	}

	now := a.nowFn().UTC()

	// Fast path for single-shot uploads: stream directly from req.Data without temp-file overhead.
	if req.Final && strings.TrimSpace(req.UploadSessionID) == "" && req.ChunkOffset == 0 {
		extID := cleanRel
		if strings.TrimSpace(req.ExternalID) != "" {
			if norm, normErr := normalizeRelPath(req.ExternalID); normErr == nil {
				extID = norm
			}
		}
		mimeType := strings.TrimSpace(req.MimeType)
		if mimeType == "" {
			mimeType = "application/octet-stream"
		}
		a.mu.Lock()
		a.seq++
		sessID := fmt.Sprintf("up-webdav-%d", a.seq)
		a.mu.Unlock()

		sum := sha256.Sum256(req.Data)
		shaHex := hex.EncodeToString(sum[:])
		etag, putErr := a.streamUpload(ctx, rootRef, extID, mimeType, bytes.NewReader(req.Data))
		if putErr != nil {
			return ResumableWriteResult{}, putErr
		}
		if etag == "" {
			etag = shaHex[:16]
		}
		return ResumableWriteResult{
			UploadSessionID: sessID,
			ExternalID:      extID,
			ExternalRev:     etag,
			SizeBytes:       int64(len(req.Data)),
			SHA256:          shaHex,
			Completed:       true,
			UpdatedAt:       a.nowFn().UTC(),
		}, nil
	}

	a.mu.Lock()
	sessID := strings.TrimSpace(req.UploadSessionID)
	var sess *webdavUploadSession
	if sessID != "" {
		sess = a.sessions[sessID]
	}
	if sess == nil {
		a.seq++
		if sessID == "" {
			sessID = fmt.Sprintf("up-webdav-%d", a.seq)
		}
		extID := cleanRel
		if strings.TrimSpace(req.ExternalID) != "" {
			if norm, normErr := normalizeRelPath(req.ExternalID); normErr == nil {
				extID = norm
			}
		}
		mimeType := strings.TrimSpace(req.MimeType)
		if mimeType == "" {
			mimeType = "application/octet-stream"
		}
		tmpFile, tmpErr := os.CreateTemp("", "fdbase-webdav-upload-*")
		if tmpErr != nil {
			a.mu.Unlock()
			return ResumableWriteResult{}, fmt.Errorf("cloudassets: webdav create upload spool: %w", tmpErr)
		}
		sess = &webdavUploadSession{
			id:         sessID,
			relPath:    cleanRel,
			externalID: extID,
			mimeType:   mimeType,
			tmpFile:    tmpFile,
			tmpPath:    tmpFile.Name(),
		}
		a.sessions[sessID] = sess
	}

	if len(req.Data) > 0 {
		if _, wErr := sess.tmpFile.WriteAt(req.Data, req.ChunkOffset); wErr != nil {
			a.mu.Unlock()
			return ResumableWriteResult{}, fmt.Errorf("cloudassets: webdav spool chunk: %w", wErr)
		}
	}
	if end := req.ChunkOffset + int64(len(req.Data)); end > sess.size {
		sess.size = end
	}

	if !req.Final {
		sizeSoFar := sess.size
		extID := sess.externalID
		a.mu.Unlock()
		return ResumableWriteResult{
			UploadSessionID: sessID,
			ExternalID:      extID,
			SizeBytes:       sizeSoFar,
			Completed:       false,
			UpdatedAt:       now,
		}, nil
	}

	delete(a.sessions, sessID)
	tmpFile := sess.tmpFile
	tmpPath := sess.tmpPath
	extID := sess.externalID
	mimeType := sess.mimeType
	totalSize := sess.size
	a.mu.Unlock()

	defer func() {
		_ = tmpFile.Close()
		_ = os.Remove(tmpPath)
	}()

	// Stream SHA-256 directly from disk without loading the file into RAM.
	if _, err := tmpFile.Seek(0, io.SeekStart); err != nil {
		return ResumableWriteResult{}, fmt.Errorf("cloudassets: webdav seek spool: %w", err)
	}
	hasher := sha256.New()
	if _, err := io.Copy(hasher, tmpFile); err != nil {
		return ResumableWriteResult{}, fmt.Errorf("cloudassets: webdav hash spool: %w", err)
	}
	shaHex := hex.EncodeToString(hasher.Sum(nil))

	if _, err := tmpFile.Seek(0, io.SeekStart); err != nil {
		return ResumableWriteResult{}, fmt.Errorf("cloudassets: webdav rewind spool: %w", err)
	}
	// *os.File implements io.Seeker so gowebdav.WriteStream streams directly without RAM buffering.
	etag, err := a.streamUpload(ctx, rootRef, extID, mimeType, tmpFile)
	if err != nil {
		return ResumableWriteResult{}, err
	}
	if etag == "" {
		etag = shaHex[:16]
	}

	return ResumableWriteResult{
		UploadSessionID: sessID,
		ExternalID:      extID,
		ExternalRev:     etag,
		SizeBytes:       totalSize,
		SHA256:          shaHex,
		Completed:       true,
		UpdatedAt:       a.nowFn().UTC(),
	}, nil
}

func (a *WebDAVAdapter) streamUpload(ctx context.Context, rootRef, extID, mimeType string, stream io.Reader) (string, error) {
	client, rt, _ := a.newDAVClient(ctx, rootRef, mimeType)
	if err := client.WriteStream(extID, stream, 0o644); err != nil {
		return "", mapWebDAVError("webdav put", err)
	}
	rawETag, _ := rt.capturedMeta()
	return cleanETag(rawETag), nil
}

// ExportNative is not supported on WebDAV file stores.
func (a *WebDAVAdapter) ExportNative(_ context.Context, _, _, targetFormat string) (ExportResult, error) {
	return ExportResult{}, fmt.Errorf("%w: webdav does not support native document export (%q)", ErrUnsupportedExport, targetFormat)
}

func davFileMeta(fi os.FileInfo) (etag, contentType string) {
	switch v := fi.(type) {
	case gowebdav.File:
		return cleanETag(v.ETag()), strings.TrimSpace(v.ContentType())
	case *gowebdav.File:
		if v != nil {
			return cleanETag(v.ETag()), strings.TrimSpace(v.ContentType())
		}
	}
	return "", ""
}

func mapWebDAVError(op string, err error) error {
	if errors.Is(err, ErrSSRFBlocked) || errors.Is(err, netsec.ErrSSRFBlocked) {
		return fmt.Errorf("%w: %v", ErrSSRFBlocked, err)
	}
	var pe *os.PathError
	if errors.As(err, &pe) {
		if se, ok := pe.Err.(gowebdav.StatusError); ok {
			switch se.Status {
			case http.StatusUnauthorized, http.StatusForbidden:
				return fmt.Errorf("%w: %s returned HTTP %d", ErrAuthFailed, op, se.Status)
			case http.StatusNotFound:
				return fmt.Errorf("%w: %s path not found", ErrNotFound, op)
			default:
				return fmt.Errorf("cloudassets: %s returned HTTP %d", op, se.Status)
			}
		}
	}
	return fmt.Errorf("cloudassets: %s: %w", op, err)
}

func (a *WebDAVAdapter) resolveRootURL(rootRef string) string {
	u := *a.baseURL
	subPath := strings.TrimSpace(a.cfg.BasePath)
	ref := strings.TrimSpace(rootRef)
	if ref != "" {
		if parsedRef, err := url.Parse(ref); err == nil && (parsedRef.Scheme == "http" || parsedRef.Scheme == "https") {
			ref = parsedRef.Path
		}
		if ref != "" && ref != "/" {
			baseP := strings.Trim(u.Path, "/")
			refTrim := strings.Trim(ref, "/")
			if baseP != "" && (refTrim == baseP || strings.HasPrefix(refTrim, baseP+"/")) {
				refTrim = strings.TrimPrefix(strings.TrimPrefix(refTrim, baseP), "/")
			}
			if refTrim != "" {
				subPath = joinCleanPath(subPath, refTrim)
			}
		}
	}
	joined := joinCleanPath(u.Path, subPath)
	if joined == "" {
		u.Path = "/"
	} else {
		u.Path = "/" + joined + "/"
	}
	return u.String()
}

func cleanWebDAVPath(p string) string {
	trimmed := strings.TrimSpace(p)
	if trimmed == "" || trimmed == "/" {
		return "/"
	}
	cleaned := path.Clean("/" + strings.TrimPrefix(trimmed, "/"))
	if cleaned == "." {
		return "/"
	}
	return cleaned
}
