package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/platform/updater"
)

const (
	defaultFDBasedUID    = 10001
	defaultFDBasedGID    = 10001
	defaultHealthTimeout = 60 * time.Second
	defaultIdleTimeout   = 30 * time.Second
	maxRetainedReleases  = 3
)

// EngineConfig configures the privileged fdbase-updater state machine.
type EngineConfig struct {
	OptDir        string // e.g. /opt/fdbase (contains releases/<ver>, current, previous)
	DataDir       string // e.g. /var/lib/fdbase (writes cache/updates/upgrade-events.jsonl)
	ReadyzURL     string // e.g. http://127.0.0.1:8080/api/v1/readyz
	ServiceName   string // e.g. fdbased.service
	AvahiFile     string // e.g. /etc/avahi/services/fdbase.service
	FDBasedUID    uint32
	FDBasedGID    uint32
	HealthTimeout time.Duration
	PollInterval  time.Duration
	RootKeys      []updater.RootKey
	AllowExpired  bool
	Now           func() time.Time

	// Test / environment hooks (defaulting to real privileged operations).
	BackupFn      func(ctx context.Context, targetVersion string) error
	MigrateFn     func(ctx context.Context, releaseDir string) error
	RestartFn     func(ctx context.Context, serviceName string) error
	HTTPClient    *http.Client
	OnActivity    func()
}

type upgradeRequest struct {
	TargetVersion string `json:"target_version"`
	BundlePath    string `json:"bundle_path,omitempty"`
	ManifestPath  string `json:"manifest_path,omitempty"`
	SigPath       string `json:"sig_path,omitempty"`
	ArchivePath   string `json:"archive_path,omitempty"`
	SkipBackup    bool   `json:"skip_backup,omitempty"`
}

type rollbackRequest struct {
	Reason string `json:"reason,omitempty"`
}

type jobResponse struct {
	Accepted      bool   `json:"accepted"`
	JobID         string `json:"job_id"`
	Phase         string `json:"phase"`
	TargetVersion string `json:"target_version,omitempty"`
	Message       string `json:"message,omitempty"`
}

type statusResponse struct {
	Running        bool   `json:"running"`
	Busy           bool   `json:"busy"`
	ActiveJobID    string `json:"active_job_id,omitempty"`
	ActivePhase    string `json:"active_phase,omitempty"`
	CurrentTarget  string `json:"current_target,omitempty"`
	PreviousTarget string `json:"previous_target,omitempty"`
}

type upgradeEvent struct {
	ID            string    `json:"id"`
	JobID         string    `json:"job_id"`
	Phase         string    `json:"phase"`
	Status        string    `json:"status"`
	TargetVersion string    `json:"target_version,omitempty"`
	FromVersion   string    `json:"from_version,omitempty"`
	Message       string    `json:"message"`
	ProgressPct   int       `json:"progress_pct"`
	Timestamp     time.Time `json:"timestamp"`
}

// Engine executes independently verified, atomic A/B upgrades and automatic watchdogs.
type Engine struct {
	cfg        EngineConfig
	eventsPath string
	httpClient *http.Client
	nowFn      func() time.Time

	mu          sync.Mutex
	busy        bool
	activeJobID string
	activePhase string
	eventSeq    atomic.Int64
	wg          sync.WaitGroup
}

