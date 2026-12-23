package ops

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/platform/ha"
	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
	"github.com/realchendahuang/fdbase/server/internal/platform/updater"
)

const (
	// System update CloudEvents types published on EventBus (and fanned out to webhooks).
	EventSystemUpdateAvailable        = "system.update.available"
	EventSystemUpdateSecurityAdvisory = "system.update.security_advisory"
	EventSystemUpdateVersionYanked    = "system.update.version_yanked"
	EventSystemUpdateCompleted        = "system.update.completed"
	EventSystemUpdateRolledBack       = "system.update.rolled_back"

	// HA ControlBus signal broadcast after leader syncs a newer verified manifest.
	HASignalUpdateSynced = "system_update_synced"

	defaultPollInterval    = 6 * time.Hour
	defaultPollJitter      = 15 * time.Minute
	defaultManualCooldown  = 60 * time.Second
	updateStateFileName    = "update-state.json"
	upgradeEventsFileName  = "upgrade-events.jsonl"
	localSaltFileName      = "rollout.salt"
	haUpdateAdvisoryLockID = "fdbase_update_poll_v1"
)

var (
	ErrCheckCooldown     = errors.New("ops: manual update check is rate-limited; please wait before retrying")
	ErrManifestNotLoaded = errors.New("ops: no verified release manifest loaded yet")
	ErrUpdaterNotAvail   = errors.New("ops: privileged fdbase-updater socket is not available")
)

// SystemUpdateNotice describes a high-signal update or security alert emitted to notification bridges (e.g. channels.Service).
type SystemUpdateNotice struct {
	NoticeKey      string   `json:"notice_key"`
	Kind           string   `json:"kind"` // update_available | security_advisory | version_yanked | upgrade_completed | upgrade_rolled_back
	Severity       string   `json:"severity"`
	Title          string   `json:"title"`
	Summary        string   `json:"summary"`
	CurrentVersion string   `json:"current_version"`
	TargetVersion  string   `json:"target_version,omitempty"`
	DeployMode     string   `json:"deploy_mode"`
	MigrationRisk  string   `json:"migration_risk,omitempty"`
	Highlights     []string `json:"highlights,omitempty"`
	CVEIDs         []string `json:"cve_ids,omitempty"`
}

// UpdateNoticeCallback delivers high-signal update cards to external channels (wired in composition root).
type UpdateNoticeCallback func(ctx context.Context, notice SystemUpdateNotice) error

// UpdateServiceConfig configures the FDBase UpdateService control plane.
type UpdateServiceConfig struct {
	DataDir            string
	CurrentVersion     string
	Commit             string
	BuildTime          string
	ImageVariant       string
	DeployMode         string
	BootID             string
	OfflineMode        bool
	UpdateCheckEnabled bool
	ManifestURL        string
	MirrorURL          string
	Channel            string
	ExternalDBBackup   bool
	UpdaterSocketPath  string

	DirectPool *pgxpool.Pool
	ControlBus *ha.ControlBus
	Peers      *ha.PeerRegistry
	EventBus   drivers.EventBus
	Logger     *slog.Logger

	// Optional test/extension hooks.
	Fetcher            updater.ManifestFetcher
	ArtifactHTTPClient *http.Client
	RootKeys           []updater.RootKey
	PollInterval       time.Duration
	PollJitter         time.Duration
	ManualCooldown     time.Duration
	NoticeCallback     UpdateNoticeCallback
	Now                func() time.Time
}

// PersistedUpdateState is stored atomically at <DataDir>/cache/updates/update-state.json (0640).
type PersistedUpdateState struct {
	InstanceSalt         string               `json:"instance_salt"`
	LastSeenSeq          uint64               `json:"last_seen_seq"`
	RevokedKeyIDs        []string             `json:"revoked_key_ids,omitempty"`
	ETag                 string               `json:"etag,omitempty"`
	Channel              string               `json:"channel"`
	LastCheckedAt        *time.Time           `json:"last_checked_at,omitempty"`
	LastSuccessAt        *time.Time           `json:"last_success_at,omitempty"`
	LastError            string               `json:"last_error,omitempty"`
	LastSourceURL        string               `json:"last_source_url,omitempty"`
	Manifest             *updater.Manifest    `json:"manifest,omitempty"`
	SnoozedVersions      map[string]time.Time `json:"snoozed_versions,omitempty"`
	DismissedVersions    map[string]time.Time `json:"dismissed_versions,omitempty"`
	NotifiedVersions     map[string]time.Time `json:"notified_versions,omitempty"`
	OfflineBundleID      string               `json:"offline_bundle_id,omitempty"`
	OfflineBundleStaging string               `json:"offline_bundle_staging,omitempty"`
	OfflineBundleVersion string               `json:"offline_bundle_version,omitempty"`
}

// UpdateStatus is the admin-facing status snapshot returned by GET /api/v1/system/update.
type UpdateStatus struct {
	CurrentVersion       string                     `json:"current_version"`
	Commit               string                     `json:"commit"`
	BuildTime            string                     `json:"build_time,omitempty"`
	ImageVariant         string                     `json:"image_variant"`
	BootID               string                     `json:"boot_id"`
	DeployMode           string                     `json:"deploy_mode"`
	OfflineMode          bool                       `json:"offline_mode"`
	UpdateCheckEnabled   bool                       `json:"update_check_enabled"`
	ExternalDBBackup     bool                       `json:"external_db_backup"`
	Channel              string                     `json:"channel"`
	UpdateAvailable      bool                       `json:"update_available"`
	LatestVersion        string                     `json:"latest_version,omitempty"`
	CurrentYanked        bool                       `json:"current_yanked"`
	YankReason           string                     `json:"yank_reason,omitempty"`
	Urgency              string                     `json:"urgency"`
	MigrationRisk        string                     `json:"migration_risk,omitempty"`
	BannerVisible        bool                       `json:"banner_visible"`
	SnoozedUntil         *time.Time                 `json:"snoozed_until,omitempty"`
	Dismissed            bool                       `json:"dismissed"`
	ManifestSeq          uint64                     `json:"manifest_seq,omitempty"`
	LastCheckedAt        *time.Time                 `json:"last_checked_at,omitempty"`
	LastSuccessAt        *time.Time                 `json:"last_success_at,omitempty"`
	LastError            string                     `json:"last_error,omitempty"`
	LastSourceURL        string                     `json:"last_source_url,omitempty"`
	CooldownRemainingSec int                        `json:"cooldown_remaining_sec,omitempty"`
	UpdaterSocketReady   bool                       `json:"updater_socket_ready"`
	Advisories           []updater.SecurityAdvisory `json:"advisories,omitempty"`
	ReleaseNotes         *updater.ReleaseNotes      `json:"release_notes,omitempty"`
	Hops                 []updater.UpgradeHop       `json:"hops,omitempty"`
	Commands             []updater.UpgradeCommand   `json:"commands,omitempty"`
	ClusterNodes         []ha.PeerInfo              `json:"cluster_nodes,omitempty"`
}

// UpgradeEvent is a single SSE / JSONL progress event written by fdbase-updater.
type UpgradeEvent struct {
	ID            string    `json:"id"`
	JobID         string    `json:"job_id"`
	Phase         string    `json:"phase"`  // preflight | backup | extract | migrate | switch | restart | watchdog | completed | rolled_back | failed
	Status        string    `json:"status"` // running | ok | warn | failed | completed | rolled_back
	TargetVersion string    `json:"target_version,omitempty"`
	FromVersion   string    `json:"from_version,omitempty"`
	Message       string    `json:"message"`
	ProgressPct   int       `json:"progress_pct"`
	Timestamp     time.Time `json:"timestamp"`
}

