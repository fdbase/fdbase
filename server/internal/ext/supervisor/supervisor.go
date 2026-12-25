package supervisor

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/fdbase/fdbase/server/internal/ext/overlay"
)

type persistedInstallMeta struct {
	Slug              string    `json:"slug"`
	Version           string    `json:"version"`
	PlatformOS        string    `json:"platform_os"`
	PlatformArch      string    `json:"platform_arch"`
	EntrypointRel     string    `json:"entrypoint_rel"`
	Args              []string  `json:"args,omitempty"`
	PackageSHA256     string    `json:"package_sha256"`
	SignatureVerified bool      `json:"signature_verified"`
	SignatureKeyID    string    `json:"signature_key_id,omitempty"`
	PGIsolation       string    `json:"pg_isolation,omitempty"`
	SchemaName        string    `json:"schema_name,omitempty"`
	InstalledAt       time.Time `json:"installed_at"`
}

type managedPlugin struct {
	pkg          *VerifiedPackage
	extraEnv     map[string]string
	runtimeDir   string
	dataDir      string
	tmpDir       string
	schemaTarget string
	status       ManagedPluginStatus

	// Strictly memory-only credentials; NEVER logged, NEVER serialized to disk.
	wireTokenRaw string
	scopedDBURL  string

	starting      bool
	stopRequested bool
	startCancel   context.CancelFunc
	startDone     chan struct{}
	proc          managedProcess
	runCancel     context.CancelFunc
	loopDone      chan struct{}
}

// PluginProcessSupervisor manages Tier 2 lightweight binary .fdbpkg code plugins:
//   - Streaming <= 50 MiB Ed25519-verified single-arch package installation.
//   - Scoped `ext:manage:<slug>` Wire Token issuance, rotation, and revocation.
//   - Automatic `app_<slug>` PostgreSQL schema/role isolation with memory-only `FDBASE_PLUGIN_DATABASE_URL`
//     injection on Start and `NOLOGIN` revocation (zero DROP TABLE) on Stop/Uninstall.
//   - Least-privilege UID 10002 / NO_NEW_PRIVS / Setpgid process isolation with sanitized env.
//   - Health-check watchdog, exponential-backoff crash restarts, and SIGTERM->grace->SIGKILL group cleanup.
//   - Pure-container mode switch (`FDBASE_PLUGIN_LOCAL_EXEC_ENABLED=false`) that hard-rejects local binary exec.
type PluginProcessSupervisor struct {
	cfg     Config
	mu      sync.Mutex
	plugins map[string]*managedPlugin
	closed  bool
}

// New creates a PluginProcessSupervisor with hardened defaults.
func New(cfg Config) *PluginProcessSupervisor {
	if cfg.AgentUID <= 0 {
		cfg.AgentUID = defaultAgentUID(cfg.AgentUID)
	}
	if cfg.AgentGID <= 0 {
		cfg.AgentGID = defaultAgentGID(cfg.AgentGID)
	}
	if cfg.EnforceNoNewPrivs == nil {
		v := true
		cfg.EnforceNoNewPrivs = &v
	}
	if cfg.GracefulStopTimeout <= 0 {
		cfg.GracefulStopTimeout = DefaultGracefulStopTimeout
	}
	if cfg.HealthStartupGrace <= 0 {
		cfg.HealthStartupGrace = DefaultHealthStartupGrace
	}
	if cfg.HealthCheckInterval <= 0 {
		cfg.HealthCheckInterval = DefaultHealthCheckInterval
	}
	if cfg.HealthCheckTimeout <= 0 {
		cfg.HealthCheckTimeout = DefaultHealthCheckTimeout
	}
	if cfg.HealthFailThreshold <= 0 {
		cfg.HealthFailThreshold = DefaultHealthFailThreshold
	}
	if cfg.RestartInitialBackoff <= 0 {
		cfg.RestartInitialBackoff = DefaultRestartInitialBackoff
	}
	if cfg.RestartMaxBackoff <= 0 {
		cfg.RestartMaxBackoff = DefaultRestartMaxBackoff
	}
	if cfg.StableUptimeReset <= 0 {
		cfg.StableUptimeReset = DefaultStableUptimeReset
	}
	return &PluginProcessSupervisor{
		cfg:     cfg,
		plugins: make(map[string]*managedPlugin),
	}
}