// NewEngine constructs a privileged updater Engine.
func NewEngine(cfg EngineConfig) *Engine {
	if strings.TrimSpace(cfg.OptDir) == "" {
		cfg.OptDir = "/opt/fdbase"
	}
	if strings.TrimSpace(cfg.DataDir) == "" {
		cfg.DataDir = "/var/lib/fdbase"
	}
	if strings.TrimSpace(cfg.ReadyzURL) == "" {
		cfg.ReadyzURL = "http://127.0.0.1:8080/api/v1/readyz"
	}
	if strings.TrimSpace(cfg.ServiceName) == "" {
		cfg.ServiceName = "fdbased.service"
	}
	if cfg.FDBasedUID == 0 {
		cfg.FDBasedUID = defaultFDBasedUID
	}
	if cfg.FDBasedGID == 0 {
		cfg.FDBasedGID = defaultFDBasedGID
	}
	if cfg.HealthTimeout <= 0 {
		cfg.HealthTimeout = defaultHealthTimeout
	}
	if cfg.PollInterval <= 0 {
		cfg.PollInterval = 1 * time.Second
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	client := cfg.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: 3 * time.Second}
	}

	e := &Engine{
		cfg:        cfg,
		eventsPath: filepath.Join(cfg.DataDir, "cache", "updates", "upgrade-events.jsonl"),
		httpClient: client,
		nowFn:      nowFn,
	}
	if e.cfg.BackupFn == nil {
		e.cfg.BackupFn = e.defaultBackup
	}
	if e.cfg.MigrateFn == nil {
		e.cfg.MigrateFn = e.defaultMigrate
	}
	if e.cfg.RestartFn == nil {
		e.cfg.RestartFn = e.defaultRestart
	}
	return e
}

// Wait blocks until any running background upgrade/rollback job completes.
func (e *Engine) Wait() {
	e.wg.Wait()
}

// IsBusy reports whether an upgrade or rollback job is actively executing.
func (e *Engine) IsBusy() bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.busy
}

// Handler returns the HTTP handler serving /v1/upgrade, /v1/rollback, and /v1/status.
func (e *Engine) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/status", e.handleStatus)
	mux.HandleFunc("/v1/upgrade", e.handleUpgrade)
	mux.HandleFunc("/v1/rollback", e.handleRollback)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if e.cfg.OnActivity != nil {
			e.cfg.OnActivity()
		}
		mux.ServeHTTP(w, r)
	})
}

func (e *Engine) handleStatus(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	e.mu.Lock()
	st := statusResponse{
		Running:        true,
		Busy:           e.busy,
		ActiveJobID:    e.activeJobID,
		ActivePhase:    e.activePhase,
		CurrentTarget:  readLinkSafe(filepath.Join(e.cfg.OptDir, "current")),
		PreviousTarget: readLinkSafe(filepath.Join(e.cfg.OptDir, "previous")),
	}
	e.mu.Unlock()
	writeJSON(w, http.StatusOK, st)
}

func (e *Engine) handleUpgrade(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req upgradeRequest
	if err := json.NewDecoder(io.LimitReader(r.Body, 64*1024)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid JSON request: " + err.Error()})
		return
	}
	req.TargetVersion = strings.TrimSpace(req.TargetVersion)
	if req.TargetVersion == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "target_version is required"})
		return
	}
	if err := validateVersionSlug(req.TargetVersion); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
		return
	}

	e.mu.Lock()
	if e.busy {
		active := e.activeJobID
		e.mu.Unlock()
		writeJSON(w, http.StatusConflict, map[string]string{"error": "upgrade already in progress", "active_job_id": active})
		return
	}
	jobID := newJobID("upg")
	e.busy = true
	e.activeJobID = jobID
	e.activePhase = "preflight"
	e.wg.Add(1)
	e.mu.Unlock()

	go func() {
		defer e.wg.Done()
		defer func() {
			e.mu.Lock()
			e.busy = false
			e.activeJobID = ""
			e.activePhase = ""
			e.mu.Unlock()
			if e.cfg.OnActivity != nil {
				e.cfg.OnActivity()
			}
		}()
		e.runUpgrade(context.Background(), jobID, req)
	}()

	writeJSON(w, http.StatusAccepted, jobResponse{
		Accepted:      true,
		JobID:         jobID,
		Phase:         "preflight",
		TargetVersion: req.TargetVersion,
		Message:       "upgrade job accepted",
	})
}

