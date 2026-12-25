package ops

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"os"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/config"
)

const (
	diagnosticsStateFileName   = "diagnostics-state.json"
	defaultTelemetryInterval   = 24 * time.Hour
	defaultTelemetryBootDelay  = 5 * time.Minute
	maxRecentCrashesRetained   = 20
	maxFeedbackAttachments     = 3
	maxFeedbackAttachmentBytes = 8 * 1024 * 1024 // 8 MiB total
	maxFeedbackTitleLen        = 200
	maxFeedbackDescLen         = 8000
	maxFeedbackContactLen      = 200
	maxCrashNoteLen            = 4000
	maxCrashFrames             = 25
	maxBreadcrumbs             = 20
)

var (
	// ErrDiagnosticsOfflineExportRequired indicates that online feedback submission is blocked by FDBASE_OFFLINE_MODE
	// and the caller should fall back to downloading an offline redacted ZIP bundle.
	ErrDiagnosticsOfflineExportRequired = errors.New("ops: offline mode is enabled; export an offline feedback bundle instead")
	// ErrInvalidFeedbackInput indicates invalid feedback payload fields or disallowed attachments.
	ErrInvalidFeedbackInput = errors.New("ops: invalid feedback input")
	// ErrInvalidCrashInput indicates invalid crash report fields.
	ErrInvalidCrashInput = errors.New("ops: invalid crash report input")
)

// TelemetryMetricProvider supplies optional anonymized feature/count buckets from Layer 3 modules
// without Layer 1 core/ops querying any Layer 3 database tables directly.
type TelemetryMetricProvider func(ctx context.Context) map[string]any

// OfficialPluginsProvider returns the sorted list of enabled official plugin slugs and the count
// of non-official (third-party/private) plugins so private plugin names never leave the instance.
type OfficialPluginsProvider func() (officialSlugs []string, thirdPartyCount int)

// DiagnosticsConfig configures DiagnosticsService (ADR-0009).
type DiagnosticsConfig struct {
	DataDir                 string
	Version                 string
	Commit                  string
	DeployMode              string
	Profile                 string
	Locale                  string
	OfflineMode             bool
	EnvTelemetryEnabled     *bool
	EnvCrashReportEnabled   *bool
	IngestURL               string
	StartedAt               time.Time
	SupportBundle           *SupportBundleService
	HTTPClient              *http.Client
	TelemetryInterval       time.Duration
	TelemetryBootDelay      time.Duration
	OfficialPluginsProvider OfficialPluginsProvider
	MetricProviders         []TelemetryMetricProvider
	Now                     func() time.Time
	Logger                  *slog.Logger
}

// DiagnosticsPreferences represents the effective runtime diagnostics & telemetry policy.
type DiagnosticsPreferences struct {
	InstallID                 string     `json:"install_id"`
	OfflineMode               bool       `json:"offline_mode"`
	CrashReportingEnabled     bool       `json:"crash_reporting_enabled"`
	TelemetryEnabled          bool       `json:"telemetry_enabled"`
	CrashReportingLockedByEnv bool       `json:"crash_reporting_locked_by_env"`
	TelemetryLockedByEnv      bool       `json:"telemetry_locked_by_env"`
	IngestURL                 string     `json:"ingest_url,omitempty"`
	LastTelemetrySentAt       *time.Time `json:"last_telemetry_sent_at,omitempty"`
	RecentCrashCount          int        `json:"recent_crash_count"`
}

// DiagnosticsPreferencesPatch updates persisted diagnostics/telemetry toggles.
type DiagnosticsPreferencesPatch struct {
	CrashReportingEnabled *bool `json:"crash_reporting_enabled,omitempty"`
	TelemetryEnabled      *bool `json:"telemetry_enabled,omitempty"`
}

// CrashFrame is a redacted stack trace frame.
type CrashFrame struct {
	File string `json:"file,omitempty"`
	Fn   string `json:"fn,omitempty"`
	Line int    `json:"line,omitempty"`
	Col  int    `json:"col,omitempty"`
}

// CrashBreadcrumb is a redacted high-level user/system event leading up to a crash.
type CrashBreadcrumb struct {
	TS  string `json:"ts,omitempty"`
	Cat string `json:"cat,omitempty"`
	Msg string `json:"msg,omitempty"`
}

// CrashErrorDetail holds the redacted error summary and stack frames.
type CrashErrorDetail struct {
	Type    string       `json:"type"`
	Message string       `json:"message"`
	Frames  []CrashFrame `json:"frames,omitempty"`
}

// CrashReport is the Wire v1 payload for POST /v1/crashes.
type CrashReport struct {
	SchemaVersion int               `json:"schema_version"`
	CrashID       string            `json:"crash_id"`
	InstallID     string            `json:"install_id"`
	Client        string            `json:"client"`
	AppVersion    string            `json:"app_version"`
	ServerVersion string            `json:"server_version,omitempty"`
	OS            string            `json:"os"`
	OSVersion     string            `json:"os_version,omitempty"`
	Arch          string            `json:"arch"`
	Fatal         bool              `json:"fatal"`
	Source        string            `json:"source"`
	Fingerprint   string            `json:"fingerprint"`
	Error         CrashErrorDetail  `json:"error"`
	Breadcrumbs   []CrashBreadcrumb `json:"breadcrumbs,omitempty"`
	UserNote      string            `json:"user_note,omitempty"`
	Contact       string            `json:"contact,omitempty"`
	TriggeredBy   string            `json:"triggered_by"`
	OccurredAt    time.Time         `json:"occurred_at"`
}

// CrashReportInput is accepted from Web/Client callers to record and optionally forward a crash.
type CrashReportInput struct {
	CrashID     string            `json:"crash_id,omitempty"`
	Client      string            `json:"client,omitempty"`
	AppVersion  string            `json:"app_version,omitempty"`
	OS          string            `json:"os,omitempty"`
	OSVersion   string            `json:"os_version,omitempty"`
	Arch        string            `json:"arch,omitempty"`
	Fatal       bool              `json:"fatal,omitempty"`
	Source      string            `json:"source,omitempty"`
	Error       CrashErrorDetail  `json:"error"`
	Breadcrumbs []CrashBreadcrumb `json:"breadcrumbs,omitempty"`
	UserNote    string            `json:"user_note,omitempty"`
	Contact     string            `json:"contact,omitempty"`
	TriggeredBy string            `json:"triggered_by,omitempty"`
}