// LocalExecEnabled reports whether local Tier 2 binary execution is allowed.
func (s *PluginProcessSupervisor) LocalExecEnabled() bool {
	return s != nil && s.cfg.LocalExecEnabled
}

// InstallFromStream streams, verifies, and stages a signed Tier 2 .fdbpkg archive.
// Rejects immediately with ErrLocalExecDisabled when running in pure-container mode.
func (s *PluginProcessSupervisor) InstallFromStream(ctx context.Context, r io.Reader, opts InstallOptions) (*ManagedPluginStatus, error) {
	if !s.LocalExecEnabled() {
		return nil, ErrLocalExecDisabled
	}
	if strings.TrimSpace(s.cfg.PluginsDir) == "" {
		return nil, fmt.Errorf("%w: plugins directory is not configured", ErrInvalidPackage)
	}

	trustedKeys := s.cfg.TrustedPublicKeys
	if len(trustedKeys) == 0 && len(opts.TrustedPublicKeys) > 0 {
		trustedKeys = opts.TrustedPublicKeys
	}
	requireSig := s.cfg.RequireSignature || opts.RequireSignature || len(trustedKeys) > 0

	pkg, err := VerifyAndStagePackage(r, PackageVerifyOptions{
		InstallRoot:       s.cfg.PluginsDir,
		TrustedPublicKeys: trustedKeys,
		RequireSignature:  requireSig,
		TargetGOOS:        s.cfg.TargetGOOS,
		TargetGOARCH:      s.cfg.TargetGOARCH,
	})
	if err != nil {
		return nil, err
	}

	// If an older version of this slug is currently running, stop it cleanly first.
	if _, exists := s.Get(pkg.Slug); exists {
		if _, stopErr := s.Stop(ctx, pkg.Slug); stopErr != nil && !errors.Is(stopErr, ErrPluginNotFound) {
			return nil, fmt.Errorf("supervisor: stop previous %q before upgrade: %w", pkg.Slug, stopErr)
		}
	}

	// Prepare isolated per-plugin runtime/data/tmp directories (zero world permissions).
	pluginBaseDir := filepath.Join(s.cfg.PluginsDir, pkg.Slug)
	runtimeDir := filepath.Join(pluginBaseDir, "runtime")
	dataDir := filepath.Join(runtimeDir, "data")
	tmpDir := filepath.Join(runtimeDir, "tmp")
	for _, dir := range []string{runtimeDir, dataDir, tmpDir} {
		if err := os.MkdirAll(dir, 0o750); err != nil {
			return nil, fmt.Errorf("supervisor: create plugin runtime dir: %w", err)
		}
	}

	schemaTarget, usesAppSchema, err := ResolveAppSchemaTarget(pkg.Manifest)
	if err != nil {
		return nil, err
	}

	now := time.Now().UTC()
	pgIso := ""
	if pkg.Manifest != nil && pkg.Manifest.Storage != nil {
		pgIso = string(pkg.Manifest.Storage.PGIsolation)
	}
	extraCopy := make(map[string]string, len(opts.ExtraEnv))
	for k, v := range opts.ExtraEnv {
		extraCopy[k] = v
	}

	status := ManagedPluginStatus{
		Slug:              pkg.Slug,
		Version:           pkg.Version,
		State:             StateInstalled,
		PlatformOS:        pkg.PlatformOS,
		PlatformArch:      pkg.PlatformArch,
		PackageSHA256:     pkg.SHA256,
		SignatureVerified: pkg.SignatureVerified,
		SignatureKeyID:    pkg.SignatureKeyID,
		PGIsolation:       pgIso,
		SchemaName:        schemaTarget,
		InstalledAt:       now,
	}
	if usesAppSchema {
		status.SchemaRole = "role_" + schemaTarget
	}

	// Persist secret-free installation metadata to disk (NEVER writes tokens or DSNs).
	metaBytes, _ := json.MarshalIndent(persistedInstallMeta{
		Slug:              pkg.Slug,
		Version:           pkg.Version,
		PlatformOS:        pkg.PlatformOS,
		PlatformArch:      pkg.PlatformArch,
		EntrypointRel:     pkg.EntrypointRel,
		Args:              pkg.Args,
		PackageSHA256:     pkg.SHA256,
		SignatureVerified: pkg.SignatureVerified,
		SignatureKeyID:    pkg.SignatureKeyID,
		PGIsolation:       pgIso,
		SchemaName:        schemaTarget,
		InstalledAt:       now,
	}, "", "  ")
	_ = os.WriteFile(filepath.Join(pluginBaseDir, "installed.json"), append(metaBytes, '\n'), 0o640)

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil, errors.New("supervisor: supervisor is closed")
	}
	if schemaTarget != "" {
		for otherSlug, other := range s.plugins {
			if otherSlug != pkg.Slug && other.schemaTarget == schemaTarget {
				s.mu.Unlock()
				_ = os.RemoveAll(pluginBaseDir)
				return nil, fmt.Errorf("%w: app_schema %q is already owned by installed plugin %q", ErrInvalidManifest, schemaTarget, otherSlug)
			}
		}
	}
	s.plugins[pkg.Slug] = &managedPlugin{
		pkg:          pkg,
		extraEnv:     extraCopy,
		runtimeDir:   runtimeDir,
		dataDir:      dataDir,
		tmpDir:       tmpDir,
		schemaTarget: schemaTarget,
		status:       status,
	}
	s.mu.Unlock()

	if opts.AutoStart {
		return s.Start(ctx, pkg.Slug)
	}
	cp := status
	return &cp, nil
}