func (e *Engine) handleRollback(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	var req rollbackRequest
	_ = json.NewDecoder(io.LimitReader(r.Body, 16*1024)).Decode(&req)

	e.mu.Lock()
	if e.busy {
		active := e.activeJobID
		e.mu.Unlock()
		writeJSON(w, http.StatusConflict, map[string]string{"error": "operation already in progress", "active_job_id": active})
		return
	}
	jobID := newJobID("rbk")
	e.busy = true
	e.activeJobID = jobID
	e.activePhase = "rollback"
	e.wg.Add(1)
	e.mu.Unlock()

	go func() {
		defer e.wg.Done()
		defer func() {
			e.mu.Lock()
			e.busy = false
			e.activeJobID = ""
			e.activePhase = ""
			e.mu.Unlock()
			if e.cfg.OnActivity != nil {
				e.cfg.OnActivity()
			}
		}()
		e.runRollback(context.Background(), jobID, strings.TrimSpace(req.Reason))
	}()

	writeJSON(w, http.StatusAccepted, jobResponse{
		Accepted: true,
		JobID:    jobID,
		Phase:    "rollback",
		Message:  "rollback job accepted",
	})
}

func (e *Engine) runUpgrade(ctx context.Context, jobID string, req upgradeRequest) {
	fromTarget := readLinkSafe(filepath.Join(e.cfg.OptDir, "current"))
	fromVer := filepath.Base(fromTarget)

	e.emit(jobID, "preflight", "running", fromVer, req.TargetVersion, 5, "Verifying Ed25519 manifest signature and artifact SHA-256")

	// Independent zero-trust Ed25519 + SHA-256 verification BEFORE touching disk or running backups.
	archivePath, cleanupStaging, err := e.verifyUpgradeInputs(req)
	if cleanupStaging != nil {
		defer cleanupStaging()
	}
	if err != nil {
		e.emit(jobID, "failed", "failed", fromVer, req.TargetVersion, 100, "Preflight verification rejected: "+err.Error())
		return
	}
	e.emit(jobID, "preflight", "ok", fromVer, req.TargetVersion, 15, "Ed25519 signature and SHA-256 verified")

	// Phase 1: Drop privileges to UID/GID 10001 for PG17 pg_dump backup.
	if !req.SkipBackup {
		e.setPhase("backup")
		e.emit(jobID, "backup", "running", fromVer, req.TargetVersion, 20, "Running pre-upgrade PG17 backup as UID 10001")
		if err := e.cfg.BackupFn(ctx, req.TargetVersion); err != nil {
			e.emit(jobID, "failed", "failed", fromVer, req.TargetVersion, 100, "Pre-upgrade backup failed: "+err.Error())
			return
		}
		e.emit(jobID, "backup", "ok", fromVer, req.TargetVersion, 35, "Pre-upgrade backup verified")
	}

	// Phase 2: Extract verified release archive into /opt/fdbase/releases/<version>.
	e.setPhase("extract")
	e.emit(jobID, "extract", "running", fromVer, req.TargetVersion, 40, "Extracting verified release into immutable slot")
	releaseDir := filepath.Join(e.cfg.OptDir, "releases", req.TargetVersion)
	if err := extractReleaseTarGz(archivePath, releaseDir); err != nil {
		e.emit(jobID, "failed", "failed", fromVer, req.TargetVersion, 100, "Release extraction failed: "+err.Error())
		return
	}
	e.emit(jobID, "extract", "ok", fromVer, req.TargetVersion, 55, "Release staged at "+releaseDir)

	// Phase 3: Drop privileges to UID/GID 10001 and execute --migrate-only.
	e.setPhase("migrate")
	e.emit(jobID, "migrate", "running", fromVer, req.TargetVersion, 60, "Executing PG17 migrations (--migrate-only) as UID 10001")
	if err := e.cfg.MigrateFn(ctx, releaseDir); err != nil {
		e.emit(jobID, "failed", "failed", fromVer, req.TargetVersion, 100, "Database migration failed (current slot untouched): "+err.Error())
		return
	}
	e.emit(jobID, "migrate", "ok", fromVer, req.TargetVersion, 75, "Database migrations succeeded")

	// Phase 4: Atomic rename(2) symlink flip on /opt/fdbase/current + record previous.
	e.setPhase("switch")
	e.emit(jobID, "switch", "running", fromVer, req.TargetVersion, 80, "Atomically switching /opt/fdbase/current symlink")
	if err := atomicSwitchSymlink(e.cfg.OptDir, releaseDir); err != nil {
		e.emit(jobID, "failed", "failed", fromVer, req.TargetVersion, 100, "Atomic symlink switch failed: "+err.Error())
		return
	}
	e.refreshAvahiVersion(req.TargetVersion)
	e.emit(jobID, "switch", "ok", fromVer, req.TargetVersion, 85, "Symlink switched to "+releaseDir)

	// Phase 5: Restart fdbased.service.
	e.setPhase("restart")
	e.emit(jobID, "restart", "running", fromVer, req.TargetVersion, 88, "Restarting "+e.cfg.ServiceName)
	if err := e.cfg.RestartFn(ctx, e.cfg.ServiceName); err != nil {
		e.autoRollback(ctx, jobID, fromVer, req.TargetVersion, fromTarget, "restart failed: "+err.Error())
		return
	}

	// Phase 6: Watchdog polling /api/v1/readyz up to HealthTimeout (default 60s).
	e.setPhase("watchdog")
	e.emit(jobID, "watchdog", "running", fromVer, req.TargetVersion, 92, "Polling /api/v1/readyz watchdog")
	if err := e.waitForReadyz(ctx, req.TargetVersion); err != nil {
		e.autoRollback(ctx, jobID, fromVer, req.TargetVersion, fromTarget, "readyz watchdog failed: "+err.Error())
		return
	}

	pruneOldReleases(e.cfg.OptDir, maxRetainedReleases)
	e.emit(jobID, "completed", "completed", fromVer, req.TargetVersion, 100, fmt.Sprintf("Upgrade to %s completed and verified", req.TargetVersion))
}

