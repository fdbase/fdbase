package cloudassets

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/xml"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"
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
	buf        []byte
}

// WebDAVAdapter implements ProviderAdapter and ConnectionTester over standard RFC 4918 WebDAV HTTP
// (`PROPFIND`, `HEAD`, `GET` Range, `PUT`, `OPTIONS`) with Basic / Bearer auth and SSRF protection.
type WebDAVAdapter struct {
	cfg        WebDAVConfig
	baseURL    *url.URL
	httpClient *http.Client
	nowFn      func() time.Time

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

	client := cfg.HTTPClient
	if client == nil {
		client = newSSRFSafeHTTPClient(30*time.Second, ssrfOpts)
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}

	return &WebDAVAdapter{
		cfg:        cfg,
		baseURL:    parsedURL,
		httpClient: client,
		nowFn:      nowFn,
		sessions:   make(map[string]*webdavUploadSession),
	}, nil
}

// Provider returns ProviderWebDAV ("webdav").
func (a *WebDAVAdapter) Provider() string { return ProviderWebDAV }

const webdavPropfindBody = `<?xml version="1.0" encoding="utf-8"?>` +
	`<d:propfind xmlns:d="DAV:"><d:prop>` +
	`<d:getetag/><d:getcontentlength/><d:getlastmodified/><d:getcontenttype/><d:resourcetype/>` +
	`</d:prop></d:propfind>`

const webdavProbeBody = `<?xml version="1.0" encoding="utf-8"?>` +
	`<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>`