// UpdaterUpgradeRequest is sent over the privileged Unix socket to fdbase-updater.
type UpdaterUpgradeRequest struct {
	TargetVersion string `json:"target_version"`
	BundleID      string `json:"bundle_id,omitempty"`
	BundlePath    string `json:"bundle_path,omitempty"`
	ManifestPath  string `json:"manifest_path,omitempty"`
	SigPath       string `json:"sig_path,omitempty"`
	ArchivePath   string `json:"archive_path,omitempty"`
	SkipBackup    bool   `json:"skip_backup,omitempty"`
}

// UpdaterRollbackRequest is sent over the privileged Unix socket to fdbase-updater.
type UpdaterRollbackRequest struct {
	Reason string `json:"reason,omitempty"`
}

// UpdaterJobResponse is returned by fdbase-updater on POST /v1/upgrade or POST /v1/rollback.
type UpdaterJobResponse struct {
	Accepted      bool   `json:"accepted"`
	JobID         string `json:"job_id"`
	Phase         string `json:"phase"`
	TargetVersion string `json:"target_version,omitempty"`
	Message       string `json:"message,omitempty"`
}

// UpdaterDaemonStatus is returned by fdbase-updater on GET /v1/status.
type UpdaterDaemonStatus struct {
	Running        bool   `json:"running"`
	Busy           bool   `json:"busy"`
	ActiveJobID    string `json:"active_job_id,omitempty"`
	ActivePhase    string `json:"active_phase,omitempty"`
	CurrentTarget  string `json:"current_target,omitempty"`
	PreviousTarget string `json:"previous_target,omitempty"`
}

// UpdateService orchestrates signed release manifest polling, HA leader coordination,
// upgrade planning, snooze/dismiss rules, offline .fdbpkg ingestion, Prometheus metrics,
// and privileged OEM Unix socket IPC.
type UpdateService struct {
	cfg            UpdateServiceConfig
	cacheDir       string
	statePath      string
	eventsPath     string
	fetcher        updater.ManifestFetcher
	pollInterval   time.Duration
	pollJitter     time.Duration
	manualCooldown time.Duration
	nowFn          func() time.Time
	logger         *slog.Logger

	mu            sync.RWMutex
	state         PersistedUpdateState
	lastManualReq time.Time
	cancelPoll    context.CancelFunc
	pollWG        sync.WaitGroup
	unsubHA       func()
}

// NewUpdateService constructs an UpdateService and loads persisted local state from <DataDir>/cache/updates/.
func NewUpdateService(cfg UpdateServiceConfig) (*UpdateService, error) {
	if strings.TrimSpace(cfg.CurrentVersion) == "" {
		cfg.CurrentVersion = config.Version
	}
	if strings.TrimSpace(cfg.Commit) == "" {
		cfg.Commit = config.Commit
	}
	if strings.TrimSpace(cfg.BuildTime) == "" {
		cfg.BuildTime = config.BuildTime
	}
	if strings.TrimSpace(cfg.ImageVariant) == "" {
		cfg.ImageVariant = config.ImageVariant
	}
	if strings.TrimSpace(cfg.DeployMode) == "" {
		cfg.DeployMode = config.DetectDeployMode()
	}
	if strings.TrimSpace(cfg.BootID) == "" {
		cfg.BootID = config.CurrentBootID()
	}
	if strings.TrimSpace(cfg.Channel) == "" {
		cfg.Channel = config.DefaultUpdateChannel
	}
	if strings.TrimSpace(cfg.UpdaterSocketPath) == "" {
		cfg.UpdaterSocketPath = config.DefaultUpdaterSocketPath
	}

	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	pollInterval := cfg.PollInterval
	if pollInterval <= 0 {
		pollInterval = defaultPollInterval
	}
	pollJitter := cfg.PollJitter
	if pollJitter < 0 {
		pollJitter = 0
	} else if pollJitter == 0 && cfg.PollInterval == 0 {
		pollJitter = defaultPollJitter
	}
	cooldown := cfg.ManualCooldown
	if cooldown <= 0 {
		cooldown = defaultManualCooldown
	}

	cacheDir := filepath.Join(strings.TrimSpace(cfg.DataDir), "cache", "updates")
	if strings.TrimSpace(cfg.DataDir) == "" {
		cacheDir = filepath.Join(os.TempDir(), "fdbase-updates-cache")
	}
	if err := os.MkdirAll(cacheDir, 0o750); err != nil {
		return nil, fmt.Errorf("ops: create updates cache dir: %w", err)
	}

	fetcher := cfg.Fetcher
	if cfg.OfflineMode || !cfg.UpdateCheckEnabled {
		// Hard circuit breaker: strictly inject NoopFetcher in offline or disabled mode.
		fetcher = updater.NoopFetcher{}
	} else if fetcher == nil {
		fetcher = updater.NewFetcher(false, updater.HTTPFetcherConfig{
			PrimaryURL: cfg.ManifestURL,
			MirrorURL:  cfg.MirrorURL,
		})
	}

	svc := &UpdateService{
		cfg:            cfg,
		cacheDir:       cacheDir,
		statePath:      filepath.Join(cacheDir, updateStateFileName),
		eventsPath:     filepath.Join(cacheDir, upgradeEventsFileName),
		fetcher:        fetcher,
		pollInterval:   pollInterval,
		pollJitter:     pollJitter,
		manualCooldown: cooldown,
		nowFn:          nowFn,
		logger:         logger,
		state: PersistedUpdateState{
			Channel:           normalizeChannelName(cfg.Channel),
			SnoozedVersions:   map[string]time.Time{},
			DismissedVersions: map[string]time.Time{},
			NotifiedVersions:  map[string]time.Time{},
		},
	}

	svc.loadStateLocked()
	if svc.state.InstanceSalt == "" {
		salt, err := updater.EnsureLocalSalt(filepath.Join(cacheDir, localSaltFileName))
		if err == nil {
			svc.state.InstanceSalt = salt
		} else {
			svc.state.InstanceSalt = cfg.BootID
		}
		_ = svc.saveStateLocked()
	}

	if cfg.Peers != nil {
		cfg.Peers.SetSelfMeta(cfg.CurrentVersion, cfg.DeployMode)
	}
	return svc, nil
}

// Start launches the HA-leader-elected background manifest poller (6h ± 15m jitter) and subscribes
// to HA ControlBus update sync signals. In OfflineMode or when UpdateCheckEnabled is false,
// zero outbound network requests are ever scheduled.
func (s *UpdateService) Start(ctx context.Context) {
	if s == nil {
		return
	}
	s.mu.Lock()
	if s.cancelPoll != nil {
		s.mu.Unlock()
		return
	}
	loopCtx, cancel := context.WithCancel(ctx)
	s.cancelPoll = cancel
	s.mu.Unlock()

	if s.cfg.ControlBus != nil {
		unsub := s.cfg.ControlBus.Subscribe(HASignalUpdateSynced, func(_ context.Context, _ ha.ControlSignal) {
			s.mu.Lock()
			s.loadStateLocked()
			s.mu.Unlock()
		})
		s.mu.Lock()
		s.unsubHA = unsub
		s.mu.Unlock()
	}

	if s.cfg.OfflineMode || !s.cfg.UpdateCheckEnabled {
		return
	}

	s.pollWG.Add(1)
	go func() {
		defer s.pollWG.Done()
		// Brief startup jitter before first poll so cold boots don't spike upstream.
		initialDelay := s.jitteredDuration(30*time.Second, 15*time.Second)
		if s.pollInterval < time.Minute {
			initialDelay = s.pollInterval
		}
		timer := time.NewTimer(initialDelay)
		defer timer.Stop()

		for {
			select {
			case <-loopCtx.Done():
				return
			case <-timer.C:
				s.pollAsLeader(loopCtx)
				timer.Reset(s.jitteredDuration(s.pollInterval, s.pollJitter))
			}
		}
	}()
}

