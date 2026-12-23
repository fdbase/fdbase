package kb

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"mime/multipart"
	"net"
	"net/http"
	"net/netip"
	"net/textproto"
	"net/url"
	"path"
	"strconv"
	"strings"
	"time"
)

const (
	// RefineryEngineAuto lets the external refinery service pick its preferred backend (Docling/MarkItDown).
	RefineryEngineAuto = "auto"
	// RefineryEngineDocling targets a Docling Serve v1 compatible HTTP endpoint.
	RefineryEngineDocling = "docling"
	// RefineryEngineMarkItDown targets a MarkItDown compatible HTTP endpoint.
	RefineryEngineMarkItDown = "markitdown"

	defaultExternalRefineryTimeout   = 60 * time.Second
	maxExternalRefineryResponseBytes = 32 << 20 // 32 MiB
)

var (
	// ErrUnsafeRefineryURL indicates an external refinery BaseURL failed SSRF/scheme validation.
	ErrUnsafeRefineryURL = errors.New("kb: unsafe external refinery URL")
	// ErrExternalRefineryFailed indicates the remote Docling/MarkItDown service returned an error or invalid payload.
	ErrExternalRefineryFailed = errors.New("kb: external refinery request failed")
)

// ExternalRefineryConfig configures the stateless HTTP adapter for Docling / MarkItDown document refinement.
type ExternalRefineryConfig struct {
	BaseURL              string
	APIKey               string
	Engine               string        // "docling" | "markitdown" | "auto" (defaults to "auto")
	Timeout              time.Duration // defaults to 60s when <= 0
	AllowPrivateLoopback bool          // when true, allows loopback & RFC1918 targets (e.g., local Docker or httptest)
	HTTPClient           *http.Client  // optional custom client; when nil an SSRF-guarded client is constructed
}

// SourceAnchor represents a provenance coordinate extracted by an external refinery engine.
// BBox uses normalized [x0, y0, x1, y1] coordinates clamped to [0, 1].
type SourceAnchor struct {
	Page       int        `json:"page,omitempty"`
	Sheet      string     `json:"sheet,omitempty"`
	Row        int        `json:"row,omitempty"`
	Slide      int        `json:"slide,omitempty"`
	BBox       [4]float64 `json:"bbox,omitempty"`
	Snippet    string     `json:"snippet,omitempty"`
	ChunkIndex int        `json:"chunk_index,omitempty"`
}

// HasBBox reports whether this anchor carries a non-zero bounding box.
func (a SourceAnchor) HasBBox() bool {
	return a.BBox[0] != 0 || a.BBox[1] != 0 || a.BBox[2] != 0 || a.BBox[3] != 0
}

// ExternalRefineResponse holds structured Markdown and provenance anchors returned by Docling / MarkItDown.
type ExternalRefineResponse struct {
	Markdown   string         `json:"markdown"`
	Anchors    []SourceAnchor `json:"anchors,omitempty"`
	Engine     string         `json:"engine,omitempty"`
	PageCount  int            `json:"page_count,omitempty"`
	OCRApplied bool           `json:"ocr_applied,omitempty"`
	Metadata   map[string]any `json:"metadata,omitempty"`
}

// DetailedRefineResult extends RefineResult with external engine provenance and fallback diagnostics.
type DetailedRefineResult struct {
	*RefineResult
	Engine         string         `json:"engine,omitempty"`
	RefineryStatus string         `json:"refinery_status,omitempty"`
	ProfileHash    string         `json:"profile_hash,omitempty"`
	PageCount      int            `json:"page_count,omitempty"`
	OCRApplied     bool           `json:"ocr_applied,omitempty"`
	NeedsOCR       bool           `json:"needs_ocr,omitempty"`
	Warnings       []string       `json:"warnings,omitempty"`
	Fallback       bool           `json:"fallback"`
	FallbackReason string         `json:"fallback_reason,omitempty"`
	Anchors        []SourceAnchor `json:"anchors,omitempty"`
	IR             *CanonicalIR   `json:"ir,omitempty"`
}

// ExternalRefineryHTTPError describes a non-2xx response from the external refinery service.
type ExternalRefineryHTTPError struct {
	StatusCode int
	Body       string
}

