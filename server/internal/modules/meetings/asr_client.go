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
	maxNonWAVDirectBytes    = 24 << 20 // 24 MiB safety ceiling for non-WAV files sent directly to OpenAI-compatible ASR
)

var (
	// ErrASRNotConfigured indicates TranscribeAndIngest was called without an ASRClient attached.
	ErrASRNotConfigured = errors.New("meetings: ASR client is not configured")
	// ErrConsentRequired enforces explicit recording consent acknowledgement (consent_ack_at) before ingestion/transcription.
	ErrConsentRequired = errors.New("meetings: recording consent acknowledgement (consent_ack_at) is required before audio transcription")
	// ErrASRFailed indicates the upstream OpenAI-compatible ASR endpoint returned an error or invalid response.
	ErrASRFailed = errors.New("meetings: ASR transcription failed")
	// ErrUnsafeASRURL indicates the configured ASR BaseURL failed scheme/SSRF validation.
	ErrUnsafeASRURL = errors.New("meetings: unsafe ASR base URL")
)

// ASRConfig configures an OpenAI-compatible Whisper ASR transcription endpoint.
type ASRConfig struct {
	BaseURL       string        // e.g. "https://api.openai.com" or "http://127.0.0.1:8000"
	APIKey        string        // optional Bearer token (empty allowed for local Faster-Whisper / FunASR / whisper.cpp)
	Model         string        // e.g. "whisper-1", "whisper-large-v3" (defaults to "whisper-1")
	Language      string        // optional ISO-639-1 language hint (e.g. "zh", "en")
	Timeout       time.Duration // defaults to 120s when <= 0
	MaxChunkBytes int           // optional WAV chunk threshold (defaults to DefaultMaxASRChunkBytes = 20 MiB)
	HTTPClient    *http.Client  // optional custom HTTP client
}

// TranscribeRequest holds raw audio/video bytes and optional ASR hints for ASRClient.Transcribe.
type TranscribeRequest struct {
	Filename string
	MimeType string
	Audio    []byte
	Language string   // overrides ASRConfig.Language when non-empty
	Prompt   string   // optional domain vocabulary prompt
	Hotwords []string // optional hotword vocabulary merged into prompt when supported
}

