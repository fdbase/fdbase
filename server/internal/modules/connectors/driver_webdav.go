package connectors

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"path"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/studio-b12/gowebdav"

	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	defaultWebDAVTimeout          = 30 * time.Second
	maxWebDAVRecursiveDepth       = 8
	maxWebDAVRecursiveDirs        = 256
	maxWebDAVWritebackPayloadSize = 16 << 20 // 16 MiB ceiling for inline writeback payloads
)

// WebDAVDriver is a built-in pure-Go RFC 4918 WebDAV connector driver protected by
// L1 platform/netsec SSRF rules, same-origin redirect guards, egressDomains allowlisting,
// and transient Vault credential injection.
type WebDAVDriver struct {
	policy  netsec.Policy
	timeout time.Duration
}

// NewWebDAVDriver creates an SSRF-protected WebDAV connector driver.
func NewWebDAVDriver(policy netsec.Policy) *WebDAVDriver {
	return &WebDAVDriver{
		policy:  policy,
		timeout: defaultWebDAVTimeout,
	}
}

func (d *WebDAVDriver) Kind() extsdk.ConnectorDriverKind {
	return extsdk.ConnectorDriverWebDAV
}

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

type webdavDriverRoundTripper struct {
	ctx            context.Context
	base           http.RoundTripper
	baseURL        *url.URL
	policy         netsec.Policy
	egressDomains  []string
	putContentType string
	ifMatchETag    string

	mu         sync.Mutex
	lastETag   string
	lastStatus int
}