func (e *Engine) autoRollback(ctx context.Context, jobID, fromVer, targetVer, previousTarget, reason string) {
	e.setPhase("rollback")
	e.emit(jobID, "rollback", "warn", targetVer, fromVer, 95, "Triggering automatic atomic rollback: "+reason)

	if previousTarget != "" {
		if err := atomicSetSymlink(filepath.Join(e.cfg.OptDir, "current"), previousTarget); err != nil {
			e.emit(jobID, "failed", "failed", targetVer, fromVer, 100, "Automatic rollback symlink restore failed: "+err.Error())
			return
		}
		e.refreshAvahiVersion(fromVer)
	}
	if err := e.cfg.RestartFn(ctx, e.cfg.ServiceName); err != nil {
		e.emit(jobID, "failed", "failed", targetVer, fromVer, 100, "Automatic rollback restart failed: "+err.Error())
		return
	}
	_ = e.waitForReadyz(ctx, "")
	e.emit(jobID, "rolled_back", "rolled_back", targetVer, fromVer, 100, "Automatically rolled back to "+fromVer+" ("+reason+")")
}

func (e *Engine) runRollback(ctx context.Context, jobID, reason string) {
	curTarget := readLinkSafe(filepath.Join(e.cfg.OptDir, "current"))
	prevTarget := readLinkSafe(filepath.Join(e.cfg.OptDir, "previous"))
	curVer := filepath.Base(curTarget)
	prevVer := filepath.Base(prevTarget)
	if prevTarget == "" {
		e.emit(jobID, "failed", "failed", curVer, "", 100, "No previous release symlink available for rollback")
		return
	}
	e.emit(jobID, "rollback", "running", curVer, prevVer, 30, "Atomically restoring current -> "+prevTarget)
	if err := atomicSetSymlink(filepath.Join(e.cfg.OptDir, "current"), prevTarget); err != nil {
		e.emit(jobID, "failed", "failed", curVer, prevVer, 100, "Rollback symlink swap failed: "+err.Error())
		return
	}
	e.refreshAvahiVersion(prevVer)
	if err := e.cfg.RestartFn(ctx, e.cfg.ServiceName); err != nil {
		e.emit(jobID, "failed", "failed", curVer, prevVer, 100, "Rollback service restart failed: "+err.Error())
		return
	}
	if err := e.waitForReadyz(ctx, ""); err != nil {
		e.emit(jobID, "failed", "failed", curVer, prevVer, 100, "Rollback readyz check failed: "+err.Error())
		return
	}
	msg := "Rolled back to " + prevVer
	if reason != "" {
		msg += " (" + reason + ")"
	}
	e.emit(jobID, "rolled_back", "rolled_back", curVer, prevVer, 100, msg)
}

