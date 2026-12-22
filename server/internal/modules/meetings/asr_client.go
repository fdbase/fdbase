package meetings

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
	"strings"
	"time"
)

const (
	// DefaultASRModel is the standard OpenAI Whisper-compatible model identifier.
	DefaultASRModel = "whisper-1"

	defaultASRTimeout       = 120 * time.Second
	maxASRResponseBodyBytes = 32 << 20 // 32 MiB
)

var (
	// ErrASRNotConfigured indicates TranscribeAndIngest was called without an ASRClient attached.
	ErrASRNotConfigured = errors.New("meetings: ASR client is not configured")
	// ErrConsentRequired enforces explicit recording consent acknowledgement (consent_ack_at) before ASR transcription.
	ErrConsentRequired = errors.New("meetings: recording consent acknowledgement (consent_ack_at) is required before audio transcription")
	// ErrASRFailed indicates the upstream OpenAI-compatible ASR endpoint returned an error or invalid response.
	ErrASRFailed = errors.New("meetings: ASR transcription failed")
	// ErrUnsafeASRURL indicates the configured ASR BaseURL failed scheme/SSRF validation.
	ErrUnsafeASRURL = errors.New("meetings: unsafe ASR base URL")
)

// ASRConfig configures an OpenAI-compatible Whisper ASR transcription endpoint.
type ASRConfig struct {
	BaseURL    string        // e.g. "https://api.openai.com" or "http://127.0.0.1:8000"
	APIKey     string        // optional Bearer token (empty allowed for local Faster-Whisper / whisper.cpp)
	Model      string        // e.g. "whisper-1", "whisper-large-v3" (defaults to "whisper-1")
	Language   string        // optional ISO-639-1 language hint (e.g. "zh", "en")
	Timeout    time.Duration // defaults to 120s when <= 0
	HTTPClient *http.Client  // optional custom HTTP client
}

// TranscribeRequest holds raw audio/video bytes and optional ASR hints for ASRClient.Transcribe.
type TranscribeRequest struct {
	Filename string
	MimeType string
	Audio    []byte
	Language string // overrides ASRConfig.Language when non-empty
	Prompt   string // optional domain vocabulary prompt
}

// TranscribeResult holds normalized timestamped segments returned by an ASRClient.
type TranscribeResult struct {
	Text        string              `json:"text"`
	Language    string              `json:"language,omitempty"`
	DurationSec int                 `json:"duration_sec"`
	Segments    []TranscriptSegment `json:"segments"`
	Model       string              `json:"model,omitempty"`
}

// ASRClient abstracts audio/video speech-to-text transcription backends.
type ASRClient interface {
	Transcribe(ctx context.Context, req TranscribeRequest) (*TranscribeResult, error)
}

// TranscribeInput configures audio/video transcription + compliant meeting ingestion in meetings.Service.
type TranscribeInput struct {
	OrgID                        string     `json:"org_id,omitempty"`
	SpaceID                      string     `json:"space_id"`
	SpaceSlug                    string     `json:"space_slug,omitempty"`
	Title                        string     `json:"title"`
	Source                       string     `json:"source,omitempty"`
	AudioFileID                  string     `json:"audio_file_id,omitempty"`
	TranscriptMDPath             string     `json:"transcript_md_path,omitempty"`
	Filename                     string     `json:"filename,omitempty"`
	MimeType                     string     `json:"mime_type,omitempty"`
	Audio                        []byte     `json:"-"`
	Language                     string     `json:"language,omitempty"`
	Prompt                       string     `json:"prompt,omitempty"`
	UserNotesMD                  string     `json:"user_notes_md,omitempty"`
	ConsentMode                  string     `json:"consent_mode,omitempty"`
	ConsentAck                   bool       `json:"consent_ack,omitempty"`
	ConsentAckAt                 *time.Time `json:"consent_ack_at,omitempty"`
	RetentionPolicy              string     `json:"retention_policy,omitempty"`
	CreatedBy                    string     `json:"created_by,omitempty"`
	IsPersonalDevice             bool       `json:"is_personal_device,omitempty"`
	AllowSharedSpace             bool       `json:"allow_shared_space,omitempty"`
	EnableCrossMeetingVoiceprint bool       `json:"enable_cross_meeting_voiceprint,omitempty"`
	Now                          *time.Time `json:"-"`
}

// ASRHTTPError captures a non-2xx response returned by the upstream ASR service.
type ASRHTTPError struct {
	StatusCode int
	Message    string
}