// CrashSubmitResult summarizes the outcome of crash recording and optional remote forwarding.
type CrashSubmitResult struct {
	CrashID      string `json:"crash_id"`
	Fingerprint  string `json:"fingerprint"`
	SavedLocally bool   `json:"saved_locally"`
	Forwarded    bool   `json:"forwarded"`
	Offline      bool   `json:"offline"`
	Disabled     bool   `json:"disabled"`
}

// FeedbackScreenshot is an optional base64-encoded PNG/JPEG/WebP screenshot submitted with user feedback.
type FeedbackScreenshot struct {
	Filename   string `json:"filename,omitempty"`
	MimeType   string `json:"mime_type,omitempty"`
	DataBase64 string `json:"data_base64"`
}

// FeedbackInput is the request payload for user-initiated help & bug feedback.
type FeedbackInput struct {
	FeedbackID         string               `json:"feedback_id,omitempty"`
	Client             string               `json:"client,omitempty"`
	Category           string               `json:"category"` // bug | help | feature | ux
	Severity           string               `json:"severity,omitempty"`
	Title              string               `json:"title,omitempty"`
	Description        string               `json:"description"`
	Contact            string               `json:"contact,omitempty"`
	Route              string               `json:"route,omitempty"`
	RelatedCrashID     string               `json:"related_crash_id,omitempty"`
	Locale             string               `json:"locale,omitempty"`
	ClientAppVersion   string               `json:"app_version,omitempty"`
	ClientOS           string               `json:"os,omitempty"`
	ClientArch         string               `json:"arch,omitempty"`
	IncludeDiagnostics bool                 `json:"include_diagnostics,omitempty"`
	Screenshots        []FeedbackScreenshot `json:"screenshots,omitempty"`
}

// FeedbackResult is returned after successfully forwarding user feedback to ingest.fdbase.com.
type FeedbackResult struct {
	OK           bool   `json:"ok"`
	FeedbackID   string `json:"feedback_id"`
	TicketCode   string `json:"ticket_code"`
	Forwarded    bool   `json:"forwarded"`
	Offline      bool   `json:"offline,omitempty"`
	ExportNeeded bool   `json:"export_needed,omitempty"`
}

// TelemetryPayload is the Wire v1 anonymous heartbeat sent to POST /v1/telemetry.
type TelemetryPayload struct {
	SchemaVersion         int            `json:"schema_version"`
	InstallID             string         `json:"install_id"`
	Client                string         `json:"client"`
	AppVersion            string         `json:"app_version"`
	OS                    string         `json:"os"`
	Arch                  string         `json:"arch"`
	DeployMode            string         `json:"deploy_mode"`
	Profile               string         `json:"profile"`
	Locale                string         `json:"locale,omitempty"`
	UptimeBucket          string         `json:"uptime_bucket"`
	OfficialPlugins       []string       `json:"official_plugins"`
	ThirdPartyPluginCount int            `json:"third_party_plugin_count"`
	Metrics               map[string]any `json:"metrics"`
}

type persistedDiagnosticsState struct {
	InstallID             string        `json:"install_id"`
	CrashReportingEnabled bool          `json:"crash_reporting_enabled"`
	TelemetryEnabled      bool          `json:"telemetry_enabled"`
	LastTelemetrySentAt   *time.Time    `json:"last_telemetry_sent_at,omitempty"`
	RecentCrashes         []CrashReport `json:"recent_crashes,omitempty"`
}

// DiagnosticsService manages server/web crash reporting, help feedback proxying,
// offline bundle fallback, and transparent opt-out telemetry (ADR-0009).
type DiagnosticsService struct {
	cfg        DiagnosticsConfig
	statePath  string
	httpClient *http.Client
	now        func() time.Time
	logger     *slog.Logger

	mu           sync.RWMutex
	state        persistedDiagnosticsState
	providers    []TelemetryMetricProvider
	stopCh       chan struct{}
	stopOnce     sync.Once
	wg           sync.WaitGroup
	started      bool
	startedAt    time.Time
	extraSecrets []string
}

// ApplyConsentCallback returns a compact callback for initial setup consent persistence.
func (s *DiagnosticsService) ApplyConsentCallback() func(crashReporting, telemetry *bool) {
	if s == nil {
		return nil
	}
	return func(crashReporting, telemetry *bool) {
		if _, err := s.UpdatePreferences(DiagnosticsPreferencesPatch{
			CrashReportingEnabled: crashReporting,
			TelemetryEnabled:      telemetry,
		}); err != nil {
			s.logger.Warn("failed to persist initial diagnostics consent", "error", err)
		}
	}
}

// PluginSummaryEntry is a minimal structural view of an extension entry for anonymized telemetry.
type PluginSummaryEntry struct {
	ID       string
	Slug     string
	External bool
}

// ClassifyOfficialPlugins splits active extensions into official slugs and third-party count.
func ClassifyOfficialPlugins(entries []PluginSummaryEntry) (official []string, thirdParty int) {
	for _, e := range entries {
		id := strings.ToLower(strings.TrimSpace(e.ID))
		if !e.External || strings.HasPrefix(id, "fdbase.") || strings.HasPrefix(id, "com.fdbase.") {
			official = append(official, e.Slug)
		} else {
			thirdParty++
		}
	}
	return official, thirdParty
}

// StopCtx adapts Stop to context-taking shutdown cleanup hooks.
func (s *DiagnosticsService) StopCtx(context.Context) { s.Stop() }

// StartDiagnosticsServiceBestEffort constructs and starts DiagnosticsService, logging on non-fatal init error.
func StartDiagnosticsServiceBestEffort(ctx context.Context, cfg config.Config, sb *SupportBundleService) *DiagnosticsService {
	svc, err := NewDiagnosticsServiceFromConfig(cfg, sb, nil)
	if err != nil {
		slog.Warn("failed to initialize diagnostics service; continuing without diagnostics", "error", err)
		return nil
	}
	svc.Start(ctx)
	return svc
}