// TranscribeResult holds normalized millisecond-timestamped segments returned by an ASRClient.
type TranscribeResult struct {
	Text        string              `json:"text"`
	Language    string              `json:"language,omitempty"`
	DurationSec int                 `json:"duration_sec"`
	DurationMS  int64               `json:"duration_ms"`
	Segments    []TranscriptSegment `json:"segments"`
	Model       string              `json:"model,omitempty"`
	ChunkCount  int                 `json:"chunk_count,omitempty"`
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
	AudioFilename                string     `json:"audio_filename,omitempty"`
	AudioMimeType                string     `json:"audio_mime_type,omitempty"`
	AudioSizeBytes               int64      `json:"audio_size_bytes,omitempty"`
	TranscriptMDPath             string     `json:"transcript_md_path,omitempty"`
	Filename                     string     `json:"filename,omitempty"`
	MimeType                     string     `json:"mime_type,omitempty"`
	Audio                        []byte     `json:"-"`
	Language                     string     `json:"language,omitempty"`
	Prompt                       string     `json:"prompt,omitempty"`
	Hotwords                     []string   `json:"hotwords,omitempty"`
	UserNotesMD                  string     `json:"user_notes_md,omitempty"`
	TemplateKey                  string     `json:"template_key,omitempty"`
	AutoEnhance                  bool       `json:"auto_enhance,omitempty"`
	Async                        bool       `json:"async,omitempty"`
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
// with `response_format=verbose_json` (or `diarized_json` for diarize models) and converts
// returned segments into millisecond-accurate TranscriptSegments, with pure-Go WAV chunking.
type OpenAICompatibleASRClient struct {
	endpoint      string
	apiKey        string
	model         string
	language      string
	timeout       time.Duration
	maxChunkBytes int
	httpClient    *http.Client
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
	maxChunk := cfg.MaxChunkBytes
	if maxChunk <= 0 {
		maxChunk = DefaultMaxASRChunkBytes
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
		endpoint:      buildASREndpoint(parsedURL),
		apiKey:        strings.TrimSpace(cfg.APIKey),
		model:         model,
		language:      strings.TrimSpace(cfg.Language),
		timeout:       timeout,
		maxChunkBytes: maxChunk,
		httpClient:    httpClient,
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
	ID           int     `json:"id"`
	Start        float64 `json:"start"`
	End          float64 `json:"end"`
	Text         string  `json:"text"`
	Speaker      string  `json:"speaker"`
	SpeakerName  string  `json:"speaker_name"`
	SpeakerLabel string  `json:"speaker_label"`
}

type openAIErrorEnvelope struct {
	Error struct {
		Message string `json:"message"`
		Type    string `json:"type"`
	} `json:"error"`
}

// Transcribe uploads audio/video bytes to `POST <BaseURL>/v1/audio/transcriptions` with
// `response_format=verbose_json`, automatically splitting oversized PCM WAV recordings
// into <=maxChunkBytes chunks and stitching millisecond timestamps monotonically.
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

	maxChunk := c.maxChunkBytes
	if maxChunk <= 0 {
		maxChunk = DefaultMaxASRChunkBytes
	}

	if len(req.Audio) > maxChunk {
		chunks, didSplit, splitErr := SplitWAVIfNeeded(req.Audio, maxChunk)
		if splitErr != nil {
			return nil, splitErr
		}
		if didSplit && len(chunks) > 1 {
			return c.transcribeWAVChunks(ctx, req, chunks)
		}
		if len(req.Audio) > maxNonWAVDirectBytes {
			return nil, fmt.Errorf("%w: non-WAV audio file (%d bytes) exceeds 24 MiB single-request ASR limit; convert to PCM WAV or upload a smaller segment", ErrInvalidInput, len(req.Audio))
		}
	}

	res, err := c.transcribeSingle(ctx, req)
	if err != nil {
		return nil, err
	}
	res.ChunkCount = 1
	return res, nil
}

func (c *OpenAICompatibleASRClient) transcribeWAVChunks(ctx context.Context, req TranscribeRequest, chunks []WAVChunk) (*TranscribeResult, error) {
	baseName := strings.TrimSpace(path.Base(req.Filename))
	if baseName == "" || baseName == "." || baseName == "/" {
		baseName = "audio.wav"
	}
	ext := path.Ext(baseName)
	stem := strings.TrimSuffix(baseName, ext)
	if ext == "" {
		ext = ".wav"
	}

	allSegments := make([]TranscriptSegment, 0, len(chunks)*8)
	var textParts []string
	var detectedLang string
	var maxEndMS int64

	for _, ch := range chunks {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		partReq := req
		partReq.Filename = fmt.Sprintf("%s-part%02d%s", stem, ch.Index+1, ext)
		partReq.MimeType = "audio/wav"
		partReq.Audio = ch.Data

		partRes, err := c.transcribeSingle(ctx, partReq)
		if err != nil {
			return nil, fmt.Errorf("chunk %d/%d: %w", ch.Index+1, len(chunks), err)
		}
		if detectedLang == "" && partRes.Language != "" {
			detectedLang = partRes.Language
		}
		if strings.TrimSpace(partRes.Text) != "" {
			textParts = append(textParts, strings.TrimSpace(partRes.Text))
		}
		for _, seg := range partRes.Segments {
			startMS := seg.StartMS + ch.OffsetMS
			endMS := seg.EndMS + ch.OffsetMS
			if endMS < startMS {
				endMS = startMS
			}
			if endMS > maxEndMS {
				maxEndMS = endMS
			}
			seg.StartMS = startMS
			seg.EndMS = endMS
			seg.StartSec = int(startMS / 1000)
			seg.EndSec = int(math.Round(float64(endMS) / 1000.0))
			seg.Timestamp = FormatTimestamp(seg.StartSec)
			allSegments = append(allSegments, seg)
		}
		if chunkEnd := ch.OffsetMS + ch.DurationMS; chunkEnd > maxEndMS {
			maxEndMS = chunkEnd
		}
	}

	allSegments = normalizeSegments(allSegments)
	return &TranscribeResult{
		Text:        strings.Join(textParts, " "),
		Language:    detectedLang,
		DurationMS:  maxEndMS,
		DurationSec: int(math.Round(float64(maxEndMS) / 1000.0)),
		Segments:    allSegments,
		Model:       c.model,
		ChunkCount:  len(chunks),
	}, nil
}

func (c *OpenAICompatibleASRClient) transcribeSingle(ctx context.Context, req TranscribeRequest) (*TranscribeResult, error) {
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

	isDiarizeModel := strings.Contains(strings.ToLower(c.model), "diarize")
	prompt := strings.TrimSpace(req.Prompt)
	if len(req.Hotwords) > 0 {
		cleanHW := make([]string, 0, len(req.Hotwords))
		for _, hw := range req.Hotwords {
			if t := strings.TrimSpace(hw); t != "" {
				cleanHW = append(cleanHW, t)
			}
		}
		if len(cleanHW) > 0 {
			hwHint := "Domain terms: " + strings.Join(cleanHW, ", ")
			if prompt != "" {
				prompt = prompt + "\n" + hwHint
			} else {
				prompt = hwHint
			}
		}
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
	if isDiarizeModel {
		_ = mw.WriteField("response_format", "diarized_json")
	} else {
		_ = mw.WriteField("response_format", "verbose_json")
		_ = mw.WriteField("timestamp_granularities[]", "segment")
	}
	if lang != "" {
		_ = mw.WriteField("language", lang)
	}
	// OpenAI diarize models reject the `prompt` field; omit dynamically.
	if prompt != "" && !isDiarizeModel {
		_ = mw.WriteField("prompt", prompt)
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
		// Some OpenAI-compatible ASR endpoints return plain text despite verbose_json.
		plain := strings.TrimSpace(string(rawBody))
		if plain != "" && !strings.HasPrefix(plain, "{") && !strings.HasPrefix(plain, "[") {
			parsed.Text = plain
		} else {
			return nil, fmt.Errorf("%w: decode verbose_json response: %v", ErrASRFailed, err)
		}
	}

	rawSegs := parsed.Segments
	if len(rawSegs) == 0 {
		rawSegs = parsed.Utterances
	}

	segments := make([]TranscriptSegment, 0, len(rawSegs))
	var maxEndMS int64
	for _, rs := range rawSegs {
		txt := strings.TrimSpace(rs.Text)
		if txt == "" {
			continue
		}
		var startMS int64
		if !math.IsNaN(rs.Start) && !math.IsInf(rs.Start, 0) && rs.Start > 0 {
			startMS = int64(math.Round(rs.Start * 1000.0))
		}
		endMS := startMS
		if !math.IsNaN(rs.End) && !math.IsInf(rs.End, 0) && rs.End > 0 {
			cand := int64(math.Round(rs.End * 1000.0))
			if cand >= startMS {
				endMS = cand
			}
		}
		if endMS > maxEndMS {
			maxEndMS = endMS
		}

		startSec := int(startMS / 1000)
		endSec := int(math.Round(float64(endMS) / 1000.0))

		speaker := strings.TrimSpace(firstNonEmpty(rs.Speaker, rs.SpeakerName, rs.SpeakerLabel))
		if speaker == "" {
			spk, stripped := extractSpeakerAndText(txt)
			if spk != "" {
				speaker = spk
				txt = stripped
			}
		}

		segments = append(segments, TranscriptSegment{
			StartMS:     startMS,
			EndMS:       endMS,
			StartSec:    startSec,
			EndSec:      endSec,
			Timestamp:   FormatTimestamp(startSec),
			Speaker:     speaker,
			SpeakerName: speaker,
			Text:        txt,
		})
	}

	durationMS := maxEndMS
	if !math.IsNaN(parsed.Duration) && !math.IsInf(parsed.Duration, 0) && parsed.Duration > 0 {
		if dMS := int64(math.Round(parsed.Duration * 1000.0)); dMS > durationMS {
			durationMS = dMS
		}
	}
	durationSec := int(math.Round(float64(durationMS) / 1000.0))

	fullText := strings.TrimSpace(parsed.Text)
	if len(segments) == 0 && fullText != "" {
		spk, stripped := extractSpeakerAndText(fullText)
		segments = append(segments, TranscriptSegment{
			StartMS:     0,
			EndMS:       durationMS,
			StartSec:    0,
			EndSec:      durationSec,
			Timestamp:   FormatTimestamp(0),
			Speaker:     spk,
			SpeakerName: spk,
			Text:        stripped,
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

	segments = normalizeSegments(segments)

	return &TranscribeResult{
		Text:        fullText,
		Language:    strings.TrimSpace(parsed.Language),
		DurationSec: durationSec,
		DurationMS:  durationMS,
		Segments:    segments,
		Model:       c.model,
	}, nil
}