// Stop gracefully shuts down background polling and HA subscriptions.
func (s *UpdateService) Stop() {
	if s == nil {
		return
	}
	s.mu.Lock()
	cancel := s.cancelPoll
	s.cancelPoll = nil
	unsub := s.unsubHA
	s.unsubHA = nil
	s.mu.Unlock()

	if unsub != nil {
		unsub()
	}
	if cancel != nil {
		cancel()
	}
	s.pollWG.Wait()
}

// CheckNow triggers an immediate signed manifest check with 60s manual cooldown protection.
func (s *UpdateService) CheckNow(ctx context.Context) (UpdateStatus, error) {
	if s == nil {
		return UpdateStatus{}, errors.New("ops: update service is nil")
	}
	if s.cfg.OfflineMode || !s.cfg.UpdateCheckEnabled {
		return s.Status(ctx), updater.ErrOfflineMode
	}

	now := s.nowFn()
	s.mu.Lock()
	if !s.lastManualReq.IsZero() && now.Sub(s.lastManualReq) < s.manualCooldown {
		s.mu.Unlock()
		return s.Status(ctx), ErrCheckCooldown
	}
	s.lastManualReq = now
	s.mu.Unlock()

	if err := s.fetchAndVerify(ctx, false); err != nil {
		return s.Status(ctx), err
	}
	return s.Status(ctx), nil
}

// Status returns the complete current update status, advisories, snooze/banner state,
// deploy-mode-specific upgrade commands, and HA peer version summary.
func (s *UpdateService) Status(ctx context.Context) UpdateStatus {
	if s == nil {
		return UpdateStatus{}
	}
	s.mu.RLock()
	st := s.cloneStateLocked()
	lastManual := s.lastManualReq
	s.mu.RUnlock()

	now := s.nowFn()
	status := UpdateStatus{
		CurrentVersion:     s.cfg.CurrentVersion,
		Commit:             s.cfg.Commit,
		BuildTime:          s.cfg.BuildTime,
		ImageVariant:       s.cfg.ImageVariant,
		BootID:             s.cfg.BootID,
		DeployMode:         s.cfg.DeployMode,
		OfflineMode:        s.cfg.OfflineMode,
		UpdateCheckEnabled: !s.cfg.OfflineMode && s.cfg.UpdateCheckEnabled,
		ExternalDBBackup:   s.cfg.ExternalDBBackup,
		Channel:            st.Channel,
		Urgency:            updater.UrgencyNone,
		LastCheckedAt:      st.LastCheckedAt,
		LastSuccessAt:      st.LastSuccessAt,
		LastError:          st.LastError,
		LastSourceURL:      st.LastSourceURL,
		UpdaterSocketReady: s.UpdaterAvailable(),
	}
	if !lastManual.IsZero() {
		if rem := s.manualCooldown - now.Sub(lastManual); rem > 0 {
			status.CooldownRemainingSec = int(rem.Seconds()) + 1
		}
	}
	if s.cfg.Peers != nil {
		status.ClusterNodes = s.cfg.Peers.Snapshot()
	}

	if st.Manifest != nil {
		status.ManifestSeq = st.Manifest.Seq
		plan, err := updater.ResolveUpgradePlan(st.Manifest, updater.ResolveOptions{
			CurrentVersion: s.cfg.CurrentVersion,
			Channel:        st.Channel,
			InstanceSalt:   st.InstanceSalt,
			DeployMode:     s.cfg.DeployMode,
			ImageVariant:   s.cfg.ImageVariant,
			Arch:           runtime.GOARCH,
			OfflineMode:    s.cfg.OfflineMode,
			Now:            now,
		})
		if err == nil && plan != nil {
			status.UpdateAvailable = plan.UpdateAvailable
			status.LatestVersion = plan.TargetVersion
			status.CurrentYanked = plan.CurrentYanked
			status.YankReason = plan.YankReason
			status.Urgency = plan.Urgency
			status.MigrationRisk = plan.OverallRisk
			status.Advisories = plan.Advisories
			status.Hops = plan.Hops
			status.Commands = plan.Commands
			if rel, ok := st.Manifest.Releases[plan.TargetVersion]; ok {
				status.ReleaseNotes = rel.ReleaseNotes
			}

			// Evaluate snooze / dismiss rules: critical/high immediate CVE or yanked ALWAYS bypasses!
			hasImmediateSecurity := plan.CurrentYanked || hasImmediateAdvisory(plan.Advisories)
			if until, ok := st.SnoozedVersions[plan.TargetVersion]; ok && now.Before(until) {
				uCopy := until
				status.SnoozedUntil = &uCopy
			}
			if _, ok := st.DismissedVersions[plan.TargetVersion]; ok {
				status.Dismissed = true
			}
			if hasImmediateSecurity {
				// L2 security/yank banner bypasses regular snooze/dismiss (only 24h emergency banner snooze allowed via "__security__" key).
				secSnoozed := false
				if secUntil, ok := st.SnoozedVersions["__security__:"+plan.TargetVersion]; ok && now.Before(secUntil) {
					secSnoozed = true
					uCopy := secUntil
					status.SnoozedUntil = &uCopy
				}
				status.Dismissed = false
				status.BannerVisible = !secSnoozed
			} else {
				status.BannerVisible = plan.UpdateAvailable && status.SnoozedUntil == nil && !status.Dismissed
			}
		}
	}

	return status
}

// Plan computes a detailed multi-hop upgrade plan for targetVersion (or active channel latest if empty).
func (s *UpdateService) Plan(ctx context.Context, targetVersion string) (*updater.UpgradePlan, error) {
	if s == nil {
		return nil, errors.New("ops: update service is nil")
	}
	s.mu.RLock()
	st := s.cloneStateLocked()
	s.mu.RUnlock()

	if st.Manifest == nil {
		return nil, ErrManifestNotLoaded
	}
	return updater.ResolveUpgradePlan(st.Manifest, updater.ResolveOptions{
		CurrentVersion: s.cfg.CurrentVersion,
		Channel:        st.Channel,
		TargetVersion:  strings.TrimSpace(targetVersion),
		InstanceSalt:   st.InstanceSalt,
		DeployMode:     s.cfg.DeployMode,
		ImageVariant:   s.cfg.ImageVariant,
		Arch:           runtime.GOARCH,
		OfflineMode:    s.cfg.OfflineMode,
		Now:            s.nowFn(),
	})
}

// SetChannel switches the active release channel ("stable" | "beta" | "lts").
func (s *UpdateService) SetChannel(ctx context.Context, channel string) (UpdateStatus, error) {
	if s == nil {
		return UpdateStatus{}, errors.New("ops: update service is nil")
	}
	norm := strings.ToLower(strings.TrimSpace(channel))
	if norm != "stable" && norm != "beta" && norm != "lts" {
		return UpdateStatus{}, fmt.Errorf("%w: channel must be stable, beta, or lts", ErrInvalidInput)
	}
	s.mu.Lock()
	s.state.Channel = norm
	err := s.saveStateLocked()
	s.mu.Unlock()
	if err != nil {
		return UpdateStatus{}, err
	}
	return s.Status(ctx), nil
}

