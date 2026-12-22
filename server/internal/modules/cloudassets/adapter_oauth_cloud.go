package cloudassets

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"
)

// ============================================================================
// 1. Google Drive Real OAuth2 Refresh Adapter (gdrive)
// ============================================================================

const (
	defaultGoogleTokenURL      = "https://oauth2.googleapis.com/token"
	defaultGoogleDriveAPIBase  = "https://www.googleapis.com/drive/v3"
	defaultGoogleUploadAPIBase = "https://www.googleapis.com/upload/drive/v3"
)

// GDriveConfig configures the real Google Drive OAuth2 refresh-token ProviderAdapter.
type GDriveConfig struct {
	ClientID        string           `json:"client_id"`
	ClientSecret    string           `json:"client_secret"`
	RefreshToken    string           `json:"refresh_token"`
	AccessToken     string           `json:"access_token,omitempty"`
	TokenURL        string           `json:"token_url,omitempty"`
	APIBaseURL      string           `json:"api_base_url,omitempty"`
	UploadBaseURL   string           `json:"upload_base_url,omitempty"`
	AllowLoopback   bool             `json:"allow_loopback,omitempty"`
	AllowPrivateLAN bool             `json:"allow_private_lan,omitempty"`
	HTTPClient      *http.Client     `json:"-"`
	Now             func() time.Time `json:"-"`
}

var (
	_ ProviderAdapter  = (*GDriveAdapter)(nil)
	_ ConnectionTester = (*GDriveAdapter)(nil)
)

type gdriveUploadSession struct {
	id         string
	relPath    string
	externalID string
	mimeType   string
	buf        []byte
}

// GDriveAdapter implements ProviderAdapter and ConnectionTester against Google Drive REST v3
// with automatic OAuth2 refresh_token exchange, /changes delta sync, alt=media Range downloads,
// and Google Docs/Sheets/Slides export.
type GDriveAdapter struct {
	cfg           GDriveConfig
	tokenURL      *url.URL
	apiBaseURL    *url.URL
	uploadBaseURL *url.URL
	httpClient    *http.Client
	nowFn         func() time.Time

	tokenMu        sync.Mutex
	cachedToken    string
	tokenExpiresAt time.Time

	sessMu   sync.Mutex
	seq      int64
	sessions map[string]*gdriveUploadSession
}

// NewGDriveAdapter validates cfg (including SSRF checks) and constructs a GDriveAdapter.
func NewGDriveAdapter(cfg GDriveConfig) (*GDriveAdapter, error) {
	hasRefresh := strings.TrimSpace(cfg.ClientID) != "" && strings.TrimSpace(cfg.RefreshToken) != ""
	hasAccess := strings.TrimSpace(cfg.AccessToken) != ""
	if !hasRefresh && !hasAccess {
		return nil, fmt.Errorf("%w: gdrive requires (client_id + refresh_token) or access_token", ErrInvalidInput)
	}
	if strings.TrimSpace(cfg.TokenURL) == "" {
		cfg.TokenURL = defaultGoogleTokenURL
	}
	if strings.TrimSpace(cfg.APIBaseURL) == "" {
		cfg.APIBaseURL = defaultGoogleDriveAPIBase
	}
	if strings.TrimSpace(cfg.UploadBaseURL) == "" {
		cfg.UploadBaseURL = cfg.APIBaseURL
		if strings.TrimRight(cfg.APIBaseURL, "/") == defaultGoogleDriveAPIBase {
			cfg.UploadBaseURL = defaultGoogleUploadAPIBase
		}
	}

	ssrfOpts := endpointSSRFOptions{
		AllowLoopback:   cfg.AllowLoopback,
		AllowPrivateLAN: cfg.AllowPrivateLAN,
	}
	tokenURL, err := validateEndpointURL(cfg.TokenURL, ssrfOpts)
	if err != nil {
		return nil, fmt.Errorf("gdrive token_url: %w", err)
	}
	apiURL, err := validateEndpointURL(cfg.APIBaseURL, ssrfOpts)
	if err != nil {
		return nil, fmt.Errorf("gdrive api_base_url: %w", err)
	}
	uploadURL, err := validateEndpointURL(cfg.UploadBaseURL, ssrfOpts)
	if err != nil {
		return nil, fmt.Errorf("gdrive upload_base_url: %w", err)
	}

	client := cfg.HTTPClient
	if client == nil {
		client = newSSRFSafeHTTPClient(30*time.Second, ssrfOpts)
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}

	ad := &GDriveAdapter{
		cfg:           cfg,
		tokenURL:      tokenURL,
		apiBaseURL:    apiURL,
		uploadBaseURL: uploadURL,
		httpClient:    client,
		nowFn:         nowFn,
		sessions:      make(map[string]*gdriveUploadSession),
	}
	if hasAccess && !hasRefresh {
		ad.cachedToken = strings.TrimSpace(cfg.AccessToken)
		ad.tokenExpiresAt = nowFn().Add(365 * 24 * time.Hour)
	}
	return ad, nil
}

// Provider returns ProviderGDrive ("gdrive").
func (a *GDriveAdapter) Provider() string { return ProviderGDrive }