// Start launches an installed Tier 2 plugin process:
//  1. Verifies LocalExecEnabled (rejects in pure-container mode).
//  2. Issues a single-plugin bound `ext:manage:<slug>` Wire Token (if TokenIssuer is configured).
//  3. If `storage.pgIsolation == "app_schema"`, automatically provisions `app_<slug>` Schema/Role
//     and precomputed SCRAM-SHA-256 credentials, injecting `FDBASE_PLUGIN_DATABASE_URL` in memory only.
//  4. Spawns the plugin process with UID 10002 / NO_NEW_PRIVS / Setpgid / clean allowlisted env.
//  5. Starts the health-check watchdog and exponential-backoff crash restarter.
func (s *PluginProcessSupervisor) Start(ctx context.Context, slug string) (*ManagedPluginStatus, error) {
	if !s.LocalExecEnabled() {
		return nil, ErrLocalExecDisabled
	}
	slug = strings.TrimSpace(slug)

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil, errors.New("supervisor: supervisor is closed")
	}
	mp, ok := s.plugins[slug]
	if !ok {
		s.mu.Unlock()
		return nil, fmt.Errorf("%w: %q", ErrPluginNotFound, slug)
	}
	if mp.starting || mp.runCancel != nil {
		s.mu.Unlock()
		return nil, fmt.Errorf("%w: %q", ErrPluginAlreadyRunning, slug)
	}
	startCtx, startCancel := context.WithCancel(ctx)
	startDone := make(chan struct{})
	mp.starting = true
	mp.stopRequested = false
	mp.startCancel = startCancel
	mp.startDone = startDone
	mp.status.State = StateStarting
	mp.status.LastError = ""
	pkg := mp.pkg
	schemaTarget := mp.schemaTarget
	runtimeDir := mp.runtimeDir
	dataDir := mp.dataDir
	tmpDir := mp.tmpDir
	extraEnv := make(map[string]string, len(mp.extraEnv))
	for k, v := range mp.extraEnv {
		extraEnv[k] = v
	}
	s.mu.Unlock()

	var (
		issuedTok  IssuedToken
		schemaCred *overlay.AppSchemaCredentials
		startedOK  bool
		doneOnce   sync.Once
	)
	finishStartSignal := func() {
		doneOnce.Do(func() {
			startCancel()
			close(startDone)
		})
	}
	defer finishStartSignal()

	rollback := func(startErr error) {
		if startedOK {
			return
		}
		rbCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if issuedTok.ID != "" && s.cfg.TokenIssuer != nil {
			_ = s.cfg.TokenIssuer.RevokePluginToken(rbCtx, issuedTok.ID)
		}
		if schemaCred != nil && schemaTarget != "" && s.cfg.SchemaIsolator != nil {
			_ = s.cfg.SchemaIsolator.RevokeAppSchemaLogin(rbCtx, schemaTarget)
		}
		s.mu.Lock()
		mp.starting = false
		mp.startCancel = nil
		mp.startDone = nil
		mp.wireTokenRaw = ""
		mp.scopedDBURL = ""
		if mp.stopRequested {
			mp.status.State = StateStopped
		} else {
			mp.status.State = StateFailed
		}
		mp.status.PID = 0
		mp.status.WireTokenID = ""
		mp.status.Healthy = false
		if startErr != nil && !mp.stopRequested {
			mp.status.LastError = ScrubSecrets(startErr.Error(), issuedTok.RawToken, s.cfg.HostDatabaseURL, s.cfg.HostMasterKey)
			if schemaCred != nil {
				mp.status.LastError = ScrubSecrets(mp.status.LastError, schemaCred.ScopedDatabaseURL)
			}
		}
		s.mu.Unlock()
	}

	isAborted := func() bool {
		if startCtx.Err() != nil {
			return true
		}
		s.mu.Lock()
		aborted := s.closed || mp.stopRequested || s.plugins[slug] != mp
		s.mu.Unlock()
		return aborted
	}

	// Step 1: Auto-issue single-plugin bound Wire Token (`ext:manage:<slug>`).
	if s.cfg.TokenIssuer != nil {
		tok, err := s.cfg.TokenIssuer.IssuePluginToken(startCtx, slug)
		if err != nil {
			rollback(err)
			return nil, fmt.Errorf("supervisor: issue wire token for %q: %w", slug, err)
		}
		issuedTok = tok
	}
	if isAborted() {
		rollback(context.Canceled)
		return nil, context.Canceled
	}

	// Step 2 (L2-02): Auto-provision app_<slug> PG Schema/Role & SCRAM-SHA-256 credentials.
	scopedDSN := ""
	if schemaTarget != "" {
		if s.cfg.SchemaIsolator == nil {
			rollback(ErrSchemaProvisionUnavailable)
			return nil, fmt.Errorf("%w: plugin %q declares storage.pgIsolation=app_schema (%s)", ErrSchemaProvisionUnavailable, slug, schemaTarget)
		}
		creds, err := s.cfg.SchemaIsolator.ProvisionAppSchemaCredentials(startCtx, schemaTarget)
		if err != nil {
			rollback(err)
			return nil, fmt.Errorf("supervisor: provision app_schema %q for %q: %w", schemaTarget, slug, err)
		}
		schemaCred = creds
		scopedDSN = creds.ScopedDatabaseURL
	}
	if isAborted() {
		rollback(context.Canceled)
		return nil, context.Canceled
	}

	// Step 3: Build least-privilege sanitized child environment (zero .master.key / host DATABASE_URL).
	envMap, envSlice, err := BuildPluginEnv(PluginEnvInput{
		Slug:                     slug,
		RuntimeDir:               runtimeDir,
		DataDir:                  dataDir,
		TmpDir:                   tmpDir,
		WireToken:                issuedTok.RawToken,
		WireURL:                  s.cfg.WireURL,
		WireSocketPath:           s.cfg.WireSocketPath,
		ScopedDatabaseURL:        scopedDSN,
		ExtraEnv:                 extraEnv,
		ForbiddenHostDatabaseURL: s.cfg.HostDatabaseURL,
		ForbiddenHostMasterKey:   s.cfg.HostMasterKey,
	})
	if err != nil {
		rollback(err)
		return nil, err
	}

	spec := spawnSpec{
		Command:               pkg.EntrypointAbs,
		Args:                  append([]string(nil), pkg.Args...),
		WorkDir:               runtimeDir,
		EnvMap:                envMap,
		EnvSlice:              envSlice,
		AgentUID:              s.cfg.AgentUID,
		AgentGID:              s.cfg.AgentGID,
		AgentSupervisorSocket: s.cfg.AgentSupervisorSocket,
		RequireDualUID:        s.cfg.RequireDualUID,
		EnforceNoNewPrivs:     s.cfg.EnforceNoNewPrivs != nil && *s.cfg.EnforceNoNewPrivs,
	}

	// Step 4: Spawn isolated process (UID 10002 / NO_NEW_PRIVS / Setpgid).
	proc, err := spawnManagedProcess(startCtx, spec)
	if err != nil {
		rollback(err)
		return nil, err
	}

	now := time.Now().UTC()
	runCtx, runCancel := context.WithCancel(context.Background())
	loopDone := make(chan struct{})

	s.mu.Lock()
	if s.closed || mp.stopRequested || startCtx.Err() != nil || s.plugins[slug] != mp {
		wasClosed := s.closed
		s.mu.Unlock()
		runCancel()
		_ = proc.TerminateGroup(s.cfg.GracefulStopTimeout)
		abortErr := context.Canceled
		if wasClosed {
			abortErr = errors.New("supervisor: supervisor is closed")
		}
		rollback(abortErr)
		return nil, abortErr
	}
	startedOK = true
	mp.starting = false
	mp.startCancel = nil
	mp.startDone = nil
	mp.proc = proc
	mp.runCancel = runCancel
	mp.loopDone = loopDone
	mp.wireTokenRaw = issuedTok.RawToken
	mp.scopedDBURL = scopedDSN
	mp.status.State = StateRunning
	mp.status.PID = proc.PID()
	mp.status.StartedAt = &now
	mp.status.StoppedAt = nil
	mp.status.LastError = ""
	mp.status.Healthy = true
	mp.status.WireTokenID = issuedTok.ID
	mp.status.WireTokenScope = issuedTok.Scope
	if schemaCred != nil {
		mp.status.SchemaName = schemaCred.SchemaName
		mp.status.SchemaRole = schemaCred.RoleName
	}
	snap := mp.status
	s.mu.Unlock()

	go s.superviseLoop(runCtx, mp, spec, proc, loopDone)
	return &snap, nil
}