func (e *ExternalRefineryHTTPError) Error() string {
	if e.Body == "" {
		return fmt.Sprintf("external refinery HTTP %d", e.StatusCode)
	}
	return fmt.Sprintf("external refinery HTTP %d: %s", e.StatusCode, e.Body)
}

func (e *ExternalRefineryHTTPError) Unwrap() error {
	return ErrExternalRefineryFailed
}

// ExternalRefineryClient uploads raw document bytes to a stateless Docling / MarkItDown HTTP service
// and parses Markdown + normalized provenance anchors (page, sheet, row, bbox).
type ExternalRefineryClient struct {
	endpoint             string
	apiKey               string
	engine               string
	timeout              time.Duration
	allowPrivateLoopback bool
	httpClient           *http.Client
}

// ValidateExternalRefineryURL validates scheme, host, and SSRF IP restrictions for a configured refinery BaseURL.
// Cloud metadata and link-local addresses are always rejected; loopback and RFC1918 addresses require allowPrivateLoopback=true.
func ValidateExternalRefineryURL(rawURL string, allowPrivateLoopback bool) (*url.URL, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return nil, fmt.Errorf("%w: %w: base_url is required", ErrInvalidInput, ErrUnsafeRefineryURL)
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return nil, fmt.Errorf("%w: %w: invalid URL %q: %v", ErrInvalidInput, ErrUnsafeRefineryURL, rawURL, err)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil, fmt.Errorf("%w: %w: unsupported scheme %q (only http/https allowed)", ErrInvalidInput, ErrUnsafeRefineryURL, u.Scheme)
	}
	if u.User != nil {
		return nil, fmt.Errorf("%w: %w: credentials in URL are not allowed", ErrInvalidInput, ErrUnsafeRefineryURL)
	}
	host := strings.TrimSpace(u.Hostname())
	if host == "" {
		return nil, fmt.Errorf("%w: %w: host is required", ErrInvalidInput, ErrUnsafeRefineryURL)
	}
	lowerHost := strings.ToLower(strings.TrimSuffix(host, "."))

	// Unconditionally reject cloud metadata hostnames.
	if isCloudMetadataHost(lowerHost) {
		return nil, fmt.Errorf("%w: %w: host %q is blocked", ErrInvalidInput, ErrUnsafeRefineryURL, host)
	}

	if addr, parseErr := netip.ParseAddr(host); parseErr == nil {
		if err := validateRefineryIP(addr, allowPrivateLoopback); err != nil {
			return nil, fmt.Errorf("%w: %w: %v", ErrInvalidInput, ErrUnsafeRefineryURL, err)
		}
	} else if !allowPrivateLoopback {
		if lowerHost == "localhost" || strings.HasSuffix(lowerHost, ".localhost") || strings.HasSuffix(lowerHost, ".local") {
			return nil, fmt.Errorf("%w: %w: loopback/local host %q requires AllowPrivateLoopback=true", ErrInvalidInput, ErrUnsafeRefineryURL, host)
		}
	}

	return u, nil
}

func isCloudMetadataHost(lowerHost string) bool {
	switch lowerHost {
	case "metadata.google.internal", "metadata.goog", "metadata", "instance-data", "169.254.169.254", "169.254.170.2", "100.100.100.200", "fd00:ec2::254":
		return true
	default:
		return false
	}
}

var (
	aliyunMetaAddr = netip.MustParseAddr("100.100.100.200")
	awsIPv6Meta    = netip.MustParseAddr("fd00:ec2::254")
)

func validateRefineryIP(addr netip.Addr, allowPrivateLoopback bool) error {
	addr = addr.Unmap()
	if !addr.IsValid() {
		return errors.New("invalid IP address")
	}
	// Always block unspecified, link-local (including AWS/GCP/Azure 169.254.169.254), multicast, and cloud metadata IPs.
	if addr.IsUnspecified() {
		return fmt.Errorf("unspecified IP %s is blocked", addr)
	}
	if addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() || addr.IsMulticast() {
		return fmt.Errorf("link-local/multicast IP %s is blocked", addr)
	}
	if addr == aliyunMetaAddr || addr == awsIPv6Meta {
		return fmt.Errorf("cloud metadata IP %s is blocked", addr)
	}
	if !allowPrivateLoopback {
		if addr.IsLoopback() {
			return fmt.Errorf("loopback IP %s requires AllowPrivateLoopback=true", addr)
		}
		if addr.IsPrivate() {
			return fmt.Errorf("private IP %s requires AllowPrivateLoopback=true", addr)
		}
	}
	return nil
}