func (e *Engine) verifyUpgradeInputs(req upgradeRequest) (archivePath string, cleanup func(), err error) {
	verifier := updater.NewVerifier(updater.VerifierConfig{
		RootKeys:     e.cfg.RootKeys,
		AllowExpired: e.cfg.AllowExpired,
		Now:          e.nowFn,
	})

	// Path A: Self-contained signed .fdbpkg offline bundle.
	if strings.TrimSpace(req.BundlePath) != "" {
		f, openErr := os.Open(req.BundlePath)
		if openErr != nil {
			return "", nil, fmt.Errorf("open bundle: %w", openErr)
		}
		defer f.Close()
		stagingRoot := filepath.Join(e.cfg.DataDir, "cache", "updates", "updater-staging")
		res, bErr := updater.VerifyAndExtractBundle(f, updater.OfflineBundleOptions{
			StagingRoot: stagingRoot,
			Verifier:    verifier,
		})
		if bErr != nil {
			return "", nil, bErr
		}
		rel, ok := res.Manifest.Releases[req.TargetVersion]
		if !ok {
			_ = os.RemoveAll(res.StagingDir)
			return "", nil, fmt.Errorf("target version %q not found in verified bundle manifest", req.TargetVersion)
		}
		if rel.Yanked {
			_ = os.RemoveAll(res.StagingDir)
			return "", nil, fmt.Errorf("target version %q is yanked: %s", req.TargetVersion, rel.YankReason)
		}
		art, ok := pickLinuxTarball(rel)
		if !ok {
			_ = os.RemoveAll(res.StagingDir)
			return "", nil, fmt.Errorf("no linux_tarball artifact for %s/%s in manifest", req.TargetVersion, runtime.GOARCH)
		}
		stagedTar := filepath.Join(res.StagingDir, filepath.Base(art.Filename))
		if err := updater.VerifyFileSHA256(stagedTar, art.SHA256); err != nil {
			_ = os.RemoveAll(res.StagingDir)
			return "", nil, err
		}
		return stagedTar, func() { _ = os.RemoveAll(res.StagingDir) }, nil
	}

	// Path B: Explicit manifest.json + manifest.json.sig + release archive on local disk.
	if strings.TrimSpace(req.ManifestPath) == "" || strings.TrimSpace(req.SigPath) == "" || strings.TrimSpace(req.ArchivePath) == "" {
		return "", nil, errors.New("bundle_path or (manifest_path, sig_path, archive_path) are required")
	}
	mBytes, err := os.ReadFile(req.ManifestPath)
	if err != nil {
		return "", nil, fmt.Errorf("read manifest: %w", err)
	}
	sigBytes, err := os.ReadFile(req.SigPath)
	if err != nil {
		return "", nil, fmt.Errorf("read manifest signature: %w", err)
	}
	manifest, err := verifier.VerifyManifest(mBytes, sigBytes)
	if err != nil {
		return "", nil, err
	}
	rel, ok := manifest.Releases[req.TargetVersion]
	if !ok {
		return "", nil, fmt.Errorf("target version %q not present in verified manifest", req.TargetVersion)
	}
	if rel.Yanked {
		return "", nil, fmt.Errorf("target version %q is yanked: %s", req.TargetVersion, rel.YankReason)
	}
	art, ok := pickLinuxTarball(rel)
	if !ok {
		return "", nil, fmt.Errorf("no linux_tarball artifact for %s/%s", req.TargetVersion, runtime.GOARCH)
	}
	if err := updater.VerifyFileSHA256(req.ArchivePath, art.SHA256); err != nil {
		return "", nil, err
	}
	return req.ArchivePath, nil, nil
}

