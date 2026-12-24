package devstudio

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
)

const (
	// DefaultLogHubCapacity is the per-app ring buffer capacity retained in memory for SSE & history.
	DefaultLogHubCapacity = 200

	// L3 deployment state machine stages.
	DeployStageBuilding       = "building"
	DeployStageStaging        = "staging"
	DeployStageHealthChecking = "health_checking"
	DeployStageActive         = "active"
	DeployStageFailed         = "failed"
	DeployStageRolledBack     = "rolled_back"

	// L3 blue-green traffic slots.
	DeploySlotBlue  = "blue"
	DeploySlotGreen = "green"

	defaultL3ProbeTimeout = 5 * time.Second
	logSubscriberBuffer   = 64
)

// DeployLogEntry is a single structured build/deployment log line streamed via LogHub / SSE.
type DeployLogEntry struct {
	Seq       int64     `json:"seq"`
	AppID     string    `json:"app_id"`
	Level     string    `json:"level"`
	Stage     string    `json:"stage"`
	Message   string    `json:"message"`
	Timestamp time.Time `json:"timestamp"`
}

type appLogRing struct {
	entries []DeployLogEntry
	nextSeq int64
}

// LogHub is a concurrency-safe per-app ring buffer (default 200 entries/app) with live pub/sub channels for SSE.
type LogHub struct {
	mu       sync.RWMutex
	capacity int
	rings    map[string]*appLogRing
	subs     map[string]map[uint64]chan DeployLogEntry
	nextSub  uint64
}

// NewLogHub constructs a LogHub retaining up to capacity entries per appID (defaults to 200).
func NewLogHub(capacity int) *LogHub {
	if capacity <= 0 {
		capacity = DefaultLogHubCapacity
	}
	return &LogHub{
		capacity: capacity,
		rings:    make(map[string]*appLogRing),
		subs:     make(map[string]map[uint64]chan DeployLogEntry),
	}
}

// Append records a structured log entry into appID's ring buffer and fan-outs non-blockingly to subscribers.
func (h *LogHub) Append(appID, level, stage, message string) DeployLogEntry {
	if h == nil {
		return DeployLogEntry{}
	}
	appID = strings.TrimSpace(appID)
	level = strings.TrimSpace(level)
	if level == "" {
		level = "info"
	}
	stage = strings.TrimSpace(stage)
	if stage == "" {
		stage = "general"
	}

	h.mu.Lock()
	defer h.mu.Unlock()

	ring, ok := h.rings[appID]
	if !ok {
		ring = &appLogRing{entries: make([]DeployLogEntry, 0, min(h.capacity, 32))}
		h.rings[appID] = ring
	}
	ring.nextSeq++
	entry := DeployLogEntry{
		Seq:       ring.nextSeq,
		AppID:     appID,
		Level:     level,
		Stage:     stage,
		Message:   message,
		Timestamp: time.Now().UTC(),
	}

	if len(ring.entries) >= h.capacity {
		// Evict oldest entry while preserving bounded ring capacity.
		copy(ring.entries, ring.entries[1:])
		ring.entries[len(ring.entries)-1] = entry
	} else {
		ring.entries = append(ring.entries, entry)
	}

	if subMap, exists := h.subs[appID]; exists {
		for _, ch := range subMap {
			select {
			case ch <- entry:
			default:
				// Slow consumer: drop rather than stalling the publisher.
			}
		}
	}

	return entry
}

// History returns up to limit most-recent log entries for appID in chronological order.
// When limit <= 0, all retained entries (up to capacity) are returned. Always returns a non-nil slice.
func (h *LogHub) History(appID string, limit int) []DeployLogEntry {
	if h == nil {
		return []DeployLogEntry{}
	}
	appID = strings.TrimSpace(appID)

	h.mu.RLock()
	defer h.mu.RUnlock()

	ring, ok := h.rings[appID]
	if !ok || len(ring.entries) == 0 {
		return []DeployLogEntry{}
	}
	start := 0
	if limit > 0 && limit < len(ring.entries) {
		start = len(ring.entries) - limit
	}
	out := make([]DeployLogEntry, len(ring.entries)-start)
	copy(out, ring.entries[start:])
	return out
}