func normalizeRefineryEngine(raw string) (string, error) {
	eng := strings.ToLower(strings.TrimSpace(raw))
	if eng == "" {
		return RefineryEngineAuto, nil
	}
	switch eng {
	case RefineryEngineAuto, RefineryEngineDocling, RefineryEngineMarkItDown:
		return eng, nil
	default:
		return "", fmt.Errorf("%w: unsupported refinery engine %q (want docling|markitdown|auto)", ErrInvalidInput, raw)
	}
}

func buildRefineryEndpoint(u *url.URL, engine string) string {
	cloned := *u
	cleanPath := strings.TrimSpace(cloned.Path)
	if cleanPath == "" || cleanPath == "/" {
		switch engine {
		case RefineryEngineDocling:
			cloned.Path = "/v1/convert/file"
		case RefineryEngineMarkItDown:
			cloned.Path = "/v1/convert"
		default:
			cloned.Path = "/v1/refine"
		}
	}
	return cloned.String()
}

// NewExternalRefineryClient validates configuration and returns a ready-to-use ExternalRefineryClient.
func NewExternalRefineryClient(cfg ExternalRefineryConfig) (*ExternalRefineryClient, error) {
	engine, err := normalizeRefineryEngine(cfg.Engine)
	if err != nil {
		return nil, err
	}
	parsedURL, err := ValidateExternalRefineryURL(cfg.BaseURL, cfg.AllowPrivateLoopback)
	if err != nil {
		return nil, err
	}
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = defaultExternalRefineryTimeout
	}

	httpClient := cfg.HTTPClient
	if httpClient == nil {
		dialer := &net.Dialer{
			Timeout:   10 * time.Second,
			KeepAlive: 30 * time.Second,
		}
		transport := &http.Transport{
			Proxy:               http.ProxyFromEnvironment,
			MaxIdleConns:        16,
			IdleConnTimeout:     60 * time.Second,
			TLSHandshakeTimeout: 10 * time.Second,
			DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
				host, port, splitErr := net.SplitHostPort(address)
				if splitErr != nil {
					return nil, splitErr
				}
				if isCloudMetadataHost(strings.ToLower(strings.TrimSuffix(host, "."))) {
					return nil, fmt.Errorf("%w: host %q is blocked", ErrUnsafeRefineryURL, host)
				}
				if ip, ipErr := netip.ParseAddr(host); ipErr == nil {
					if err := validateRefineryIP(ip, cfg.AllowPrivateLoopback); err != nil {
						return nil, fmt.Errorf("%w: %v", ErrUnsafeRefineryURL, err)
					}
					return dialer.DialContext(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
				}
				addrs, lookupErr := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
				if lookupErr != nil {
					return nil, lookupErr
				}
				if len(addrs) == 0 {
					return nil, fmt.Errorf("%w: host %q resolved to no addresses", ErrUnsafeRefineryURL, host)
				}
				var lastErr error
				for _, ip := range addrs {
					if err := validateRefineryIP(ip, cfg.AllowPrivateLoopback); err != nil {
						return nil, fmt.Errorf("%w: resolved %s -> %v", ErrUnsafeRefineryURL, host, err)
					}
					conn, dialErr := dialer.DialContext(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
					if dialErr == nil {
						return conn, nil
					}
					lastErr = dialErr
				}
				return nil, lastErr
			},
		}
		httpClient = &http.Client{
			Timeout:   timeout,
			Transport: transport,
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
				return fmt.Errorf("%w: HTTP redirects are disallowed for external refinery requests", ErrUnsafeRefineryURL)
			},
		}
	}

	return &ExternalRefineryClient{
		endpoint:             buildRefineryEndpoint(parsedURL, engine),
		apiKey:               strings.TrimSpace(cfg.APIKey),
		engine:               engine,
		timeout:              timeout,
		allowPrivateLoopback: cfg.AllowPrivateLoopback,
		httpClient:           httpClient,
	}, nil
}

// Endpoint returns the resolved HTTP endpoint URL used for document uploads.
func (c *ExternalRefineryClient) Endpoint() string {
	if c == nil {
		return ""
	}
	return c.endpoint
}