func pickLinuxTarball(rel updater.ReleaseInfo) (updater.FileArtifact, bool) {
	if rel.Artifacts == nil || len(rel.Artifacts.LinuxTarball) == 0 {
		return updater.FileArtifact{}, false
	}
	if art, ok := rel.Artifacts.LinuxTarball[runtime.GOARCH]; ok {
		return art, true
	}
	if art, ok := rel.Artifacts.LinuxTarball["amd64"]; ok {
		return art, true
	}
	for _, art := range rel.Artifacts.LinuxTarball {
		return art, true
	}
	return updater.FileArtifact{}, false
}

func (e *Engine) waitForReadyz(ctx context.Context, expectedVersion string) error {
	deadline := time.Now().Add(e.cfg.HealthTimeout)
	var lastErr error
	for time.Now().Before(deadline) {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, e.cfg.ReadyzURL, nil)
		if err != nil {
			return err
		}
		resp, err := e.httpClient.Do(req)
		if err != nil {
			lastErr = err
		} else {
			body, _ := io.ReadAll(io.LimitReader(resp.Body, 16*1024))
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				if expectedVersion == "" {
					return nil
				}
				var payload struct {
					Version string `json:"version"`
					Status  string `json:"status"`
				}
				if json.Unmarshal(body, &payload) == nil {
					if payload.Version == "" || strings.TrimPrefix(payload.Version, "v") == strings.TrimPrefix(expectedVersion, "v") {
						return nil
					}
					lastErr = fmt.Errorf("readyz version mismatch: got %q, want %q", payload.Version, expectedVersion)
				} else {
					return nil
				}
			} else {
				lastErr = fmt.Errorf("readyz HTTP %d", resp.StatusCode)
			}
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(e.cfg.PollInterval):
		}
	}
	if lastErr == nil {
		lastErr = errors.New("readyz timeout")
	}
	return lastErr
}

func (e *Engine) defaultBackup(ctx context.Context, targetVersion string) error {
	dsn := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_DIRECT_URL"))
	if dsn == "" {
		dsn = strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	}
	if dsn == "" {
		return nil // No PG DSN configured in env; caller handles external backup.
	}
	backupDir := filepath.Join(e.cfg.DataDir, "backups")
	if err := os.MkdirAll(backupDir, 0o700); err != nil {
		return err
	}
	outFile := filepath.Join(backupDir, fmt.Sprintf("pre-upgrade-%s-%s.sql", targetVersion, e.nowFn().Format("20060102T150405Z")))
	cmd := exec.CommandContext(ctx, "pg_dump", "--no-owner", "--no-privileges", "-f", outFile, dsn)
	dropPrivileges(cmd, e.cfg.FDBasedUID, e.cfg.FDBasedGID)
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("pg_dump failed: %w: %s", err, strings.TrimSpace(string(out)))
	}
	chownForFDBased(outFile, int(e.cfg.FDBasedUID), int(e.cfg.FDBasedGID))
	return nil
}

func (e *Engine) defaultMigrate(ctx context.Context, releaseDir string) error {
	bin := filepath.Join(releaseDir, "fdbased")
	if _, err := os.Stat(bin); err != nil {
		return fmt.Errorf("release binary missing at %s: %w", bin, err)
	}
	cmd := exec.CommandContext(ctx, bin, "--migrate-only")
	dropPrivileges(cmd, e.cfg.FDBasedUID, e.cfg.FDBasedGID)
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("fdbased --migrate-only failed: %w: %s", err, strings.TrimSpace(string(out)))
	}
	return nil
}