// HistorySince returns all retained log entries for appID with Seq > afterSeq in chronological order.
func (h *LogHub) HistorySince(appID string, afterSeq int64) []DeployLogEntry {
	if h == nil {
		return []DeployLogEntry{}
	}
	appID = strings.TrimSpace(appID)

	h.mu.RLock()
	defer h.mu.RUnlock()

	ring, ok := h.rings[appID]
	if !ok || len(ring.entries) == 0 {
		return []DeployLogEntry{}
	}
	out := make([]DeployLogEntry, 0, len(ring.entries))
	for _, entry := range ring.entries {
		if entry.Seq > afterSeq {
			out = append(out, entry)
		}
	}
	return out
}

// Subscribe registers a live log stream subscriber for appID (suitable for HTTP SSE endpoints).
// The returned cancel function is idempotent and concurrency-safe.
func (h *LogHub) Subscribe(appID string) (<-chan DeployLogEntry, func()) {
	if h == nil {
		ch := make(chan DeployLogEntry)
		close(ch)
		return ch, func() {}
	}
	appID = strings.TrimSpace(appID)

	h.mu.Lock()
	h.nextSub++
	subID := h.nextSub
	ch := make(chan DeployLogEntry, logSubscriberBuffer)
	if h.subs[appID] == nil {
		h.subs[appID] = make(map[uint64]chan DeployLogEntry)
	}
	h.subs[appID][subID] = ch
	h.mu.Unlock()

	var once sync.Once
	cancel := func() {
		once.Do(func() {
			h.mu.Lock()
			if subMap, ok := h.subs[appID]; ok {
				if subCh, exists := subMap[subID]; exists {
					delete(subMap, subID)
					close(subCh)
				}
				if len(subMap) == 0 {
					delete(h.subs, appID)
				}
			}
			h.mu.Unlock()
		})
	}
	return ch, cancel
}

// HealthProbeFunc executes a custom readiness probe against the staged L3 target URL.
type HealthProbeFunc func(ctx context.Context, targetURL string) error

// L3DeployInput defines parameters for an L3 blue-green container deployment.
type L3DeployInput struct {
	AppID           string          `json:"app_id,omitempty"`
	Version         string          `json:"version"`
	Image           string          `json:"image"`
	HealthcheckPath string          `json:"healthcheck_path,omitempty"`
	StagingURL      string          `json:"staging_url,omitempty"`
	ProbeTimeout    time.Duration   `json:"-"`
	HealthProbeFunc HealthProbeFunc `json:"-"`
}

// L3DeployResult captures the final outcome of an L3 blue-green deployment or slot rollback.
type L3DeployResult struct {
	AppID                 string    `json:"app_id"`
	Slug                  string    `json:"slug"`
	Version               string    `json:"version"`
	Image                 string    `json:"image"`
	Slot                  string    `json:"slot"`
	PreviousSlot          string    `json:"previous_slot,omitempty"`
	PreviousActiveVersion string    `json:"previous_active_version,omitempty"`
	ActiveVersion         string    `json:"active_version"`
	Stage                 string    `json:"stage"`
	Stages                []string  `json:"stages"`
	HealthcheckPath       string    `json:"healthcheck_path"`
	HealthPassed          bool      `json:"health_passed"`
	RolledBack            bool      `json:"rolled_back"`
	Error                 string    `json:"error,omitempty"`
	DeployedAt            time.Time `json:"deployed_at"`
}

// GetAppLogs resolves appID (UUID or slug) and returns recent structured build/deploy logs from LogHub.
func (s *Service) GetAppLogs(ctx context.Context, appID string, limit int) ([]DeployLogEntry, error) {
	if s == nil {
		return nil, ErrInvalidInput
	}
	key, err := s.resolveLogKey(ctx, appID)
	if err != nil {
		return nil, err
	}
	return s.logHub.History(key, limit), nil
}

// SubscribeAppLogs resolves appID (UUID or slug) and subscribes to live LogHub events for SSE streaming.
func (s *Service) SubscribeAppLogs(ctx context.Context, appID string) (<-chan DeployLogEntry, func(), error) {
	if s == nil {
		return nil, nil, ErrInvalidInput
	}
	key, err := s.resolveLogKey(ctx, appID)
	if err != nil {
		return nil, nil, err
	}
	ch, cancel := s.logHub.Subscribe(key)
	return ch, cancel, nil
}

func (s *Service) resolveLogKey(ctx context.Context, appID string) (string, error) {
	appID = strings.TrimSpace(appID)
	if appID == "" {
		return "", fmt.Errorf("%w: app_id is required", ErrInvalidInput)
	}
	if s.pool != nil {
		app, err := s.GetApp(ctx, "", appID)
		if err != nil {
			return "", err
		}
		return app.ID, nil
	}
	return appID, nil
}