// TestConnection probes the WebDAV root via PROPFIND Depth:0 (with fallback to OPTIONS).
func (a *WebDAVAdapter) TestConnection(ctx context.Context, rootRef string) (*ConnectionTestResult, error) {
	started := time.Now()
	targetURL := a.resolveRootURL(rootRef)

	req, err := http.NewRequestWithContext(ctx, "PROPFIND", targetURL, strings.NewReader(webdavProbeBody))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Depth", "0")
	req.Header.Set("Content-Type", "application/xml; charset=utf-8")
	a.applyAuth(req)

	resp, err := a.httpClient.Do(req)
	if err != nil {
		latency := time.Since(started).Milliseconds()
		return &ConnectionTestResult{
			Provider:  ProviderWebDAV,
			OK:        false,
			LatencyMS: latency,
			Endpoint:  sanitizeEndpoint(a.baseURL),
			Message:   fmt.Sprintf("webdav probe failed: %v", err),
			CheckedAt: time.Now().UTC(),
		}, err
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	_ = resp.Body.Close()

	// Fallback to OPTIONS if server restricts PROPFIND on root.
	if resp.StatusCode == http.StatusMethodNotAllowed {
		optReq, optErr := http.NewRequestWithContext(ctx, http.MethodOptions, targetURL, nil)
		if optErr != nil {
			return nil, optErr
		}
		a.applyAuth(optReq)
		resp, err = a.httpClient.Do(optReq)
		if err != nil {
			return &ConnectionTestResult{
				Provider:  ProviderWebDAV,
				OK:        false,
				LatencyMS: time.Since(started).Milliseconds(),
				Endpoint:  sanitizeEndpoint(a.baseURL),
				Message:   fmt.Sprintf("webdav OPTIONS probe failed: %v", err),
				CheckedAt: time.Now().UTC(),
			}, err
		}
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
	}

	latency := time.Since(started).Milliseconds()
	checkedAt := time.Now().UTC()

	switch {
	case resp.StatusCode == http.StatusMultiStatus || (resp.StatusCode >= 200 && resp.StatusCode < 300):
		return &ConnectionTestResult{
			Provider:  ProviderWebDAV,
			OK:        true,
			LatencyMS: latency,
			Endpoint:  sanitizeEndpoint(a.baseURL),
			Message:   fmt.Sprintf("webdav endpoint ready (HTTP %d)", resp.StatusCode),
			CheckedAt: checkedAt,
		}, nil
	case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
		authErr := fmt.Errorf("%w: webdav returned HTTP %d", ErrAuthFailed, resp.StatusCode)
		return &ConnectionTestResult{
			Provider:  ProviderWebDAV,
			OK:        false,
			LatencyMS: latency,
			Endpoint:  sanitizeEndpoint(a.baseURL),
			Message:   authErr.Error(),
			CheckedAt: checkedAt,
		}, authErr
	case resp.StatusCode == http.StatusNotFound:
		nfErr := fmt.Errorf("%w: webdav path not found", ErrNotFound)
		return &ConnectionTestResult{
			Provider:  ProviderWebDAV,
			OK:        false,
			LatencyMS: latency,
			Endpoint:  sanitizeEndpoint(a.baseURL),
			Message:   nfErr.Error(),
			CheckedAt: checkedAt,
		}, nfErr
	default:
		statusErr := fmt.Errorf("cloudassets: webdav probe returned HTTP %d", resp.StatusCode)
		return &ConnectionTestResult{
			Provider:  ProviderWebDAV,
			OK:        false,
			LatencyMS: latency,
			Endpoint:  sanitizeEndpoint(a.baseURL),
			Message:   statusErr.Error(),
			CheckedAt: checkedAt,
		}, statusErr
	}
}

type davMultistatus struct {
	XMLName   xml.Name      `xml:"multistatus"`
	Responses []davResponse `xml:"response"`
}

type davResponse struct {
	Href     string        `xml:"href"`
	Propstat []davPropstat `xml:"propstat"`
}

type davPropstat struct {
	Prop   davProp `xml:"prop"`
	Status string  `xml:"status"`
}

type davProp struct {
	ETag          string          `xml:"getetag"`
	ContentLength string          `xml:"getcontentlength"`
	LastModified  string          `xml:"getlastmodified"`
	ContentType   string          `xml:"getcontenttype"`
	ResourceType  davResourceType `xml:"resourcetype"`
}

type davResourceType struct {
	Collection *struct{} `xml:"collection"`
}

// ListDelta issues a `PROPFIND` with `Depth: 1` and parses standard DAV `multistatus/response/propstat` XML.
func (a *WebDAVAdapter) ListDelta(ctx context.Context, rootRef string, _ map[string]any) (DeltaPage, error) {
	targetURL := a.resolveRootURL(rootRef)
	parsedTarget, err := url.Parse(targetURL)
	if err != nil {
		return DeltaPage{}, fmt.Errorf("%w: invalid webdav root URL: %v", ErrInvalidInput, err)
	}
	rootPath := cleanWebDAVPath(parsedTarget.Path)

	req, err := http.NewRequestWithContext(ctx, "PROPFIND", targetURL, strings.NewReader(webdavPropfindBody))
	if err != nil {
		return DeltaPage{}, err
	}
	req.Header.Set("Depth", "1")
	req.Header.Set("Content-Type", "application/xml; charset=utf-8")
	a.applyAuth(req)

	resp, err := a.httpClient.Do(req)
	if err != nil {
		return DeltaPage{}, fmt.Errorf("cloudassets: webdav propfind: %w", err)
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, 16*1024*1024))
	if err != nil {
		return DeltaPage{}, fmt.Errorf("cloudassets: webdav read propfind: %w", err)
	}
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return DeltaPage{}, fmt.Errorf("%w: webdav propfind returned HTTP %d", ErrAuthFailed, resp.StatusCode)
	}
	if resp.StatusCode == http.StatusNotFound {
		return DeltaPage{}, ErrNotFound
	}
	if resp.StatusCode != http.StatusMultiStatus && (resp.StatusCode < 200 || resp.StatusCode >= 300) {
		return DeltaPage{}, fmt.Errorf("cloudassets: webdav propfind returned HTTP %d", resp.StatusCode)
	}

	var ms davMultistatus
	if err := xml.Unmarshal(body, &ms); err != nil {
		return DeltaPage{}, fmt.Errorf("cloudassets: webdav parse multistatus XML: %w", err)
	}

	items := make([]RemoteItem, 0, len(ms.Responses))
	for _, r := range ms.Responses {
		rawHref := strings.TrimSpace(r.Href)
		if rawHref == "" {
			continue
		}
		hrefPath := extractHrefPath(rawHref)
		cleanHref := cleanWebDAVPath(hrefPath)

		// Skip the directory root entry itself.
		if cleanHref == rootPath {
			continue
		}

		var okProp *davProp
		for i := range r.Propstat {
			st := strings.TrimSpace(r.Propstat[i].Status)
			if st == "" || strings.Contains(st, " 200 ") || strings.HasSuffix(st, " 200") {
				okProp = &r.Propstat[i].Prop
				break
			}
		}
		if okProp == nil {
			continue
		}

		rel := strings.TrimPrefix(cleanHref, rootPath)
		rel = strings.TrimPrefix(rel, "/")
		if rel == "" {
			continue
		}

		isDir := okProp.ResourceType.Collection != nil || strings.HasSuffix(rawHref, "/")
		sizeBytes, _ := strconv.ParseInt(strings.TrimSpace(okProp.ContentLength), 10, 64)
		modTime := parseRemoteTime(okProp.LastModified)
		etag := cleanETag(okProp.ETag)
		if etag == "" && !modTime.IsZero() {
			etag = fmt.Sprintf("mtime-%d-%d", modTime.Unix(), sizeBytes)
		}
		mimeType := strings.TrimSpace(okProp.ContentType)
		if mimeType == "" && !isDir {
			mimeType = "application/octet-stream"
		}

		items = append(items, RemoteItem{
			ExternalID:  rel,
			ExternalRev: etag,
			RelPath:     rel,
			SizeBytes:   sizeBytes,
			MimeType:    mimeType,
			IsDir:       isDir,
			ModifiedAt:  modTime,
			Metadata: map[string]any{
				"provider": ProviderWebDAV,
				"href":     cleanHref,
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

// Stat issues a HEAD request for externalID under rootRef.
func (a *WebDAVAdapter) Stat(ctx context.Context, rootRef, externalID string) (RemoteItem, error) {
	rel, err := normalizeRelPath(externalID)
	if err != nil {
		return RemoteItem{}, err
	}
	targetURL := a.resolveObjectURL(rootRef, rel)

	req, err := http.NewRequestWithContext(ctx, http.MethodHead, targetURL, nil)
	if err != nil {
		return RemoteItem{}, err
	}
	a.applyAuth(req)

	resp, err := a.httpClient.Do(req)
	if err != nil {
		return RemoteItem{}, fmt.Errorf("cloudassets: webdav head: %w", err)
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))

	if resp.StatusCode == http.StatusNotFound {
		return RemoteItem{}, ErrNotFound
	}
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return RemoteItem{}, fmt.Errorf("%w: webdav head returned HTTP %d", ErrAuthFailed, resp.StatusCode)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return RemoteItem{}, fmt.Errorf("cloudassets: webdav head returned HTTP %d", resp.StatusCode)
	}

	sizeBytes, _ := strconv.ParseInt(resp.Header.Get("Content-Length"), 10, 64)
	etag := cleanETag(resp.Header.Get("ETag"))
	modTime := parseRemoteTime(resp.Header.Get("Last-Modified"))
	mimeType := strings.TrimSpace(resp.Header.Get("Content-Type"))
	if mimeType == "" {
		mimeType = "application/octet-stream"
	}

	return RemoteItem{
		ExternalID:  rel,
		ExternalRev: etag,
		RelPath:     rel,
		SizeBytes:   sizeBytes,
		MimeType:    mimeType,
		ModifiedAt:  modTime,
		Metadata: map[string]any{
			"provider": ProviderWebDAV,
		},
	}, nil
}

// RangeRead performs an HTTP GET request with optional Range header (`bytes=start-end`).
func (a *WebDAVAdapter) RangeRead(ctx context.Context, rootRef, externalID string, offset, length int64) ([]byte, error) {
	if offset < 0 {
		return nil, fmt.Errorf("%w: offset must be >= 0", ErrInvalidInput)
	}
	rel, err := normalizeRelPath(externalID)
	if err != nil {
		return nil, err
	}
	targetURL := a.resolveObjectURL(rootRef, rel)

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return nil, err
	}
	if length > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", offset, offset+length-1))
	} else if offset > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-", offset))
	}
	a.applyAuth(req)

	resp, err := a.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("cloudassets: webdav get: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return nil, ErrNotFound
	}
	if resp.StatusCode == http.StatusRequestedRangeNotSatisfiable {
		return []byte{}, nil
	}
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return nil, fmt.Errorf("%w: webdav get returned HTTP %d", ErrAuthFailed, resp.StatusCode)
	}
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
		return nil, fmt.Errorf("cloudassets: webdav get returned HTTP %d", resp.StatusCode)
	}

	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("cloudassets: webdav read body: %w", err)
	}
	if resp.StatusCode == http.StatusOK && (offset > 0 || length > 0) {
		return sliceRangeBytes(data, offset, length), nil
	}
	return data, nil
}