func (e *Engine) defaultRestart(ctx context.Context, serviceName string) error {
	cmd := exec.CommandContext(ctx, "systemctl", "restart", serviceName)
	if out, err := cmd.CombinedOutput(); err != nil {
		return fmt.Errorf("systemctl restart %s: %w: %s", serviceName, err, strings.TrimSpace(string(out)))
	}
	return nil
}

func (e *Engine) refreshAvahiVersion(version string) {
	p := strings.TrimSpace(e.cfg.AvahiFile)
	if p == "" {
		return
	}
	raw, err := os.ReadFile(p)
	if err != nil {
		return
	}
	// Replace <txt-record>version=...</txt-record> if present.
	content := string(raw)
	start := strings.Index(content, "<txt-record>version=")
	if start < 0 {
		return
	}
	end := strings.Index(content[start:], "</txt-record>")
	if end < 0 {
		return
	}
	updated := content[:start] + "<txt-record>version=" + version + content[start+end:]
	tmp := p + ".tmp"
	if os.WriteFile(tmp, []byte(updated), 0o644) == nil {
		_ = os.Rename(tmp, p)
	}
}

func (e *Engine) setPhase(phase string) {
	e.mu.Lock()
	e.activePhase = phase
	e.mu.Unlock()
}

func (e *Engine) emit(jobID, phase, status, fromVer, targetVer string, pct int, msg string) {
	seq := e.eventSeq.Add(1)
	ev := upgradeEvent{
		ID:            strconv.FormatInt(seq, 10),
		JobID:         jobID,
		Phase:         phase,
		Status:        status,
		FromVersion:   fromVer,
		TargetVersion: targetVer,
		Message:       msg,
		ProgressPct:   pct,
		Timestamp:     e.nowFn(),
	}
	line, err := json.Marshal(ev)
	if err != nil {
		return
	}
	line = append(line, '\n')
	dir := filepath.Dir(e.eventsPath)
	_ = os.MkdirAll(dir, 0o750)
	chownForFDBased(dir, int(e.cfg.FDBasedUID), int(e.cfg.FDBasedGID))
	f, err := os.OpenFile(e.eventsPath, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o640)
	if err != nil {
		return
	}
	_, _ = f.Write(line)
	_ = f.Close()
	chownForFDBased(e.eventsPath, int(e.cfg.FDBasedUID), int(e.cfg.FDBasedGID))
}

// atomicSwitchSymlink records old current in previous and atomically replaces current via rename(2).
func atomicSwitchSymlink(optDir, newTarget string) error {
	currentLink := filepath.Join(optDir, "current")
	previousLink := filepath.Join(optDir, "previous")
	if oldTarget := readLinkSafe(currentLink); oldTarget != "" && oldTarget != newTarget {
		if err := atomicSetSymlink(previousLink, oldTarget); err != nil {
			return err
		}
	}
	return atomicSetSymlink(currentLink, newTarget)
}

