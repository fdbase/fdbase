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
	defaultWebDAVTimeout      = 30 * time.Second
	maxWebDAVRecursiveDepth   = 16
	maxWebDAVRecursiveEntries = 5000
)

// WebDAVDriver is a built-in pure-Go RFC 4918 WebDAV connector driver protected by
// L1 platform/netsec SSRF rules, same-origin redirect guards, egressDomains allowlisting,
// and Vault-encrypted Bearer/Basic credentials.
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

type webdavResolvedConfig struct {
	baseURL       *url.URL
	rootURL       string
	rootPath      string
	recursive     bool
	bearerToken   string
	username      string
	password      string
	egressDomains []string
}

func validateWebDAVSourceConfig(
	cfg map[string]any,
	secrets map[string]string,
	policy netsec.Policy,
	egressDomains []string,
) (*webdavResolvedConfig, error) {
	endpoint := configString(cfg, "endpoint")
	if endpoint == "" {
		endpoint = configString(cfg, "base_url")
	}
	if endpoint == "" {
		return nil, fmt.Errorf("%w: webdav driver requires config.endpoint", ErrInvalidInput)
	}
	parsedURL, err := ValidateEndpointURL(endpoint, policy, egressDomains)
	if err != nil {
		return nil, err
	}

	basePath := configString(cfg, "base_path")
	if basePath == "" {
		basePath = configString(cfg, "root_path")
	}
	if basePath == "" {
		basePath = configString(cfg, "prefix")
	}
	if basePath != "" {
		if strings.ContainsRune(basePath, '\x00') || strings.ContainsRune(basePath, '\\') {
			return nil, fmt.Errorf("%w: invalid webdav base_path %q", ErrInvalidInput, basePath)
		}
		for _, seg := range strings.Split(basePath, "/") {
			if seg == ".." {
				return nil, fmt.Errorf("%w: webdav base_path must not contain '..'", ErrInvalidInput)
			}
		}
	}

	u := *parsedURL
	joined := joinWebDAVPath(u.Path, basePath)
	if joined == "" {
		u.Path = "/"
	} else {
		u.Path = "/" + joined + "/"
	}

	bearer := strings.TrimSpace(secrets["bearer_token"])
	username := strings.TrimSpace(secrets["username"])
	if username == "" {
		username = strings.TrimSpace(secrets["basic_username"])
	}
	if username == "" {
		username = configString(cfg, "username")
	}
	password := secrets["password"]
	if password == "" {
		password = secrets["basic_password"]
	}

	return &webdavResolvedConfig{
		baseURL:       parsedURL,
		rootURL:       u.String(),
		rootPath:      cleanWebDAVRootPath(u.Path),
		recursive:     configBool(cfg, "recursive"),
		bearerToken:   bearer,
		username:      username,
		password:      password,
		egressDomains: egressDomains,
	}, nil
}

type webdavStaticAuth struct {
	bearer   string
	username string
	password string
}

func (a *webdavStaticAuth) Authorize(_ *http.Client, rq *http.Request, _ string) error {
	if a.bearer != "" {
		rq.Header.Set("Authorization", "Bearer "+a.bearer)
		return nil
	}
	if a.username != "" {
		rq.SetBasicAuth(a.username, a.password)
	}
	return nil
}

func (a *webdavStaticAuth) Verify(_ *http.Client, rs *http.Response, itemPath string) (bool, error) {
	if rs.StatusCode == http.StatusUnauthorized || rs.StatusCode == http.StatusForbidden {
		return false, gowebdav.NewPathError("Authorize", itemPath, rs.StatusCode)
	}
	return false, nil
}

func (a *webdavStaticAuth) Clone() gowebdav.Authenticator { return a }
func (a *webdavStaticAuth) Close() error                  { return nil }

// webdavSafeRoundTripper attaches request context, enforces L1 netsec SSRF validation and
// same-origin + egress_domains constraints on every request/redirect, injects optional PUT
// Content-Type, and captures response metadata (ETag / StatusCode).
type webdavSafeRoundTripper struct {
	ctx            context.Context
	base           http.RoundTripper
	policy         netsec.Policy
	originURL      *url.URL
	egressDomains  []string
	putContentType string

	mu         sync.Mutex
	lastETag   string
	lastStatus int
}