// AccessToken returns a valid Google OAuth2 Bearer access token, refreshing via refresh_token when expired.
func (a *GDriveAdapter) AccessToken(ctx context.Context) (string, error) {
	a.tokenMu.Lock()
	defer a.tokenMu.Unlock()

	now := a.nowFn()
	if a.cachedToken != "" && now.Add(60*time.Second).Before(a.tokenExpiresAt) {
		return a.cachedToken, nil
	}
	if strings.TrimSpace(a.cfg.RefreshToken) == "" {
		if a.cachedToken != "" {
			return a.cachedToken, nil
		}
		return "", fmt.Errorf("%w: gdrive refresh_token is empty", ErrAuthFailed)
	}

	form := url.Values{}
	form.Set("grant_type", "refresh_token")
	form.Set("client_id", a.cfg.ClientID)
	if a.cfg.ClientSecret != "" {
		form.Set("client_secret", a.cfg.ClientSecret)
	}
	form.Set("refresh_token", a.cfg.RefreshToken)

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, a.tokenURL.String(), strings.NewReader(form.Encode()))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")

	resp, err := a.httpClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("cloudassets: gdrive oauth2 refresh: %w", err)
	}
	defer resp.Body.Close()

	var out struct {
		AccessToken      string `json:"access_token"`
		ExpiresIn        int64  `json:"expires_in"`
		TokenType        string `json:"token_type"`
		Error            string `json:"error"`
		ErrorDescription string `json:"error_description"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&out); err != nil {
		return "", fmt.Errorf("cloudassets: gdrive decode token response: %w", err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 || out.AccessToken == "" {
		return "", fmt.Errorf("%w: gdrive token refresh failed (HTTP %d, error=%s)", ErrAuthFailed, resp.StatusCode, out.Error)
	}

	ttl := time.Duration(out.ExpiresIn) * time.Second
	if ttl <= 0 {
		ttl = 3600 * time.Second
	}
	a.cachedToken = out.AccessToken
	a.tokenExpiresAt = now.Add(ttl)
	return a.cachedToken, nil
}

// TestConnection exchanges an OAuth2 access token and probes `/drive/v3/about`.
func (a *GDriveAdapter) TestConnection(ctx context.Context, _ string) (*ConnectionTestResult, error) {
	started := time.Now()
	token, err := a.AccessToken(ctx)
	if err != nil {
		return &ConnectionTestResult{
			Provider:  ProviderGDrive,
			OK:        false,
			LatencyMS: time.Since(started).Milliseconds(),
			Endpoint:  sanitizeEndpoint(a.apiBaseURL),
			Message:   err.Error(),
			CheckedAt: time.Now().UTC(),
		}, err
	}

	endpoint := strings.TrimRight(a.apiBaseURL.String(), "/") + "/about?fields=user(emailAddress,displayName)"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)

	resp, err := a.httpClient.Do(req)
	latency := time.Since(started).Milliseconds()
	checkedAt := time.Now().UTC()
	if err != nil {
		return &ConnectionTestResult{
			Provider:  ProviderGDrive,
			OK:        false,
			LatencyMS: latency,
			Endpoint:  sanitizeEndpoint(a.apiBaseURL),
			Message:   fmt.Sprintf("gdrive about probe failed: %v", err),
			CheckedAt: checkedAt,
		}, err
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		authErr := fmt.Errorf("%w: gdrive about returned HTTP %d", ErrAuthFailed, resp.StatusCode)
		return &ConnectionTestResult{
			Provider:  ProviderGDrive,
			OK:        false,
			LatencyMS: latency,
			Endpoint:  sanitizeEndpoint(a.apiBaseURL),
			Message:   authErr.Error(),
			CheckedAt: checkedAt,
		}, authErr
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		stErr := fmt.Errorf("cloudassets: gdrive about returned HTTP %d", resp.StatusCode)
		return &ConnectionTestResult{
			Provider:  ProviderGDrive,
			OK:        false,
			LatencyMS: latency,
			Endpoint:  sanitizeEndpoint(a.apiBaseURL),
			Message:   stErr.Error(),
			CheckedAt: checkedAt,
		}, stErr
	}

	var about struct {
		User struct {
			EmailAddress string `json:"emailAddress"`
			DisplayName  string `json:"displayName"`
		} `json:"user"`
	}
	_ = json.NewDecoder(io.LimitReader(resp.Body, 64*1024)).Decode(&about)
	msg := "connected to Google Drive"
	if about.User.EmailAddress != "" {
		msg = fmt.Sprintf("connected to Google Drive (%s)", about.User.EmailAddress)
	}

	return &ConnectionTestResult{
		Provider:  ProviderGDrive,
		OK:        true,
		LatencyMS: latency,
		Endpoint:  sanitizeEndpoint(a.apiBaseURL),
		Message:   msg,
		CheckedAt: checkedAt,
	}, nil
}

type gdriveFileMeta struct {
	ID             string `json:"id"`
	Name           string `json:"name"`
	MimeType       string `json:"mimeType"`
	Size           string `json:"size"`
	MD5Checksum    string `json:"md5Checksum"`
	SHA256Checksum string `json:"sha256Checksum"`
	ModifiedTime   string `json:"modifiedTime"`
	Version        string `json:"version"`
	Trashed        bool   `json:"trashed"`
}

// ListDelta polls `/drive/v3/changes` using `page_token` from cursor (fetching `/changes/startPageToken` when absent).
func (a *GDriveAdapter) ListDelta(ctx context.Context, _ string, cursor map[string]any) (DeltaPage, error) {
	token, err := a.AccessToken(ctx)
	if err != nil {
		return DeltaPage{}, err
	}

	pageToken := ""
	if cursor != nil {
		pageToken = strings.TrimSpace(stringFromMap(cursor, "page_token"))
	}
	if pageToken == "" {
		startEndpoint := strings.TrimRight(a.apiBaseURL.String(), "/") + "/changes/startPageToken?supportsAllDrives=true"
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, startEndpoint, nil)
		if err != nil {
			return DeltaPage{}, err
		}
		req.Header.Set("Authorization", "Bearer "+token)
		resp, err := a.httpClient.Do(req)
		if err != nil {
			return DeltaPage{}, fmt.Errorf("cloudassets: gdrive startPageToken: %w", err)
		}
		var startOut struct {
			StartPageToken string `json:"startPageToken"`
		}
		decErr := json.NewDecoder(io.LimitReader(resp.Body, 64*1024)).Decode(&startOut)
		_ = resp.Body.Close()
		if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
			return DeltaPage{}, fmt.Errorf("%w: gdrive startPageToken HTTP %d", ErrAuthFailed, resp.StatusCode)
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 || decErr != nil {
			return DeltaPage{}, fmt.Errorf("cloudassets: gdrive startPageToken HTTP %d", resp.StatusCode)
		}
		pageToken = strings.TrimSpace(startOut.StartPageToken)
		if pageToken == "" {
			pageToken = "1"
		}
	}

	q := url.Values{}
	q.Set("pageToken", pageToken)
	q.Set("includeItemsFromAllDrives", "true")
	q.Set("supportsAllDrives", "true")
	q.Set("fields", "nextPageToken,newStartPageToken,changes(fileId,removed,file(id,name,mimeType,size,md5Checksum,sha256Checksum,modifiedTime,version,trashed))")
	changesURL := strings.TrimRight(a.apiBaseURL.String(), "/") + "/changes?" + q.Encode()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, changesURL, nil)
	if err != nil {
		return DeltaPage{}, err
	}
	req.Header.Set("Authorization", "Bearer "+token)

	resp, err := a.httpClient.Do(req)
	if err != nil {
		return DeltaPage{}, fmt.Errorf("cloudassets: gdrive list changes: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return DeltaPage{}, fmt.Errorf("%w: gdrive changes HTTP %d", ErrAuthFailed, resp.StatusCode)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return DeltaPage{}, fmt.Errorf("cloudassets: gdrive changes returned HTTP %d", resp.StatusCode)
	}

	var out struct {
		NextPageToken     string `json:"nextPageToken"`
		NewStartPageToken string `json:"newStartPageToken"`
		Changes           []struct {
			FileID  string          `json:"fileId"`
			Removed bool            `json:"removed"`
			File    *gdriveFileMeta `json:"file"`
		} `json:"changes"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 16*1024*1024)).Decode(&out); err != nil {
		return DeltaPage{}, fmt.Errorf("cloudassets: gdrive decode changes: %w", err)
	}

	items := make([]RemoteItem, 0, len(out.Changes))
	for _, ch := range out.Changes {
		if ch.Removed || ch.File == nil || ch.File.Trashed {
			extID := strings.TrimSpace(ch.FileID)
			if extID == "" && ch.File != nil {
				extID = ch.File.ID
			}
			if extID == "" {
				continue
			}
			rev := "deleted"
			if ch.File != nil && ch.File.Version != "" {
				rev = "del-" + ch.File.Version
			}
			items = append(items, RemoteItem{
				ExternalID:  extID,
				ExternalRev: rev,
				Deleted:     true,
				ModifiedAt:  a.nowFn().UTC(),
				Metadata:    map[string]any{"provider": ProviderGDrive},
			})
			continue
		}
		items = append(items, gdriveMetaToRemoteItem(*ch.File))
	}

	nextToken := strings.TrimSpace(out.NextPageToken)
	hasMore := nextToken != ""
	if !hasMore {
		nextToken = strings.TrimSpace(out.NewStartPageToken)
	}
	if nextToken == "" {
		nextToken = pageToken
	}

	return DeltaPage{
		Items: items,
		NextCursor: map[string]any{
			"provider":   ProviderGDrive,
			"page_token": nextToken,
			"synced_at":  a.nowFn().UTC().Format(time.RFC3339Nano),
		},
		HasMore: hasMore,
	}, nil
}