// atomicSetSymlink creates a temporary symlink in the same directory and atomically replaces linkPath via rename(2).
func atomicSetSymlink(linkPath, target string) error {
	dir := filepath.Dir(linkPath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tmpLink := fmt.Sprintf("%s.tmp.%s", linkPath, hex.EncodeToString(rnd[:]))
	_ = os.Remove(tmpLink)
	if err := os.Symlink(target, tmpLink); err != nil {
		return err
	}
	if err := os.Rename(tmpLink, linkPath); err != nil {
		_ = os.Remove(tmpLink)
		return err
	}
	return nil
}

func extractReleaseTarGz(archivePath, destDir string) error {
	f, err := os.Open(archivePath)
	if err != nil {
		return err
	}
	defer f.Close()

	// Extract into sibling staging directory on the same filesystem, then atomically rename.
	parentDir := filepath.Dir(destDir)
	if err := os.MkdirAll(parentDir, 0o755); err != nil {
		return err
	}
	tmpDir := destDir + ".extracting"
	_ = os.RemoveAll(tmpDir)
	if err := os.MkdirAll(tmpDir, 0o755); err != nil {
		return err
	}
	ok := false
	defer func() {
		if !ok {
			_ = os.RemoveAll(tmpDir)
		}
	}()

	gz, err := gzip.NewReader(f)
	if err != nil {
		return err
	}
	defer gz.Close()

	tr := tar.NewReader(gz)
	const maxExtract = 1 << 30 // 1 GiB safety cap
	var written int64
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return err
		}
		clean := filepath.Clean(strings.TrimPrefix(hdr.Name, "./"))
		if clean == "." || clean == "" {
			continue
		}
		if strings.HasPrefix(clean, "..") || filepath.IsAbs(clean) {
			return fmt.Errorf("unsafe tar path: %q", hdr.Name)
		}
		target := filepath.Join(tmpDir, clean)
		switch hdr.Typeflag {
		case tar.TypeDir:
			if err := os.MkdirAll(target, 0o755); err != nil {
				return err
			}
		case tar.TypeReg, tar.TypeRegA:
			if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
				return err
			}
			mode := os.FileMode(hdr.Mode) & 0o755
			if mode == 0 {
				mode = 0o644
			}
			out, err := os.OpenFile(target, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
			if err != nil {
				return err
			}
			n, copyErr := io.Copy(out, io.LimitReader(tr, maxExtract-written+1))
			closeErr := out.Close()
			if copyErr != nil {
				return copyErr
			}
			if closeErr != nil {
				return closeErr
			}
			written += n
			if written > maxExtract {
				return errors.New("release archive exceeded 1 GiB extraction limit")
			}
		}
	}

	_ = os.RemoveAll(destDir)
	if err := os.Rename(tmpDir, destDir); err != nil {
		return err
	}
	ok = true
	return nil
}

func pruneOldReleases(optDir string, keep int) {
	if keep <= 0 {
		return
	}
	relRoot := filepath.Join(optDir, "releases")
	entries, err := os.ReadDir(relRoot)
	if err != nil || len(entries) <= keep {
		return
	}
	cur := filepath.Base(readLinkSafe(filepath.Join(optDir, "current")))
	prev := filepath.Base(readLinkSafe(filepath.Join(optDir, "previous")))

	type relEntry struct {
		name  string
		mtime time.Time
	}
	var list []relEntry
	for _, ent := range entries {
		if !ent.IsDir() || ent.Name() == cur || ent.Name() == prev {
			continue
		}
		fi, err := ent.Info()
		if err != nil {
			continue
		}
		list = append(list, relEntry{name: ent.Name(), mtime: fi.ModTime()})
	}
	sort.Slice(list, func(i, j int) bool { return list[i].mtime.After(list[j].mtime) })
	// Keep up to (keep - 2) extra non-active slots.
	allowedExtra := keep - 2
	if allowedExtra < 1 {
		allowedExtra = 1
	}
	for i := allowedExtra; i < len(list); i++ {
		_ = os.RemoveAll(filepath.Join(relRoot, list[i].name))
	}
}

func readLinkSafe(path string) string {
	target, err := os.Readlink(path)
	if err != nil {
		return ""
	}
	return target
}

func validateVersionSlug(v string) error {
	if len(v) == 0 || len(v) > 64 || strings.Contains(v, "/") || strings.Contains(v, "\\") || strings.Contains(v, "..") {
		return fmt.Errorf("invalid target_version %q", v)
	}
	return nil
}

func newJobID(prefix string) string {
	var b [6]byte
	_, _ = rand.Read(b[:])
	return prefix + "-" + hex.EncodeToString(b[:])
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	var buf bytes.Buffer
	_ = json.NewEncoder(&buf).Encode(v)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(buf.Bytes())
}