func (e *ASRHTTPError) Error() string {
	if e.Message == "" {
		return fmt.Sprintf("ASR HTTP %d", e.StatusCode)
	}
	return fmt.Sprintf("ASR HTTP %d: %s", e.StatusCode, e.Message)
}

func (e *ASRHTTPError) Unwrap() error {
	return ErrASRFailed
}

// OpenAICompatibleASRClient calls standard `POST <BaseURL>/v1/audio/transcriptions`
// with `response_format=verbose_json` and converts returned segments into TranscriptSegments.
type OpenAICompatibleASRClient struct {
	endpoint   string
	apiKey     string
	model      string
	language   string
	timeout    time.Duration
	httpClient *http.Client
}

var (
	_ ASRClient = (*OpenAICompatibleASRClient)(nil)

	asrAliyunMetaAddr = netip.MustParseAddr("100.100.100.200")
	asrAWSIPv6Meta    = netip.MustParseAddr("fd00:ec2::254")
)

func validateASRBaseURL(rawURL string) (*url.URL, error) {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return nil, fmt.Errorf("%w: %w: base_url is required", ErrInvalidInput, ErrUnsafeASRURL)
	}
	u, err := url.Parse(trimmed)
	if err != nil {
		return nil, fmt.Errorf("%w: %w: invalid URL %q: %v", ErrInvalidInput, ErrUnsafeASRURL, rawURL, err)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "http" && scheme != "https" {
		return nil, fmt.Errorf("%w: %w: unsupported scheme %q (only http/https allowed)", ErrInvalidInput, ErrUnsafeASRURL, u.Scheme)
	}
	if u.User != nil {
		return nil, fmt.Errorf("%w: %w: credentials in URL are not allowed", ErrInvalidInput, ErrUnsafeASRURL)
	}
	host := strings.TrimSpace(u.Hostname())
	if host == "" {
		return nil, fmt.Errorf("%w: %w: host is required", ErrInvalidInput, ErrUnsafeASRURL)
	}
	if isASRMetadataHost(strings.ToLower(strings.TrimSuffix(host, "."))) {
		return nil, fmt.Errorf("%w: %w: host %q is blocked", ErrInvalidInput, ErrUnsafeASRURL, host)
	}
	if ip, ipErr := netip.ParseAddr(host); ipErr == nil {
		if err := validateASRDialIP(ip); err != nil {
			return nil, fmt.Errorf("%w: %w: %v", ErrInvalidInput, ErrUnsafeASRURL, err)
		}
	}
	return u, nil
}

func isASRMetadataHost(lowerHost string) bool {
	switch lowerHost {
	case "metadata.google.internal", "metadata.goog", "metadata", "instance-data", "169.254.169.254", "169.254.170.2", "100.100.100.200", "fd00:ec2::254":
		return true
	default:
		return false
	}
}

func validateASRDialIP(addr netip.Addr) error {
	addr = addr.Unmap()
	if !addr.IsValid() {
		return errors.New("invalid IP address")
	}
	if addr.IsUnspecified() {
		return fmt.Errorf("unspecified IP %s is blocked", addr)
	}
	if addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() || addr.IsMulticast() {
		return fmt.Errorf("link-local/multicast IP %s is blocked", addr)
	}
	if addr == asrAliyunMetaAddr || addr == asrAWSIPv6Meta {
		return fmt.Errorf("cloud metadata IP %s is blocked", addr)
	}
	return nil
}

func buildASREndpoint(u *url.URL) string {
	cloned := *u
	p := strings.TrimRight(strings.TrimSpace(cloned.Path), "/")
	switch {
	case strings.HasSuffix(p, "/v1/audio/transcriptions"):
		cloned.Path = p
	case strings.HasSuffix(p, "/v1"):
		cloned.Path = p + "/audio/transcriptions"
	default:
		cloned.Path = p + "/v1/audio/transcriptions"
	}
	return cloned.String()
}