// Stat fetches metadata for a single Google Drive file via `/drive/v3/files/<id>`.
func (a *GDriveAdapter) Stat(ctx context.Context, _, externalID string) (RemoteItem, error) {
	id := strings.TrimSpace(externalID)
	if id == "" {
		return RemoteItem{}, fmt.Errorf("%w: external_id is required", ErrInvalidInput)
	}
	token, err := a.AccessToken(ctx)
	if err != nil {
		return RemoteItem{}, err
	}

	endpoint := strings.TrimRight(a.apiBaseURL.String(), "/") + "/files/" + url.PathEscape(id) +
		"?supportsAllDrives=true&fields=id,name,mimeType,size,md5Checksum,sha256Checksum,modifiedTime,version,trashed"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return RemoteItem{}, err
	}
	req.Header.Set("Authorization", "Bearer "+token)

	resp, err := a.httpClient.Do(req)
	if err != nil {
		return RemoteItem{}, fmt.Errorf("cloudassets: gdrive stat: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return RemoteItem{}, ErrNotFound
	}
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return RemoteItem{}, fmt.Errorf("%w: gdrive stat HTTP %d", ErrAuthFailed, resp.StatusCode)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return RemoteItem{}, fmt.Errorf("cloudassets: gdrive stat returned HTTP %d", resp.StatusCode)
	}

	var meta gdriveFileMeta
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&meta); err != nil {
		return RemoteItem{}, fmt.Errorf("cloudassets: gdrive decode file meta: %w", err)
	}
	if meta.Trashed {
		return RemoteItem{}, ErrNotFound
	}
	return gdriveMetaToRemoteItem(meta), nil
}

// RangeRead downloads bytes via `/drive/v3/files/<id>?alt=media` with `Range: bytes=start-end`.
func (a *GDriveAdapter) RangeRead(ctx context.Context, _, externalID string, offset, length int64) ([]byte, error) {
	if offset < 0 {
		return nil, fmt.Errorf("%w: offset must be >= 0", ErrInvalidInput)
	}
	id := strings.TrimSpace(externalID)
	if id == "" {
		return nil, fmt.Errorf("%w: external_id is required", ErrInvalidInput)
	}
	token, err := a.AccessToken(ctx)
	if err != nil {
		return nil, err
	}

	endpoint := strings.TrimRight(a.apiBaseURL.String(), "/") + "/files/" + url.PathEscape(id) + "?alt=media&supportsAllDrives=true"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if length > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", offset, offset+length-1))
	} else if offset > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-", offset))
	}

	resp, err := a.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("cloudassets: gdrive download: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return nil, ErrNotFound
	}
	if resp.StatusCode == http.StatusRequestedRangeNotSatisfiable {
		return []byte{}, nil
	}
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return nil, fmt.Errorf("%w: gdrive download HTTP %d", ErrAuthFailed, resp.StatusCode)
	}
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
		return nil, fmt.Errorf("cloudassets: gdrive download returned HTTP %d", resp.StatusCode)
	}

	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("cloudassets: gdrive read body: %w", err)
	}
	if resp.StatusCode == http.StatusOK && (offset > 0 || length > 0) {
		return sliceRangeBytes(data, offset, length), nil
	}
	return data, nil
}

// ResumableWrite buffers chunks and commits to Google Drive upload endpoint when Final=true.
func (a *GDriveAdapter) ResumableWrite(ctx context.Context, _ string, req ResumableWriteRequest) (ResumableWriteResult, error) {
	if strings.TrimSpace(req.RelPath) == "" {
		return ResumableWriteResult{}, fmt.Errorf("%w: rel_path is required", ErrInvalidInput)
	}
	if req.ChunkOffset < 0 {
		return ResumableWriteResult{}, fmt.Errorf("%w: chunk_offset must be >= 0", ErrInvalidInput)
	}

	var finalData []byte
	var sessID, mimeType, extID string
	now := a.nowFn().UTC()

	a.sessMu.Lock()
	sessID = strings.TrimSpace(req.UploadSessionID)
	var sess *gdriveUploadSession
	if sessID != "" {
		sess = a.sessions[sessID]
	}
	if sess == nil {
		a.seq++
		if sessID == "" {
			sessID = fmt.Sprintf("up-gdrive-%d", a.seq)
		}
		mimeType = strings.TrimSpace(req.MimeType)
		if mimeType == "" {
			mimeType = "application/octet-stream"
		}
		extID = strings.TrimSpace(req.ExternalID)
		sess = &gdriveUploadSession{
			id:         sessID,
			relPath:    req.RelPath,
			externalID: extID,
			mimeType:   mimeType,
		}
		a.sessions[sessID] = sess
	} else {
		mimeType = sess.mimeType
		extID = sess.externalID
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
		a.sessMu.Unlock()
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
	a.sessMu.Unlock()

	token, err := a.AccessToken(ctx)
	if err != nil {
		return ResumableWriteResult{}, err
	}

	method := http.MethodPost
	uploadURL := strings.TrimRight(a.uploadBaseURL.String(), "/") + "/files?uploadType=media&supportsAllDrives=true"
	if extID != "" {
		method = http.MethodPatch
		uploadURL = strings.TrimRight(a.uploadBaseURL.String(), "/") + "/files/" + url.PathEscape(extID) + "?uploadType=media&supportsAllDrives=true"
	}

	httpReq, err := http.NewRequestWithContext(ctx, method, uploadURL, bytes.NewReader(finalData))
	if err != nil {
		return ResumableWriteResult{}, err
	}
	httpReq.ContentLength = int64(len(finalData))
	httpReq.Header.Set("Authorization", "Bearer "+token)
	httpReq.Header.Set("Content-Type", mimeType)

	resp, err := a.httpClient.Do(httpReq)
	if err != nil {
		return ResumableWriteResult{}, fmt.Errorf("cloudassets: gdrive upload: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return ResumableWriteResult{}, fmt.Errorf("%w: gdrive upload HTTP %d", ErrAuthFailed, resp.StatusCode)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return ResumableWriteResult{}, fmt.Errorf("cloudassets: gdrive upload returned HTTP %d", resp.StatusCode)
	}

	var uploaded gdriveFileMeta
	_ = json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&uploaded)
	outID := uploaded.ID
	if outID == "" {
		outID = extID
	}
	outRev := uploaded.Version
	if outRev == "" {
		outRev = uploaded.MD5Checksum
	}
	shaSum := sha256.Sum256(finalData)
	shaHex := hex.EncodeToString(shaSum[:])
	if outRev == "" {
		outRev = shaHex[:16]
	}

	return ResumableWriteResult{
		UploadSessionID: sessID,
		ExternalID:      outID,
		ExternalRev:     outRev,
		SizeBytes:       int64(len(finalData)),
		SHA256:          shaHex,
		Completed:       true,
		UpdatedAt:       a.nowFn().UTC(),
	}, nil
}

// ExportNative exports a Google Docs/Sheets/Slides native document via `/drive/v3/files/<id>/export?mimeType=...`.
func (a *GDriveAdapter) ExportNative(ctx context.Context, _, externalID, targetFormat string) (ExportResult, error) {
	format, mimeType, err := resolveExportMime(targetFormat)
	if err != nil {
		return ExportResult{}, err
	}
	id := strings.TrimSpace(externalID)
	if id == "" {
		return ExportResult{}, fmt.Errorf("%w: external_id is required", ErrInvalidInput)
	}
	token, err := a.AccessToken(ctx)
	if err != nil {
		return ExportResult{}, err
	}

	q := url.Values{}
	q.Set("mimeType", mimeType)
	endpoint := strings.TrimRight(a.apiBaseURL.String(), "/") + "/files/" + url.PathEscape(id) + "/export?" + q.Encode()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return ExportResult{}, err
	}
	req.Header.Set("Authorization", "Bearer "+token)

	resp, err := a.httpClient.Do(req)
	if err != nil {
		return ExportResult{}, fmt.Errorf("cloudassets: gdrive export: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return ExportResult{}, ErrNotFound
	}
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return ExportResult{}, fmt.Errorf("%w: gdrive export HTTP %d", ErrAuthFailed, resp.StatusCode)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return ExportResult{}, fmt.Errorf("cloudassets: gdrive export returned HTTP %d", resp.StatusCode)
	}

	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return ExportResult{}, fmt.Errorf("cloudassets: gdrive read export body: %w", err)
	}
	sum := sha256.Sum256(data)
	return ExportResult{
		TargetFormat: format,
		MimeType:     mimeType,
		Data:         data,
		SHA256:       hex.EncodeToString(sum[:]),
	}, nil
}