// ResumableWrite buffers chunks and commits the final payload via HTTP PUT to the WebDAV server.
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

	var finalData []byte
	var sessID, mimeType, extID string
	now := a.nowFn().UTC()

	a.mu.Lock()
	sessID = strings.TrimSpace(req.UploadSessionID)
	var sess *webdavUploadSession
	if sessID != "" {
		sess = a.sessions[sessID]
	}
	if sess == nil {
		a.seq++
		if sessID == "" {
			sessID = fmt.Sprintf("up-webdav-%d", a.seq)
		}
		extID = cleanRel
		if strings.TrimSpace(req.ExternalID) != "" {
			if norm, normErr := normalizeRelPath(req.ExternalID); normErr == nil {
				extID = norm
			}
		}
		mimeType = strings.TrimSpace(req.MimeType)
		if mimeType == "" {
			mimeType = "application/octet-stream"
		}
		sess = &webdavUploadSession{
			id:         sessID,
			relPath:    cleanRel,
			externalID: extID,
			mimeType:   mimeType,
		}
		a.sessions[sessID] = sess
	} else {
		extID = sess.externalID
		mimeType = sess.mimeType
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
			ExternalID:      extID,
			SizeBytes:       sizeSoFar,
			Completed:       false,
			UpdatedAt:       now,
		}, nil
	}

	finalData = append([]byte(nil), sess.buf...)
	delete(a.sessions, sessID)
	a.mu.Unlock()

	targetURL := a.resolveObjectURL(rootRef, extID)
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPut, targetURL, bytes.NewReader(finalData))
	if err != nil {
		return ResumableWriteResult{}, err
	}
	httpReq.ContentLength = int64(len(finalData))
	httpReq.Header.Set("Content-Type", mimeType)
	a.applyAuth(httpReq)

	resp, err := a.httpClient.Do(httpReq)
	if err != nil {
		return ResumableWriteResult{}, fmt.Errorf("cloudassets: webdav put: %w", err)
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))

	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return ResumableWriteResult{}, fmt.Errorf("%w: webdav put returned HTTP %d", ErrAuthFailed, resp.StatusCode)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return ResumableWriteResult{}, fmt.Errorf("cloudassets: webdav put returned HTTP %d", resp.StatusCode)
	}

	shaSum := sha256.Sum256(finalData)
	shaHex := hex.EncodeToString(shaSum[:])
	etag := cleanETag(resp.Header.Get("ETag"))
	if etag == "" {
		etag = shaHex[:16]
	}

	return ResumableWriteResult{
		UploadSessionID: sessID,
		ExternalID:      extID,
		ExternalRev:     etag,
		SizeBytes:       int64(len(finalData)),
		SHA256:          shaHex,
		Completed:       true,
		UpdatedAt:       a.nowFn().UTC(),
	}, nil
}