// NewOpenAICompatibleASRClient validates ASRConfig and builds an OpenAI Whisper-compatible HTTP client.
func NewOpenAICompatibleASRClient(cfg ASRConfig) (*OpenAICompatibleASRClient, error) {
	parsedURL, err := validateASRBaseURL(cfg.BaseURL)
	if err != nil {
		return nil, err
	}
	model := strings.TrimSpace(cfg.Model)
	if model == "" {
		model = DefaultASRModel
	}
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = defaultASRTimeout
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
				if isASRMetadataHost(strings.ToLower(strings.TrimSuffix(host, "."))) {
					return nil, fmt.Errorf("%w: host %q is blocked", ErrUnsafeASRURL, host)
				}
				if ip, ipErr := netip.ParseAddr(host); ipErr == nil {
					if err := validateASRDialIP(ip); err != nil {
						return nil, fmt.Errorf("%w: %v", ErrUnsafeASRURL, err)
					}
					return dialer.DialContext(ctx, network, net.JoinHostPort(ip.Unmap().String(), port))
				}
				addrs, lookupErr := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
				if lookupErr != nil {
					return nil, lookupErr
				}
				if len(addrs) == 0 {
					return nil, fmt.Errorf("%w: host %q resolved to no addresses", ErrUnsafeASRURL, host)
				}
				var lastErr error
				for _, ip := range addrs {
					if err := validateASRDialIP(ip); err != nil {
						return nil, fmt.Errorf("%w: resolved %s -> %v", ErrUnsafeASRURL, host, err)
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
				return fmt.Errorf("%w: HTTP redirects are disallowed for ASR requests", ErrUnsafeASRURL)
			},
		}
	}

	return &OpenAICompatibleASRClient{
		endpoint:   buildASREndpoint(parsedURL),
		apiKey:     strings.TrimSpace(cfg.APIKey),
		model:      model,
		language:   strings.TrimSpace(cfg.Language),
		timeout:    timeout,
		httpClient: httpClient,
	}, nil
}

// Endpoint returns the resolved transcription URL (`<BaseURL>/v1/audio/transcriptions`).
func (c *OpenAICompatibleASRClient) Endpoint() string {
	if c == nil {
		return ""
	}
	return c.endpoint
}

// Model returns the configured ASR model identifier.
func (c *OpenAICompatibleASRClient) Model() string {
	if c == nil {
		return ""
	}
	return c.model
}

type whisperVerboseResponse struct {
	Task       string                  `json:"task"`
	Language   string                  `json:"language"`
	Duration   float64                 `json:"duration"`
	Text       string                  `json:"text"`
	Segments   []whisperVerboseSegment `json:"segments"`
	Utterances []whisperVerboseSegment `json:"utterances"`
}

type whisperVerboseSegment struct {
	ID          int     `json:"id"`
	Start       float64 `json:"start"`
	End         float64 `json:"end"`
	Text        string  `json:"text"`
	Speaker     string  `json:"speaker"`
	SpeakerName string  `json:"speaker_name"`
}

type openAIErrorEnvelope struct {
	Error struct {
		Message string `json:"message"`
		Type    string `json:"type"`
	} `json:"error"`
}