func gdriveMetaToRemoteItem(meta gdriveFileMeta) RemoteItem {
	sizeBytes, _ := strconv.ParseInt(strings.TrimSpace(meta.Size), 10, 64)
	isDir := meta.MimeType == "application/vnd.google-apps.folder"
	nativeKind := ""
	switch meta.MimeType {
	case "application/vnd.google-apps.document":
		nativeKind = "gdoc"
	case "application/vnd.google-apps.spreadsheet":
		nativeKind = "gsheet"
	case "application/vnd.google-apps.presentation":
		nativeKind = "gslide"
	}
	rev := strings.TrimSpace(meta.Version)
	if rev == "" {
		rev = strings.TrimSpace(meta.MD5Checksum)
	}
	if rev == "" {
		rev = strings.TrimSpace(meta.ModifiedTime)
	}
	return RemoteItem{
		ExternalID:  meta.ID,
		ExternalRev: rev,
		RelPath:     strings.TrimPrefix(strings.TrimSpace(meta.Name), "/"),
		SizeBytes:   sizeBytes,
		SHA256:      strings.TrimSpace(meta.SHA256Checksum),
		MimeType:    meta.MimeType,
		IsDir:       isDir,
		NativeKind:  nativeKind,
		ModifiedAt:  parseRemoteTime(meta.ModifiedTime),
		Metadata: map[string]any{
			"provider": ProviderGDrive,
			"md5":      meta.MD5Checksum,
		},
	}
}

// ============================================================================
// 2. Feishu Drive Real Tenant Access Token Adapter (feishu_drive)
// ============================================================================

const defaultFeishuAPIBase = "https://open.feishu.cn"

// FeishuDriveConfig configures the real Feishu OpenAPI Drive ProviderAdapter.
type FeishuDriveConfig struct {
	AppID           string           `json:"app_id"`
	AppSecret       string           `json:"app_secret"`
	APIBaseURL      string           `json:"api_base_url,omitempty"`
	AllowLoopback   bool             `json:"allow_loopback,omitempty"`
	AllowPrivateLAN bool             `json:"allow_private_lan,omitempty"`
	HTTPClient      *http.Client     `json:"-"`
	Now             func() time.Time `json:"-"`
}

var (
	_ ProviderAdapter  = (*FeishuDriveAdapter)(nil)
	_ ConnectionTester = (*FeishuDriveAdapter)(nil)
)

type feishuUploadSession struct {
	id         string
	relPath    string
	externalID string
	mimeType   string
	buf        []byte
}

// FeishuDriveAdapter implements ProviderAdapter and ConnectionTester against Feishu OpenAPI
// (`/open-apis/auth/v3/tenant_access_token/internal`, `/open-apis/drive/v1/files`, media downloads & uploads).
type FeishuDriveAdapter struct {
	cfg        FeishuDriveConfig
	baseURL    *url.URL
	httpClient *http.Client
	nowFn      func() time.Time

	tokenMu        sync.Mutex
	cachedToken    string
	tokenExpiresAt time.Time

	sessMu   sync.Mutex
	seq      int64
	sessions map[string]*feishuUploadSession
}

// NewFeishuDriveAdapter validates cfg (including SSRF checks) and constructs a FeishuDriveAdapter.
func NewFeishuDriveAdapter(cfg FeishuDriveConfig) (*FeishuDriveAdapter, error) {
	if strings.TrimSpace(cfg.AppID) == "" || strings.TrimSpace(cfg.AppSecret) == "" {
		return nil, fmt.Errorf("%w: feishu_drive requires app_id and app_secret", ErrInvalidInput)
	}
	if strings.TrimSpace(cfg.APIBaseURL) == "" {
		cfg.APIBaseURL = defaultFeishuAPIBase
	}

	ssrfOpts := endpointSSRFOptions{
		AllowLoopback:   cfg.AllowLoopback,
		AllowPrivateLAN: cfg.AllowPrivateLAN,
	}
	parsedURL, err := validateEndpointURL(cfg.APIBaseURL, ssrfOpts)
	if err != nil {
		return nil, fmt.Errorf("feishu_drive api_base_url: %w", err)
	}

	client := cfg.HTTPClient
	if client == nil {
		client = newSSRFSafeHTTPClient(30*time.Second, ssrfOpts)
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}

	return &FeishuDriveAdapter{
		cfg:        cfg,
		baseURL:    parsedURL,
		httpClient: client,
		nowFn:      nowFn,
		sessions:   make(map[string]*feishuUploadSession),
	}, nil
}