func (s *PluginProcessSupervisor) superviseLoop(
	runCtx context.Context,
	mp *managedPlugin,
	spec spawnSpec,
	initialProc managedProcess,
	loopDone chan struct{},
) {
	defer close(loopDone)

	proc := initialProc
	backoffAttempt := 0

	for {
		procStartedAt := time.Now()
		consecutiveHealthFails := 0

		var healthTicker *time.Ticker
		var healthCh <-chan time.Time
		if s.cfg.WirePeers != nil && s.cfg.HealthCheckInterval > 0 {
			healthTicker = time.NewTicker(s.cfg.HealthCheckInterval)
			healthCh = healthTicker.C
		}

		exited := false
		for !exited {
			select {
			case <-runCtx.Done():
				if healthTicker != nil {
					healthTicker.Stop()
				}
				_ = proc.TerminateGroup(s.cfg.GracefulStopTimeout)
				return

			case <-proc.Done():
				exited = true

			case <-healthCh:
				if time.Since(procStartedAt) < s.cfg.HealthStartupGrace {
					continue
				}
				hCtx, hCancel := context.WithTimeout(runCtx, s.cfg.HealthCheckTimeout)
				st := s.cfg.WirePeers.CheckHealth(hCtx, mp.pkg.Slug)
				hCancel()

				now := time.Now().UTC()
				s.mu.Lock()
				mp.status.LastHealthAt = &now
				mp.status.Healthy = st.Healthy
				if st.Healthy {
					consecutiveHealthFails = 0
					if mp.status.State == StateUnhealthy {
						mp.status.State = StateRunning
						mp.status.LastError = ""
					}
				} else {
					consecutiveHealthFails++
					mp.status.LastError = s.scrubForPlugin(mp, "health check failed: "+st.Message)
					if consecutiveHealthFails >= s.cfg.HealthFailThreshold {
						mp.status.State = StateUnhealthy
					}
				}
				s.mu.Unlock()

				if consecutiveHealthFails >= s.cfg.HealthFailThreshold {
					slog.Warn("ext/supervisor: plugin failed health checks; restarting process group",
						"slug", mp.pkg.Slug, "fails", consecutiveHealthFails)
					_ = proc.TerminateGroup(s.cfg.GracefulStopTimeout)
					exited = true
				}
			}
		}

		if healthTicker != nil {
			healthTicker.Stop()
		}
		if runCtx.Err() != nil {
			return
		}

		waitErr := proc.WaitErr()
		if time.Since(procStartedAt) >= s.cfg.StableUptimeReset {
			backoffAttempt = 0
		}

		s.mu.Lock()
		mp.status.RestartCount++
		restartCount := mp.status.RestartCount
		mp.status.PID = 0
		mp.status.Healthy = false
		if waitErr != nil {
			mp.status.LastError = s.scrubForPlugin(mp, "process exited: "+waitErr.Error())
		} else {
			mp.status.LastError = "process exited unexpectedly"
		}
		if s.cfg.MaxRestartAttempts > 0 && restartCount > s.cfg.MaxRestartAttempts {
			mp.status.State = StateFailed
			mp.proc = nil
			s.mu.Unlock()
			return
		}
		mp.status.State = StateRestarting
		s.mu.Unlock()

		delay := computeExponentialBackoff(s.cfg.RestartInitialBackoff, s.cfg.RestartMaxBackoff, backoffAttempt)
		backoffAttempt++

		timer := time.NewTimer(delay)
		select {
		case <-runCtx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}

		if !s.LocalExecEnabled() {
			s.mu.Lock()
			mp.status.State = StateFailed
			mp.status.LastError = ErrLocalExecDisabled.Error()
			mp.proc = nil
			s.mu.Unlock()
			return
		}

		nextProc, err := spawnManagedProcess(runCtx, spec)
		if err != nil {
			s.mu.Lock()
			mp.status.LastError = s.scrubForPlugin(mp, "restart spawn failed: "+err.Error())
			if s.cfg.MaxRestartAttempts > 0 && mp.status.RestartCount >= s.cfg.MaxRestartAttempts {
				mp.status.State = StateFailed
				mp.proc = nil
				s.mu.Unlock()
				return
			}
			s.mu.Unlock()
			continue
		}

		now := time.Now().UTC()
		s.mu.Lock()
		mp.proc = nextProc
		mp.status.PID = nextProc.PID()
		mp.status.State = StateRunning
		mp.status.StartedAt = &now
		mp.status.Healthy = true
		s.mu.Unlock()
		proc = nextProc
	}
}