// NewDiagnosticsServiceFromConfig constructs DiagnosticsService directly from app config.
func NewDiagnosticsServiceFromConfig(cfg config.Config, sb *SupportBundleService, plugins OfficialPluginsProvider) (*DiagnosticsService, error) {
	return NewDiagnosticsService(DiagnosticsConfig{
		DataDir: cfg.DataDir, Version: config.Version, Commit: config.Commit,
		DeployMode: cfg.DeployMode, Profile: cfg.Profile, OfflineMode: cfg.OfflineMode,
		EnvTelemetryEnabled: cfg.TelemetryEnabled, EnvCrashReportEnabled: cfg.CrashReportEnabled,
		IngestURL: cfg.IngestURL, SupportBundle: sb, OfficialPluginsProvider: plugins,
	})
}

// NewDiagnosticsService initializes a DiagnosticsService with persistent state under <DataDir>/cache/diagnostics/.
func NewDiagnosticsService(cfg DiagnosticsConfig) (*DiagnosticsService, error) {
	if strings.TrimSpace(cfg.Version) == "" {
		cfg.Version = config.Version
	}
	if strings.TrimSpace(cfg.DeployMode) == "" {
		cfg.DeployMode = config.DeployModeBinary
	}
	if strings.TrimSpace(cfg.Profile) == "" {
		cfg.Profile = config.ProfileEnterprise
	}
	cfg.IngestURL = strings.TrimRight(strings.TrimSpace(cfg.IngestURL), "/")
	if cfg.IngestURL == "" {
		cfg.IngestURL = config.DefaultIngestURL
	}
	if cfg.TelemetryInterval <= 0 {
		cfg.TelemetryInterval = defaultTelemetryInterval
	}
	if cfg.TelemetryBootDelay <= 0 {
		cfg.TelemetryBootDelay = defaultTelemetryBootDelay
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	startedAt := cfg.StartedAt
	if startedAt.IsZero() {
		startedAt = nowFn()
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}
	client := cfg.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 10 * time.Second}
	}

	var statePath string
	if strings.TrimSpace(cfg.DataDir) != "" {
		diagDir := filepath.Join(cfg.DataDir, "cache", "diagnostics")
		if err := os.MkdirAll(diagDir, 0o750); err != nil {
			return nil, fmt.Errorf("create diagnostics cache dir: %w", err)
		}
		statePath = filepath.Join(diagDir, diagnosticsStateFileName)
	}

	svc := &DiagnosticsService{
		cfg:        cfg,
		statePath:  statePath,
		httpClient: client,
		now:        nowFn,
		logger:     logger,
		providers:  append([]TelemetryMetricProvider(nil), cfg.MetricProviders...),
		stopCh:     make(chan struct{}),
		startedAt:  startedAt,
		state: persistedDiagnosticsState{
			InstallID:             uuid.NewString(),
			CrashReportingEnabled: true, // ADR-0009: Transparent Opt-out default true
			TelemetryEnabled:      true,
		},
	}

	svc.loadStateBestEffort()
	return svc, nil
}

// SetOfficialPluginsLister wires a compact lister so composition roots stay minimal.
func (s *DiagnosticsService) SetOfficialPluginsLister(fn func() []PluginSummaryEntry) {
	if s == nil || fn == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.cfg.OfficialPluginsProvider = func() ([]string, int) { return ClassifyOfficialPlugins(fn()) }
}

// RegisterMetricProvider attaches an optional Layer 3 anonymized telemetry metric contributor.
func (s *DiagnosticsService) RegisterMetricProvider(fn TelemetryMetricProvider) {
	if s == nil || fn == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.providers = append(s.providers, fn)
}

func (s *DiagnosticsService) loadStateBestEffort() {
	if s.statePath == "" {
		return
	}
	raw, err := os.ReadFile(s.statePath)
	if err != nil {
		if !os.IsNotExist(err) {
			s.logger.Warn("failed reading persisted diagnostics state", "error", err)
		}
		_ = s.persistStateLocked()
		return
	}
	var loaded persistedDiagnosticsState
	if err := json.Unmarshal(raw, &loaded); err != nil {
		s.logger.Warn("failed decoding persisted diagnostics state; reinitializing", "error", err)
		_ = s.persistStateLocked()
		return
	}
	if strings.TrimSpace(loaded.InstallID) == "" {
		loaded.InstallID = uuid.NewString()
	}
	if len(loaded.RecentCrashes) > maxRecentCrashesRetained {
		loaded.RecentCrashes = loaded.RecentCrashes[:maxRecentCrashesRetained]
	}
	s.state = loaded
}

func (s *DiagnosticsService) persistStateLocked() error {
	if s.statePath == "" {
		return nil
	}
	raw, err := json.MarshalIndent(s.state, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.statePath + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.statePath)
}

func (s *DiagnosticsService) effectiveCrashReportingLocked() bool {
	if s.cfg.OfflineMode {
		return false
	}
	if s.cfg.EnvCrashReportEnabled != nil {
		return *s.cfg.EnvCrashReportEnabled
	}
	return s.state.CrashReportingEnabled
}

func (s *DiagnosticsService) effectiveTelemetryLocked() bool {
	if s.cfg.OfflineMode {
		return false
	}
	if s.cfg.EnvTelemetryEnabled != nil {
		return *s.cfg.EnvTelemetryEnabled
	}
	return s.state.TelemetryEnabled
}

// GetPreferences returns the effective diagnostics and telemetry preferences.
func (s *DiagnosticsService) GetPreferences() DiagnosticsPreferences {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.preferencesLocked()
}

func (s *DiagnosticsService) preferencesLocked() DiagnosticsPreferences {
	return DiagnosticsPreferences{
		InstallID:                 s.state.InstallID,
		OfflineMode:               s.cfg.OfflineMode,
		CrashReportingEnabled:     s.effectiveCrashReportingLocked(),
		TelemetryEnabled:          s.effectiveTelemetryLocked(),
		CrashReportingLockedByEnv: s.cfg.EnvCrashReportEnabled != nil,
		TelemetryLockedByEnv:      s.cfg.EnvTelemetryEnabled != nil,
		IngestURL:                 s.cfg.IngestURL,
		LastTelemetrySentAt:       s.state.LastTelemetrySentAt,
		RecentCrashCount:          len(s.state.RecentCrashes),
	}
}