// DeployL3BlueGreen executes a strict blue-green deployment state machine:
//
//	building -> staging -> health_checking -> active
//
// If the health probe fails, the active release stays untouched on previous_active_version
// with zero downtime and error/rollback logs are emitted to LogHub.
func (s *Service) DeployL3BlueGreen(ctx context.Context, in L3DeployInput) (*L3DeployResult, error) {

	appID := strings.TrimSpace(in.AppID)
	if appID == "" {
		return nil, fmt.Errorf("%w: app_id is required", ErrInvalidInput)
	}
	version := strings.TrimSpace(in.Version)
	if err := validateL2Version(version); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	image := strings.TrimSpace(in.Image)
	if image == "" || len(image) > 256 || strings.ContainsAny(image, " \t\r\n") {
		return nil, fmt.Errorf("%w: valid container image reference is required", ErrInvalidInput)
	}

	healthPath := strings.TrimSpace(in.HealthcheckPath)
	if healthPath == "" {
		healthPath = "/healthz"
	}
	if !strings.HasPrefix(healthPath, "/") || strings.ContainsAny(healthPath, " \t\r\n") {
		return nil, fmt.Errorf("%w: healthcheck_path must start with '/' and contain no whitespace", ErrInvalidInput)
	}

	// Serialize concurrent L3 deployments on the same service safely.
	s.deployMu.Lock()
	defer s.deployMu.Unlock()

	app, err := s.GetApp(ctx, "", appID)
	if err != nil {
		return nil, err
	}

	for _, existing := range app.Releases {
		if existing.Version == version {
			return nil, fmt.Errorf("%w: app %q already published version %q", ErrReleaseExists, app.Slug, version)
		}
	}

	prevVersion := strings.TrimSpace(app.ActiveReleaseVersion)
	prevSlot := resolveActiveL3Slot(app)
	targetSlot := nextL3Slot(prevSlot)
	stages := make([]string, 0, 4)

	// Stage 1: building
	stages = append(stages, DeployStageBuilding)
	s.logBuild(app.ID, "info", DeployStageBuilding,
		fmt.Sprintf("building L3 release %s@%s from image %s (target_slot=%s, previous=%s)",
			app.Slug, version, image, targetSlot, displayOrNone(prevVersion)))
	if err := ctx.Err(); err != nil {
		s.logBuild(app.ID, "error", DeployStageBuilding, fmt.Sprintf("build cancelled: %v", err))
		return nil, err
	}

	// Stage 2: staging
	stages = append(stages, DeployStageStaging)
	probeTarget := buildL3ProbeTarget(in.StagingURL, app.UpstreamURL, healthPath)
	s.logBuild(app.ID, "info", DeployStageStaging,
		fmt.Sprintf("staged %s@%s (%s) into %s slot; active traffic remains on %s (%s)",
			app.Slug, version, image, targetSlot, displayOrNone(prevVersion), displayOrNone(prevSlot)))
	if err := ctx.Err(); err != nil {
		s.logBuild(app.ID, "error", DeployStageStaging, fmt.Sprintf("staging cancelled: %v", err))
		return nil, err
	}

	// Stage 3: health_checking
	stages = append(stages, DeployStageHealthChecking)
	s.logBuild(app.ID, "info", DeployStageHealthChecking,
		fmt.Sprintf("probing %s slot health at %s", targetSlot, probeTarget))

	probeTimeout := in.ProbeTimeout
	if probeTimeout <= 0 {
		probeTimeout = defaultL3ProbeTimeout
	}
	probeCtx, probeCancel := context.WithTimeout(ctx, probeTimeout)
	probeErr := executeL3HealthProbe(probeCtx, in.HealthProbeFunc, probeTarget)
	probeCancel()

	if probeErr != nil {
		now := time.Now().UTC()
		s.logBuild(app.ID, "error", DeployStageHealthChecking,
			fmt.Sprintf("health probe failed for %s@%s on %s slot: %v", app.Slug, version, targetSlot, probeErr))
		s.logBuild(app.ID, "warn", "rollback",
			fmt.Sprintf("zero-downtime protection: keeping active_version=%s on slot=%s",
				displayOrNone(prevVersion), displayOrNone(prevSlot)))

		s.emitEvent(ctx, "ext.dev-studio.app.l3_deploy_failed", app.OrgID, app.SpaceID,
			fmt.Sprintf("fdb://org/ext:dev-studio/app/%s", app.Slug),
			map[string]any{
				"app_id":                  app.ID,
				"slug":                    app.Slug,
				"attempted_version":       version,
				"previous_active_version": prevVersion,
				"active_slot":             prevSlot,
				"error":                   probeErr.Error(),
			})

		return &L3DeployResult{
			AppID:                 app.ID,
			Slug:                  app.Slug,
			Version:               version,
			Image:                 image,
			Slot:                  prevSlot,
			PreviousSlot:          prevSlot,
			PreviousActiveVersion: prevVersion,
			ActiveVersion:         prevVersion,
			Stage:                 DeployStageFailed,
			Stages:                stages,
			HealthcheckPath:       healthPath,
			HealthPassed:          false,
			RolledBack:            true,
			Error:                 probeErr.Error(),
			DeployedAt:            now,
		}, fmt.Errorf("%w: %v", ErrHealthCheckFailed, probeErr)
	}

	// Stage 4: active (atomic traffic switch via PublishRelease)
	stages = append(stages, DeployStageActive)
	deployedAt := time.Now().UTC()
	releasePayload := map[string]any{
		"kind":                    "l3_blue_green",
		"image":                   image,
		"slot":                    targetSlot,
		"previous_slot":           prevSlot,
		"previous_active_version": prevVersion,
		"healthcheck_path":        healthPath,
		"health_passed":           true,
		"deployed_at":             deployedAt.Format(time.RFC3339Nano),
	}

	if _, err := s.PublishRelease(ctx, app.ID, version, releasePayload); err != nil {
		s.logBuild(app.ID, "error", DeployStageActive, fmt.Sprintf("atomic release switch failed: %v", err))
		return nil, err
	}

	l3State := map[string]any{
		"slot":                    targetSlot,
		"previous_slot":           prevSlot,
		"active_version":          version,
		"previous_active_version": prevVersion,
		"image":                   image,
		"healthcheck_path":        healthPath,
		"stage":                   DeployStageActive,
		"deployed_at":             deployedAt.Format(time.RFC3339Nano),
	}
	if err := s.updateAppL3Manifest(ctx, app.ID, l3State); err != nil {
		s.logBuild(app.ID, "warn", DeployStageActive, fmt.Sprintf("manifest metadata sync warning: %v", err))
	}

	s.logBuild(app.ID, "info", DeployStageActive,
		fmt.Sprintf("health check passed; switched %s traffic to %s slot (%s, previous=%s)",
			app.Slug, targetSlot, version, displayOrNone(prevVersion)))

	s.emitEvent(ctx, "ext.dev-studio.app.l3_deployed", app.OrgID, app.SpaceID,
		fmt.Sprintf("fdb://org/ext:dev-studio/app/%s", app.Slug),
		map[string]any{
			"app_id":                  app.ID,
			"slug":                    app.Slug,
			"version":                 version,
			"image":                   image,
			"slot":                    targetSlot,
			"previous_slot":           prevSlot,
			"previous_active_version": prevVersion,
		})

	return &L3DeployResult{
		AppID:                 app.ID,
		Slug:                  app.Slug,
		Version:               version,
		Image:                 image,
		Slot:                  targetSlot,
		PreviousSlot:          prevSlot,
		PreviousActiveVersion: prevVersion,
		ActiveVersion:         version,
		Stage:                 DeployStageActive,
		Stages:                stages,
		HealthcheckPath:       healthPath,
		HealthPassed:          true,
		RolledBack:            false,
		DeployedAt:            deployedAt,
	}, nil
}