func computeExponentialBackoff(initial, maxDelay time.Duration, attempt int) time.Duration {
	if initial <= 0 {
		initial = DefaultRestartInitialBackoff
	}
	if maxDelay < initial {
		maxDelay = initial
	}
	d := initial
	for i := 0; i < attempt; i++ {
		if d >= maxDelay/2 {
			return maxDelay
		}
		d *= 2
	}
	if d > maxDelay {
		return maxDelay
	}
	return d
}

func (s *PluginProcessSupervisor) scrubForPlugin(mp *managedPlugin, msg string) string {
	return ScrubSecrets(msg, mp.wireTokenRaw, mp.scopedDBURL, s.cfg.HostDatabaseURL, s.cfg.HostMasterKey)
}

// Stop terminates a running managed plugin cleanly:
//  1. Signals watchdog to halt restarts and sends SIGTERM -> grace -> SIGKILL to the process group.
//  2. Disconnects any active ext/wire v2 peer (triggering Cordis LIFO Scope disposal).
//  3. Revokes the single-plugin bound `ext:manage:<slug>` Wire Token.
//  4. If `app_schema` isolation is enabled, invokes `RevokeAppSchemaLogin` (`NOLOGIN`, zero DROP TABLE).
//  5. Zeros all in-memory secrets.
func (s *PluginProcessSupervisor) Stop(ctx context.Context, slug string) (*ManagedPluginStatus, error) {
	slug = strings.TrimSpace(slug)

	s.mu.Lock()
	mp, ok := s.plugins[slug]
	if !ok {
		s.mu.Unlock()
		return nil, fmt.Errorf("%w: %q", ErrPluginNotFound, slug)
	}
	mp.stopRequested = true
	if mp.starting {
		mp.status.State = StateStopping
		startCancel := mp.startCancel
		startDone := mp.startDone
		s.mu.Unlock()
		if startCancel != nil {
			startCancel()
		}
		if startDone != nil {
			<-startDone
		}
		s.mu.Lock()
		mp, ok = s.plugins[slug]
		if !ok {
			s.mu.Unlock()
			return nil, fmt.Errorf("%w: %q", ErrPluginNotFound, slug)
		}
	}
	runCancel := mp.runCancel
	loopDone := mp.loopDone
	tokenID := mp.status.WireTokenID
	schemaTarget := mp.schemaTarget
	if runCancel != nil {
		mp.status.State = StateStopping
	}
	s.mu.Unlock()

	if runCancel != nil {
		runCancel()
	}
	if loopDone != nil {
		<-loopDone
	}

	// Disconnect wire peer so Cordis Scope disposes routes/tools/resolvers immediately.
	if s.cfg.WirePeers != nil {
		s.cfg.WirePeers.DisconnectPeer(slug)
	}

	var cleanupErrs []error
	// Revoke bound Wire Token so the stopped plugin can never reconnect with stale credentials.
	if tokenID != "" && s.cfg.TokenIssuer != nil {
		if err := s.cfg.TokenIssuer.RevokePluginToken(ctx, tokenID); err != nil {
			cleanupErrs = append(cleanupErrs, fmt.Errorf("revoke wire token: %w", err))
		}
	}

	// L2-02: Revoke PG LOGIN (NOLOGIN) on app_<slug> role while preserving all schema data (zero DROP TABLE).
	if schemaTarget != "" && s.cfg.SchemaIsolator != nil {
		if err := s.cfg.SchemaIsolator.RevokeAppSchemaLogin(ctx, schemaTarget); err != nil {
			cleanupErrs = append(cleanupErrs, fmt.Errorf("revoke app_schema login %q: %w", schemaTarget, err))
		}
	}

	now := time.Now().UTC()
	s.mu.Lock()
	mp.proc = nil
	mp.runCancel = nil
	mp.loopDone = nil
	mp.wireTokenRaw = ""
	mp.scopedDBURL = ""
	mp.status.PID = 0
	mp.status.Healthy = false
	mp.status.WireTokenID = ""
	mp.status.State = StateStopped
	mp.status.StoppedAt = &now
	if len(cleanupErrs) > 0 {
		mp.status.LastError = ScrubSecrets(errors.Join(cleanupErrs...).Error(), s.cfg.HostDatabaseURL, s.cfg.HostMasterKey)
	}
	snap := mp.status
	s.mu.Unlock()

	if len(cleanupErrs) > 0 {
		return &snap, errors.Join(cleanupErrs...)
	}
	return &snap, nil
}