// Provider returns ProviderFeishuDrive ("feishu_drive").
func (a *FeishuDriveAdapter) Provider() string { return ProviderFeishuDrive }

func (a *FeishuDriveAdapter) openAPIURL(apiPath string) string {
	base := strings.TrimRight(a.baseURL.String(), "/")
	base = strings.TrimSuffix(base, "/open-apis")
	return base + "/open-apis/" + strings.TrimPrefix(apiPath, "/")
}

// TenantAccessToken fetches and caches a Feishu `tenant_access_token` from
// `/open-apis/auth/v3/tenant_access_token/internal`.
func (a *FeishuDriveAdapter) TenantAccessToken(ctx context.Context) (string, error) {
	a.tokenMu.Lock()
	defer a.tokenMu.Unlock()

	now := a.nowFn()
	if a.cachedToken != "" && now.Add(60*time.Second).Before(a.tokenExpiresAt) {
		return a.cachedToken, nil
	}

	payload, _ := json.Marshal(map[string]string{
		"app_id":     a.cfg.AppID,
		"app_secret": a.cfg.AppSecret,
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, a.openAPIURL("auth/v3/tenant_access_token/internal"), bytes.NewReader(payload))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json; charset=utf-8")

	resp, err := a.httpClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("cloudassets: feishu tenant_access_token request: %w", err)
	}
	defer resp.Body.Close()

	var out struct {
		Code              int    `json:"code"`
		Msg               string `json:"msg"`
		TenantAccessToken string `json:"tenant_access_token"`
		Expire            int64  `json:"expire"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&out); err != nil {
		return "", fmt.Errorf("cloudassets: feishu decode token response: %w", err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 || out.Code != 0 || out.TenantAccessToken == "" {
		return "", fmt.Errorf("%w: feishu tenant_access_token failed (HTTP %d, code=%d, msg=%s)", ErrAuthFailed, resp.StatusCode, out.Code, out.Msg)
	}

	ttl := time.Duration(out.Expire) * time.Second
	if ttl <= 0 {
		ttl = 7200 * time.Second
	}
	a.cachedToken = out.TenantAccessToken
	a.tokenExpiresAt = now.Add(ttl)
	return a.cachedToken, nil
}

// TestConnection verifies Feishu tenant_access_token acquisition and probes `/open-apis/drive/v1/files`.
func (a *FeishuDriveAdapter) TestConnection(ctx context.Context, rootRef string) (*ConnectionTestResult, error) {
	started := time.Now()
	token, err := a.TenantAccessToken(ctx)
	if err != nil {
		return &ConnectionTestResult{
			Provider:  ProviderFeishuDrive,
			OK:        false,
			LatencyMS: time.Since(started).Milliseconds(),
			Endpoint:  sanitizeEndpoint(a.baseURL),
			Message:   err.Error(),
			CheckedAt: time.Now().UTC(),
		}, err
	}

	q := url.Values{}
	q.Set("page_size", "1")
	if folder := cleanFeishuFolderRef(rootRef); folder != "" {
		q.Set("folder_token", folder)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, a.openAPIURL("drive/v1/files")+"?"+q.Encode(), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)

	resp, err := a.httpClient.Do(req)
	latency := time.Since(started).Milliseconds()
	checkedAt := time.Now().UTC()
	if err != nil {
		return &ConnectionTestResult{
			Provider:  ProviderFeishuDrive,
			OK:        false,
			LatencyMS: latency,
			Endpoint:  sanitizeEndpoint(a.baseURL),
			Message:   fmt.Sprintf("feishu drive probe failed: %v", err),
			CheckedAt: checkedAt,
		}, err
	}
	defer resp.Body.Close()

	var out struct {
		Code int    `json:"code"`
		Msg  string `json:"msg"`
	}
	_ = json.NewDecoder(io.LimitReader(resp.Body, 64*1024)).Decode(&out)
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		authErr := fmt.Errorf("%w: feishu drive probe HTTP %d", ErrAuthFailed, resp.StatusCode)
		return &ConnectionTestResult{
			Provider:  ProviderFeishuDrive,
			OK:        false,
			LatencyMS: latency,
			Endpoint:  sanitizeEndpoint(a.baseURL),
			Message:   authErr.Error(),
			CheckedAt: checkedAt,
		}, authErr
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 || out.Code != 0 {
		probeErr := fmt.Errorf("cloudassets: feishu drive probe failed (HTTP %d, code=%d, msg=%s)", resp.StatusCode, out.Code, out.Msg)
		return &ConnectionTestResult{
			Provider:  ProviderFeishuDrive,
			OK:        false,
			LatencyMS: latency,
			Endpoint:  sanitizeEndpoint(a.baseURL),
			Message:   probeErr.Error(),
			CheckedAt: checkedAt,
		}, probeErr
	}

	return &ConnectionTestResult{
		Provider:  ProviderFeishuDrive,
		OK:        true,
		LatencyMS: latency,
		Endpoint:  sanitizeEndpoint(a.baseURL),
		Message:   "connected to Feishu Drive",
		CheckedAt: checkedAt,
	}, nil
}

// ListDelta lists files in a Feishu Drive folder via `/open-apis/drive/v1/files` with pagination.
func (a *FeishuDriveAdapter) ListDelta(ctx context.Context, rootRef string, cursor map[string]any) (DeltaPage, error) {
	token, err := a.TenantAccessToken(ctx)
	if err != nil {
		return DeltaPage{}, err
	}

	q := url.Values{}
	q.Set("page_size", "200")
	if folder := cleanFeishuFolderRef(rootRef); folder != "" {
		q.Set("folder_token", folder)
	}
	if cursor != nil {
		if pt := strings.TrimSpace(stringFromMap(cursor, "page_token")); pt != "" {
			q.Set("page_token", pt)
		}
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, a.openAPIURL("drive/v1/files")+"?"+q.Encode(), nil)
	if err != nil {
		return DeltaPage{}, err
	}
	req.Header.Set("Authorization", "Bearer "+token)

	resp, err := a.httpClient.Do(req)
	if err != nil {
		return DeltaPage{}, fmt.Errorf("cloudassets: feishu list files: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return DeltaPage{}, fmt.Errorf("%w: feishu list files HTTP %d", ErrAuthFailed, resp.StatusCode)
	}

	var out struct {
		Code int    `json:"code"`
		Msg  string `json:"msg"`
		Data struct {
			Files []struct {
				Token        string          `json:"token"`
				Name         string          `json:"name"`
				Type         string          `json:"type"`
				ParentToken  string          `json:"parent_token"`
				ModifiedTime json.RawMessage `json:"modified_time"`
				Size         int64           `json:"size"`
				Rev          string          `json:"rev"`
			} `json:"files"`
			HasMore       bool   `json:"has_more"`
			NextPageToken string `json:"next_page_token"`
		} `json:"data"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 16*1024*1024)).Decode(&out); err != nil {
		return DeltaPage{}, fmt.Errorf("cloudassets: feishu decode list files: %w", err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 || out.Code != 0 {
		return DeltaPage{}, fmt.Errorf("cloudassets: feishu list files failed (HTTP %d, code=%d, msg=%s)", resp.StatusCode, out.Code, out.Msg)
	}

	items := make([]RemoteItem, 0, len(out.Data.Files))
	for _, f := range out.Data.Files {
		modStr := strings.Trim(strings.TrimSpace(string(f.ModifiedTime)), `"`)
		modTime := parseRemoteTime(modStr)
		isDir := f.Type == "folder"
		nativeKind := ""
		switch f.Type {
		case "doc", "docx", "sheet", "bitable", "slides", "mindnote":
			nativeKind = "feishu_" + f.Type
		}
		rev := strings.TrimSpace(f.Rev)
		if rev == "" {
			if modStr != "" {
				rev = "ts-" + modStr
			} else {
				rev = "v1"
			}
		}
		items = append(items, RemoteItem{
			ExternalID:  f.Token,
			ExternalRev: rev,
			RelPath:     strings.TrimPrefix(strings.TrimSpace(f.Name), "/"),
			SizeBytes:   f.Size,
			IsDir:       isDir,
			NativeKind:  nativeKind,
			ModifiedAt:  modTime,
			Metadata: map[string]any{
				"provider":     ProviderFeishuDrive,
				"feishu_type":  f.Type,
				"parent_token": f.ParentToken,
			},
		})
	}

	nextCursor := map[string]any{
		"provider":  ProviderFeishuDrive,
		"synced_at": a.nowFn().UTC().Format(time.RFC3339Nano),
	}
	if out.Data.HasMore && strings.TrimSpace(out.Data.NextPageToken) != "" {
		nextCursor["page_token"] = strings.TrimSpace(out.Data.NextPageToken)
	}

	return DeltaPage{
		Items:      items,
		NextCursor: nextCursor,
		HasMore:    out.Data.HasMore && strings.TrimSpace(out.Data.NextPageToken) != "",
	}, nil
}

// Stat queries metadata for a Feishu Drive file via `/open-apis/drive/v1/metas/batch_query`.
func (a *FeishuDriveAdapter) Stat(ctx context.Context, _, externalID string) (RemoteItem, error) {
	id := strings.TrimSpace(externalID)
	if id == "" {
		return RemoteItem{}, fmt.Errorf("%w: external_id is required", ErrInvalidInput)
	}
	token, err := a.TenantAccessToken(ctx)
	if err != nil {
		return RemoteItem{}, err
	}

	payload, _ := json.Marshal(map[string]any{
		"request_docs": []map[string]string{
			{"doc_token": id, "doc_type": "file"},
		},
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, a.openAPIURL("drive/v1/metas/batch_query"), bytes.NewReader(payload))
	if err != nil {
		return RemoteItem{}, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json; charset=utf-8")

	resp, err := a.httpClient.Do(req)
	if err != nil {
		return RemoteItem{}, fmt.Errorf("cloudassets: feishu batch_query: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return RemoteItem{}, ErrNotFound
	}
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return RemoteItem{}, fmt.Errorf("%w: feishu batch_query HTTP %d", ErrAuthFailed, resp.StatusCode)
	}

	var out struct {
		Code int    `json:"code"`
		Msg  string `json:"msg"`
		Data struct {
			Metas []struct {
				DocToken         string          `json:"doc_token"`
				DocType          string          `json:"doc_type"`
				Title            string          `json:"title"`
				LatestModifyTime json.RawMessage `json:"latest_modify_time"`
				Size             int64           `json:"size"`
			} `json:"metas"`
		} `json:"data"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&out); err != nil {
		return RemoteItem{}, fmt.Errorf("cloudassets: feishu decode batch_query: %w", err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 || out.Code != 0 {
		return RemoteItem{}, fmt.Errorf("cloudassets: feishu batch_query failed (HTTP %d, code=%d, msg=%s)", resp.StatusCode, out.Code, out.Msg)
	}
	if len(out.Data.Metas) == 0 {
		return RemoteItem{}, ErrNotFound
	}
	m := out.Data.Metas[0]
	modStr := strings.Trim(strings.TrimSpace(string(m.LatestModifyTime)), `"`)
	return RemoteItem{
		ExternalID:  m.DocToken,
		ExternalRev: "ts-" + modStr,
		RelPath:     strings.TrimPrefix(strings.TrimSpace(m.Title), "/"),
		SizeBytes:   m.Size,
		ModifiedAt:  parseRemoteTime(modStr),
		Metadata: map[string]any{
			"provider":    ProviderFeishuDrive,
			"feishu_type": m.DocType,
		},
	}, nil
}

// RangeRead downloads file bytes via `/open-apis/drive/v1/medias/<externalID>/download` with Range support.
func (a *FeishuDriveAdapter) RangeRead(ctx context.Context, _, externalID string, offset, length int64) ([]byte, error) {
	if offset < 0 {
		return nil, fmt.Errorf("%w: offset must be >= 0", ErrInvalidInput)
	}
	id := strings.TrimSpace(externalID)
	if id == "" {
		return nil, fmt.Errorf("%w: external_id is required", ErrInvalidInput)
	}
	token, err := a.TenantAccessToken(ctx)
	if err != nil {
		return nil, err
	}

	endpoint := a.openAPIURL("drive/v1/medias/" + url.PathEscape(id) + "/download")
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if length > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-%d", offset, offset+length-1))
	} else if offset > 0 {
		req.Header.Set("Range", fmt.Sprintf("bytes=%d-", offset))
	}

	resp, err := a.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("cloudassets: feishu media download: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return nil, ErrNotFound
	}
	if resp.StatusCode == http.StatusRequestedRangeNotSatisfiable {
		return []byte{}, nil
	}
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return nil, fmt.Errorf("%w: feishu media download HTTP %d", ErrAuthFailed, resp.StatusCode)
	}
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
		return nil, fmt.Errorf("cloudassets: feishu media download returned HTTP %d", resp.StatusCode)
	}

	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("cloudassets: feishu read download body: %w", err)
	}
	if resp.StatusCode == http.StatusOK && (offset > 0 || length > 0) {
		return sliceRangeBytes(data, offset, length), nil
	}
	return data, nil
}