// UpdatePreferences persists changes to crash reporting and telemetry toggles.
func (s *DiagnosticsService) UpdatePreferences(patch DiagnosticsPreferencesPatch) (DiagnosticsPreferences, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if patch.CrashReportingEnabled != nil && s.cfg.EnvCrashReportEnabled == nil {
		s.state.CrashReportingEnabled = *patch.CrashReportingEnabled
	}
	if patch.TelemetryEnabled != nil && s.cfg.EnvTelemetryEnabled == nil {
		s.state.TelemetryEnabled = *patch.TelemetryEnabled
	}
	if err := s.persistStateLocked(); err != nil {
		return s.preferencesLocked(), fmt.Errorf("persist diagnostics preferences: %w", err)
	}
	return s.preferencesLocked(), nil
}

// ResetInstallID rotates the anonymous UUIDv4 install identifier.
func (s *DiagnosticsService) ResetInstallID() (DiagnosticsPreferences, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.state.InstallID = uuid.NewString()
	if err := s.persistStateLocked(); err != nil {
		return s.preferencesLocked(), fmt.Errorf("persist rotated install_id: %w", err)
	}
	return s.preferencesLocked(), nil
}

// ListRecentCrashes returns up to 20 recent redacted server/client crash summaries (newest first).
func (s *DiagnosticsService) ListRecentCrashes() []CrashReport {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make([]CrashReport, len(s.state.RecentCrashes))
	copy(out, s.state.RecentCrashes)
	return out
}

// Start begins the background 24-hour opt-out telemetry heartbeat loop.
// When FDBASE_OFFLINE_MODE=true, Start is a strict no-op (zero background network activity).
func (s *DiagnosticsService) Start(ctx context.Context) {
	if s == nil || s.cfg.OfflineMode {
		return
	}
	s.mu.Lock()
	if s.started {
		s.mu.Unlock()
		return
	}
	s.started = true
	s.mu.Unlock()

	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		bootTimer := time.NewTimer(s.cfg.TelemetryBootDelay)
		defer bootTimer.Stop()

		select {
		case <-ctx.Done():
			return
		case <-s.stopCh:
			return
		case <-bootTimer.C:
			_, _ = s.FlushTelemetryNow(ctx)
		}

		ticker := time.NewTicker(s.cfg.TelemetryInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-s.stopCh:
				return
			case <-ticker.C:
				_, _ = s.FlushTelemetryNow(ctx)
			}
		}
	}()
}

// Stop gracefully shuts down the background telemetry loop.
func (s *DiagnosticsService) Stop() {
	if s == nil {
		return
	}
	s.stopOnce.Do(func() {
		close(s.stopCh)
	})
	s.wg.Wait()
}

// BuildTelemetryPreview constructs the exact anonymized JSON payload that would be transmitted to POST /v1/telemetry.
func (s *DiagnosticsService) BuildTelemetryPreview(ctx context.Context) TelemetryPayload {
	s.mu.RLock()
	installID := s.state.InstallID
	providers := append([]TelemetryMetricProvider(nil), s.providers...)
	recentCrashes := len(s.state.RecentCrashes)
	s.mu.RUnlock()

	var official []string
	var thirdPartyCount int
	if s.cfg.OfficialPluginsProvider != nil {
		official, thirdPartyCount = s.cfg.OfficialPluginsProvider()
	}
	if official == nil {
		official = []string{}
	}
	sort.Strings(official)

	metrics := map[string]any{
		"recent_crashes_retained": recentCrashes,
	}
	for _, p := range providers {
		if p == nil {
			continue
		}
		for k, v := range p(ctx) {
			if strings.TrimSpace(k) != "" {
				metrics[k] = v
			}
		}
	}

	return TelemetryPayload{
		SchemaVersion:         1,
		InstallID:             installID,
		Client:                "server",
		AppVersion:            s.cfg.Version,
		OS:                    runtime.GOOS,
		Arch:                  runtime.GOARCH,
		DeployMode:            s.cfg.DeployMode,
		Profile:               s.cfg.Profile,
		Locale:                s.cfg.Locale,
		UptimeBucket:          bucketUptime(s.now().Sub(s.startedAt)),
		OfficialPlugins:       official,
		ThirdPartyPluginCount: thirdPartyCount,
		Metrics:               metrics,
	}
}

// FlushTelemetryNow transmits a single anonymized telemetry heartbeat if enabled and online.
func (s *DiagnosticsService) FlushTelemetryNow(ctx context.Context) (bool, error) {
	if s == nil || s.cfg.OfflineMode {
		return false, nil
	}
	s.mu.RLock()
	enabled := s.effectiveTelemetryLocked()
	s.mu.RUnlock()
	if !enabled {
		return false, nil
	}

	payload := s.BuildTelemetryPreview(ctx)
	body, err := json.Marshal(payload)
	if err != nil {
		return false, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.cfg.IngestURL+"/v1/telemetry", bytes.NewReader(body))
	if err != nil {
		return false, err
	}
	s.applyWireHeaders(req, "server", uuid.NewString())
	req.Header.Set("Content-Type", "application/json; charset=utf-8")

	resp, err := s.httpClient.Do(req)
	if err != nil {
		return false, err
	}
	defer func() { _ = resp.Body.Close() }()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return false, fmt.Errorf("ingest telemetry returned status %d", resp.StatusCode)
	}

	now := s.now()
	s.mu.Lock()
	s.state.LastTelemetrySentAt = &now
	_ = s.persistStateLocked()
	s.mu.Unlock()
	return true, nil
}

// RecordServerPanic redacts a recovered Go panic, stores it in the bounded ring buffer,
// and asynchronously forwards it when crash reporting is active and online.
func (s *DiagnosticsService) RecordServerPanic(recovered any, stack []byte, route string) CrashReport {
	msg := RedactSensitiveText(fmt.Sprintf("%v", recovered))
	frames := parseGoStackFrames(stack)
	var crumbs []CrashBreadcrumb
	if cleanRoute := strings.TrimSpace(RedactSensitiveText(route)); cleanRoute != "" {
		crumbs = append(crumbs, CrashBreadcrumb{
			TS:  s.now().Format(time.RFC3339),
			Cat: "http",
			Msg: truncateText(cleanRoute, 200),
		})
	}

	s.mu.Lock()
	installID := s.state.InstallID
	shouldSend := s.effectiveCrashReportingLocked()
	report := CrashReport{
		SchemaVersion: 1,
		CrashID:       uuid.NewString(),
		InstallID:     installID,
		Client:        "server",
		AppVersion:    s.cfg.Version,
		ServerVersion: s.cfg.Version,
		OS:            runtime.GOOS,
		Arch:          runtime.GOARCH,
		Fatal:         true,
		Source:        "server_panic",
		Error: CrashErrorDetail{
			Type:    "panic",
			Message: truncateText(msg, 1000),
			Frames:  frames,
		},
		Breadcrumbs: crumbs,
		TriggeredBy: "auto_background",
		OccurredAt:  s.now(),
	}
	report.Fingerprint = ComputeCrashFingerprint(report.Client, report.Source, report.Error.Type, report.Error.Frames)
	s.prependCrashLocked(report)
	_ = s.persistStateLocked()
	s.mu.Unlock()

	if shouldSend {
		go func(rep CrashReport) {
			sendCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			if err := s.postCrash(sendCtx, rep); err != nil {
				s.logger.Debug("background crash report delivery failed", "crash_id", rep.CrashID, "error", err)
			}
		}(report)
	}

	return report
}