// Engine returns the configured engine identifier ("docling", "markitdown", or "auto").
func (c *ExternalRefineryClient) Engine() string {
	if c == nil {
		return ""
	}
	return c.engine
}

// HealthCheck probes the sidecar's /health endpoint with a short bounded timeout.
func (c *ExternalRefineryClient) HealthCheck(ctx context.Context) bool {
	if c == nil || c.endpoint == "" || c.httpClient == nil {
		return false
	}
	u, err := url.Parse(c.endpoint)
	if err != nil {
		return false
	}
	u.Path = "/health"
	u.RawQuery = ""

	hCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(hCtx, http.MethodGet, u.String(), nil)
	if err != nil {
		return false
	}
	if c.apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+c.apiKey)
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	return resp.StatusCode >= 200 && resp.StatusCode < 300
}

// Name satisfies ExternalParser.
func (c *ExternalRefineryClient) Name() string {
	if c == nil || c.engine == "" {
		return "external-refinery"
	}
	return c.engine
}

// Supports reports whether the external refinery engine should handle the given extension or MIME type.
// Rich binary/layout documents (PDF, Office, Spreadsheets, Presentations, Images, HTML) are routed
// to the external engine when configured, while plain text/source/JSON/CSV stay zero-latency built-in.
func (c *ExternalRefineryClient) Supports(ext, mimeType string) bool {
	if c == nil {
		return false
	}
	ext = strings.ToLower(strings.TrimSpace(ext))
	mimeBase := strings.ToLower(strings.TrimSpace(strings.Split(mimeType, ";")[0]))

	switch ext {
	case ".pdf", ".docx", ".doc", ".pptx", ".ppt", ".xlsx", ".xls", ".xlsm",
		".odt", ".odp", ".ods", ".rtf", ".epub", ".html", ".htm",
		".png", ".jpg", ".jpeg", ".webp", ".tif", ".tiff", ".bmp", ".gif":
		return true
	}
	switch {
	case mimeBase == "application/pdf",
		mimeBase == "application/msword",
		mimeBase == "application/vnd.ms-excel",
		mimeBase == "application/vnd.ms-powerpoint",
		mimeBase == "text/html",
		strings.HasPrefix(mimeBase, "application/vnd.openxmlformats-officedocument."),
		strings.HasPrefix(mimeBase, "image/"):
		return true
	}
	return false
}

// Parse adapts Refine to the ExternalParser interface.
func (c *ExternalRefineryClient) Parse(ctx context.Context, req ParseRequest) (ParseResult, error) {
	res, err := c.Refine(ctx, req)
	if err != nil {
		return ParseResult{}, err
	}
	meta := map[string]any{
		"engine":  res.Engine,
		"anchors": res.Anchors,
	}
	for k, v := range res.Metadata {
		meta[k] = v
	}
	return ParseResult{
		Markdown: res.Markdown,
		Metadata: meta,
	}, nil
}