// Snooze defers regular update prompts for version for days (1..30).
// High/Critical immediate CVEs and yanked releases bypass regular snooze (only a 24h security banner snooze applies when days == 1).
func (s *UpdateService) Snooze(ctx context.Context, version string, days int) error {
	if s == nil {
		return errors.New("ops: update service is nil")
	}
	version = strings.TrimSpace(version)
	if version == "" {
		return fmt.Errorf("%w: version is required", ErrInvalidInput)
	}
	if days <= 0 {
		days = 7
	}
	if days > 30 {
		days = 30
	}
	now := s.nowFn()
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.state.SnoozedVersions == nil {
		s.state.SnoozedVersions = map[string]time.Time{}
	}
	s.state.SnoozedVersions[version] = now.Add(time.Duration(days) * 24 * time.Hour)
	if days == 1 {
		// Allow 24h snooze for L2 security banner.
		s.state.SnoozedVersions["__security__:"+version] = now.Add(24 * time.Hour)
	}
	return s.saveStateLocked()
}

// Dismiss suppresses routine update notifications for a specific version.
// High/Critical immediate CVEs and yanked versions ALWAYS bypass Dismiss.
func (s *UpdateService) Dismiss(ctx context.Context, version string) error {
	if s == nil {
		return errors.New("ops: update service is nil")
	}
	version = strings.TrimSpace(version)
	if version == "" {
		return fmt.Errorf("%w: version is required", ErrInvalidInput)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.state.DismissedVersions == nil {
		s.state.DismissedVersions = map[string]time.Time{}
	}
	s.state.DismissedVersions[version] = s.nowFn()
	return s.saveStateLocked()
}

// ImportOfflineBundle streams, cryptographically verifies (Ed25519 + seq + SHA-256), and stages
// an air-gapped .fdbpkg archive into <DataDir>/cache/updates/staging/.
func (s *UpdateService) ImportOfflineBundle(ctx context.Context, r io.Reader, filename string) (*updater.OfflineBundleResult, error) {
	if s == nil {
		return nil, errors.New("ops: update service is nil")
	}
	s.mu.RLock()
	lastSeq := s.state.LastSeenSeq
	revoked := append([]string(nil), s.state.RevokedKeyIDs...)
	rootKeys := append([]updater.RootKey(nil), s.cfg.RootKeys...)
	s.mu.RUnlock()

	verifier := updater.NewVerifier(updater.VerifierConfig{
		RootKeys:      rootKeys,
		RevokedKeyIDs: revoked,
		LastSeenSeq:   lastSeq,
		AllowExpired:  s.cfg.OfflineMode, // Air-gap allows archived bundles while still enforcing Ed25519 + seq + signing window!
		Now:           s.nowFn,
	})
	res, err := updater.VerifyAndExtractBundle(r, updater.OfflineBundleOptions{
		StagingRoot: filepath.Join(s.cacheDir, "staging"),
		Verifier:    verifier,
	})
	if err != nil {
		return nil, err
	}

	now := s.nowFn()
	s.mu.Lock()
	if s.state.LastSeenSeq > 0 && res.Manifest.Seq < s.state.LastSeenSeq {
		currentSeq := s.state.LastSeenSeq
		s.mu.Unlock()
		_ = os.RemoveAll(res.StagingDir)
		return nil, fmt.Errorf("%w: offline bundle seq %d < last_seen_seq %d", updater.ErrRollbackDetected, res.Manifest.Seq, currentSeq)
	}
	s.state.Manifest = res.Manifest
	if res.Manifest.Seq > s.state.LastSeenSeq {
		s.state.LastSeenSeq = res.Manifest.Seq
	}
	s.state.RevokedKeyIDs = mergeUniqueStrings(s.state.RevokedKeyIDs, res.Manifest.RevokedKeyIDs)
	s.state.LastCheckedAt = &now
	s.state.LastSuccessAt = &now
	s.state.LastError = ""
	s.state.LastSourceURL = "offline://" + filepath.Base(strings.TrimSpace(filename))
	s.state.OfflineBundleID = filepath.Base(res.StagingDir)
	s.state.OfflineBundleStaging = res.StagingDir
	if ch, ok := res.Manifest.Channels[s.state.Channel]; ok {
		s.state.OfflineBundleVersion = ch.Latest
	}
	saveErr := s.saveStateLocked()
	s.mu.Unlock()
	if saveErr != nil {
		return res, saveErr
	}

	s.evaluateAndNotify(ctx)
	return res, nil
}

// DesktopCompat returns dynamic desktop compatibility constraints from the verified manifest
// for /api/v1/capabilities (falling back to empty strings when no manifest is loaded).
func (s *UpdateService) DesktopCompat() (minDesktop, hardBlockBelow, recommendedDesktop string) {
	if s == nil {
		return "", "", ""
	}
	s.mu.RLock()
	m := s.state.Manifest
	s.mu.RUnlock()
	if m == nil {
		return "", "", ""
	}
	if rel, ok := m.Releases[strings.TrimPrefix(s.cfg.CurrentVersion, "v")]; ok {
		minDesktop = rel.EffectiveMinDesktopVersion()
		hardBlockBelow = rel.EffectiveHardBlockBelow()
		if rel.DesktopCompat != nil {
			recommendedDesktop = rel.DesktopCompat.RecommendedDesktopVersion
		}
		return
	}
	if ch, ok := m.Channels[s.cfg.Channel]; ok {
		if rel, ok2 := m.Releases[ch.Latest]; ok2 {
			minDesktop = rel.EffectiveMinDesktopVersion()
			hardBlockBelow = rel.EffectiveHardBlockBelow()
			if rel.DesktopCompat != nil {
				recommendedDesktop = rel.DesktopCompat.RecommendedDesktopVersion
			}
		}
	}
	return
}

// MetricsSnapshot implements UpdateMetricsProvider for Prometheus /metrics exposition.
func (s *UpdateService) MetricsSnapshot() UpdateMetricsSnapshot {
	st := s.Status(context.Background())
	var lastSuccess int64
	if st.LastSuccessAt != nil && !st.LastSuccessAt.IsZero() {
		lastSuccess = st.LastSuccessAt.UTC().Unix()
	}
	return UpdateMetricsSnapshot{
		Version:              st.CurrentVersion,
		Commit:               st.Commit,
		DeployMode:           st.DeployMode,
		ImageVariant:         st.ImageVariant,
		Channel:              st.Channel,
		LatestVersion:        st.LatestVersion,
		Urgency:              st.Urgency,
		UpdateAvailable:      st.UpdateAvailable,
		CurrentVersionYanked: st.CurrentYanked,
		LastSuccessUnix:      lastSuccess,
	}
}

// PrometheusMetrics renders the 4 low-cardinality Prometheus update metrics directly.
func (s *UpdateService) PrometheusMetrics() string {
	var b strings.Builder
	writeUpdatePrometheusMetrics(&b, s.MetricsSnapshot())
	return b.String()
}

// --- OEM Privileged Socket Client & SSE Event Stream Reader ---

// UpdaterAvailable reports whether the privileged fdbase-updater Unix socket exists on disk.
func (s *UpdateService) UpdaterAvailable() bool {
	if s == nil || strings.TrimSpace(s.cfg.UpdaterSocketPath) == "" {
		return false
	}
	fi, err := os.Stat(s.cfg.UpdaterSocketPath)
	return err == nil && (fi.Mode()&os.ModeSocket != 0)
}

// EventsFilePath returns the path to <DataDir>/cache/updates/upgrade-events.jsonl.
func (s *UpdateService) EventsFilePath() string {
	if s == nil {
		return ""
	}
	return s.eventsPath
}

// ExternalDBBackup reports whether external PostgreSQL backup management (e.g. Pigsty/pgBackRest)
// is explicitly attested for this instance.
func (s *UpdateService) ExternalDBBackup() bool {
	return s != nil && s.cfg.ExternalDBBackup
}

// TriggerUpgrade resolves staged offline bundle IDs or downloads & verifies online release archives
// inside <DataDir>/cache/updates/, then sends POST /v1/upgrade to the privileged fdbase-updater socket.
func (s *UpdateService) TriggerUpgrade(ctx context.Context, req UpdaterUpgradeRequest) (*UpdaterJobResponse, error) {
	if !s.UpdaterAvailable() {
		return nil, ErrUpdaterNotAvail
	}
	resolved, err := s.prepareUpgradeRequest(ctx, req)
	if err != nil {
		return nil, err
	}
	var out UpdaterJobResponse
	if err := s.doUpdaterUnixJSON(ctx, http.MethodPost, "/v1/upgrade", resolved, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (s *UpdateService) prepareUpgradeRequest(ctx context.Context, req UpdaterUpgradeRequest) (UpdaterUpgradeRequest, error) {
	req.TargetVersion = strings.TrimSpace(req.TargetVersion)
	req.BundleID = strings.TrimSpace(req.BundleID)
	req.BundlePath = strings.TrimSpace(req.BundlePath)
	req.ManifestPath = strings.TrimSpace(req.ManifestPath)
	req.SigPath = strings.TrimSpace(req.SigPath)
	req.ArchivePath = strings.TrimSpace(req.ArchivePath)

	// 1. Explicit staged bundle ID: resolve strictly inside <cacheDir>/staging/<bundle_id> via os.OpenRoot.
	if req.BundleID != "" {
		if !isSafeBundleID(req.BundleID) {
			return UpdaterUpgradeRequest{}, fmt.Errorf("%w: invalid bundle_id %q", ErrInvalidInput, req.BundleID)
		}
		stagingRoot := filepath.Join(s.cacheDir, "staging")
		root, err := os.OpenRoot(stagingRoot)
		if err != nil {
			return UpdaterUpgradeRequest{}, fmt.Errorf("%w: staged bundle %q not found", ErrInvalidInput, req.BundleID)
		}
		defer root.Close()
		manifestRel := filepath.Join(req.BundleID, "manifest.json")
		sigRel := filepath.Join(req.BundleID, "manifest.json.sig")
		mBytes, err := readFileFromRoot(root, manifestRel, updater.MaxManifestBytes)
		if err != nil {
			return UpdaterUpgradeRequest{}, fmt.Errorf("%w: staged bundle %q missing manifest.json", ErrInvalidInput, req.BundleID)
		}
		if _, err := root.Stat(sigRel); err != nil {
			return UpdaterUpgradeRequest{}, fmt.Errorf("%w: staged bundle %q missing manifest.json.sig", ErrInvalidInput, req.BundleID)
		}
		var m updater.Manifest
		if err := json.Unmarshal(mBytes, &m); err != nil {
			return UpdaterUpgradeRequest{}, fmt.Errorf("%w: invalid staged manifest: %v", ErrInvalidInput, err)
		}
		if req.TargetVersion == "" {
			s.mu.RLock()
			chName := s.state.Channel
			s.mu.RUnlock()
			if ch, ok := m.Channels[chName]; ok {
				req.TargetVersion = strings.TrimSpace(ch.Latest)
			}
		}
		rel, ok := m.Releases[strings.TrimPrefix(req.TargetVersion, "v")]
		if !ok {
			return UpdaterUpgradeRequest{}, fmt.Errorf("%w: version %q not found in staged bundle %q", updater.ErrUnknownVersion, req.TargetVersion, req.BundleID)
		}
		if rel.Artifacts == nil {
			return UpdaterUpgradeRequest{}, fmt.Errorf("%w: staged bundle %q has no linux_tarball artifacts", ErrInvalidInput, req.BundleID)
		}
		art, ok := rel.Artifacts.LinuxTarball[runtime.GOARCH]
		if !ok || strings.TrimSpace(art.Filename) == "" {
			return UpdaterUpgradeRequest{}, fmt.Errorf("%w: staged bundle %q has no linux_tarball for %s", ErrInvalidInput, req.BundleID, runtime.GOARCH)
		}
		tarBase := filepath.Base(art.Filename)
		if _, err := root.Stat(filepath.Join(req.BundleID, tarBase)); err != nil {
			return UpdaterUpgradeRequest{}, fmt.Errorf("%w: staged bundle %q missing archive %s", ErrInvalidInput, req.BundleID, tarBase)
		}
		bundleDir := filepath.Join(stagingRoot, req.BundleID)
		req.ManifestPath = filepath.Join(bundleDir, "manifest.json")
		req.SigPath = filepath.Join(bundleDir, "manifest.json.sig")
		req.ArchivePath = filepath.Join(bundleDir, tarBase)
		return req, nil
	}

	// 2. Auto-wire already staged offline bundle or download & verify online release archive.
	if req.BundlePath == "" && req.ArchivePath == "" && req.TargetVersion != "" {
		s.mu.RLock()
		st := s.cloneStateLocked()
		s.mu.RUnlock()

		// 2a. Check if the most recently imported offline staging dir already has this version/arch.
		if st.OfflineBundleStaging != "" && st.Manifest != nil {
			if rel, ok := st.Manifest.Releases[strings.TrimPrefix(req.TargetVersion, "v")]; ok && rel.Artifacts != nil {
				if art, ok2 := rel.Artifacts.LinuxTarball[runtime.GOARCH]; ok2 && strings.TrimSpace(art.Filename) != "" {
					candTar := filepath.Join(st.OfflineBundleStaging, filepath.Base(art.Filename))
					candMan := filepath.Join(st.OfflineBundleStaging, "manifest.json")
					candSig := filepath.Join(st.OfflineBundleStaging, "manifest.json.sig")
					if fileExistsRegular(candTar) && fileExistsRegular(candMan) && fileExistsRegular(candSig) {
						req.BundleID = filepath.Base(st.OfflineBundleStaging)
						req.ManifestPath = candMan
						req.SigPath = candSig
						req.ArchivePath = candTar
						return req, nil
					}
				}
			}
		}

		// 2b. Online archive staging: if manifest declares a downloadable URL (or mirror base) for runtime.GOARCH,
		// download it via netsec.NewSafeHTTPClient, verify SHA-256 against the verified manifest, and wire paths.
		if !s.cfg.OfflineMode && st.Manifest != nil {
			ver := strings.TrimPrefix(req.TargetVersion, "v")
			if rel, ok := st.Manifest.Releases[ver]; ok && rel.Artifacts != nil {
				if art, ok2 := rel.Artifacts.LinuxTarball[runtime.GOARCH]; ok2 && strings.TrimSpace(art.Filename) != "" {
					urls := buildArchiveDownloadURLs(st.Manifest, ver, art)
					if len(urls) > 0 {
						archivePath, err := s.stageOnlineArchive(ctx, art, urls)
						if err != nil {
							return UpdaterUpgradeRequest{}, err
						}
						req.ManifestPath = filepath.Join(s.cacheDir, "manifest.json")
						req.SigPath = filepath.Join(s.cacheDir, "manifest.json.sig")
						req.ArchivePath = archivePath
					}
				}
			}
		}
	}

	return req, nil
}

func buildArchiveDownloadURLs(m *updater.Manifest, ver string, art updater.FileArtifact) []string {
	var urls []string
	add := func(u string) {
		u = strings.TrimSpace(u)
		if u == "" {
			return
		}
		for _, prev := range urls {
			if prev == u {
				return
			}
		}
		urls = append(urls, u)
	}
	if strings.TrimSpace(art.URL) != "" {
		add(art.URL)
	}
	fname := filepath.Base(strings.TrimSpace(art.Filename))
	if m != nil && fname != "" && fname != "." {
		for _, base := range []string{m.Mirrors.Global, m.Mirrors.CN, m.Mirrors.GitHub} {
			b := strings.TrimRight(strings.TrimSpace(base), "/")
			if b != "" {
				add(fmt.Sprintf("%s/v%s/%s", b, ver, fname))
			}
		}
	}
	return urls
}

func (s *UpdateService) stageOnlineArchive(ctx context.Context, art updater.FileArtifact, urls []string) (string, error) {
	downloadsDir := filepath.Join(s.cacheDir, "downloads")
	if err := os.MkdirAll(downloadsDir, 0o750); err != nil {
		return "", fmt.Errorf("ops: create downloads cache dir: %w", err)
	}
	fname := filepath.Base(strings.TrimSpace(art.Filename))
	destPath := filepath.Join(downloadsDir, fname)
	// Reuse cached file only if its SHA-256 already matches the verified manifest!
	if err := updater.VerifyFileSHA256(destPath, art.SHA256); err == nil {
		return destPath, nil
	}

	client := s.cfg.ArtifactHTTPClient
	policy := netsec.Policy{DisableProxy: true, DialTimeout: 15 * time.Second}
	enforcePolicy := client == nil
	if client == nil {
		client = netsec.NewSafeHTTPClient(policy, 5*time.Minute)
	}

	var errs []string
	for _, rawURL := range urls {
		if enforcePolicy {
			if _, err := policy.ValidateURL(rawURL); err != nil {
				errs = append(errs, fmt.Sprintf("%s: %v", rawURL, err))
				continue
			}
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
		if err != nil {
			errs = append(errs, fmt.Sprintf("%s: %v", rawURL, err))
			continue
		}
		req.Header.Set("User-Agent", updater.UpdaterUserAgent)
		resp, err := client.Do(req)
		if err != nil {
			errs = append(errs, fmt.Sprintf("%s: %v", rawURL, err))
			continue
		}
		if resp.StatusCode != http.StatusOK {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			_ = resp.Body.Close()
			errs = append(errs, fmt.Sprintf("%s: HTTP %d", rawURL, resp.StatusCode))
			continue
		}
		tmpPath := destPath + ".tmp"
		tmpFile, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o640)
		if err != nil {
			_ = resp.Body.Close()
			return "", err
		}
		const maxArchiveBytes = 1 << 30
		_, _, verifyErr := updater.VerifySHA256(io.TeeReader(io.LimitReader(resp.Body, maxArchiveBytes), tmpFile), art.SHA256)
		closeErr := tmpFile.Close()
		_ = resp.Body.Close()
		if verifyErr != nil || closeErr != nil {
			_ = os.Remove(tmpPath)
			if verifyErr != nil {
				errs = append(errs, fmt.Sprintf("%s: %v", rawURL, verifyErr))
			} else {
				errs = append(errs, fmt.Sprintf("%s: %v", rawURL, closeErr))
			}
			continue
		}
		if err := os.Rename(tmpPath, destPath); err != nil {
			_ = os.Remove(tmpPath)
			return "", err
		}
		return destPath, nil
	}
	return "", fmt.Errorf("ops: failed to download verified release archive %s (%s)", fname, strings.Join(errs, "; "))
}

func isSafeBundleID(id string) bool {
	if len(id) == 0 || len(id) > 128 || strings.Contains(id, "..") {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		ok := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.'
		if !ok || (i == 0 && c == '.') {
			return false
		}
	}
	return true
}

func readFileFromRoot(root *os.Root, rel string, maxBytes int64) ([]byte, error) {
	f, err := root.Open(rel)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, updater.ErrResponseTooLarge
	}
	return data, nil
}

func fileExistsRegular(path string) bool {
	fi, err := os.Lstat(path)
	return err == nil && fi.Mode().IsRegular()
}

func mergeUniqueStrings(base, extra []string) []string {
	seen := make(map[string]bool, len(base)+len(extra))
	var out []string
	for _, list := range [][]string{base, extra} {
		for _, item := range list {
			trimmed := strings.TrimSpace(item)
			if trimmed == "" || seen[trimmed] {
				continue
			}
			seen[trimmed] = true
			out = append(out, trimmed)
		}
	}
	return out
}

// TriggerRollback sends POST /v1/rollback to the privileged fdbase-updater Unix domain socket.
func (s *UpdateService) TriggerRollback(ctx context.Context, req UpdaterRollbackRequest) (*UpdaterJobResponse, error) {
	if !s.UpdaterAvailable() {
		return nil, ErrUpdaterNotAvail
	}
	var out UpdaterJobResponse
	if err := s.doUpdaterUnixJSON(ctx, http.MethodPost, "/v1/rollback", req, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// UpdaterStatus queries GET /v1/status on the privileged fdbase-updater Unix domain socket.
func (s *UpdateService) UpdaterStatus(ctx context.Context) (*UpdaterDaemonStatus, error) {
	if !s.UpdaterAvailable() {
		return nil, ErrUpdaterNotAvail
	}
	var out UpdaterDaemonStatus
	if err := s.doUpdaterUnixJSON(ctx, http.MethodGet, "/v1/status", nil, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func (s *UpdateService) doUpdaterUnixJSON(ctx context.Context, method, path string, body any, dst any) error {
	sockPath := s.cfg.UpdaterSocketPath
	client := &http.Client{
		Timeout: 15 * time.Second,
		Transport: &http.Transport{
			DialContext: func(dCtx context.Context, _, _ string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(dCtx, "unix", sockPath)
			},
		},
	}
	var bodyReader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return err
		}
		bodyReader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, "http://fdbase-updater"+path, bodyReader)
	if err != nil {
		return err
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("ops: updater unix ipc %s %s: %w", method, path, err)
	}
	defer resp.Body.Close()

	respBytes, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("ops: updater returned HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(respBytes)))
	}
	if dst != nil && len(respBytes) > 0 {
		return json.Unmarshal(respBytes, dst)
	}
	return nil
}

// ReadUpgradeEvents streams structured JSONL progress events from eventsPath (defaulting to
// <DataDir>/cache/updates/upgrade-events.jsonl), resuming strictly after lastEventID
// (supporting browser SSE Last-Event-ID reconnection across fdbased restarts).
// If follow is true, it tails new events until a terminal event (completed/rolled_back/failed) or ctx cancellation.
func ReadUpgradeEvents(ctx context.Context, eventsPath, jobID, lastEventID string, follow bool, emit func(UpgradeEvent) error) error {
	if emit == nil {
		return nil
	}
	lastIDNum := parseEventIDNum(lastEventID)
	seenLastID := lastEventID == ""
	var offset int64

	for {
		f, err := os.Open(eventsPath)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) && follow {
				select {
				case <-ctx.Done():
					return ctx.Err()
				case <-time.After(200 * time.Millisecond):
					continue
				}
			}
			return err
		}
		if offset > 0 {
			_, _ = f.Seek(offset, io.SeekStart)
		}
		sc := bufio.NewScanner(f)
		sc.Buffer(make([]byte, 0, 16*1024), 512*1024)
		terminalReached := false
		for sc.Scan() {
			line := bytes.TrimSpace(sc.Bytes())
			if len(line) == 0 {
				continue
			}
			var ev UpgradeEvent
			if err := json.Unmarshal(line, &ev); err != nil {
				continue
			}
			if jobID != "" && ev.JobID != "" && ev.JobID != jobID {
				continue
			}
			if !seenLastID {
				if ev.ID == lastEventID || (lastIDNum > 0 && parseEventIDNum(ev.ID) <= lastIDNum) {
					if ev.ID == lastEventID {
						seenLastID = true
					}
					continue
				}
				seenLastID = true
			}
			if err := emit(ev); err != nil {
				_ = f.Close()
				return err
			}
			if isTerminalUpgradeEvent(ev) {
				terminalReached = true
			}
		}
		pos, _ := f.Seek(0, io.SeekCurrent)
		offset = pos
		_ = f.Close()

		if !follow || terminalReached {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(250 * time.Millisecond):
		}
	}
}

func isTerminalUpgradeEvent(ev UpgradeEvent) bool {
	p := strings.ToLower(strings.TrimSpace(ev.Phase))
	st := strings.ToLower(strings.TrimSpace(ev.Status))
	return p == "completed" || p == "rolled_back" || p == "failed" ||
		st == "completed" || st == "rolled_back" || st == "failed"
}

func parseEventIDNum(id string) int64 {
	n, err := strconv.ParseInt(strings.TrimSpace(id), 10, 64)
	if err != nil {
		return 0
	}
	return n
}

// --- Internal polling, HA locking, persistence, and event fan-out ---

func (s *UpdateService) pollAsLeader(ctx context.Context) {
	if s.cfg.DirectPool != nil {
		conn, err := s.cfg.DirectPool.Acquire(ctx)
		if err != nil {
			s.logger.Debug("update poller failed to acquire PG connection for leader lock", "error", err)
			return
		}
		defer conn.Release()

		var acquired bool
		if err := conn.QueryRow(ctx, `SELECT pg_try_advisory_lock(hashtext($1))`, haUpdateAdvisoryLockID).Scan(&acquired); err != nil {
			s.logger.Debug("update poller advisory lock query failed", "error", err)
			return
		}
		if !acquired {
			// Another HA replica currently owns the poll lock.
			return
		}
		defer func() {
			unlockCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cancel()
			_, _ = conn.Exec(unlockCtx, `SELECT pg_advisory_unlock(hashtext($1))`, haUpdateAdvisoryLockID)
		}()
	}

	if err := s.fetchAndVerify(ctx, true); err != nil && !errors.Is(err, updater.ErrOfflineMode) {
		s.logger.Warn("background update manifest check failed", "error", err)
	}
}

func (s *UpdateService) fetchAndVerify(ctx context.Context, broadcastHA bool) error {
	s.mu.RLock()
	etag := s.state.ETag
	lastSeq := s.state.LastSeenSeq
	revokedKeys := append([]string(nil), s.state.RevokedKeyIDs...)
	rootKeys := append([]updater.RootKey(nil), s.cfg.RootKeys...)
	s.mu.RUnlock()

	now := s.nowFn()
	verifier := updater.NewVerifier(updater.VerifierConfig{
		RootKeys:      rootKeys,
		RevokedKeyIDs: revokedKeys,
		LastSeenSeq:   lastSeq,
		Now:           s.nowFn,
	})

	var (
		res *updater.FetchResult
		err error
	)
	if vf, ok := s.fetcher.(updater.VerifiedManifestFetcher); ok {
		res, err = vf.FetchVerified(ctx, etag, verifier)
	} else {
		res, err = s.fetcher.Fetch(ctx, etag)
	}
	if err != nil {
		s.mu.Lock()
		s.state.LastCheckedAt = &now
		s.state.LastError = err.Error()
		_ = s.saveStateLocked()
		s.mu.Unlock()
		return err
	}

	if res.NotModified {
		s.mu.Lock()
		// Anti-freeze check on HTTP 304: NEVER refresh LastSuccessAt if cached manifest is missing or expired!
		if s.state.Manifest == nil || s.state.Manifest.ExpiresAt.IsZero() || now.After(s.state.Manifest.ExpiresAt.UTC()) {
			s.state.LastCheckedAt = &now
			s.state.LastError = updater.ErrManifestExpired.Error()
			_ = s.saveStateLocked()
			s.mu.Unlock()
			return updater.ErrManifestExpired
		}
		s.state.LastCheckedAt = &now
		s.state.LastSuccessAt = &now
		s.state.LastError = ""
		if res.SourceURL != "" {
			s.state.LastSourceURL = res.SourceURL
		}
		_ = s.saveStateLocked()
		s.mu.Unlock()
		return nil
	}

	manifest := res.Manifest
	if manifest == nil {
		manifest, err = verifier.VerifyManifest(res.ManifestBytes, res.SigBytes)
		if err != nil {
			s.mu.Lock()
			s.state.LastCheckedAt = &now
			s.state.LastError = err.Error()
			_ = s.saveStateLocked()
			s.mu.Unlock()
			return err
		}
	}

	s.mu.Lock()
	// Re-check monotonic anti-rollback seq under lock so a slower online fetch can NEVER
	// overwrite a newer manifest imported concurrently (e.g. via offline bundle import).
	if s.state.LastSeenSeq > 0 && manifest.Seq < s.state.LastSeenSeq {
		currentSeq := s.state.LastSeenSeq
		s.state.LastCheckedAt = &now
		s.state.LastError = fmt.Sprintf("%v: manifest seq %d < last_seen_seq %d", updater.ErrRollbackDetected, manifest.Seq, currentSeq)
		_ = s.saveStateLocked()
		s.mu.Unlock()
		return fmt.Errorf("%w: manifest seq %d < last_seen_seq %d", updater.ErrRollbackDetected, manifest.Seq, currentSeq)
	}
	s.state.Manifest = manifest
	if manifest.Seq > s.state.LastSeenSeq {
		s.state.LastSeenSeq = manifest.Seq
	}
	s.state.RevokedKeyIDs = mergeUniqueStrings(s.state.RevokedKeyIDs, manifest.RevokedKeyIDs)
	s.state.ETag = res.ETag
	s.state.LastCheckedAt = &now
	s.state.LastSuccessAt = &now
	s.state.LastError = ""
	s.state.LastSourceURL = res.SourceURL
	_ = writeAtomicFile(filepath.Join(s.cacheDir, "manifest.json"), res.ManifestBytes, 0o640)
	_ = writeAtomicFile(filepath.Join(s.cacheDir, "manifest.json.sig"), res.SigBytes, 0o640)
	_ = s.saveStateLocked()
	s.mu.Unlock()

	if broadcastHA && s.cfg.ControlBus != nil {
		payload, _ := json.Marshal(map[string]any{
			"seq":        manifest.Seq,
			"source_url": res.SourceURL,
		})
		_ = s.cfg.ControlBus.Publish(ctx, ha.ControlSignal{
			Type: HASignalUpdateSynced,
			Data: payload,
		})
	}

	s.evaluateAndNotify(ctx)
	return nil
}

func writeAtomicFile(path string, data []byte, perm os.FileMode) error {
	if len(data) == 0 {
		return nil
	}
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, perm); err != nil {
		return err
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func (s *UpdateService) evaluateAndNotify(ctx context.Context) {
	status := s.Status(ctx)

	// 1. Current version yanked -> highest priority alert!
	if status.CurrentYanked {
		key := fmt.Sprintf("yanked:%s", status.CurrentVersion)
		if s.claimNotification(key) {
			s.publishUpdateEvent(ctx, EventSystemUpdateVersionYanked, map[string]any{
				"current_version": status.CurrentVersion,
				"latest_version":  status.LatestVersion,
				"yank_reason":     status.YankReason,
				"deploy_mode":     status.DeployMode,
			})
			s.emitNotice(ctx, SystemUpdateNotice{
				NoticeKey:      key,
				Kind:           "version_yanked",
				Severity:       updater.SeverityCritical,
				Title:          fmt.Sprintf("FDBase %s Has Been Yanked", status.CurrentVersion),
				Summary:        status.YankReason,
				CurrentVersion: status.CurrentVersion,
				TargetVersion:  status.LatestVersion,
				DeployMode:     status.DeployMode,
				MigrationRisk:  status.MigrationRisk,
			})
		}
	}

	// 2. High/Critical immediate security advisories!
	if hasImmediateAdvisory(status.Advisories) {
		var cves []string
		for _, a := range status.Advisories {
			if a.IsImmediateHighOrCritical() {
				if a.CVE != "" {
					cves = append(cves, a.CVE)
				} else if a.ID != "" {
					cves = append(cves, a.ID)
				}
			}
		}
		key := fmt.Sprintf("advisory:%s:%s", status.LatestVersion, strings.Join(cves, ","))
		if s.claimNotification(key) {
			s.publishUpdateEvent(ctx, EventSystemUpdateSecurityAdvisory, map[string]any{
				"current_version": status.CurrentVersion,
				"latest_version":  status.LatestVersion,
				"advisories":      status.Advisories,
				"deploy_mode":     status.DeployMode,
			})
			s.emitNotice(ctx, SystemUpdateNotice{
				NoticeKey:      key,
				Kind:           "security_advisory",
				Severity:       updater.SeverityCritical,
				Title:          fmt.Sprintf("FDBase Security Update Available (%s)", status.LatestVersion),
				Summary:        fmt.Sprintf("Fixes %s affecting %s", strings.Join(cves, ", "), status.CurrentVersion),
				CurrentVersion: status.CurrentVersion,
				TargetVersion:  status.LatestVersion,
				DeployMode:     status.DeployMode,
				MigrationRisk:  status.MigrationRisk,
				CVEIDs:         cves,
			})
		}
		return
	}

	// 3. Routine update available (deduplicated per target version).
	if status.UpdateAvailable && status.LatestVersion != "" && !status.Dismissed && status.SnoozedUntil == nil {
		key := fmt.Sprintf("available:%s", status.LatestVersion)
		if s.claimNotification(key) {
			var highlights []string
			if status.ReleaseNotes != nil {
				highlights = status.ReleaseNotes.HighlightsEN
				if len(highlights) == 0 {
					highlights = status.ReleaseNotes.HighlightsZH
				}
			}
			s.publishUpdateEvent(ctx, EventSystemUpdateAvailable, map[string]any{
				"current_version": status.CurrentVersion,
				"latest_version":  status.LatestVersion,
				"channel":         status.Channel,
				"migration_risk":  status.MigrationRisk,
				"deploy_mode":     status.DeployMode,
			})
			s.emitNotice(ctx, SystemUpdateNotice{
				NoticeKey:      key,
				Kind:           "update_available",
				Severity:       updater.SeverityInfo,
				Title:          fmt.Sprintf("FDBase %s Available", status.LatestVersion),
				Summary:        fmt.Sprintf("New %s release %s is available (current: %s).", status.Channel, status.LatestVersion, status.CurrentVersion),
				CurrentVersion: status.CurrentVersion,
				TargetVersion:  status.LatestVersion,
				DeployMode:     status.DeployMode,
				MigrationRisk:  status.MigrationRisk,
				Highlights:     highlights,
			})
		}
	}
}

func (s *UpdateService) claimNotification(key string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.state.NotifiedVersions == nil {
		s.state.NotifiedVersions = map[string]time.Time{}
	}
	if _, exists := s.state.NotifiedVersions[key]; exists {
		return false
	}
	s.state.NotifiedVersions[key] = s.nowFn()
	_ = s.saveStateLocked()
	return true
}

func (s *UpdateService) publishUpdateEvent(ctx context.Context, eventType string, payload map[string]any) {
	if s.cfg.EventBus == nil {
		return
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return
	}
	_ = s.cfg.EventBus.Publish(ctx, drivers.Event{
		Type:   eventType,
		Source: "fdbase/core/ops/updater",
		Time:   s.nowFn(),
		Data:   raw,
	})
}

func (s *UpdateService) emitNotice(ctx context.Context, notice SystemUpdateNotice) {
	if s.cfg.NoticeCallback == nil {
		return
	}
	_ = s.cfg.NoticeCallback(ctx, notice)
}

func (s *UpdateService) loadStateLocked() {
	raw, err := os.ReadFile(s.statePath)
	if err != nil || len(raw) == 0 {
		return
	}
	var loaded PersistedUpdateState
	if err := json.Unmarshal(raw, &loaded); err != nil {
		return
	}
	if loaded.Channel == "" {
		loaded.Channel = normalizeChannelName(s.cfg.Channel)
	}
	if loaded.SnoozedVersions == nil {
		loaded.SnoozedVersions = map[string]time.Time{}
	}
	if loaded.DismissedVersions == nil {
		loaded.DismissedVersions = map[string]time.Time{}
	}
	if loaded.NotifiedVersions == nil {
		loaded.NotifiedVersions = map[string]time.Time{}
	}
	s.state = loaded
}

func (s *UpdateService) saveStateLocked() error {
	raw, err := json.MarshalIndent(s.state, "", "  ")
	if err != nil {
		return err
	}
	tmp := s.statePath + ".tmp"
	if err := os.WriteFile(tmp, raw, 0o640); err != nil {
		return err
	}
	if err := os.Rename(tmp, s.statePath); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func (s *UpdateService) cloneStateLocked() PersistedUpdateState {
	cp := s.state
	cp.SnoozedVersions = make(map[string]time.Time, len(s.state.SnoozedVersions))
	for k, v := range s.state.SnoozedVersions {
		cp.SnoozedVersions[k] = v
	}
	cp.DismissedVersions = make(map[string]time.Time, len(s.state.DismissedVersions))
	for k, v := range s.state.DismissedVersions {
		cp.DismissedVersions[k] = v
	}
	cp.NotifiedVersions = make(map[string]time.Time, len(s.state.NotifiedVersions))
	for k, v := range s.state.NotifiedVersions {
		cp.NotifiedVersions[k] = v
	}
	return cp
}

func (s *UpdateService) jitteredDuration(base, jitter time.Duration) time.Duration {
	if jitter <= 0 {
		return base
	}
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return base
	}
	span := uint64(jitter * 2)
	if span == 0 {
		return base
	}
	offset := time.Duration(binary.BigEndian.Uint64(b[:])%span) - jitter
	d := base + offset
	if d < time.Second {
		return time.Second
	}
	return d
}

func hasImmediateAdvisory(advisories []updater.SecurityAdvisory) bool {
	for _, a := range advisories {
		if a.IsImmediateHighOrCritical() {
			return true
		}
	}
	return false
}

func normalizeChannelName(ch string) string {
	switch strings.ToLower(strings.TrimSpace(ch)) {
	case "beta", "rc":
		return "beta"
	case "lts":
		return "lts"
	default:
		return "stable"
	}
}