// RecoverMiddleware intercepts panics inside HTTP handlers, records a redacted crash report,
// and re-panics so chi's standard middleware.Recoverer preserves exact HTTP 500 logging/response semantics.
func (s *DiagnosticsService) RecoverMiddleware(next http.Handler) http.Handler {
	if s == nil {
		return next
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if rec := recover(); rec != nil {
				if rec == http.ErrAbortHandler {
					panic(rec)
				}
				s.RecordServerPanic(rec, debug.Stack(), r.Method+" "+r.URL.Path)
				panic(rec)
			}
		}()
		next.ServeHTTP(w, r)
	})
}

// SubmitClientCrash redacts and stores a client-reported crash (e.g. Web ErrorBoundary) and forwards it if allowed.
func (s *DiagnosticsService) SubmitClientCrash(ctx context.Context, in CrashReportInput) (CrashSubmitResult, error) {
	if strings.TrimSpace(in.Error.Type) == "" && strings.TrimSpace(in.Error.Message) == "" {
		return CrashSubmitResult{}, fmt.Errorf("%w: error.type or error.message is required", ErrInvalidCrashInput)
	}
	client := normalizeClientKind(in.Client, "web")
	source := strings.TrimSpace(in.Source)
	if source == "" {
		source = "web_boundary"
	}
	triggeredBy := strings.TrimSpace(in.TriggeredBy)
	if triggeredBy != "user_confirmed" && triggeredBy != "auto_background" {
		triggeredBy = "user_confirmed"
	}
	crashID := strings.TrimSpace(in.CrashID)
	if crashID == "" {
		crashID = uuid.NewString()
	}

	frames := make([]CrashFrame, 0, minInt(len(in.Error.Frames), maxCrashFrames))
	for _, f := range in.Error.Frames {
		if len(frames) >= maxCrashFrames {
			break
		}
		frames = append(frames, CrashFrame{
			File: truncateText(RedactSensitiveText(f.File), 300),
			Fn:   truncateText(RedactSensitiveText(f.Fn), 200),
			Line: f.Line,
			Col:  f.Col,
		})
	}
	crumbs := make([]CrashBreadcrumb, 0, minInt(len(in.Breadcrumbs), maxBreadcrumbs))
	for _, b := range in.Breadcrumbs {
		if len(crumbs) >= maxBreadcrumbs {
			break
		}
		crumbs = append(crumbs, CrashBreadcrumb{
			TS:  truncateText(b.TS, 40),
			Cat: truncateText(b.Cat, 40),
			Msg: truncateText(RedactSensitiveText(b.Msg), 300),
		})
	}

	appVer := strings.TrimSpace(in.AppVersion)
	if appVer == "" {
		appVer = s.cfg.Version
	}
	osName := strings.TrimSpace(in.OS)
	if osName == "" {
		osName = "browser"
	}
	archName := strings.TrimSpace(in.Arch)
	if archName == "" {
		archName = "unknown"
	}

	s.mu.Lock()
	installID := s.state.InstallID
	enabled := s.effectiveCrashReportingLocked()
	report := CrashReport{
		SchemaVersion: 1,
		CrashID:       crashID,
		InstallID:     installID,
		Client:        client,
		AppVersion:    appVer,
		ServerVersion: s.cfg.Version,
		OS:            osName,
		OSVersion:     truncateText(in.OSVersion, 64),
		Arch:          archName,
		Fatal:         in.Fatal,
		Source:        truncateText(source, 64),
		Error: CrashErrorDetail{
			Type:    truncateText(RedactSensitiveText(strings.TrimSpace(in.Error.Type)), 120),
			Message: truncateText(RedactSensitiveText(strings.TrimSpace(in.Error.Message)), 1000),
			Frames:  frames,
		},
		Breadcrumbs: crumbs,
		UserNote:    truncateText(RedactSensitiveText(strings.TrimSpace(in.UserNote)), maxCrashNoteLen),
		Contact:     truncateText(strings.TrimSpace(in.Contact), maxFeedbackContactLen),
		TriggeredBy: triggeredBy,
		OccurredAt:  s.now(),
	}
	if report.Error.Type == "" {
		report.Error.Type = "Error"
	}
	report.Fingerprint = ComputeCrashFingerprint(report.Client, report.Source, report.Error.Type, report.Error.Frames)
	s.upsertCrashLocked(report)
	_ = s.persistStateLocked()
	s.mu.Unlock()

	res := CrashSubmitResult{
		CrashID:      report.CrashID,
		Fingerprint:  report.Fingerprint,
		SavedLocally: true,
		Offline:      s.cfg.OfflineMode,
	}

	if s.cfg.OfflineMode {
		return res, nil
	}
	// User-confirmed crash reports are always honored when online; auto_background respects the toggle.
	if triggeredBy == "auto_background" && !enabled {
		res.Disabled = true
		return res, nil
	}

	if err := s.postCrash(ctx, report); err != nil {
		return res, err
	}
	res.Forwarded = true
	return res, nil
}