// Refine uploads raw file bytes via multipart/form-data to the external Docling / MarkItDown service
// and parses the returned Markdown + normalized provenance anchors.
func (c *ExternalRefineryClient) Refine(ctx context.Context, req ParseRequest) (*ExternalRefineResponse, error) {
	if c == nil {
		return nil, fmt.Errorf("%w: external refinery client is nil", ErrExternalRefineryFailed)
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if len(req.Data) == 0 {
		return nil, fmt.Errorf("%w: empty document payload", ErrInvalidInput)
	}

	reqCtx := ctx
	var cancel context.CancelFunc
	if c.timeout > 0 {
		if _, hasDeadline := ctx.Deadline(); !hasDeadline {
			reqCtx, cancel = context.WithTimeout(ctx, c.timeout)
			defer cancel()
		}
	}

	filename := strings.TrimSpace(path.Base(req.RelPath))
	if filename == "" || filename == "." || filename == "/" {
		filename = "document.bin"
	}
	mimeType := strings.TrimSpace(req.MimeType)
	if mimeType == "" {
		mimeType = "application/octet-stream"
	}

	var body bytes.Buffer
	mw := multipart.NewWriter(&body)

	partHeader := make(textproto.MIMEHeader)
	// Docling Serve v1 /v1/convert/file requires plural field name "files".
	partHeader.Set("Content-Disposition", fmt.Sprintf(`form-data; name="files"; filename=%q`, filename))
	partHeader.Set("Content-Type", mimeType)
	partWriter, err := mw.CreatePart(partHeader)
	if err != nil {
		return nil, fmt.Errorf("kb: create multipart file part: %w", err)
	}
	if _, err := partWriter.Write(req.Data); err != nil {
		return nil, fmt.Errorf("kb: write multipart file bytes: %w", err)
	}

	_ = mw.WriteField("engine", c.engine)
	_ = mw.WriteField("filename", filename)
	if req.RelPath != "" {
		_ = mw.WriteField("rel_path", req.RelPath)
	}
	if req.MimeType != "" {
		_ = mw.WriteField("mime_type", mimeType)
	}
	if req.SHA256 != "" {
		_ = mw.WriteField("sha256", req.SHA256)
	}
	// Request both Markdown and structured JSON so Docling Serve returns prov/bbox coordinates.
	_ = mw.WriteField("to_formats", "md")
	_ = mw.WriteField("to_formats", "json")
	if req.ForceOCR {
		_ = mw.WriteField("do_ocr", "true")
	}
	if err := mw.Close(); err != nil {
		return nil, fmt.Errorf("kb: close multipart writer: %w", err)
	}

	httpReq, err := http.NewRequestWithContext(reqCtx, http.MethodPost, c.endpoint, &body)
	if err != nil {
		return nil, fmt.Errorf("kb: build external refinery request: %w", err)
	}
	httpReq.Header.Set("Content-Type", mw.FormDataContentType())
	httpReq.Header.Set("Accept", "application/json, text/markdown;q=0.9, text/plain;q=0.8")
	if c.apiKey != "" {
		httpReq.Header.Set("Authorization", "Bearer "+c.apiKey)
	}

	resp, err := c.httpClient.Do(httpReq)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrExternalRefineryFailed, err)
	}
	defer resp.Body.Close()

	rawBody, err := io.ReadAll(io.LimitReader(resp.Body, maxExternalRefineryResponseBytes))
	if err != nil {
		return nil, fmt.Errorf("%w: read response body: %v", ErrExternalRefineryFailed, err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		snippet := strings.TrimSpace(string(rawBody))
		if len(snippet) > 512 {
			snippet = snippet[:512]
		}
		return nil, &ExternalRefineryHTTPError{
			StatusCode: resp.StatusCode,
			Body:       snippet,
		}
	}

	parsed, err := parseExternalRefinePayload(resp.Header.Get("Content-Type"), rawBody, c.engine)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrExternalRefineryFailed, err)
	}
	return parsed, nil
}

// --- Flexible Docling / MarkItDown / FDBase Refinery payload parser ---

type rawExternalPayload struct {
	Markdown    string               `json:"markdown"`
	MDContent   string               `json:"md_content"`
	TextContent string               `json:"text_content"`
	Content     string               `json:"content"`
	Engine      string               `json:"engine"`
	Anchors     []rawExternalAnchor  `json:"anchors"`
	Metadata    map[string]any       `json:"metadata"`
	Document    *rawDoclingDocument  `json:"document"`
}

type rawExternalAnchor struct {
	Page       int             `json:"page"`
	PageNo     int             `json:"page_no"`
	Sheet      string          `json:"sheet"`
	Row        int             `json:"row"`
	Slide      int             `json:"slide"`
	BBox       json.RawMessage `json:"bbox"`
	PageWidth  float64         `json:"page_width"`
	PageHeight float64         `json:"page_height"`
	Snippet    string          `json:"snippet"`
	Text       string          `json:"text"`
	ChunkIndex *int            `json:"chunk_index"`
}

type rawDoclingDocument struct {
	MDContent   string                 `json:"md_content"`
	Markdown    string                 `json:"markdown"`
	JSONContent *rawDoclingJSONContent `json:"json_content"`
}

type rawDoclingJSONContent struct {
	Pages    map[string]rawDoclingPage `json:"pages"`
	Texts    []rawDoclingItem          `json:"texts"`
	Tables   []rawDoclingItem          `json:"tables"`
	Pictures []rawDoclingItem          `json:"pictures"`
}

type rawDoclingPage struct {
	Size struct {
		Width  float64 `json:"width"`
		Height float64 `json:"height"`
	} `json:"size"`
}