// Uninstall stops a managed plugin (killing process group, revoking Wire Token, revoking PG LOGIN
// while preserving app_<slug> schema data) and removes its extracted binary files from disk.
func (s *PluginProcessSupervisor) Uninstall(ctx context.Context, slug string) error {
	slug = strings.TrimSpace(slug)
	if _, err := s.Stop(ctx, slug); err != nil {
		if errors.Is(err, ErrPluginNotFound) {
			return err
		}
		// Continue uninstalling binary artifacts even if remote revocation returned an error,
		// but surface the cleanup error at the end.
		s.mu.Lock()
		delete(s.plugins, slug)
		s.mu.Unlock()
		if strings.TrimSpace(s.cfg.PluginsDir) != "" {
			_ = os.RemoveAll(filepath.Join(s.cfg.PluginsDir, slug))
		}
		return err
	}

	s.mu.Lock()
	delete(s.plugins, slug)
	s.mu.Unlock()

	if strings.TrimSpace(s.cfg.PluginsDir) != "" {
		if err := os.RemoveAll(filepath.Join(s.cfg.PluginsDir, slug)); err != nil {
			return fmt.Errorf("supervisor: remove plugin files for %q: %w", slug, err)
		}
	}
	return nil
}

// RotateWireToken atomically revokes the plugin's current `ext:manage:<slug>` Wire Token,
// issues a fresh scoped token, and restarts the running process with the new in-memory token.
func (s *PluginProcessSupervisor) RotateWireToken(ctx context.Context, slug string) (*ManagedPluginStatus, error) {
	if !s.LocalExecEnabled() {
		return nil, ErrLocalExecDisabled
	}
	if s.cfg.TokenIssuer == nil {
		return nil, ErrTokenIssuerUnavailable
	}
	slug = strings.TrimSpace(slug)

	s.mu.Lock()
	mp, ok := s.plugins[slug]
	if !ok {
		s.mu.Unlock()
		return nil, fmt.Errorf("%w: %q", ErrPluginNotFound, slug)
	}
	wasRunning := mp.runCancel != nil
	s.mu.Unlock()

	if wasRunning {
		if _, err := s.Stop(ctx, slug); err != nil {
			return nil, err
		}
	}
	return s.Start(ctx, slug)
}