// ExportNative is not supported on WebDAV file stores.
func (a *WebDAVAdapter) ExportNative(_ context.Context, _, _, targetFormat string) (ExportResult, error) {
	return ExportResult{}, fmt.Errorf("%w: webdav does not support native document export (%q)", ErrUnsupportedExport, targetFormat)
}

func (a *WebDAVAdapter) applyAuth(req *http.Request) {
	if token := strings.TrimSpace(a.cfg.BearerToken); token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
		return
	}
	if strings.TrimSpace(a.cfg.Username) != "" {
		req.SetBasicAuth(a.cfg.Username, a.cfg.Password)
	}
}

func (a *WebDAVAdapter) resolveRootURL(rootRef string) string {
	u := *a.baseURL
	subPath := strings.TrimSpace(a.cfg.BasePath)
	ref := strings.TrimSpace(rootRef)
	if ref != "" {
		if parsedRef, err := url.Parse(ref); err == nil && (parsedRef.Scheme == "http" || parsedRef.Scheme == "https") {
			// Use path component from rootRef if it's a full URL on the same endpoint.
			ref = parsedRef.Path
		}
		if ref != "" && ref != "/" {
			// Avoid duplicating base URL path if rootRef already starts with it.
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

func (a *WebDAVAdapter) resolveObjectURL(rootRef, relPath string) string {
	rootURL := strings.TrimRight(a.resolveRootURL(rootRef), "/")
	segs := strings.Split(strings.TrimPrefix(relPath, "/"), "/")
	for i, s := range segs {
		segs[i] = url.PathEscape(s)
	}
	return rootURL + "/" + strings.Join(segs, "/")
}

func extractHrefPath(rawHref string) string {
	if strings.HasPrefix(rawHref, "http://") || strings.HasPrefix(rawHref, "https://") {
		if u, err := url.Parse(rawHref); err == nil {
			return u.Path
		}
	}
	if unescaped, err := url.PathUnescape(rawHref); err == nil {
		return unescaped
	}
	return rawHref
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