// ResumableWrite buffers chunks and uploads via `/open-apis/drive/v1/files/upload_all` when Final=true.
func (a *FeishuDriveAdapter) ResumableWrite(ctx context.Context, rootRef string, req ResumableWriteRequest) (ResumableWriteResult, error) {
	if strings.TrimSpace(req.RelPath) == "" {
		return ResumableWriteResult{}, fmt.Errorf("%w: rel_path is required", ErrInvalidInput)
	}
	if req.ChunkOffset < 0 {
		return ResumableWriteResult{}, fmt.Errorf("%w: chunk_offset must be >= 0", ErrInvalidInput)
	}

	var finalData []byte
	var sessID, relPath string
	now := a.nowFn().UTC()

	a.sessMu.Lock()
	sessID = strings.TrimSpace(req.UploadSessionID)
	var sess *feishuUploadSession
	if sessID != "" {
		sess = a.sessions[sessID]
	}
	if sess == nil {
		a.seq++
		if sessID == "" {
			sessID = fmt.Sprintf("up-feishu-%d", a.seq)
		}
		relPath = req.RelPath
		sess = &feishuUploadSession{
			id:         sessID,
			relPath:    relPath,
			externalID: strings.TrimSpace(req.ExternalID),
			mimeType:   req.MimeType,
		}
		a.sessions[sessID] = sess
	} else {
		relPath = sess.relPath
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
		a.sessMu.Unlock()
		return ResumableWriteResult{
			UploadSessionID: sessID,
			ExternalID:      sess.externalID,
			SizeBytes:       sizeSoFar,
			Completed:       false,
			UpdatedAt:       now,
		}, nil
	}

	finalData = append([]byte(nil), sess.buf...)
	delete(a.sessions, sessID)
	a.sessMu.Unlock()

	token, err := a.TenantAccessToken(ctx)
	if err != nil {
		return ResumableWriteResult{}, err
	}

	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	fileName := path.Base(strings.ReplaceAll(relPath, "\\", "/"))
	_ = mw.WriteField("file_name", fileName)
	_ = mw.WriteField("parent_type", "explorer")
	_ = mw.WriteField("parent_node", cleanFeishuFolderRef(rootRef))
	_ = mw.WriteField("size", strconv.Itoa(len(finalData)))
	fw, err := mw.CreateFormFile("file", fileName)
	if err != nil {
		return ResumableWriteResult{}, err
	}
	if _, err := fw.Write(finalData); err != nil {
		return ResumableWriteResult{}, err
	}
	if err := mw.Close(); err != nil {
		return ResumableWriteResult{}, err
	}

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, a.openAPIURL("drive/v1/files/upload_all"), &body)
	if err != nil {
		return ResumableWriteResult{}, err
	}
	httpReq.Header.Set("Authorization", "Bearer "+token)
	httpReq.Header.Set("Content-Type", mw.FormDataContentType())

	resp, err := a.httpClient.Do(httpReq)
	if err != nil {
		return ResumableWriteResult{}, fmt.Errorf("cloudassets: feishu upload_all: %w", err)
	}
	defer resp.Body.Close()

	var out struct {
		Code int    `json:"code"`
		Msg  string `json:"msg"`
		Data struct {
			FileToken string `json:"file_token"`
		} `json:"data"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&out); err != nil {
		return ResumableWriteResult{}, fmt.Errorf("cloudassets: feishu decode upload_all: %w", err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 || out.Code != 0 {
		return ResumableWriteResult{}, fmt.Errorf("cloudassets: feishu upload_all failed (HTTP %d, code=%d, msg=%s)", resp.StatusCode, out.Code, out.Msg)
	}

	shaSum := sha256.Sum256(finalData)
	shaHex := hex.EncodeToString(shaSum[:])
	return ResumableWriteResult{
		UploadSessionID: sessID,
		ExternalID:      out.Data.FileToken,
		ExternalRev:     shaHex[:16],
		SizeBytes:       int64(len(finalData)),
		SHA256:          shaHex,
		Completed:       true,
		UpdatedAt:       a.nowFn().UTC(),
	}, nil
}

// ExportNative exports a Feishu cloud document (docx/sheet) into PDF/DOCX/XLSX/PPTX via Feishu export tasks API.
func (a *FeishuDriveAdapter) ExportNative(ctx context.Context, _, externalID, targetFormat string) (ExportResult, error) {
	format, mimeType, err := resolveExportMime(targetFormat)
	if err != nil {
		return ExportResult{}, err
	}
	id := strings.TrimSpace(externalID)
	if id == "" {
		return ExportResult{}, fmt.Errorf("%w: external_id is required", ErrInvalidInput)
	}
	token, err := a.TenantAccessToken(ctx)
	if err != nil {
		return ExportResult{}, err
	}

	docType := "docx"
	if format == "xlsx" {
		docType = "sheet"
	}
	createBody, _ := json.Marshal(map[string]string{
		"file_extension": format,
		"token":          id,
		"type":           docType,
	})
	createReq, err := http.NewRequestWithContext(ctx, http.MethodPost, a.openAPIURL("drive/v1/export_tasks"), bytes.NewReader(createBody))
	if err != nil {
		return ExportResult{}, err
	}
	createReq.Header.Set("Authorization", "Bearer "+token)
	createReq.Header.Set("Content-Type", "application/json; charset=utf-8")

	createResp, err := a.httpClient.Do(createReq)
	if err != nil {
		return ExportResult{}, fmt.Errorf("cloudassets: feishu create export task: %w", err)
	}
	var createOut struct {
		Code int    `json:"code"`
		Msg  string `json:"msg"`
		Data struct {
			Ticket string `json:"ticket"`
		} `json:"data"`
	}
	decErr := json.NewDecoder(io.LimitReader(createResp.Body, 1<<20)).Decode(&createOut)
	_ = createResp.Body.Close()
	if createResp.StatusCode < 200 || createResp.StatusCode >= 300 || decErr != nil || createOut.Code != 0 || createOut.Data.Ticket == "" {
		return ExportResult{}, fmt.Errorf("cloudassets: feishu export task create failed (HTTP %d, code=%d, msg=%s)", createResp.StatusCode, createOut.Code, createOut.Msg)
	}

	// Query export task status to retrieve resulting file_token.
	queryURL := a.openAPIURL("drive/v1/export_tasks/"+url.PathEscape(createOut.Data.Ticket)) + "?token=" + url.QueryEscape(id)
	queryReq, err := http.NewRequestWithContext(ctx, http.MethodGet, queryURL, nil)
	if err != nil {
		return ExportResult{}, err
	}
	queryReq.Header.Set("Authorization", "Bearer "+token)

	queryResp, err := a.httpClient.Do(queryReq)
	if err != nil {
		return ExportResult{}, fmt.Errorf("cloudassets: feishu query export task: %w", err)
	}
	var queryOut struct {
		Code int    `json:"code"`
		Msg  string `json:"msg"`
		Data struct {
			Result struct {
				FileToken string `json:"file_token"`
				JobStatus int    `json:"job_status"`
			} `json:"result"`
		} `json:"data"`
	}
	decErr = json.NewDecoder(io.LimitReader(queryResp.Body, 1<<20)).Decode(&queryOut)
	_ = queryResp.Body.Close()
	if queryResp.StatusCode < 200 || queryResp.StatusCode >= 300 || decErr != nil || queryOut.Code != 0 || queryOut.Data.Result.FileToken == "" {
		return ExportResult{}, fmt.Errorf("cloudassets: feishu export task status failed (HTTP %d, code=%d)", queryResp.StatusCode, queryOut.Code)
	}

	dlURL := a.openAPIURL("drive/v1/export_tasks/file/" + url.PathEscape(queryOut.Data.Result.FileToken) + "/download")
	dlReq, err := http.NewRequestWithContext(ctx, http.MethodGet, dlURL, nil)
	if err != nil {
		return ExportResult{}, err
	}
	dlReq.Header.Set("Authorization", "Bearer "+token)

	dlResp, err := a.httpClient.Do(dlReq)
	if err != nil {
		return ExportResult{}, fmt.Errorf("cloudassets: feishu download export: %w", err)
	}
	defer dlResp.Body.Close()
	if dlResp.StatusCode < 200 || dlResp.StatusCode >= 300 {
		return ExportResult{}, fmt.Errorf("cloudassets: feishu download export returned HTTP %d", dlResp.StatusCode)
	}
	data, err := io.ReadAll(dlResp.Body)
	if err != nil {
		return ExportResult{}, fmt.Errorf("cloudassets: feishu read export body: %w", err)
	}
	sum := sha256.Sum256(data)
	return ExportResult{
		TargetFormat: format,
		MimeType:     mimeType,
		Data:         data,
		SHA256:       hex.EncodeToString(sum[:]),
	}, nil
}

// ============================================================================
// Credential-Driven Real Adapter Factory
// ============================================================================

// NewAdapterFromCredentials constructs a real production ProviderAdapter from decrypted store credentials JSON.
func NewAdapterFromCredentials(provider, rootRef string, credentialsJSON []byte, opts AdapterFactoryOptions) (ProviderAdapter, error) {
	normProvider := strings.ToLower(strings.TrimSpace(provider))
	rawMap := make(map[string]any)
	if len(bytes.TrimSpace(credentialsJSON)) > 0 {
		if err := json.Unmarshal(credentialsJSON, &rawMap); err != nil {
			return nil, fmt.Errorf("%w: invalid credentials JSON for provider %q", ErrInvalidInput, normProvider)
		}
	}

	switch normProvider {
	case ProviderS3:
		cfg := S3Config{
			Endpoint:        firstMapString(rawMap, "endpoint", "endpoint_url", "url"),
			Region:          firstMapString(rawMap, "region", "aws_region"),
			Bucket:          firstMapString(rawMap, "bucket", "bucket_name"),
			Prefix:          firstMapString(rawMap, "prefix"),
			AccessKeyID:     firstMapString(rawMap, "access_key_id", "access_key"),
			SecretAccessKey: firstMapString(rawMap, "secret_access_key", "secret_key"),
			SessionToken:    firstMapString(rawMap, "session_token"),
			AllowLoopback:   opts.AllowLoopback || boolFromMap(rawMap, "allow_loopback"),
			AllowPrivateLAN: opts.AllowPrivateLAN || boolFromMap(rawMap, "allow_private_lan"),
			HTTPClient:      opts.HTTPClient,
			Now:             opts.Now,
		}
		if b, ok := optionalBoolFromMap(rawMap, "use_path_style", "path_style", "force_path_style"); ok {
			cfg.UsePathStyle = &b
		}
		return NewS3Adapter(cfg)

	case ProviderWebDAV:
		endpoint := firstMapString(rawMap, "endpoint", "endpoint_url", "url")
		if endpoint == "" && (strings.HasPrefix(rootRef, "http://") || strings.HasPrefix(rootRef, "https://")) {
			endpoint = rootRef
		}
		cfg := WebDAVConfig{
			Endpoint:        endpoint,
			BasePath:        firstMapString(rawMap, "base_path"),
			Username:        firstMapString(rawMap, "username", "user"),
			Password:        firstMapString(rawMap, "password", "pass"),
			BearerToken:     firstMapString(rawMap, "bearer_token", "token", "access_token"),
			AllowLoopback:   opts.AllowLoopback || boolFromMap(rawMap, "allow_loopback"),
			AllowPrivateLAN: opts.AllowPrivateLAN || boolFromMap(rawMap, "allow_private_lan"),
			HTTPClient:      opts.HTTPClient,
			Now:             opts.Now,
		}
		return NewWebDAVAdapter(cfg)

	case ProviderGDrive:
		cfg := GDriveConfig{
			ClientID:        firstMapString(rawMap, "client_id"),
			ClientSecret:    firstMapString(rawMap, "client_secret"),
			RefreshToken:    firstMapString(rawMap, "refresh_token"),
			AccessToken:     firstMapString(rawMap, "access_token"),
			TokenURL:        firstMapString(rawMap, "token_url"),
			APIBaseURL:      firstMapString(rawMap, "api_base_url", "endpoint"),
			UploadBaseURL:   firstMapString(rawMap, "upload_base_url"),
			AllowLoopback:   opts.AllowLoopback || boolFromMap(rawMap, "allow_loopback"),
			AllowPrivateLAN: opts.AllowPrivateLAN || boolFromMap(rawMap, "allow_private_lan"),
			HTTPClient:      opts.HTTPClient,
			Now:             opts.Now,
		}
		return NewGDriveAdapter(cfg)

	case ProviderFeishuDrive:
		cfg := FeishuDriveConfig{
			AppID:           firstMapString(rawMap, "app_id"),
			AppSecret:       firstMapString(rawMap, "app_secret"),
			APIBaseURL:      firstMapString(rawMap, "api_base_url", "endpoint"),
			AllowLoopback:   opts.AllowLoopback || boolFromMap(rawMap, "allow_loopback"),
			AllowPrivateLAN: opts.AllowPrivateLAN || boolFromMap(rawMap, "allow_private_lan"),
			HTTPClient:      opts.HTTPClient,
			Now:             opts.Now,
		}
		return NewFeishuDriveAdapter(cfg)

	default:
		return nil, fmt.Errorf("%w: no built-in real adapter for provider %q", ErrInvalidInput, normProvider)
	}
}

func resolveExportMime(targetFormat string) (string, string, error) {
	format := strings.ToLower(strings.TrimSpace(targetFormat))
	switch format {
	case "pdf":
		return format, "application/pdf", nil
	case "docx":
		return format, "application/vnd.openxmlformats-officedocument.wordprocessingml.document", nil
	case "xlsx":
		return format, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", nil
	case "pptx":
		return format, "application/vnd.openxmlformats-officedocument.presentationml.presentation", nil
	default:
		return "", "", fmt.Errorf("%w: %q (supported: pdf, docx, xlsx, pptx)", ErrUnsupportedExport, targetFormat)
	}
}

func cleanFeishuFolderRef(rootRef string) string {
	ref := strings.TrimSpace(rootRef)
	ref = strings.TrimPrefix(ref, "feishu://")
	ref = strings.Trim(ref, "/")
	if idx := strings.LastIndexByte(ref, '/'); idx >= 0 {
		ref = ref[idx+1:]
	}
	return ref
}

func firstMapString(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k]; ok {
			if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
		}
	}
	return ""
}

func boolFromMap(m map[string]any, key string) bool {
	if v, ok := m[key]; ok {
		if b, ok := v.(bool); ok {
			return b
		}
	}
	return false
}

func optionalBoolFromMap(m map[string]any, keys ...string) (bool, bool) {
	for _, k := range keys {
		if v, ok := m[k]; ok {
			if b, ok := v.(bool); ok {
				return b, true
			}
		}
	}
	return false, false
}