// SubmitFeedback validates, redacts, and forwards user-initiated help/bug feedback to ingest.fdbase.com.
func (s *DiagnosticsService) SubmitFeedback(ctx context.Context, orgID string, in FeedbackInput) (FeedbackResult, error) {
	clean, decodedShots, err := s.sanitizeFeedbackInput(in)
	if err != nil {
		return FeedbackResult{}, err
	}

	if s.cfg.OfflineMode {
		return FeedbackResult{
			OK:           false,
			FeedbackID:   clean.FeedbackID,
			Offline:      true,
			ExportNeeded: true,
		}, ErrDiagnosticsOfflineExportRequired
	}

	s.mu.RLock()
	installID := s.state.InstallID
	s.mu.RUnlock()

	payload := map[string]any{
		"schema_version":      1,
		"feedback_id":         clean.FeedbackID,
		"install_id":          installID,
		"client":              clean.Client,
		"category":            clean.Category,
		"severity":            clean.Severity,
		"title":               clean.Title,
		"description":         clean.Description,
		"contact":             clean.Contact,
		"route":               clean.Route,
		"related_crash_id":    clean.RelatedCrashID,
		"include_diagnostics": clean.IncludeDiagnostics,
		"environment": map[string]any{
			"app_version":    clean.ClientAppVersion,
			"server_version": s.cfg.Version,
			"os":             clean.ClientOS,
			"arch":           clean.ClientArch,
			"locale":         clean.Locale,
			"profile":        s.cfg.Profile,
			"deploy_mode":    s.cfg.DeployMode,
		},
	}

	var diagZipBytes []byte
	if clean.IncludeDiagnostics {
		var zbuf bytes.Buffer
		if err := s.writeCompactDiagnosticsZip(ctx, &zbuf, orgID); err == nil && zbuf.Len() <= 4*1024*1024 {
			diagZipBytes = zbuf.Bytes()
		}
	}

	var req *http.Request
	if len(decodedShots) == 0 && len(diagZipBytes) == 0 {
		raw, mErr := json.Marshal(payload)
		if mErr != nil {
			return FeedbackResult{}, mErr
		}
		req, err = http.NewRequestWithContext(ctx, http.MethodPost, s.cfg.IngestURL+"/v1/feedback", bytes.NewReader(raw))
		if err != nil {
			return FeedbackResult{}, err
		}
		req.Header.Set("Content-Type", "application/json; charset=utf-8")
	} else {
		var body bytes.Buffer
		mw := multipart.NewWriter(&body)
		rawPayload, mErr := json.Marshal(payload)
		if mErr != nil {
			return FeedbackResult{}, mErr
		}
		if err := mw.WriteField("payload", string(rawPayload)); err != nil {
			return FeedbackResult{}, err
		}
		for i, shot := range decodedShots {
			h := make(textproto.MIMEHeader)
			h.Set("Content-Disposition", fmt.Sprintf(`form-data; name="screenshot_%d"; filename="%s"`, i, shot.safeFilename))
			h.Set("Content-Type", shot.mimeType)
			part, pErr := mw.CreatePart(h)
			if pErr != nil {
				return FeedbackResult{}, pErr
			}
			if _, wErr := part.Write(shot.bytes); wErr != nil {
				return FeedbackResult{}, wErr
			}
		}
		if len(diagZipBytes) > 0 {
			h := make(textproto.MIMEHeader)
			h.Set("Content-Disposition", `form-data; name="diagnostics_zip"; filename="diagnostics-redacted.zip"`)
			h.Set("Content-Type", "application/zip")
			part, pErr := mw.CreatePart(h)
			if pErr != nil {
				return FeedbackResult{}, pErr
			}
			if _, wErr := part.Write(diagZipBytes); wErr != nil {
				return FeedbackResult{}, wErr
			}
		}
		if err := mw.Close(); err != nil {
			return FeedbackResult{}, err
		}
		req, err = http.NewRequestWithContext(ctx, http.MethodPost, s.cfg.IngestURL+"/v1/feedback", &body)
		if err != nil {
			return FeedbackResult{}, err
		}
		req.Header.Set("Content-Type", mw.FormDataContentType())
	}

	s.applyWireHeaders(req, clean.Client, clean.FeedbackID)
	resp, err := s.httpClient.Do(req)
	if err != nil {
		return FeedbackResult{}, fmt.Errorf("submit feedback to ingest gateway: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()
	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 32*1024))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return FeedbackResult{}, fmt.Errorf("ingest feedback returned status %d: %s", resp.StatusCode, strings.TrimSpace(string(respBody)))
	}

	var parsed struct {
		OK         bool   `json:"ok"`
		FeedbackID string `json:"feedback_id"`
		TicketCode string `json:"ticket_code"`
	}
	_ = json.Unmarshal(respBody, &parsed)
	ticketCode := strings.TrimSpace(parsed.TicketCode)
	if ticketCode == "" {
		ticketCode = fallbackTicketCode(s.now(), clean.FeedbackID)
	}
	return FeedbackResult{
		OK:         true,
		FeedbackID: clean.FeedbackID,
		TicketCode: ticketCode,
		Forwarded:  true,
	}, nil
}

// BuildOfflineFeedbackBundle streams a redacted ZIP archive containing user feedback, screenshots,
// recent crash summaries, and optional redacted diagnostics for air-gapped / offline support.
func (s *DiagnosticsService) BuildOfflineFeedbackBundle(ctx context.Context, w io.Writer, orgID string, in FeedbackInput) error {
	clean, decodedShots, err := s.sanitizeFeedbackInput(in)
	if err != nil {
		return err
	}

	zw := zip.NewWriter(w)
	defer func() { _ = zw.Close() }()

	s.mu.RLock()
	installID := s.state.InstallID
	crashes := make([]CrashReport, len(s.state.RecentCrashes))
	copy(crashes, s.state.RecentCrashes)
	s.mu.RUnlock()

	feedbackDoc := map[string]any{
		"schema_version":   1,
		"feedback_id":      clean.FeedbackID,
		"ticket_code":      fallbackTicketCode(s.now(), clean.FeedbackID),
		"install_id":       installID,
		"generated_at":     s.now().Format(time.RFC3339),
		"offline_bundle":   true,
		"client":           clean.Client,
		"category":         clean.Category,
		"severity":         clean.Severity,
		"title":            clean.Title,
		"description":      clean.Description,
		"contact":          clean.Contact,
		"route":            clean.Route,
		"related_crash_id": clean.RelatedCrashID,
		"environment": map[string]any{
			"app_version":    clean.ClientAppVersion,
			"server_version": s.cfg.Version,
			"os":             clean.ClientOS,
			"arch":           clean.ClientArch,
			"locale":         clean.Locale,
			"profile":        s.cfg.Profile,
			"deploy_mode":    s.cfg.DeployMode,
		},
	}
	if err := writeRedactedJSONEntry(zw, "feedback.json", feedbackDoc); err != nil {
		return err
	}
	if err := writeRedactedJSONEntry(zw, "recent_crashes.json", crashes); err != nil {
		return err
	}
	if clean.IncludeDiagnostics {
		if err := writeRedactedJSONEntry(zw, "telemetry_snapshot.json", s.BuildTelemetryPreview(ctx)); err != nil {
			return err
		}
		if s.cfg.SupportBundle != nil && strings.TrimSpace(orgID) != "" {
			var sb bytes.Buffer
			if sbErr := s.cfg.SupportBundle.Generate(ctx, &sb, orgID); sbErr == nil {
				if fw, zErr := zw.Create("support_bundle.zip"); zErr == nil {
					_, _ = fw.Write(sb.Bytes())
				}
			}
		}
	}
	for i, shot := range decodedShots {
		name := fmt.Sprintf("attachments/screenshot_%d_%s", i+1, shot.safeFilename)
		fw, zErr := zw.Create(name)
		if zErr != nil {
			return zErr
		}
		if _, wErr := fw.Write(shot.bytes); wErr != nil {
			return wErr
		}
	}
	return zw.Close()
}

