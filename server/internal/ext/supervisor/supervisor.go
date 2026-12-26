package supervisor

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/fdbase/fdbase/server/internal/ext/overlay"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type persistedInstallMeta struct {
	Slug              string            `json:"slug"`
	Version           string            `json:"version"`
	PlatformOS        string            `json:"platform_os"`
	PlatformArch      string            `json:"platform_arch"`
	EntrypointRel     string            `json:"entrypoint_rel"`
	Args              []string          `json:"args,omitempty"`
	PackageSHA256     string            `json:"package_sha256"`
	FileChecksums     map[string]string `json:"file_checksums,omitempty"`
	SignatureVerified bool              `json:"signature_verified"`
	SignatureKeyID    string            `json:"signature_key_id,omitempty"`
	PGIsolation       string            `json:"pg_isolation,omitempty"`
	SchemaName        string            `json:"schema_name,omitempty"`
	DesiredState      string            `json:"desired_state,omitempty"`
	ExtraEnv          map[string]string `json:"extra_env,omitempty"`
	InstalledAt       time.Time         `json:"installed_at"`
	PrevVersion       string            `json:"prev_version,omitempty"`
	PrevEntrypointRel string            `json:"prev_entrypoint_rel,omitempty"`
	PrevArgs          []string          `json:"prev_args,omitempty"`
	PrevPackageSHA256 string            `json:"prev_package_sha256,omitempty"`
	PrevFileChecksums map[string]string `json:"prev_file_checksums,omitempty"`
}

type prevRevisionMeta struct {
	Version       string
	EntrypointRel string
	Args          []string
	PackageSHA256 string
	FileChecksums map[string]string
}