// ProvisionOrRotateSchemaCredentials provisions or rotates least-privilege `app_<slug>` PG LOGIN
// credentials (precomputed SCRAM-SHA-256 verifier, CONNECTION LIMIT 20, REVOKE ALL ON public).
// Works in BOTH Tier 2 local-exec mode and Tier 3 pure-container mode so container-deployed
// code plugins can receive admin-provisioned scoped DSNs.
func (s *PluginProcessSupervisor) ProvisionOrRotateSchemaCredentials(ctx context.Context, slug, overrideSchemaName string) (*overlay.AppSchemaCredentials, error) {
	if s.cfg.SchemaIsolator == nil {
		return nil, ErrSchemaProvisionUnavailable
	}
	slug = strings.TrimSpace(slug)
	if slug == "" {
		return nil, fmt.Errorf("%w: plugin slug is required", ErrInvalidManifest)
	}

	target := strings.TrimSpace(overrideSchemaName)
	if target == "" {
		s.mu.Lock()
		if mp, ok := s.plugins[slug]; ok && mp.schemaTarget != "" {
			target = mp.schemaTarget
		}
		s.mu.Unlock()
	}
	ownedTarget, err := ValidateAppSchemaOwnership(slug, target)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	for otherSlug, other := range s.plugins {
		if otherSlug != slug && other.schemaTarget == ownedTarget {
			s.mu.Unlock()
			return nil, fmt.Errorf("%w: app_schema %q is already owned by installed plugin %q", ErrInvalidManifest, ownedTarget, otherSlug)
		}
	}
	s.mu.Unlock()
	target = ownedTarget

	creds, err := s.cfg.SchemaIsolator.ProvisionAppSchemaCredentials(ctx, target)
	if err != nil {
		return nil, err
	}

	s.mu.Lock()
	if mp, ok := s.plugins[slug]; ok {
		mp.schemaTarget = creds.SchemaName
		mp.status.SchemaName = creds.SchemaName
		mp.status.SchemaRole = creds.RoleName
	}
	s.mu.Unlock()
	return creds, nil
}