// RollbackL3Slot atomically switches traffic back to targetVersion (or the previous active version when empty)
// and updates the active blue/green slot metadata and LogHub.
func (s *Service) RollbackL3Slot(ctx context.Context, appID, targetVersion string) (*L3DeployResult, error) {
	s.deployMu.Lock()
	defer s.deployMu.Unlock()

	before, err := s.GetApp(ctx, "", appID)
	if err != nil {
		return nil, err
	}
	prevVersion := strings.TrimSpace(before.ActiveReleaseVersion)
	prevSlot := resolveActiveL3Slot(before)

	rolled, err := s.RollbackRelease(ctx, before.ID, targetVersion)
	if err != nil {
		s.logBuild(before.ID, "error", "rollback", fmt.Sprintf("L3 slot rollback failed: %v", err))
		return nil, err
	}

	restoredVersion := rolled.ActiveReleaseVersion
	restoredSlot := resolveReleaseSlot(rolled.Releases, restoredVersion)
	if restoredSlot == "" {
		restoredSlot = nextL3Slot(prevSlot)
	}
	restoredImage, restoredHealthPath := resolveReleaseL3Meta(rolled.Releases, restoredVersion)
	if restoredHealthPath == "" {
		restoredHealthPath = "/healthz"
	}

	now := time.Now().UTC()
	l3State := map[string]any{
		"slot":                    restoredSlot,
		"previous_slot":           prevSlot,
		"active_version":          restoredVersion,
		"previous_active_version": prevVersion,
		"image":                   restoredImage,
		"healthcheck_path":        restoredHealthPath,
		"stage":                   DeployStageActive,
		"rolled_back_at":          now.Format(time.RFC3339Nano),
	}
	if err := s.updateAppL3Manifest(ctx, rolled.ID, l3State); err != nil {
		s.logBuild(rolled.ID, "warn", "rollback", fmt.Sprintf("manifest metadata sync warning: %v", err))
	}

	s.logBuild(rolled.ID, "info", "rollback",
		fmt.Sprintf("rolled back %s from %s (slot=%s) to %s (slot=%s)",
			rolled.Slug, displayOrNone(prevVersion), displayOrNone(prevSlot), restoredVersion, restoredSlot))

	return &L3DeployResult{
		AppID:                 rolled.ID,
		Slug:                  rolled.Slug,
		Version:               restoredVersion,
		Image:                 restoredImage,
		Slot:                  restoredSlot,
		PreviousSlot:          prevSlot,
		PreviousActiveVersion: prevVersion,
		ActiveVersion:         restoredVersion,
		Stage:                 DeployStageActive,
		Stages:                []string{DeployStageRolledBack, DeployStageActive},
		HealthcheckPath:       restoredHealthPath,
		HealthPassed:          true,
		RolledBack:            true,
		DeployedAt:            now,
	}, nil
}