type rawDoclingItem struct {
	Text string           `json:"text"`
	Prov []rawDoclingProv `json:"prov"`
}

type rawDoclingProv struct {
	PageNo int             `json:"page_no"`
	BBox   json.RawMessage `json:"bbox"`
}

type rawDoclingBBoxObj struct {
	L           float64 `json:"l"`
	T           float64 `json:"t"`
	R           float64 `json:"r"`
	B           float64 `json:"b"`
	X0          float64 `json:"x0"`
	Y0          float64 `json:"y0"`
	X1          float64 `json:"x1"`
	Y1          float64 `json:"y1"`
	CoordOrigin string  `json:"coord_origin"`
}

func parseExternalRefinePayload(contentType string, rawBody []byte, defaultEngine string) (*ExternalRefineResponse, error) {
	trimmed := bytes.TrimSpace(rawBody)
	if len(trimmed) == 0 {
		return nil, errors.New("empty response payload")
	}

	ctBase := strings.ToLower(strings.TrimSpace(strings.Split(contentType, ";")[0]))
	if (ctBase == "text/markdown" || ctBase == "text/plain") && trimmed[0] != '{' {
		return &ExternalRefineResponse{
			Markdown: string(trimmed),
			Anchors:  []SourceAnchor{},
			Engine:   defaultEngine,
		}, nil
	}

	var payload rawExternalPayload
	if err := json.Unmarshal(trimmed, &payload); err != nil {
		return nil, fmt.Errorf("decode JSON response: %w", err)
	}

	engine := strings.TrimSpace(payload.Engine)
	if engine == "" {
		if payload.Document != nil {
			engine = RefineryEngineDocling
		} else {
			engine = defaultEngine
		}
	}

	markdown := firstNonEmptyStr(payload.Markdown, payload.MDContent, payload.TextContent, payload.Content)
	if markdown == "" && payload.Document != nil {
		markdown = firstNonEmptyStr(payload.Document.MDContent, payload.Document.Markdown)
	}

	anchors := make([]SourceAnchor, 0, len(payload.Anchors))
	for i, ra := range payload.Anchors {
		page := ra.Page
		if page <= 0 {
			page = ra.PageNo
		}
		chunkIdx := i
		if ra.ChunkIndex != nil && *ra.ChunkIndex >= 0 {
			chunkIdx = *ra.ChunkIndex
		}
		bbox := parseAndNormalizeBBox(ra.BBox, ra.PageWidth, ra.PageHeight)
		anchors = append(anchors, SourceAnchor{
			Page:       page,
			Sheet:      strings.TrimSpace(ra.Sheet),
			Row:        ra.Row,
			Slide:      ra.Slide,
			BBox:       bbox,
			Snippet:    strings.TrimSpace(firstNonEmptyStr(ra.Snippet, ra.Text)),
			ChunkIndex: chunkIdx,
		})
	}

	pageCount := 0
	// Extract provenance anchors from native Docling Serve json_content when top-level anchors are absent.
	if payload.Document != nil && payload.Document.JSONContent != nil {
		jc := payload.Document.JSONContent
		if len(jc.Pages) > 0 {
			pageCount = len(jc.Pages)
		}
		if len(anchors) == 0 {
			idx := 0
			appendDoclingItems := func(items []rawDoclingItem) {
				for _, it := range items {
					for _, pv := range it.Prov {
						var pw, ph float64
						if pg, ok := jc.Pages[strconv.Itoa(pv.PageNo)]; ok {
							pw = pg.Size.Width
							ph = pg.Size.Height
						}
						bbox := parseAndNormalizeBBox(pv.BBox, pw, ph)
						if pv.PageNo <= 0 && bbox == ([4]float64{}) {
							continue
						}
						anchors = append(anchors, SourceAnchor{
							Page:       pv.PageNo,
							BBox:       bbox,
							Snippet:    strings.TrimSpace(it.Text),
							ChunkIndex: idx,
						})
						idx++
					}
				}
			}
			appendDoclingItems(jc.Texts)
			appendDoclingItems(jc.Tables)
			appendDoclingItems(jc.Pictures)
		}
	}
	for _, a := range anchors {
		if a.Page > pageCount {
			pageCount = a.Page
		}
	}

	if strings.TrimSpace(markdown) == "" {
		// Synthesize markdown from anchor snippets if a service returned anchors-only.
		var sb strings.Builder
		for _, a := range anchors {
			if a.Snippet != "" {
				if sb.Len() > 0 {
					sb.WriteString("\n\n")
				}
				sb.WriteString(a.Snippet)
			}
		}
		markdown = strings.TrimSpace(sb.String())
	}
	if strings.TrimSpace(markdown) == "" {
		return nil, errors.New("external refinery returned empty markdown")
	}

	ocrApplied := false
	if payload.Metadata != nil {
		if v, ok := payload.Metadata["ocr_applied"].(bool); ok {
			ocrApplied = v
		}
		if pc, ok := payload.Metadata["page_count"].(float64); ok && int(pc) > pageCount {
			pageCount = int(pc)
		}
	}

	return &ExternalRefineResponse{
		Markdown:   strings.TrimSpace(markdown),
		Anchors:    anchors,
		Engine:     engine,
		PageCount:  pageCount,
		OCRApplied: ocrApplied,
		Metadata:   payload.Metadata,
	}, nil
}