// Transcribe uploads audio/video bytes to `POST <BaseURL>/v1/audio/transcriptions` with
// `response_format=verbose_json` and parses returned timestamped segments into TranscriptSegments.
func (c *OpenAICompatibleASRClient) Transcribe(ctx context.Context, req TranscribeRequest) (*TranscribeResult, error) {
	if c == nil {
		return nil, ErrASRNotConfigured
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if len(req.Audio) == 0 {
		return nil, fmt.Errorf("%w: audio payload is empty", ErrInvalidInput)
	}

	reqCtx := ctx
	var cancel context.CancelFunc
	if c.timeout > 0 {
		if _, hasDeadline := ctx.Deadline(); !hasDeadline {
			reqCtx, cancel = context.WithTimeout(ctx, c.timeout)
			defer cancel()
		}
	}

	filename := strings.TrimSpace(path.Base(req.Filename))
	if filename == "" || filename == "." || filename == "/" {
		filename = "audio.mp3"
	}
	mimeType := strings.TrimSpace(req.MimeType)
	if mimeType == "" {
		mimeType = "application/octet-stream"
	}
	lang := strings.TrimSpace(req.Language)
	if lang == "" {
		lang = c.language
	}

	var body bytes.Buffer
	mw := multipart.NewWriter(&body)

	partHeader := make(textproto.MIMEHeader)
	partHeader.Set("Content-Disposition", fmt.Sprintf(`form-data; name="file"; filename=%q`, filename))
	partHeader.Set("Content-Type", mimeType)
	partWriter, err := mw.CreatePart(partHeader)
	if err != nil {
		return nil, fmt.Errorf("meetings: create ASR multipart file part: %w", err)
	}
	if _, err := partWriter.Write(req.Audio); err != nil {
		return nil, fmt.Errorf("meetings: write ASR multipart audio bytes: %w", err)
	}

	_ = mw.WriteField("model", c.model)
	_ = mw.WriteField("response_format", "verbose_json")
	if lang != "" {
		_ = mw.WriteField("language", lang)
	}
	if p := strings.TrimSpace(req.Prompt); p != "" {
		_ = mw.WriteField("prompt", p)
	}
	if err := mw.Close(); err != nil {
		return nil, fmt.Errorf("meetings: close ASR multipart writer: %w", err)
	}

	httpReq, err := http.NewRequestWithContext(reqCtx, http.MethodPost, c.endpoint, &body)
	if err != nil {
		return nil, fmt.Errorf("meetings: build ASR HTTP request: %w", err)
	}
	httpReq.Header.Set("Content-Type", mw.FormDataContentType())
	httpReq.Header.Set("Accept", "application/json")
	if c.apiKey != "" {
		httpReq.Header.Set("Authorization", "Bearer "+c.apiKey)
	}

	resp, err := c.httpClient.Do(httpReq)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrASRFailed, err)
	}
	defer resp.Body.Close()

	rawBody, err := io.ReadAll(io.LimitReader(resp.Body, maxASRResponseBodyBytes))
	if err != nil {
		return nil, fmt.Errorf("%w: read ASR response: %v", ErrASRFailed, err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg := strings.TrimSpace(string(rawBody))
		var env openAIErrorEnvelope
		if json.Unmarshal(rawBody, &env) == nil && strings.TrimSpace(env.Error.Message) != "" {
			msg = strings.TrimSpace(env.Error.Message)
		}
		if len(msg) > 512 {
			msg = msg[:512]
		}
		return nil, &ASRHTTPError{
			StatusCode: resp.StatusCode,
			Message:    msg,
		}
	}

	var parsed whisperVerboseResponse
	if err := json.Unmarshal(rawBody, &parsed); err != nil {
		return nil, fmt.Errorf("%w: decode verbose_json response: %v", ErrASRFailed, err)
	}

	rawSegs := parsed.Segments
	if len(rawSegs) == 0 {
		rawSegs = parsed.Utterances
	}

	segments := make([]TranscriptSegment, 0, len(rawSegs))
	maxEnd := 0
	for _, rs := range rawSegs {
		txt := strings.TrimSpace(rs.Text)
		if txt == "" {
			continue
		}
		startSec := 0
		if !math.IsNaN(rs.Start) && !math.IsInf(rs.Start, 0) && rs.Start > 0 {
			startSec = int(math.Floor(rs.Start))
		}
		endSec := startSec
		if !math.IsNaN(rs.End) && !math.IsInf(rs.End, 0) && rs.End > 0 {
			rounded := int(math.Round(rs.End))
			if rounded >= startSec {
				endSec = rounded
			}
		}
		if endSec > maxEnd {
			maxEnd = endSec
		}

		speaker := strings.TrimSpace(firstNonEmpty(rs.Speaker, rs.SpeakerName))
		if speaker == "" {
			spk, stripped := extractSpeakerAndText(txt)
			if spk != "" {
				speaker = spk
				txt = stripped
			}
		}

		segments = append(segments, TranscriptSegment{
			StartSec:  startSec,
			EndSec:    endSec,
			Timestamp: FormatTimestamp(startSec),
			Speaker:   speaker,
			Text:      txt,
		})
	}

	durationSec := maxEnd
	if !math.IsNaN(parsed.Duration) && !math.IsInf(parsed.Duration, 0) && parsed.Duration > 0 {
		if d := int(math.Round(parsed.Duration)); d > durationSec {
			durationSec = d
		}
	}

	fullText := strings.TrimSpace(parsed.Text)
	if len(segments) == 0 && fullText != "" {
		spk, stripped := extractSpeakerAndText(fullText)
		segments = append(segments, TranscriptSegment{
			StartSec:  0,
			EndSec:    durationSec,
			Timestamp: FormatTimestamp(0),
			Speaker:   spk,
			Text:      stripped,
		})
	}
	if len(segments) == 0 {
		return nil, fmt.Errorf("%w: ASR response contained no transcript segments or text", ErrASRFailed)
	}
	if fullText == "" {
		var sb strings.Builder
		for i, seg := range segments {
			if i > 0 {
				sb.WriteByte(' ')
			}
			sb.WriteString(seg.Text)
		}
		fullText = sb.String()
	}

	return &TranscribeResult{
		Text:        fullText,
		Language:    strings.TrimSpace(parsed.Language),
		DurationSec: durationSec,
		Segments:    segments,
		Model:       c.model,
	}, nil
}