// --- L3 internal helpers ---

func (s *Service) updateAppL3Manifest(ctx context.Context, appID string, l3State map[string]any) error {
	patch, err := json.Marshal(map[string]any{"l3_deployment": l3State})
	if err != nil {
		return err
	}
	_, err = s.pool.Exec(ctx, `
		UPDATE apps
		SET manifest_json = COALESCE(manifest_json, '{}'::jsonb) || $2::jsonb,
		    updated_at = now()
		WHERE id = $1::uuid
	`, appID, string(patch))
	return err
}

func resolveActiveL3Slot(app *App) string {
	if app == nil {
		return ""
	}
	if slot := resolveReleaseSlot(app.Releases, app.ActiveReleaseVersion); slot != "" {
		return slot
	}
	if app.Manifest != nil {
		if raw, ok := app.Manifest["l3_deployment"].(map[string]any); ok {
			if slot, ok := raw["slot"].(string); ok && (slot == DeploySlotBlue || slot == DeploySlotGreen) {
				return slot
			}
		}
	}
	return ""
}

func resolveReleaseSlot(releases []AppRelease, version string) string {
	for i := len(releases) - 1; i >= 0; i-- {
		if releases[i].Version == version {
			if slot, ok := releases[i].ArtifactPayload["slot"].(string); ok && (slot == DeploySlotBlue || slot == DeploySlotGreen) {
				return slot
			}
			break
		}
	}
	return ""
}

func resolveReleaseL3Meta(releases []AppRelease, version string) (image, healthPath string) {
	for i := len(releases) - 1; i >= 0; i-- {
		if releases[i].Version == version {
			if v, ok := releases[i].ArtifactPayload["image"].(string); ok {
				image = v
			}
			if v, ok := releases[i].ArtifactPayload["healthcheck_path"].(string); ok {
				healthPath = v
			}
			break
		}
	}
	return image, healthPath
}

func nextL3Slot(current string) string {
	if current == DeploySlotBlue {
		return DeploySlotGreen
	}
	return DeploySlotBlue
}

func buildL3ProbeTarget(stagingURL, upstreamURL, healthPath string) string {
	base := strings.TrimSpace(stagingURL)
	if base == "" {
		base = strings.TrimSpace(upstreamURL)
	}
	if base == "" {
		return healthPath
	}
	parsed, err := url.Parse(base)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") {
		return healthPath
	}
	return strings.TrimRight(base, "/") + healthPath
}

func defaultL3ProbePolicy() netsec.Policy {
	return netsec.Policy{
		AllowLoopback:   true,
		AllowPrivateLAN: true,
		DisableProxy:    true,
	}
}