func parseAndNormalizeBBox(raw json.RawMessage, pageW, pageH float64) [4]float64 {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return [4]float64{}
	}

	// Case 1: [x0, y0, x1, y1] array.
	if trimmed[0] == '[' {
		var arr []float64
		if err := json.Unmarshal(trimmed, &arr); err == nil && len(arr) == 4 {
			return normalizeBBoxCoords(arr[0], arr[1], arr[2], arr[3], pageW, pageH, "TOPLEFT")
		}
		return [4]float64{}
	}

	// Case 2: Docling {"l", "t", "r", "b", "coord_origin"} or {"x0","y0","x1","y1"} object.
	if trimmed[0] == '{' {
		var obj rawDoclingBBoxObj
		if err := json.Unmarshal(trimmed, &obj); err == nil {
			x0, y0, x1, y1 := obj.L, obj.T, obj.R, obj.B
			if x0 == 0 && y0 == 0 && x1 == 0 && y1 == 0 {
				x0, y0, x1, y1 = obj.X0, obj.Y0, obj.X1, obj.Y1
			}
			return normalizeBBoxCoords(x0, y0, x1, y1, pageW, pageH, obj.CoordOrigin)
		}
	}
	return [4]float64{}
}

func normalizeBBoxCoords(x0, y0, x1, y1, pageW, pageH float64, origin string) [4]float64 {
	for _, v := range []float64{x0, y0, x1, y1} {
		if math.IsNaN(v) || math.IsInf(v, 0) {
			return [4]float64{}
		}
	}
	if x0 == 0 && y0 == 0 && x1 == 0 && y1 == 0 {
		return [4]float64{}
	}

	needsScale := x0 > 1 || y0 > 1 || x1 > 1 || y1 > 1
	if needsScale && pageW > 0 && pageH > 0 {
		x0 /= pageW
		x1 /= pageW
		if strings.EqualFold(strings.TrimSpace(origin), "BOTTOMLEFT") {
			y0 = (pageH - y0) / pageH
			y1 = (pageH - y1) / pageH
		} else {
			y0 /= pageH
			y1 /= pageH
		}
	}

	x0 = clamp01(x0)
	y0 = clamp01(y0)
	x1 = clamp01(x1)
	y1 = clamp01(y1)

	if x0 > x1 {
		x0, x1 = x1, x0
	}
	if y0 > y1 {
		y0, y1 = y1, y0
	}
	return [4]float64{x0, y0, x1, y1}
}

func clamp01(v float64) float64 {
	if v < 0 {
		return 0
	}
	if v > 1 {
		return 1
	}
	return v
}

func firstNonEmptyStr(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}