type managedPlugin struct {
	pkg          *VerifiedPackage
	prevRev      *prevRevisionMeta
	extraEnv     map[string]string
	pluginDir    string
	runtimeDir   string
	dataDir      string
	tmpDir       string
	schemaTarget string
	desiredState string
	status       ManagedPluginStatus
	stdoutBuf    *RingBuffer
	stderrBuf    *RingBuffer
	allocatedUID int
	allocatedGID int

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
	cfg      Config
	uidAlloc *DynamicUIDAllocator
	mu       sync.Mutex
	plugins  map[string]*managedPlugin
	closed   bool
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
	if cfg.MaxRestartAttempts == 0 {
		cfg.MaxRestartAttempts = DefaultMaxRestartAttempts
	}
	if cfg.LogRingBytes <= 0 {
		cfg.LogRingBytes = DefaultLogRingBytes
	}
	var uidAlloc *DynamicUIDAllocator
	if cfg.DynamicUIDEnabled || cfg.DynamicUIDBase > 0 {
		uidAlloc = NewDynamicUIDAllocator(cfg.DynamicUIDBase, DefaultDynamicUIDMaxSlots)
	}
	return &PluginProcessSupervisor{
		cfg:      cfg,
		uidAlloc: uidAlloc,
		plugins:  make(map[string]*managedPlugin),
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

	revokedIDs := append([]string(nil), s.cfg.RevokedKeyIDs...)
	revokedIDs = append(revokedIDs, opts.RevokedKeyIDs...)

	pkg, err := VerifyAndStagePackage(r, PackageVerifyOptions{
		InstallRoot:       s.cfg.PluginsDir,
		TrustedPublicKeys: trustedKeys,
		RevokedKeyIDs:     revokedIDs,
		RequireSignature:  requireSig,
		TargetGOOS:        s.cfg.TargetGOOS,
		TargetGOARCH:      s.cfg.TargetGOARCH,
		CheckBeforeStage: func(m *extsdk.ManifestV2) error {
			if m == nil || opts.AllowDowngrade {
				return nil
			}
			if prev, exists := s.Get(m.Slug); exists {
				if cmp, ok := ComparePluginSemver(m.Version, prev.Version); ok && cmp < 0 {
					return fmt.Errorf("%w: installed version %s is newer than candidate %s for %q", ErrVersionDowngrade, prev.Version, m.Version, m.Slug)
				}
			}
			return nil
		},
	})
	if err != nil {
		return nil, err
	}

	// Capture any existing revision metadata BEFORE staging replaces current/ -> prev/.
	var prevRev *prevRevisionMeta
	s.mu.Lock()
	if existing, ok := s.plugins[pkg.Slug]; ok && existing != nil && existing.pkg != nil {
		prevRev = &prevRevisionMeta{
			Version:       existing.pkg.Version,
			EntrypointRel: existing.pkg.EntrypointRel,
			Args:          append([]string(nil), existing.pkg.Args...),
			PackageSHA256: existing.pkg.SHA256,
			FileChecksums: cloneStringMap(existing.pkg.FileChecksums),
		}
	}
	s.mu.Unlock()

	// If an older version of this slug is currently running, drain and stop it cleanly first without
	// prematurely stamping desired_state=stopped before replacement metadata is written.
	if _, exists := s.Get(pkg.Slug); exists {
		if _, stopErr := s.stopInternal(ctx, pkg.Slug, false); stopErr != nil && !errors.Is(stopErr, ErrPluginNotFound) {
			return nil, fmt.Errorf("supervisor: stop previous %q before upgrade: %w", pkg.Slug, stopErr)
		}
	}

	// Allocate per-plugin dynamic UID when enabled (100000 + slot, 0700 isolated runtime dirs).
	pluginUID := s.cfg.AgentUID
	pluginGID := s.cfg.AgentGID
	usePrivateDirMode := false
	if s.uidAlloc != nil {
		uid, gid, _, allocErr := s.uidAlloc.Allocate(pkg.Slug)
		if allocErr != nil {
			return nil, allocErr
		}
		pluginUID = uid
		pluginGID = gid
		usePrivateDirMode = true
	}

	// Prepare isolated per-plugin runtime/data/tmp directories.
	pluginBaseDir := filepath.Join(s.cfg.PluginsDir, pkg.Slug)
	runtimeDir := filepath.Join(pluginBaseDir, "runtime")
	dataDir := filepath.Join(runtimeDir, "data")
	tmpDir := filepath.Join(runtimeDir, "tmp")
	if err := ensurePluginDirPermissionsWithMode(pluginBaseDir, pkg.InstallDir, runtimeDir, dataDir, tmpDir, pluginUID, pluginGID, usePrivateDirMode); err != nil {
		return nil, err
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
		UID:               pluginUID,
		GID:               pluginGID,
		PlatformOS:        pkg.PlatformOS,
		PlatformArch:      pkg.PlatformArch,
		PackageSHA256:     pkg.SHA256,
		SignatureVerified: pkg.SignatureVerified,
		SignatureKeyID:    pkg.SignatureKeyID,
		PGIsolation:       pgIso,
		SchemaName:        schemaTarget,
		InstalledAt:       now,
		RollbackAvailable: prevRev != nil,
	}
	if prevRev != nil {
		status.PreviousVersion = prevRev.Version
	}
	if usesAppSchema {
		status.SchemaRole = "role_" + schemaTarget
	}

	mp := &managedPlugin{
		pkg:          pkg,
		prevRev:      prevRev,
		extraEnv:     extraCopy,
		pluginDir:    pluginBaseDir,
		runtimeDir:   runtimeDir,
		dataDir:      dataDir,
		tmpDir:       tmpDir,
		schemaTarget: schemaTarget,
		desiredState: StateInstalled,
		status:       status,
		stdoutBuf:    NewRingBuffer(s.cfg.LogRingBytes),
		stderrBuf:    NewRingBuffer(s.cfg.LogRingBytes),
		allocatedUID: pluginUID,
		allocatedGID: pluginGID,
	}

	// Persist secret-free installation metadata to disk (NEVER writes tokens or DSNs).
	_ = writeInstallMetaAtomic(pluginBaseDir, buildPersistedInstallMeta(mp))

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
	s.plugins[pkg.Slug] = mp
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
	return s.startInternal(ctx, slug, false)
}

func (s *PluginProcessSupervisor) startInternal(ctx context.Context, slug string, headlessSystem bool) (*ManagedPluginStatus, error) {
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
		var (
			tok IssuedToken
			err error
		)
		if headlessSystem {
			if sysIssuer, ok := s.cfg.TokenIssuer.(SystemWireTokenIssuer); ok {
				tok, err = sysIssuer.IssueSystemPluginToken(startCtx, slug)
			} else {
				tok, err = s.cfg.TokenIssuer.IssuePluginToken(startCtx, slug)
			}
		} else {
			tok, err = s.cfg.TokenIssuer.IssuePluginToken(startCtx, slug)
		}
		if err != nil {
			rollback(err)
			return nil, fmt.Errorf("supervisor: issue wire token for %q: %w", slug, err)
		}
		expectedScope := "ext:manage:" + slug
		if strings.TrimSpace(tok.Scope) != expectedScope {
			issuedTok = tok
			scopeErr := fmt.Errorf("%w: issued wire token scope %q does not match required %q", ErrTokenIssuerUnavailable, tok.Scope, expectedScope)
			rollback(scopeErr)
			return nil, scopeErr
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
		NetsecProxyURL:           s.cfg.NetsecProxyURL,
		ScopedDatabaseURL:        scopedDSN,
		ExtraEnv:                 extraEnv,
		ForbiddenHostDatabaseURL: s.cfg.HostDatabaseURL,
		ForbiddenHostMasterKey:   s.cfg.HostMasterKey,
	})
	if err != nil {
		rollback(err)
		return nil, err
	}

	if s.cfg.OnProxyTokenIssued != nil && strings.TrimSpace(issuedTok.RawToken) != "" {
		s.cfg.OnProxyTokenIssued(slug, issuedTok.RawToken)
	}

	s.mu.Lock()
	if mp.stdoutBuf == nil {
		mp.stdoutBuf = NewRingBuffer(s.cfg.LogRingBytes)
	}
	if mp.stderrBuf == nil {
		mp.stderrBuf = NewRingBuffer(s.cfg.LogRingBytes)
	}
	stdoutBuf := mp.stdoutBuf
	stderrBuf := mp.stderrBuf
	targetUID := mp.allocatedUID
	targetGID := mp.allocatedGID
	if targetUID <= 0 {
		targetUID = s.cfg.AgentUID
	}
	if targetGID <= 0 {
		targetGID = s.cfg.AgentGID
	}
	s.mu.Unlock()

	spec := spawnSpec{
		Command:               pkg.EntrypointAbs,
		Args:                  append([]string(nil), pkg.Args...),
		WorkDir:               runtimeDir,
		EnvMap:                envMap,
		EnvSlice:              envSlice,
		AgentUID:              targetUID,
		AgentGID:              targetGID,
		AgentSupervisorSocket: s.cfg.effectiveSupervisorSocket(),
		RequireDualUID:        s.cfg.RequireDualUID,
		EnforceNoNewPrivs:     s.cfg.EnforceNoNewPrivs != nil && *s.cfg.EnforceNoNewPrivs,
		Stdout:                stdoutBuf,
		Stderr:                stderrBuf,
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
	mp.desiredState = StateRunning
	if schemaCred != nil {
		mp.status.SchemaName = schemaCred.SchemaName
		mp.status.SchemaRole = schemaCred.RoleName
	}
	pluginDir := mp.pluginDir
	persisted := buildPersistedInstallMeta(mp)
	snap := mp.status
	s.mu.Unlock()

	if pluginDir != "" {
		_ = writeInstallMetaAtomic(pluginDir, persisted)
	}
	if marker, ok := s.cfg.WirePeers.(KnownWirePeerMarker); ok {
		marker.MarkKnownPlugin(slug, 30*time.Second)
	}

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
	return s.stopInternal(ctx, slug, true)
}

func (s *PluginProcessSupervisor) stopInternal(ctx context.Context, slug string, persistDesiredStopped bool) (*ManagedPluginStatus, error) {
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

	// Drain in-flight RPCs cleanly before closing the wire peer so Cordis Scope disposes safely.
	if s.cfg.WirePeers != nil {
		if persistDesiredStopped {
			if marker, ok := s.cfg.WirePeers.(KnownWirePeerMarker); ok {
				marker.UnmarkKnownPlugin(slug)
			}
		}
		if drainer, ok := s.cfg.WirePeers.(WirePeerDrainer); ok {
			drainer.DrainAndDisconnectPeer(ctx, slug, s.cfg.GracefulStopTimeout)
		} else {
			s.cfg.WirePeers.DisconnectPeer(slug)
		}
	}
	if s.cfg.OnProxyTokenRevoked != nil {
		s.cfg.OnProxyTokenRevoked(slug)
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
	var (
		pluginDir string
		persisted persistedInstallMeta
	)
	if persistDesiredStopped {
		mp.desiredState = StateStopped
		pluginDir = mp.pluginDir
		persisted = buildPersistedInstallMeta(mp)
	}
	if len(cleanupErrs) > 0 {
		mp.status.LastError = ScrubSecrets(errors.Join(cleanupErrs...).Error(), s.cfg.HostDatabaseURL, s.cfg.HostMasterKey)
	}
	snap := mp.status
	s.mu.Unlock()

	if persistDesiredStopped && pluginDir != "" {
		_ = writeInstallMetaAtomic(pluginDir, persisted)
	}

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
	if s.uidAlloc != nil {
		s.uidAlloc.Release(slug)
	}

	if cleaner, ok := s.cfg.WirePeers.(WireApprovalOwnerCleaner); ok {
		_ = cleaner.ClearPluginApprovalOwners(ctx, slug)
	}

	if strings.TrimSpace(s.cfg.PluginsDir) != "" {
		if err := os.RemoveAll(filepath.Join(s.cfg.PluginsDir, slug)); err != nil {
			return fmt.Errorf("supervisor: remove plugin files for %q: %w", slug, err)
		}
	}
	return nil
}

// Diagnostics returns secret-scrubbed bounded 64 KiB stdout/stderr ring-buffer tails
// and process isolation metadata for a supervised plugin.
// HasAllocatedDynamicUID reports whether uid is currently allocated to a managed plugin
// by this supervisor's DynamicUIDAllocator (used by ext/wire UDS SO_PEERCRED verification).
func (s *PluginProcessSupervisor) HasAllocatedDynamicUID(uid int) bool {
	if s == nil || s.uidAlloc == nil {
		return false
	}
	return s.uidAlloc.ContainsUID(uid)
}

func (s *PluginProcessSupervisor) Diagnostics(slug string) (*PluginDiagnostics, error) {
	if s == nil {
		return nil, fmt.Errorf("%w: %q", ErrPluginNotFound, slug)
	}
	slug = strings.TrimSpace(slug)
	s.mu.Lock()
	mp, ok := s.plugins[slug]
	if !ok || mp == nil {
		s.mu.Unlock()
		return nil, fmt.Errorf("%w: %q", ErrPluginNotFound, slug)
	}
	diag := PluginDiagnostics{
		Slug:              slug,
		PID:               mp.status.PID,
		UID:               mp.allocatedUID,
		GID:               mp.allocatedGID,
		State:             mp.status.State,
		PreviousVersion:   mp.status.PreviousVersion,
		RollbackAvailable: mp.prevRev != nil,
	}
	if mp.stdoutBuf != nil {
		diag.StdoutTail = s.scrubForPlugin(mp, mp.stdoutBuf.String())
		diag.StdoutTotalBytes = mp.stdoutBuf.TotalWritten()
		diag.StdoutTruncated = mp.stdoutBuf.Truncated()
	}
	if mp.stderrBuf != nil {
		diag.StderrTail = s.scrubForPlugin(mp, mp.stderrBuf.String())
		diag.StderrTotalBytes = mp.stderrBuf.TotalWritten()
		diag.StderrTruncated = mp.stderrBuf.Truncated()
	}
	s.mu.Unlock()
	return &diag, nil
}

// Rollback atomically swaps `<slug>/current` with the preserved `<slug>/prev` revision,
// re-verifies integrity via os.OpenRoot, drains and stops the active process, and restarts
// the previous revision if the plugin was running.
func (s *PluginProcessSupervisor) Rollback(ctx context.Context, slug string) (*ManagedPluginStatus, error) {
	if !s.LocalExecEnabled() {
		return nil, ErrLocalExecDisabled
	}
	slug = strings.TrimSpace(slug)
	s.mu.Lock()
	mp, ok := s.plugins[slug]
	if !ok || mp == nil {
		s.mu.Unlock()
		return nil, fmt.Errorf("%w: %q", ErrPluginNotFound, slug)
	}
	if mp.prevRev == nil {
		s.mu.Unlock()
		return nil, fmt.Errorf("%w: %q", ErrNoPreviousRevision, slug)
	}
	prevMeta := *mp.prevRev
	prevMeta.Args = append([]string(nil), mp.prevRev.Args...)
	prevMeta.FileChecksums = cloneStringMap(mp.prevRev.FileChecksums)
	wasRunning := mp.desiredState == StateRunning || mp.status.State == StateRunning
	pluginDir := mp.pluginDir
	curPkg := mp.pkg
	s.mu.Unlock()

	prevDir := filepath.Join(pluginDir, "prev")
	currentDir := filepath.Join(pluginDir, "current")
	swapDir := filepath.Join(pluginDir, ".rollback-swap")

	targetOS := strings.ToLower(strings.TrimSpace(s.cfg.TargetGOOS))
	if targetOS == "" {
		targetOS = runtime.GOOS
	}
	targetArch := strings.ToLower(strings.TrimSpace(s.cfg.TargetGOARCH))
	if targetArch == "" {
		targetArch = runtime.GOARCH
	}

	// Re-verify prev/ integrity BEFORE disturbing the running process.
	prevManifest, prevManifestRaw, _, err := verifyStagedDirIntegrity(
		prevDir, slug, prevMeta.Version, prevMeta.EntrypointRel, prevMeta.FileChecksums,
		curPkg.PlatformOS, curPkg.PlatformArch, targetOS, targetArch,
	)
	if err != nil {
		return nil, fmt.Errorf("supervisor: previous revision integrity check failed for %q: %w", slug, err)
	}

	// Drain and stop running peer cleanly before swapping binaries on disk.
	if _, stopErr := s.stopInternal(ctx, slug, false); stopErr != nil && !errors.Is(stopErr, ErrPluginNotFound) {
		return nil, fmt.Errorf("supervisor: stop %q for rollback: %w", slug, stopErr)
	}

	_ = os.RemoveAll(swapDir)
	if err := os.Rename(currentDir, swapDir); err != nil {
		return nil, fmt.Errorf("supervisor: stage current for rollback: %w", err)
	}
	if err := os.Rename(prevDir, currentDir); err != nil {
		_ = os.Rename(swapDir, currentDir)
		return nil, fmt.Errorf("supervisor: promote prev for rollback: %w", err)
	}
	if err := os.Rename(swapDir, prevDir); err != nil {
		// Non-fatal: current is already rolled back; remove orphaned swap dir.
		_ = os.RemoveAll(swapDir)
	}

	rolledBackPkg := &VerifiedPackage{
		Slug:              slug,
		Version:           prevMeta.Version,
		Manifest:          prevManifest,
		ManifestRaw:       prevManifestRaw,
		PlatformOS:        curPkg.PlatformOS,
		PlatformArch:      curPkg.PlatformArch,
		EntrypointRel:     prevMeta.EntrypointRel,
		Args:              prevMeta.Args,
		SHA256:            prevMeta.PackageSHA256,
		SignatureVerified: curPkg.SignatureVerified,
		SignatureKeyID:    curPkg.SignatureKeyID,
		InstallDir:        currentDir,
		EntrypointAbs:     filepath.Join(currentDir, filepath.FromSlash(prevMeta.EntrypointRel)),
		FileChecksums:     prevMeta.FileChecksums,
	}

	newPrev := &prevRevisionMeta{
		Version:       curPkg.Version,
		EntrypointRel: curPkg.EntrypointRel,
		Args:          append([]string(nil), curPkg.Args...),
		PackageSHA256: curPkg.SHA256,
		FileChecksums: cloneStringMap(curPkg.FileChecksums),
	}

	s.mu.Lock()
	mp, ok = s.plugins[slug]
	if !ok {
		s.mu.Unlock()
		return nil, fmt.Errorf("%w: %q", ErrPluginNotFound, slug)
	}
	mp.pkg = rolledBackPkg
	mp.prevRev = newPrev
	mp.status.Version = rolledBackPkg.Version
	mp.status.PackageSHA256 = rolledBackPkg.SHA256
	mp.status.PreviousVersion = newPrev.Version
	mp.status.RollbackAvailable = true
	mp.status.LastError = ""
	persisted := buildPersistedInstallMeta(mp)
	snap := mp.status
	s.mu.Unlock()

	_ = writeInstallMetaAtomic(pluginDir, persisted)
	if wasRunning {
		return s.Start(ctx, slug)
	}
	return &snap, nil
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
		if _, err := s.stopInternal(ctx, slug, false); err != nil {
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
		// Preserve persisted desired_state="running" across graceful control-plane shutdowns so
		// RestoreFromDisk automatically restarts previously running plugins after restart.
		if _, err := s.stopInternal(ctx, slug, false); err != nil && !errors.Is(err, ErrPluginNotFound) {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// RestoreFromDisk scans persisted installed.json descriptors under PluginsDir after a
// control-plane restart, re-verifies each plugin's staged files inside os.OpenRoot, restores
// its in-memory registry state, and idempotently restarts plugins whose desired_state is
// "running" (re-provisioning app_<slug> PG LOGIN and issuing headless `ext:manage:<slug>` tokens).
// Individual plugin corruption or startup failures are isolated, logged with structured warnings,
// and collected into the returned error without aborting recovery of healthy plugins.
func (s *PluginProcessSupervisor) RestoreFromDisk(ctx context.Context) error {
	if s == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if !s.LocalExecEnabled() || strings.TrimSpace(s.cfg.PluginsDir) == "" {
		return nil
	}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return errors.New("supervisor: supervisor is closed")
	}
	s.mu.Unlock()

	entries, err := os.ReadDir(s.cfg.PluginsDir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return fmt.Errorf("supervisor: read plugins dir %q: %w", s.cfg.PluginsDir, err)
	}

	slugs := make([]string, 0, len(entries))
	for _, entry := range entries {
		name := entry.Name()
		if strings.HasPrefix(name, ".") {
			continue
		}
		if entry.Type()&os.ModeSymlink != 0 {
			slog.Warn("ext/supervisor: skipping symlinked plugin directory during restore", "entry", name)
			continue
		}
		if !entry.IsDir() {
			continue
		}
		slugs = append(slugs, name)
	}
	sort.Strings(slugs)

	targetOS := strings.ToLower(strings.TrimSpace(s.cfg.TargetGOOS))
	if targetOS == "" {
		targetOS = runtime.GOOS
	}
	targetArch := strings.ToLower(strings.TrimSpace(s.cfg.TargetGOARCH))
	if targetArch == "" {
		targetArch = runtime.GOARCH
	}

	var (
		errs             []error
		socketReadyWaitd bool
	)
	for _, dirSlug := range slugs {
		if ctx.Err() != nil {
			errs = append(errs, ctx.Err())
			break
		}
		if err := s.restoreSinglePlugin(ctx, dirSlug, targetOS, targetArch, &socketReadyWaitd); err != nil {
			slog.Warn("ext/supervisor: failed to restore Tier 2 plugin from disk", "slug", dirSlug, "error", err)
			errs = append(errs, fmt.Errorf("restore plugin %q: %w", dirSlug, err))
		}
	}
	return errors.Join(errs...)
}

func (s *PluginProcessSupervisor) restoreSinglePlugin(
	ctx context.Context,
	dirSlug string,
	targetOS string,
	targetArch string,
	socketReadyWaited *bool,
) error {
	slug, err := validatePluginTokenSlug(dirSlug)
	if err != nil {
		return err
	}

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return errors.New("supervisor: supervisor is closed")
	}
	existing, alreadyLoaded := s.plugins[slug]
	if alreadyLoaded && (existing.starting || existing.runCancel != nil) {
		s.mu.Unlock()
		return nil // Idempotent: already running or starting.
	}
	s.mu.Unlock()

	pluginBaseDir := filepath.Join(s.cfg.PluginsDir, slug)
	meta, err := readInstallMetaConfined(pluginBaseDir)
	if err != nil {
		return err
	}
	if strings.TrimSpace(meta.Slug) != slug {
		return fmt.Errorf("%w: installed.json slug %q does not match directory %q", ErrInvalidPackage, meta.Slug, slug)
	}
	if s.cfg.RequireSignature && !meta.SignatureVerified {
		return fmt.Errorf("%w: persisted plugin %q is unsigned while signatures are required", ErrSignatureRequired, slug)
	}
	if strings.ToLower(strings.TrimSpace(meta.PlatformOS)) != targetOS || strings.ToLower(strings.TrimSpace(meta.PlatformArch)) != targetArch {
		return fmt.Errorf("%w: persisted platform %s/%s does not match host %s/%s", ErrArchMismatch, meta.PlatformOS, meta.PlatformArch, targetOS, targetArch)
	}

	currentDir := filepath.Join(pluginBaseDir, "current")
	manifest, manifestRaw, entryAbs, err := verifyStagedDirIntegrity(
		currentDir,
		slug,
		meta.Version,
		meta.EntrypointRel,
		meta.FileChecksums,
		meta.PlatformOS,
		meta.PlatformArch,
		targetOS,
		targetArch,
	)
	if err != nil {
		return err
	}

	schemaTarget, usesAppSchema, err := ResolveAppSchemaTarget(manifest)
	if err != nil {
		return err
	}
	if strings.TrimSpace(meta.SchemaName) != "" && strings.TrimSpace(meta.SchemaName) != schemaTarget {
		return fmt.Errorf("%w: persisted schema %q does not match manifest schema %q", ErrInvalidManifest, meta.SchemaName, schemaTarget)
	}

	runtimeDir := filepath.Join(pluginBaseDir, "runtime")
	dataDir := filepath.Join(runtimeDir, "data")
	tmpDir := filepath.Join(runtimeDir, "tmp")
	if err := ensurePluginDirPermissions(pluginBaseDir, currentDir, runtimeDir, dataDir, tmpDir, s.cfg.AgentGID); err != nil {
		return err
	}

	pgIso := ""
	if manifest.Storage != nil {
		pgIso = string(manifest.Storage.PGIsolation)
	}
	desired := normalizeDesiredState(meta.DesiredState)
	initialState := StateInstalled
	if desired == StateStopped {
		initialState = StateStopped
	}
	installedAt := meta.InstalledAt
	if installedAt.IsZero() {
		installedAt = time.Now().UTC()
	}

	pkg := &VerifiedPackage{
		Slug:              slug,
		Version:           manifest.Version,
		Manifest:          manifest,
		ManifestRaw:       manifestRaw,
		PlatformOS:        targetOS,
		PlatformArch:      targetArch,
		EntrypointRel:     meta.EntrypointRel,
		Args:              append([]string(nil), meta.Args...),
		SHA256:            meta.PackageSHA256,
		SignatureVerified: meta.SignatureVerified,
		SignatureKeyID:    meta.SignatureKeyID,
		InstallDir:        currentDir,
		EntrypointAbs:     entryAbs,
		FileChecksums:     cloneStringMap(meta.FileChecksums),
	}
	status := ManagedPluginStatus{
		Slug:              slug,
		Version:           manifest.Version,
		State:             initialState,
		PlatformOS:        targetOS,
		PlatformArch:      targetArch,
		PackageSHA256:     meta.PackageSHA256,
		SignatureVerified: meta.SignatureVerified,
		SignatureKeyID:    meta.SignatureKeyID,
		PGIsolation:       pgIso,
		SchemaName:        schemaTarget,
		InstalledAt:       installedAt,
	}
	if usesAppSchema {
		status.SchemaRole = "role_" + schemaTarget
	}

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return errors.New("supervisor: supervisor is closed")
	}
	if cur, exists := s.plugins[slug]; exists {
		if cur.starting || cur.runCancel != nil {
			s.mu.Unlock()
			return nil
		}
	} else {
		if schemaTarget != "" {
			for otherSlug, other := range s.plugins {
				if otherSlug != slug && other.schemaTarget == schemaTarget {
					s.mu.Unlock()
					return fmt.Errorf("%w: app_schema %q is already owned by installed plugin %q", ErrInvalidManifest, schemaTarget, otherSlug)
				}
			}
		}
		s.plugins[slug] = &managedPlugin{
			pkg:          pkg,
			extraEnv:     sanitizePersistedExtraEnv(meta.ExtraEnv),
			pluginDir:    pluginBaseDir,
			runtimeDir:   runtimeDir,
			dataDir:      dataDir,
			tmpDir:       tmpDir,
			schemaTarget: schemaTarget,
			desiredState: desired,
			status:       status,
		}
	}
	s.mu.Unlock()

	if desired != StateRunning {
		return nil
	}

	if sock := s.cfg.effectiveSupervisorSocket(); sock != "" && !*socketReadyWaited {
		*socketReadyWaited = true
		waitForSupervisorSocket(ctx, sock, 15*time.Second)
	}

	if _, err := s.startInternal(ctx, slug, true); err != nil {
		if errors.Is(err, ErrPluginAlreadyRunning) {
			return nil
		}
		return err
	}
	return nil
}