type decodedScreenshot struct {
	safeFilename string
	mimeType     string
	bytes        []byte
}

func (s *DiagnosticsService) sanitizeFeedbackInput(in FeedbackInput) (FeedbackInput, []decodedScreenshot, error) {
	desc := strings.TrimSpace(in.Description)
	if desc == "" {
		return FeedbackInput{}, nil, fmt.Errorf("%w: description is required", ErrInvalidFeedbackInput)
	}
	cat := strings.ToLower(strings.TrimSpace(in.Category))
	switch cat {
	case "bug", "help", "feature", "ux":
	default:
		cat = "bug"
	}
	sev := strings.ToLower(strings.TrimSpace(in.Severity))
	switch sev {
	case "blocker", "annoying", "minor":
	default:
		sev = "annoying"
	}
	title := strings.TrimSpace(in.Title)
	if title == "" {
		firstLine := strings.SplitN(desc, "\n", 2)[0]
		title = truncateText(firstLine, 80)
	}
	feedbackID := strings.TrimSpace(in.FeedbackID)
	if feedbackID == "" {
		feedbackID = uuid.NewString()
	}

	if len(in.Screenshots) > maxFeedbackAttachments {
		return FeedbackInput{}, nil, fmt.Errorf("%w: at most %d screenshots are allowed", ErrInvalidFeedbackInput, maxFeedbackAttachments)
	}
	decoded := make([]decodedScreenshot, 0, len(in.Screenshots))
	var totalBytes int
	for idx, shot := range in.Screenshots {
		rawStr := strings.TrimSpace(shot.DataBase64)
		if comma := strings.Index(rawStr, ","); strings.HasPrefix(rawStr, "data:") && comma > 0 {
			rawStr = rawStr[comma+1:]
		}
		b, err := base64.StdEncoding.DecodeString(rawStr)
		if err != nil {
			return FeedbackInput{}, nil, fmt.Errorf("%w: screenshot %d is not valid base64", ErrInvalidFeedbackInput, idx+1)
		}
		totalBytes += len(b)
		if totalBytes > maxFeedbackAttachmentBytes {
			return FeedbackInput{}, nil, fmt.Errorf("%w: attachments exceed 8 MiB limit", ErrInvalidFeedbackInput)
		}
		mime, ext, ok := detectAllowedImageMagic(b)
		if !ok {
			return FeedbackInput{}, nil, fmt.Errorf("%w: screenshot %d must be PNG, JPEG, or WebP", ErrInvalidFeedbackInput, idx+1)
		}
		decoded = append(decoded, decodedScreenshot{
			safeFilename: fmt.Sprintf("screenshot_%d%s", idx+1, ext),
			mimeType:     mime,
			bytes:        b,
		})
	}

	appVer := strings.TrimSpace(in.ClientAppVersion)
	if appVer == "" {
		appVer = s.cfg.Version
	}
	osName := strings.TrimSpace(in.ClientOS)
	if osName == "" {
		osName = runtime.GOOS
	}
	archName := strings.TrimSpace(in.ClientArch)
	if archName == "" {
		archName = runtime.GOARCH
	}

	clean := FeedbackInput{
		FeedbackID:         feedbackID,
		Client:             normalizeClientKind(in.Client, "web"),
		Category:           cat,
		Severity:           sev,
		Title:              truncateText(RedactSensitiveText(title), maxFeedbackTitleLen),
		Description:        truncateText(RedactSensitiveText(desc), maxFeedbackDescLen),
		Contact:            truncateText(strings.TrimSpace(in.Contact), maxFeedbackContactLen),
		Route:              truncateText(RedactSensitiveText(strings.TrimSpace(in.Route)), 300),
		RelatedCrashID:     truncateText(strings.TrimSpace(in.RelatedCrashID), 64),
		Locale:             truncateText(strings.TrimSpace(in.Locale), 32),
		ClientAppVersion:   appVer,
		ClientOS:           osName,
		ClientArch:         archName,
		IncludeDiagnostics: in.IncludeDiagnostics,
	}
	return clean, decoded, nil
}

func (s *DiagnosticsService) writeCompactDiagnosticsZip(ctx context.Context, w io.Writer, orgID string) error {
	zw := zip.NewWriter(w)
	defer func() { _ = zw.Close() }()
	if err := writeRedactedJSONEntry(zw, "telemetry_snapshot.json", s.BuildTelemetryPreview(ctx)); err != nil {
		return err
	}
	if err := writeRedactedJSONEntry(zw, "recent_crashes.json", s.ListRecentCrashes()); err != nil {
		return err
	}
	if s.cfg.SupportBundle != nil && strings.TrimSpace(orgID) != "" {
		var sb bytes.Buffer
		if err := s.cfg.SupportBundle.Generate(ctx, &sb, orgID); err == nil && sb.Len() <= 3*1024*1024 {
			if fw, zErr := zw.Create("support_bundle.zip"); zErr == nil {
				_, _ = fw.Write(sb.Bytes())
			}
		}
	}
	return zw.Close()
}