// applySourceAnchors enriches generated DocumentChunks with engine metadata, fallback flags,
// and structured external refinery anchors (page, sheet, row, slide, normalized bbox, snippet).
func applySourceAnchors(chunks []DocumentChunk, anchors []SourceAnchor, engine string, fallback bool, fallbackReason string) {
	if len(chunks) == 0 {
		return
	}
	for i := range chunks {
		if chunks[i].ExtraMeta == nil {
			chunks[i].ExtraMeta = make(map[string]any)
		}
		if engine != "" {
			chunks[i].ExtraMeta["engine"] = engine
		}
		if fallback {
			chunks[i].ExtraMeta["fallback"] = true
			if fallbackReason != "" {
				chunks[i].ExtraMeta["fallback_reason"] = fallbackReason
			}
		}
	}

	if len(anchors) == 0 {
		return
	}

	chunkAnchors := make(map[int][]SourceAnchor)
	for _, anchor := range anchors {
		targetIdx := matchAnchorChunkIndex(chunks, anchor)
		if targetIdx < 0 || targetIdx >= len(chunks) {
			continue
		}
		chunkAnchors[targetIdx] = append(chunkAnchors[targetIdx], anchor)
	}

	for idx, matched := range chunkAnchors {
		primary := matched[0]
		ch := &chunks[idx]
		if primary.Page > 0 {
			ch.AnchorMeta.Page = primary.Page
		}
		if primary.Sheet != "" {
			ch.AnchorMeta.Sheet = primary.Sheet
		}
		if primary.Slide > 0 {
			ch.AnchorMeta.Slide = primary.Slide
		}
		if primary.HasBBox() {
			ch.AnchorMeta.BBox = []float64{primary.BBox[0], primary.BBox[1], primary.BBox[2], primary.BBox[3]}
		}
		if primary.Row > 0 {
			ch.ExtraMeta["row"] = primary.Row
		}
		if primary.Snippet != "" {
			ch.ExtraMeta["snippet"] = primary.Snippet
		}
		if len(matched) > 1 {
			ch.ExtraMeta["anchors"] = matched
		}
	}
}

func matchAnchorChunkIndex(chunks []DocumentChunk, a SourceAnchor) int {
	if len(chunks) == 0 {
		return -1
	}
	// 1. Prefer exact chunk_index when snippet also matches (or snippet is empty).
	if a.ChunkIndex >= 0 && a.ChunkIndex < len(chunks) {
		if a.Snippet == "" || strings.Contains(strings.ToLower(chunks[a.ChunkIndex].Content), strings.ToLower(a.Snippet)) {
			return a.ChunkIndex
		}
	}
	// 2. Match by snippet substring against chunk content or heading path.
	if a.Snippet != "" {
		needle := strings.ToLower(strings.TrimSpace(a.Snippet))
		for i, ch := range chunks {
			if strings.Contains(strings.ToLower(ch.Content), needle) ||
				strings.Contains(strings.ToLower(ch.HeadingPath), needle) {
				return i
			}
		}
	}
	// 3. Match by sheet name against chunk AnchorMeta.Sheet or heading.
	if a.Sheet != "" {
		sheetLow := strings.ToLower(strings.TrimSpace(a.Sheet))
		for i, ch := range chunks {
			if strings.EqualFold(ch.AnchorMeta.Sheet, a.Sheet) ||
				strings.Contains(strings.ToLower(ch.HeadingPath), sheetLow) {
				return i
			}
		}
	}
	// 4. Fallback to valid ChunkIndex, else first chunk.
	if a.ChunkIndex >= 0 && a.ChunkIndex < len(chunks) {
		return a.ChunkIndex
	}
	return 0
}

// cachedRefineryMeta is stored alongside .cache/<sha256>.md to preserve anchors & engine across cache hits.
type cachedRefineryMeta struct {
	Engine  string         `json:"engine,omitempty"`
	Tier    string         `json:"tier,omitempty"`
	Anchors []SourceAnchor `json:"anchors,omitempty"`
}

func marshalChunkAnchorMeta(base AnchorMeta, extra map[string]any) ([]byte, error) {
	if len(extra) == 0 {
		return json.Marshal(base)
	}
	out := make(map[string]any, 7+len(extra))
	if base.FileID != "" {
		out["file_id"] = base.FileID
	}
	if base.RelPath != "" {
		out["rel_path"] = base.RelPath
	}
	if base.Page != 0 {
		out["page"] = base.Page
	}
	if base.Sheet != "" {
		out["sheet"] = base.Sheet
	}
	if base.Slide != 0 {
		out["slide"] = base.Slide
	}
	if len(base.BBox) > 0 {
		out["bbox"] = base.BBox
	}
	if base.Time != "" {
		out["t"] = base.Time
	}
	for k, v := range extra {
		if k == "" || v == nil {
			continue
		}
		if _, exists := out[k]; !exists {
			out[k] = v
		}
	}
	return json.Marshal(out)
}