func executeL3HealthProbe(ctx context.Context, customProbe HealthProbeFunc, probeTarget string) error {
	if customProbe != nil {
		return customProbe(ctx, probeTarget)
	}
	if strings.HasPrefix(probeTarget, "http://") || strings.HasPrefix(probeTarget, "https://") {
		policy := defaultL3ProbePolicy()
		if _, err := policy.ValidateURL(probeTarget); err != nil {
			return fmt.Errorf("http probe %s blocked: %w", probeTarget, err)
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, probeTarget, nil)
		if err != nil {
			return fmt.Errorf("construct health probe request: %w", err)
		}
		client := netsec.NewSafeHTTPClient(policy, defaultL3ProbeTimeout)
		resp, err := client.Do(req)
		if err != nil {
			return fmt.Errorf("http probe %s failed: %w", probeTarget, err)
		}
		defer func() {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			_ = resp.Body.Close()
		}()
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return fmt.Errorf("http probe %s returned non-2xx status %d", probeTarget, resp.StatusCode)
		}
		return nil
	}
	// Honest health check: without an injected custom probe or a reachable http(s) staging/upstream URL,
	// fail clearly instead of falsely marking a container deployment healthy.
	if err := ctx.Err(); err != nil {
		return err
	}
	return errors.New("L3 health check requires a reachable staging_url or app upstream_url")
}

// L3HealthProbeResult reports the outcome of a non-destructive L3 health diagnostic probe.
type L3HealthProbeResult struct {
	AppID           string    `json:"app_id"`
	Slug            string    `json:"slug"`
	TargetURL       string    `json:"target_url"`
	HealthcheckPath string    `json:"healthcheck_path"`
	Healthy         bool      `json:"healthy"`
	StatusCode      int       `json:"status_code,omitempty"`
	LatencyMS       int64     `json:"latency_ms"`
	ActiveSlot      string    `json:"active_slot,omitempty"`
	ActiveVersion   string    `json:"active_version,omitempty"`
	Error           string    `json:"error,omitempty"`
	CheckedAt       time.Time `json:"checked_at"`
}

// ProbeL3Health performs a read-only readiness probe against an L3 app's staging or upstream URL without deploying.
func (s *Service) ProbeL3Health(ctx context.Context, orgID, appID, stagingURL, healthPath string) (*L3HealthProbeResult, error) {
	app, err := s.GetApp(ctx, orgID, appID)
	if err != nil {
		return nil, err
	}
	hp := strings.TrimSpace(healthPath)
	if hp == "" {
		hp = "/healthz"
	}
	if !strings.HasPrefix(hp, "/") {
		hp = "/" + hp
	}
	target := buildL3ProbeTarget(stagingURL, app.UpstreamURL, hp)
	now := time.Now().UTC()
	res := &L3HealthProbeResult{
		AppID:           app.ID,
		Slug:            app.Slug,
		TargetURL:       target,
		HealthcheckPath: hp,
		ActiveSlot:      resolveActiveL3Slot(app),
		ActiveVersion:   app.ActiveReleaseVersion,
		CheckedAt:       now,
	}
	if !strings.HasPrefix(target, "http://") && !strings.HasPrefix(target, "https://") {
		res.Healthy = false
		res.Error = "L3 health probe requires a configured upstream_url or staging_url"
		return res, nil
	}
	start := time.Now()
	policy := defaultL3ProbePolicy()
	if _, err := policy.ValidateURL(target); err != nil {
		res.Error = err.Error()
		res.LatencyMS = time.Since(start).Milliseconds()
		return res, nil
	}
	probeCtx, cancel := context.WithTimeout(ctx, defaultL3ProbeTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(probeCtx, http.MethodGet, target, nil)
	if err != nil {
		res.Error = err.Error()
		res.LatencyMS = time.Since(start).Milliseconds()
		return res, nil
	}
	client := netsec.NewSafeHTTPClient(policy, defaultL3ProbeTimeout)
	resp, err := client.Do(req)
	res.LatencyMS = time.Since(start).Milliseconds()
	if err != nil {
		res.Error = err.Error()
		return res, nil
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
	}()
	res.StatusCode = resp.StatusCode
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		res.Healthy = true
	} else {
		res.Error = fmt.Sprintf("HTTP %d", resp.StatusCode)
	}
	return res, nil
}

func displayOrNone(v string) string {
	if strings.TrimSpace(v) == "" {
		return "none"
	}
	return v
}