func (s *DiagnosticsService) postCrash(ctx context.Context, report CrashReport) error {
	if s.cfg.OfflineMode {
		return nil
	}
	body, err := json.Marshal(report)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.cfg.IngestURL+"/v1/crashes", bytes.NewReader(body))
	if err != nil {
		return err
	}
	s.applyWireHeaders(req, report.Client, report.CrashID)
	req.Header.Set("Content-Type", "application/json; charset=utf-8")
	resp, err := s.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("ingest crash returned status %d", resp.StatusCode)
	}
	return nil
}

func (s *DiagnosticsService) applyWireHeaders(req *http.Request, client, idempotencyKey string) {
	req.Header.Set("X-FDBase-Schema", "1")
	req.Header.Set("X-FDBase-Client", client)
	req.Header.Set("X-FDBase-Version", s.cfg.Version)
	if idempotencyKey != "" {
		req.Header.Set("Idempotency-Key", idempotencyKey)
	}
	req.Header.Set("User-Agent", "FDBase-Diagnostics/1")
}

func (s *DiagnosticsService) prependCrashLocked(rep CrashReport) {
	s.state.RecentCrashes = append([]CrashReport{rep}, s.state.RecentCrashes...)
	if len(s.state.RecentCrashes) > maxRecentCrashesRetained {
		s.state.RecentCrashes = s.state.RecentCrashes[:maxRecentCrashesRetained]
	}
}

func (s *DiagnosticsService) upsertCrashLocked(rep CrashReport) {
	for i := range s.state.RecentCrashes {
		if s.state.RecentCrashes[i].CrashID == rep.CrashID {
			if rep.UserNote != "" {
				s.state.RecentCrashes[i].UserNote = rep.UserNote
			}
			if rep.Contact != "" {
				s.state.RecentCrashes[i].Contact = rep.Contact
			}
			s.state.RecentCrashes[i].TriggeredBy = rep.TriggeredBy
			return
		}
	}
	s.prependCrashLocked(rep)
}

// ComputeCrashFingerprint derives a stable 32-char hex grouping hash from client, source, error type, and top frames.
func ComputeCrashFingerprint(client, source, errType string, frames []CrashFrame) string {
	h := sha256.New()
	_, _ = io.WriteString(h, strings.ToLower(strings.TrimSpace(client)))
	_, _ = io.WriteString(h, "|")
	_, _ = io.WriteString(h, strings.ToLower(strings.TrimSpace(source)))
	_, _ = io.WriteString(h, "|")
	_, _ = io.WriteString(h, strings.ToLower(strings.TrimSpace(errType)))
	limit := minInt(len(frames), 5)
	for i := 0; i < limit; i++ {
		_, _ = io.WriteString(h, "|")
		_, _ = io.WriteString(h, frames[i].File)
		_, _ = io.WriteString(h, ":")
		_, _ = io.WriteString(h, frames[i].Fn)
	}
	return hex.EncodeToString(h.Sum(nil))[:32]
}

func parseGoStackFrames(stack []byte) []CrashFrame {
	lines := strings.Split(string(stack), "\n")
	frames := make([]CrashFrame, 0, 12)
	for i := 1; i+1 < len(lines) && len(frames) < maxCrashFrames; i += 2 {
		fnLine := strings.TrimSpace(lines[i])
		fileLine := strings.TrimSpace(lines[i+1])
		if fnLine == "" || fileLine == "" {
			continue
		}
		// Strip argument values from function signature to avoid leaking runtime parameters.
		if idx := strings.LastIndex(fnLine, "("); idx > 0 {
			fnLine = fnLine[:idx]
		}
		filePath := fileLine
		lineNum := 0
		if sp := strings.IndexByte(filePath, ' '); sp > 0 {
			filePath = filePath[:sp]
		}
		if colon := strings.LastIndex(filePath, ":"); colon > 0 {
			_, _ = fmt.Sscanf(filePath[colon+1:], "%d", &lineNum)
			filePath = filePath[:colon]
		}
		filePath = RedactSensitiveText(filePath)
		if idx := strings.Index(filePath, "server/"); idx >= 0 {
			filePath = filePath[idx:]
		}
		frames = append(frames, CrashFrame{
			File: truncateText(filePath, 240),
			Fn:   truncateText(RedactSensitiveText(fnLine), 200),
			Line: lineNum,
		})
	}
	return frames
}

func detectAllowedImageMagic(data []byte) (mimeType, ext string, ok bool) {
	if len(data) < 12 {
		return "", "", false
	}
	// PNG: 89 50 4E 47 0D 0A 1A 0A
	if bytes.HasPrefix(data, []byte{0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A}) {
		return "image/png", ".png", true
	}
	// JPEG: FF D8 FF
	if data[0] == 0xFF && data[1] == 0xD8 && data[2] == 0xFF {
		return "image/jpeg", ".jpg", true
	}
	// WebP: RIFF....WEBP
	if bytes.Equal(data[0:4], []byte("RIFF")) && bytes.Equal(data[8:12], []byte("WEBP")) {
		return "image/webp", ".webp", true
	}
	return "", "", false
}

func normalizeClientKind(raw, fallback string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "server", "web", "desktop", "android", "ios":
		return strings.ToLower(strings.TrimSpace(raw))
	default:
		return fallback
	}
}

func bucketUptime(d time.Duration) string {
	switch {
	case d < time.Hour:
		return "lt_1h"
	case d < 24*time.Hour:
		return "1h_24h"
	case d < 7*24*time.Hour:
		return "1d_7d"
	case d < 30*24*time.Hour:
		return "7d_30d"
	default:
		return "gt_30d"
	}
}

func fallbackTicketCode(now time.Time, id string) string {
	h := sha256.Sum256([]byte(id))
	return fmt.Sprintf("FB-%s-%s", now.UTC().Format("20060102"), strings.ToUpper(hex.EncodeToString(h[:])[:4]))
}

func writeRedactedJSONEntry(zw *zip.Writer, name string, v any) error {
	raw, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return err
	}
	redacted := RedactSensitiveText(string(raw))
	fw, err := zw.Create(name)
	if err != nil {
		return err
	}
	_, err = io.WriteString(fw, redacted)
	return err
}

func truncateText(s string, maxRunes int) string {
	if maxRunes <= 0 {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return string(runes[:maxRunes])
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}