// RevokePluginSchemaLogin revokes PG LOGIN privileges (`NOLOGIN`) for a code plugin's `app_<slug>`
// role while preserving all schema data (never executes DROP TABLE/SCHEMA).
func (s *PluginProcessSupervisor) RevokePluginSchemaLogin(ctx context.Context, slug, overrideSchemaName string) error {
	if s.cfg.SchemaIsolator == nil {
		return ErrSchemaProvisionUnavailable
	}
	slug = strings.TrimSpace(slug)
	target := strings.TrimSpace(overrideSchemaName)
	if target == "" {
		s.mu.Lock()
		if mp, ok := s.plugins[slug]; ok && mp.schemaTarget != "" {
			target = mp.schemaTarget
		}
		s.mu.Unlock()
	}
	ownedTarget, err := ValidateAppSchemaOwnership(slug, target)
	if err != nil {
		return err
	}
	return s.cfg.SchemaIsolator.RevokeAppSchemaLogin(ctx, ownedTarget)
}

// Get returns a secret-free status snapshot for a single managed plugin.
func (s *PluginProcessSupervisor) Get(slug string) (ManagedPluginStatus, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	mp, ok := s.plugins[strings.TrimSpace(slug)]
	if !ok {
		return ManagedPluginStatus{}, false
	}
	return mp.status, true
}

// List returns secret-free status snapshots for all installed managed plugins sorted by slug.
func (s *PluginProcessSupervisor) List() []ManagedPluginStatus {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]ManagedPluginStatus, 0, len(s.plugins))
	for _, mp := range s.plugins {
		out = append(out, mp.status)
	}
	sort.Slice(out, func(i, j int) bool {
		return out[i].Slug < out[j].Slug
	})
	return out
}

// Close stops all running managed plugins (SIGTERM -> grace -> SIGKILL), revokes all active
// Wire Tokens, and revokes active `app_<slug>` PG logins cleanly.
func (s *PluginProcessSupervisor) Close(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil
	}
	s.closed = true
	slugs := make([]string, 0, len(s.plugins))
	for slug := range s.plugins {
		slugs = append(slugs, slug)
	}
	s.mu.Unlock()

	var errs []error
	for _, slug := range slugs {
		if _, err := s.Stop(ctx, slug); err != nil && !errors.Is(err, ErrPluginNotFound) {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}