func (rt *webdavSafeRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.URL == nil {
		return nil, fmt.Errorf("%w: webdav request URL is nil", ErrInvalidInput)
	}
	if _, err := ValidateEndpointURL(req.URL.String(), rt.policy, rt.egressDomains); err != nil {
		return nil, err
	}
	if rt.originURL != nil && !netsec.SameOrigin(rt.originURL, req.URL) {
		return nil, fmt.Errorf("%w: cross-origin webdav redirect to %s blocked", ErrSSRFBlocked, req.URL.Host)
	}
	r := req.Clone(rt.ctx)
	if r.Method == http.MethodPut && rt.putContentType != "" && r.Header.Get("Content-Type") == "" {
		r.Header.Set("Content-Type", rt.putContentType)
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

func (rt *webdavSafeRoundTripper) capturedMeta() (etag string, status int) {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	return rt.lastETag, rt.lastStatus
}

func (d *WebDAVDriver) newClient(ctx context.Context, rc *webdavResolvedConfig, putContentType string) (*gowebdav.Client, *webdavSafeRoundTripper) {
	auth := &webdavStaticAuth{
		bearer:   rc.bearerToken,
		username: rc.username,
		password: rc.password,
	}
	client := gowebdav.NewAuthClient(rc.rootURL, gowebdav.NewPreemptiveAuth(auth))
	client.SetTimeout(d.timeout)

	rt := &webdavSafeRoundTripper{
		ctx:            ctx,
		base:           netsec.NewSafeTransport(d.policy),
		policy:         d.policy,
		originURL:      rc.baseURL,
		egressDomains:  rc.egressDomains,
		putContentType: putContentType,
	}
	client.SetTransport(rt)
	return client, rt
}

type webdavEntry struct {
	relPath  string
	name     string
	href     string
	size     int64
	mimeType string
	etag     string
	isDir    bool
	modStr   string
}

type webdavOpaqueCursor struct {
	Offset int    `json:"o,omitempty"`
	Since  string `json:"s,omitempty"`
	MaxMod string `json:"m,omitempty"`
}

func (d *WebDAVDriver) SyncBatch(
	ctx context.Context,
	src *ConnectorSource,
	secrets map[string]string,
	_ extsdk.Principal,
	req extsdk.SyncBatchRequest,
) (*extsdk.SyncBatchResponse, error) {
	if src == nil {
		return nil, fmt.Errorf("%w: connector source is nil", ErrInvalidInput)
	}
	rc, err := validateWebDAVSourceConfig(src.Config, secrets, d.policy, src.EgressDomains)
	if err != nil {
		return nil, err
	}

	client, _ := d.newClient(ctx, rc, "")
	entries, err := collectWebDAVEntries(client, rc)
	if err != nil {
		return nil, mapWebDAVDriverError("webdav sync", err, secrets)
	}

	sort.Slice(entries, func(i, j int) bool {
		if cmp := compareConnectorTimestamps(entries[i].modStr, entries[j].modStr); cmp != 0 {
			return cmp < 0
		}
		return entries[i].relPath < entries[j].relPath
	})

	var (
		sinceWatermark string
		runningMaxMod  string
		offset         int
	)
	if req.Cursor != nil {
		if rawOpaque := strings.TrimSpace(req.Cursor.OpaqueToken); rawOpaque != "" {
			var oc webdavOpaqueCursor
			if json.Unmarshal([]byte(rawOpaque), &oc) == nil {
				offset = oc.Offset
				sinceWatermark = strings.TrimSpace(oc.Since)
				runningMaxMod = strings.TrimSpace(oc.MaxMod)
			}
		}
		if req.SyncMode == extsdk.SyncModeIncrementalCursor && sinceWatermark == "" {
			sinceWatermark = strings.TrimSpace(req.Cursor.Value)
		}
		if runningMaxMod == "" {
			runningMaxMod = sinceWatermark
		}
	}

	filtered := make([]webdavEntry, 0, len(entries))
	for _, e := range entries {
		if req.SyncMode == extsdk.SyncModeIncrementalCursor && sinceWatermark != "" && e.modStr != "" && compareConnectorTimestamps(e.modStr, sinceWatermark) <= 0 {
			continue
		}
		filtered = append(filtered, e)
	}

	batchSize := req.BatchSize
	if batchSize <= 0 || batchSize > extsdk.MaxConnectorBatchSize {
		batchSize = defaultSyncBatchSize
	}
	if offset < 0 {
		offset = 0
	}
	var page []webdavEntry
	hasMore := false
	nextOffset := offset
	if offset < len(filtered) {
		end := offset + batchSize
		if end < len(filtered) {
			hasMore = true
		} else {
			end = len(filtered)
		}
		page = filtered[offset:end]
		nextOffset = end
	}

	table := strings.TrimSpace(req.SourceTable)
	if table == "" {
		table = src.SourceTable
	}
	cursorCol := strings.TrimSpace(src.CursorColumn)
	if cursorCol == "" {
		cursorCol = "last_modified"
	}
	now := time.Now().UTC()
	sourceSystem := "webdav:" + src.Slug

	records := make([]extsdk.ProjectedRecord, 0, len(page))
	for _, e := range page {
		payload := map[string]any{
			"path":          e.relPath,
			"name":          e.name,
			"href":          e.href,
			"size_bytes":    e.size,
			"mime_type":     e.mimeType,
			"etag":          e.etag,
			"is_dir":        e.isDir,
			"last_modified": e.modStr,
		}
		records = append(records, extsdk.ProjectedRecord{
			SourcePK: e.relPath,
			Data:     payload,
			Deleted:  false,
			Lineage: extsdk.RecordLineage{
				SourceSystem:   sourceSystem,
				SourceTable:    table,
				SourcePK:       e.relPath,
				SyncedAt:       now,
				SourceChecksum: ComputeRecordChecksum(payload, false),
				SourceETag:     e.etag,
			},
		})
		if e.modStr != "" && (runningMaxMod == "" || compareConnectorTimestamps(e.modStr, runningMaxMod) > 0) {
			runningMaxMod = e.modStr
		}
	}

	var nextCursor *extsdk.SyncCursor
	if hasMore {
		rawOpaque, _ := json.Marshal(webdavOpaqueCursor{
			Offset: nextOffset,
			Since:  sinceWatermark,
			MaxMod: runningMaxMod,
		})
		nextCursor = &extsdk.SyncCursor{
			Column:      cursorCol,
			Value:       sinceWatermark,
			OpaqueToken: string(rawOpaque),
			UpdatedAt:   now,
		}
	} else if runningMaxMod != "" {
		nextCursor = &extsdk.SyncCursor{
			Column:    cursorCol,
			Value:     runningMaxMod,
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

func collectWebDAVEntries(client *gowebdav.Client, rc *webdavResolvedConfig) ([]webdavEntry, error) {
	type dirTask struct {
		relDir string
		depth  int
	}
	queue := []dirTask{{relDir: "", depth: 0}}
	visited := map[string]bool{"": true}
	out := make([]webdavEntry, 0, 32)

	for len(queue) > 0 {
		task := queue[0]
		queue = queue[1:]

		target := "/"
		if task.relDir != "" {
			target = "/" + task.relDir
		}
		infos, err := client.ReadDir(target)
		if err != nil {
			return nil, err
		}

		for _, fi := range infos {
			name := strings.Trim(strings.TrimSpace(fi.Name()), "/")
			if name == "" {
				continue
			}
			relPath := name
			if task.relDir != "" {
				relPath = task.relDir + "/" + name
			}
			isDir := fi.IsDir()
			modTime := fi.ModTime()
			var modStr string
			if !modTime.IsZero() {
				modStr = formatConnectorTimestamp(modTime)
			}
			etag, mimeType := extractDAVFileMeta(fi)
			if etag == "" && !modTime.IsZero() {
				etag = fmt.Sprintf("mtime-%d-%d", modTime.UTC().Unix(), fi.Size())
			}
			if mimeType == "" && !isDir {
				mimeType = "application/octet-stream"
			}
			href := cleanWebDAVRootPath(path.Join(rc.rootPath, relPath))
			out = append(out, webdavEntry{
				relPath:  relPath,
				name:     name,
				href:     href,
				size:     fi.Size(),
				mimeType: mimeType,
				etag:     etag,
				isDir:    isDir,
				modStr:   modStr,
			})
			if len(out) >= maxWebDAVRecursiveEntries {
				return out, nil
			}
			if isDir && rc.recursive && task.depth+1 <= maxWebDAVRecursiveDepth && !visited[relPath] {
				visited[relPath] = true
				queue = append(queue, dirTask{relDir: relPath, depth: task.depth + 1})
			}
		}
	}
	return out, nil
}

func (d *WebDAVDriver) Writeback(
	ctx context.Context,
	src *ConnectorSource,
	secrets map[string]string,
	_ extsdk.Principal,
	req extsdk.WritebackRequest,
) (*extsdk.WritebackResponse, error) {
	if src == nil {
		return nil, fmt.Errorf("%w: connector source is nil", ErrInvalidInput)
	}
	if err := req.Validate(); err != nil {
		return nil, &DriverError{Retryable: false, Err: fmt.Errorf("%w: %v", ErrInvalidInput, err)}
	}
	rc, err := validateWebDAVSourceConfig(src.Config, secrets, d.policy, src.EgressDomains)
	if err != nil {
		return nil, err
	}

	rawPath := firstPayloadString(req.Payload, "path", "rel_path", "key")
	relPath, err := normalizeSafeRelativePath(rawPath)
	if err != nil {
		return nil, &DriverError{Retryable: false, Err: err}
	}

	op := strings.ToLower(strings.TrimSpace(req.Operation))
	switch op {
	case "put_file", "upload_file", "write_file", "put_object":
		body, err := decodeWritebackObjectBytes(req.Payload)
		if err != nil {
			return nil, &DriverError{Retryable: false, Err: err}
		}
		contentType := firstPayloadString(req.Payload, "content_type", "mime_type")
		if contentType == "" {
			contentType = "application/octet-stream"
		}
		client, rt := d.newClient(ctx, rc, contentType)
		if err := client.WriteStream(relPath, bytes.NewReader(body), 0o644); err != nil {
			mapped := mapWebDAVDriverError("webdav put_file", err, secrets)
			return &extsdk.WritebackResponse{
				RequestID: req.RequestID,
				Status:    extsdk.WritebackStatusFailed,
				Message:   mapped.Error(),
				Retryable: IsRetryableDriverError(mapped),
			}, mapped
		}
		rawETag, _ := rt.capturedMeta()
		etag := cleanObjectETag(rawETag)
		return &extsdk.WritebackResponse{
			RequestID:   req.RequestID,
			Status:      extsdk.WritebackStatusSucceeded,
			ExternalRef: relPath,
			NewETag:     etag,
			Message:     "file written to webdav",
			Result: map[string]any{
				"path":         relPath,
				"size_bytes":   len(body),
				"etag":         etag,
				"content_type": contentType,
			},
			CompletedAt: time.Now().UTC(),
		}, nil

	case "delete_file", "delete_object", "remove_file":
		client, _ := d.newClient(ctx, rc, "")
		if err := client.Remove(relPath); err != nil {
			mapped := mapWebDAVDriverError("webdav delete_file", err, secrets)
			return &extsdk.WritebackResponse{
				RequestID: req.RequestID,
				Status:    extsdk.WritebackStatusFailed,
				Message:   mapped.Error(),
				Retryable: IsRetryableDriverError(mapped),
			}, mapped
		}
		return &extsdk.WritebackResponse{
			RequestID:   req.RequestID,
			Status:      extsdk.WritebackStatusSucceeded,
			ExternalRef: relPath,
			Message:     "file deleted from webdav",
			Result: map[string]any{
				"path":    relPath,
				"deleted": true,
			},
			CompletedAt: time.Now().UTC(),
		}, nil

	case "mkdir", "create_dir":
		client, _ := d.newClient(ctx, rc, "")
		if err := client.MkdirAll(relPath, 0o755); err != nil {
			mapped := mapWebDAVDriverError("webdav mkdir", err, secrets)
			return &extsdk.WritebackResponse{
				RequestID: req.RequestID,
				Status:    extsdk.WritebackStatusFailed,
				Message:   mapped.Error(),
				Retryable: IsRetryableDriverError(mapped),
			}, mapped
		}
		return &extsdk.WritebackResponse{
			RequestID:   req.RequestID,
			Status:      extsdk.WritebackStatusSucceeded,
			ExternalRef: relPath,
			Message:     "directory created in webdav",
			Result: map[string]any{
				"path":    relPath,
				"created": true,
			},
			CompletedAt: time.Now().UTC(),
		}, nil

	default:
		return nil, fmt.Errorf("%w: webdav driver does not support writeback operation %q", ErrWritebackUnsupported, req.Operation)
	}
}

func extractDAVFileMeta(fi os.FileInfo) (etag, contentType string) {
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

func mapWebDAVDriverError(op string, err error, secrets map[string]string) error {
	if err == nil {
		return nil
	}
	if netsec.IsSSRFBlocked(err) || errors.Is(err, ErrSSRFBlocked) {
		return fmt.Errorf("%w: %s", ErrSSRFBlocked, scrubSecrets(err.Error(), secrets))
	}
	if errors.Is(err, netsec.ErrCrossOriginRedirect) || errors.Is(err, ErrEgressDenied) {
		return fmt.Errorf("%w: %s", ErrEgressDenied, scrubSecrets(err.Error(), secrets))
	}
	var pe *os.PathError
	if errors.As(err, &pe) {
		if se, ok := pe.Err.(gowebdav.StatusError); ok {
			retryable := se.Status == http.StatusTooManyRequests || se.Status == http.StatusRequestTimeout || se.Status >= 500
			return &DriverError{
				Retryable: retryable,
				Message:   fmt.Sprintf("%s returned HTTP %d", op, se.Status),
				Err:       err,
			}
		}
	}
	return &DriverError{
		Retryable: true,
		Message:   fmt.Sprintf("%s failed: %s", op, scrubSecrets(err.Error(), secrets)),
		Err:       err,
	}
}

func joinWebDAVPath(parts ...string) string {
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

func cleanWebDAVRootPath(p string) string {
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