func (rt *webdavDriverRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.URL == nil {
		return nil, fmt.Errorf("%w: nil request URL", ErrInvalidInput)
	}
	if !netsec.SameOrigin(rt.baseURL, req.URL) {
		return nil, fmt.Errorf("%w: cross-origin webdav redirect to %s blocked", ErrSSRFBlocked, req.URL.Redacted())
	}
	if _, err := ValidateEndpointURL(req.URL.String(), rt.policy, rt.egressDomains); err != nil {
		return nil, err
	}
	r := req.Clone(rt.ctx)
	if r.Method == http.MethodPut && rt.putContentType != "" && r.Header.Get("Content-Type") == "" {
		r.Header.Set("Content-Type", rt.putContentType)
	}
	if (r.Method == http.MethodPut || r.Method == http.MethodDelete) && rt.ifMatchETag != "" && r.Header.Get("If-Match") == "" {
		r.Header.Set("If-Match", formatHTTPETagHeader(rt.ifMatchETag))
	}
	resp, err := rt.base.RoundTrip(r)
	if err != nil {
		if netsec.IsSSRFBlocked(err) {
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

func (rt *webdavDriverRoundTripper) capturedETag() string {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	return cleanObjectETag(rt.lastETag)
}

type webdavCursorToken struct {
	Offset      int    `json:"off,omitempty"`
	Watermark   string `json:"wm,omitempty"`
	MaxModified string `json:"max,omitempty"`
}

func (d *WebDAVDriver) buildClient(
	ctx context.Context,
	src *ConnectorSource,
	secrets map[string]string,
	putContentType string,
	ifMatchETag string,
) (*gowebdav.Client, *webdavDriverRoundTripper, string, func(), error) {
	if src == nil {
		return nil, nil, "", nil, fmt.Errorf("%w: connector source is nil", ErrInvalidInput)
	}
	endpoint := configString(src.Config, "endpoint")
	if endpoint == "" {
		endpoint = configString(src.Config, "base_url")
	}
	if endpoint == "" {
		return nil, nil, "", nil, fmt.Errorf("%w: webdav driver requires config.endpoint", ErrInvalidInput)
	}
	baseURL, err := ValidateEndpointURL(endpoint, d.policy, src.EgressDomains)
	if err != nil {
		return nil, nil, "", nil, err
	}

	basePath := configString(src.Config, "base_path")
	if basePath == "" {
		basePath = configString(src.Config, "prefix")
	}
	if basePath == "" {
		basePath = configString(src.Config, "root_path")
	}
	normBasePath, err := normalizeWebDAVBasePath(basePath)
	if err != nil {
		return nil, nil, "", nil, err
	}

	rootURL := *baseURL
	joined := strings.Trim(path.Join("/", strings.Trim(rootURL.Path, "/"), normBasePath), "/")
	if joined == "" {
		rootURL.Path = "/"
	} else {
		rootURL.Path = "/" + joined + "/"
	}

	bearer := firstNonEmptySecret(secrets, "bearer_token")
	username := firstNonEmptySecret(secrets, "username", "basic_username")
	if username == "" {
		username = configString(src.Config, "username")
	}
	password := firstNonEmptySecret(secrets, "password", "basic_password")

	auth := &webdavStaticAuth{
		bearer:   bearer,
		username: username,
		password: password,
	}
	client := gowebdav.NewAuthClient(rootURL.String(), gowebdav.NewPreemptiveAuth(auth))
	client.SetTimeout(d.timeout)

	safeTransport := netsec.NewSafeTransport(d.policy)
	rt := &webdavDriverRoundTripper{
		ctx:            ctx,
		base:           safeTransport,
		baseURL:        baseURL,
		policy:         d.policy,
		egressDomains:  src.EgressDomains,
		putContentType: putContentType,
		ifMatchETag:    strings.TrimSpace(ifMatchETag),
	}
	client.SetTransport(rt)
	return client, rt, rootURL.Path, safeTransport.CloseIdleConnections, nil
}

type webdavListedEntry struct {
	relPath  string
	name     string
	href     string
	size     int64
	etag     string
	mimeType string
	isDir    bool
	modTime  time.Time
}

func (d *WebDAVDriver) SyncBatch(
	ctx context.Context,
	src *ConnectorSource,
	secrets map[string]string,
	_ extsdk.Principal,
	req extsdk.SyncBatchRequest,
) (*extsdk.SyncBatchResponse, error) {
	client, _, rootPath, cleanup, err := d.buildClient(ctx, src, secrets, "", "")
	if err != nil {
		return nil, err
	}
	defer cleanup()

	var (
		offset    int
		watermark string
		maxMod    string
	)
	if req.Cursor != nil {
		rawTok := strings.TrimSpace(req.Cursor.OpaqueToken)
		if rawTok != "" {
			var tok webdavCursorToken
			if jsonErr := json.Unmarshal([]byte(rawTok), &tok); jsonErr == nil {
				offset = tok.Offset
				watermark = strings.TrimSpace(tok.Watermark)
				maxMod = strings.TrimSpace(tok.MaxModified)
			}
		} else if req.SyncMode == extsdk.SyncModeIncrementalCursor {
			watermark = strings.TrimSpace(req.Cursor.Value)
			maxMod = watermark
		}
	}
	if offset < 0 {
		offset = 0
	}

	var watermarkTime time.Time
	if req.SyncMode == extsdk.SyncModeIncrementalCursor && watermark != "" {
		if parsed, pErr := time.Parse(time.RFC3339Nano, watermark); pErr == nil {
			watermarkTime = parsed.UTC()
		}
	}
	var maxModTime time.Time
	if maxMod != "" {
		if parsed, pErr := time.Parse(time.RFC3339Nano, maxMod); pErr == nil {
			maxModTime = parsed.UTC()
		}
	}

	recursive := configBool(src.Config, "recursive")
	entries, listErr := listWebDAVEntries(client, rootPath, recursive, secrets)
	if listErr != nil {
		return nil, listErr
	}

	sort.Slice(entries, func(i, j int) bool {
		return entries[i].relPath < entries[j].relPath
	})

	filtered := make([]webdavListedEntry, 0, len(entries))
	for _, entry := range entries {
		if !entry.modTime.IsZero() && entry.modTime.After(maxModTime) {
			maxModTime = entry.modTime
			maxMod = entry.modTime.Format(time.RFC3339Nano)
		}
		if req.SyncMode == extsdk.SyncModeIncrementalCursor && !watermarkTime.IsZero() && !entry.modTime.IsZero() && !entry.modTime.After(watermarkTime) {
			continue
		}
		filtered = append(filtered, entry)
	}

	batchSize := req.BatchSize
	if batchSize <= 0 {
		batchSize = defaultSyncBatchSize
	}
	if batchSize > extsdk.MaxConnectorBatchSize {
		batchSize = extsdk.MaxConnectorBatchSize
	}

	var page []webdavListedEntry
	hasMore := false
	nextOffset := 0
	if offset < len(filtered) {
		end := offset + batchSize
		if end < len(filtered) {
			hasMore = true
			nextOffset = end
		} else {
			end = len(filtered)
		}
		page = filtered[offset:end]
	}

	now := time.Now().UTC()
	sourceSystem := "webdav:" + src.Slug
	cursorCol := src.CursorColumn
	if cursorCol == "" {
		cursorCol = "last_modified"
	}

	records := make([]extsdk.ProjectedRecord, 0, len(page))
	for _, entry := range page {
		modTimeStr := ""
		if !entry.modTime.IsZero() {
			modTimeStr = entry.modTime.Format(time.RFC3339Nano)
		}
		payload := map[string]any{
			"provider":      "webdav",
			"rel_path":      entry.relPath,
			"name":          entry.name,
			"href":          entry.href,
			"size_bytes":    entry.size,
			"etag":          entry.etag,
			"mime_type":     entry.mimeType,
			"is_dir":        entry.isDir,
			"last_modified": modTimeStr,
		}
		records = append(records, extsdk.ProjectedRecord{
			SourcePK: entry.relPath,
			Data:     payload,
			Lineage: extsdk.RecordLineage{
				SourceSystem:   sourceSystem,
				SourceTable:    req.SourceTable,
				SourcePK:       entry.relPath,
				SyncedAt:       now,
				SourceChecksum: ComputeRecordChecksum(payload, false),
				SourceETag:     entry.etag,
			},
		})
	}

	var nextCursor *extsdk.SyncCursor
	if hasMore {
		rawTok, _ := json.Marshal(webdavCursorToken{
			Offset:      nextOffset,
			Watermark:   watermark,
			MaxModified: maxMod,
		})
		nextCursor = &extsdk.SyncCursor{
			Column:      cursorCol,
			Value:       watermark,
			OpaqueToken: string(rawTok),
			UpdatedAt:   now,
		}
	} else if maxMod != "" {
		nextCursor = &extsdk.SyncCursor{
			Column:    cursorCol,
			Value:     maxMod,
			UpdatedAt: now,
		}
	}

	return &extsdk.SyncBatchResponse{
		Records:    records,
		NextCursor: nextCursor,
		HasMore:    hasMore,
		Stats: &extsdk.SyncBatchStats{
			Fetched: len(records),
		},
	}, nil
}

func (d *WebDAVDriver) Writeback(
	ctx context.Context,
	src *ConnectorSource,
	secrets map[string]string,
	_ extsdk.Principal,
	req extsdk.WritebackRequest,
) (*extsdk.WritebackResponse, error) {
	if err := req.Validate(); err != nil {
		return nil, &DriverError{Retryable: false, Err: fmt.Errorf("%w: %v", ErrInvalidInput, err)}
	}

	op := strings.ToLower(strings.TrimSpace(req.Operation))
	switch op {
	case "put_file", "upload_file", "put_object":
		relPath, pErr := resolveWebDAVRelPath(req.Payload)
		if pErr != nil {
			return nil, pErr
		}
		data, contentType, bErr := extractWritebackBytes(req.Payload, maxWebDAVWritebackPayloadSize)
		if bErr != nil {
			return nil, bErr
		}
		client, rt, _, cleanup, cErr := d.buildClient(ctx, src, secrets, contentType, req.IfMatchETag)
		if cErr != nil {
			return nil, cErr
		}
		defer cleanup()
		if wErr := client.WriteStream(relPath, bytes.NewReader(data), 0o644); wErr != nil {
			return nil, mapWebDAVDriverError("webdav put_file", wErr, secrets)
		}
		etag := rt.capturedETag()
		return &extsdk.WritebackResponse{
			RequestID:   req.RequestID,
			Status:      extsdk.WritebackStatusSucceeded,
			ExternalRef: relPath,
			NewETag:     etag,
			Result: map[string]any{
				"path":         relPath,
				"size_bytes":   len(data),
				"content_type": contentType,
				"etag":         etag,
			},
			CompletedAt: time.Now().UTC(),
		}, nil

	case "delete_file", "delete_object":
		relPath, pErr := resolveWebDAVRelPath(req.Payload)
		if pErr != nil {
			return nil, pErr
		}
		client, _, _, cleanup, cErr := d.buildClient(ctx, src, secrets, "", req.IfMatchETag)
		if cErr != nil {
			return nil, cErr
		}
		defer cleanup()
		if rErr := client.Remove(relPath); rErr != nil {
			return nil, mapWebDAVDriverError("webdav delete_file", rErr, secrets)
		}
		return &extsdk.WritebackResponse{
			RequestID:   req.RequestID,
			Status:      extsdk.WritebackStatusSucceeded,
			ExternalRef: relPath,
			Result: map[string]any{
				"path":    relPath,
				"deleted": true,
			},
			CompletedAt: time.Now().UTC(),
		}, nil

	case "mkdir", "create_dir":
		relPath, pErr := resolveWebDAVRelPath(req.Payload)
		if pErr != nil {
			return nil, pErr
		}
		client, _, _, cleanup, cErr := d.buildClient(ctx, src, secrets, "", "")
		if cErr != nil {
			return nil, cErr
		}
		defer cleanup()
		if mErr := client.MkdirAll(relPath, 0o755); mErr != nil {
			return nil, mapWebDAVDriverError("webdav mkdir", mErr, secrets)
		}
		return &extsdk.WritebackResponse{
			RequestID:   req.RequestID,
			Status:      extsdk.WritebackStatusSucceeded,
			ExternalRef: relPath,
			Result: map[string]any{
				"path":    relPath,
				"created": true,
			},
			CompletedAt: time.Now().UTC(),
		}, nil

	default:
		return nil, fmt.Errorf("%w: webdav driver does not support writeback operation %q (supported: put_file, upload_file, put_object, delete_file, delete_object, mkdir, create_dir)", ErrWritebackUnsupported, req.Operation)
	}
}

func listWebDAVEntries(client *gowebdav.Client, rootPath string, recursive bool, secrets map[string]string) ([]webdavListedEntry, error) {
	type dirItem struct {
		rel   string
		depth int
	}
	queue := []dirItem{{rel: "", depth: 0}}
	visitedDirs := map[string]bool{"": true}
	var out []webdavListedEntry
	dirsScanned := 0

	for len(queue) > 0 {
		cur := queue[0]
		queue = queue[1:]
		dirsScanned++
		if dirsScanned > maxWebDAVRecursiveDirs {
			break
		}

		readTarget := "/"
		if cur.rel != "" {
			readTarget = "/" + cur.rel
		}
		infos, err := client.ReadDir(readTarget)
		if err != nil {
			return nil, mapWebDAVDriverError("webdav propfind", err, secrets)
		}

		for _, fi := range infos {
			rawName := strings.TrimSpace(fi.Name())
			if rawName == "" || strings.Contains(rawName, "\\") {
				continue
			}
			name := strings.Trim(rawName, "/")
			if name == "" || name == "." || name == ".." || strings.Contains(name, "/") {
				continue
			}
			relPath := name
			if cur.rel != "" {
				relPath = cur.rel + "/" + name
			}
			if _, pathErr := validateRelativeObjectPath(relPath); pathErr != nil {
				continue
			}
			isDir := fi.IsDir()
			modTime := fi.ModTime()
			if !modTime.IsZero() {
				modTime = modTime.UTC()
			}
			etag, mimeType := webdavFileMeta(fi)
			if etag == "" && !modTime.IsZero() {
				etag = fmt.Sprintf("mtime-%d-%d", modTime.Unix(), fi.Size())
			}
			if mimeType == "" && !isDir {
				mimeType = "application/octet-stream"
			}
			href := path.Clean("/" + path.Join(strings.Trim(rootPath, "/"), relPath))
			out = append(out, webdavListedEntry{
				relPath:  relPath,
				name:     name,
				href:     href,
				size:     fi.Size(),
				etag:     etag,
				mimeType: mimeType,
				isDir:    isDir,
				modTime:  modTime,
			})
			if recursive && isDir && cur.depth+1 < maxWebDAVRecursiveDepth && !visitedDirs[relPath] {
				visitedDirs[relPath] = true
				queue = append(queue, dirItem{rel: relPath, depth: cur.depth + 1})
			}
		}
	}
	return out, nil
}

func webdavFileMeta(fi os.FileInfo) (etag, contentType string) {
	switch v := fi.(type) {
	case gowebdav.File:
		return cleanObjectETag(v.ETag()), strings.TrimSpace(v.ContentType())
	case *gowebdav.File:
		if v != nil {
			return cleanObjectETag(v.ETag()), strings.TrimSpace(v.ContentType())
		}
	}
	return "", ""
}

func normalizeWebDAVBasePath(raw string) (string, error) {
	p := strings.TrimSpace(raw)
	if p == "" || p == "/" {
		return "", nil
	}
	clean, err := validateRelativeObjectPath(p)
	if err != nil {
		return "", fmt.Errorf("%w: invalid webdav base_path: %v", ErrInvalidInput, err)
	}
	return clean, nil
}

func resolveWebDAVRelPath(payload map[string]any) (string, error) {
	rawPath := configString(payload, "path")
	if rawPath == "" {
		rawPath = configString(payload, "rel_path")
	}
	if rawPath == "" {
		rawPath = configString(payload, "key")
	}
	if rawPath == "" {
		return "", fmt.Errorf("%w: webdav writeback payload requires path, rel_path, or key", ErrInvalidInput)
	}
	return validateRelativeObjectPath(rawPath)
}

func formatHTTPETagHeader(etag string) string {
	t := strings.TrimSpace(etag)
	if t == "" || t == "*" {
		return t
	}
	if strings.HasPrefix(t, `"`) && strings.HasSuffix(t, `"`) {
		return t
	}
	if strings.HasPrefix(t, `W/"`) && strings.HasSuffix(t, `"`) {
		return t
	}
	return `"` + t + `"`
}

func mapWebDAVDriverError(op string, err error, secrets map[string]string) error {
	if err == nil {
		return nil
	}
	if netsec.IsSSRFBlocked(err) || errors.Is(err, ErrSSRFBlocked) {
		return fmt.Errorf("%w: %s", ErrSSRFBlocked, scrubSecrets(err.Error(), secrets))
	}
	if errors.Is(err, ErrEgressDenied) {
		return err
	}
	var pe *os.PathError
	if errors.As(err, &pe) {
		if se, ok := pe.Err.(gowebdav.StatusError); ok {
			if se.Status == http.StatusPreconditionFailed {
				return fmt.Errorf("%w: %s returned HTTP %d", ErrStaleETag, op, se.Status)
			}
			retryable := se.Status == http.StatusTooManyRequests || se.Status == http.StatusRequestTimeout || se.Status >= 500
			return &DriverError{
				Retryable: retryable,
				Message:   fmt.Sprintf("%s returned HTTP %d", op, se.Status),
			}
		}
	}
	return &DriverError{
		Retryable: true,
		Message:   fmt.Sprintf("%s failed: %s", op, scrubSecrets(err.Error(), secrets)),
		Err:       err,
	}
}
