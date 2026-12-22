package conversations

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/platform/memory"
)

const (
	// DefaultPiBinary is the default pi coding agent CLI binary name.
	DefaultPiBinary = "pi"

	// DefaultPiGracefulStopTimeout bounds how long PiRPCRunner waits for a completed
	// child process to exit after closing stdin before forcing KillTree.
	DefaultPiGracefulStopTimeout = 200 * time.Millisecond

	// MaxPiGracefulStopTimeout caps graceful stop wait so cancellation and teardown
	// stay comfortably inside the <= 1s SLA.
	MaxPiGracefulStopTimeout = 500 * time.Millisecond

	// RunEventUsage is emitted when a pi RPC process reports token/cost usage metrics.
	RunEventUsage RunEventType = "usage"

	maxPiStderrBytes = 16 * 1024
)

var (
	// ErrTokenIssuerRequired is returned when PiRPCRunner is invoked without a TokenIssuer.
	ErrTokenIssuerRequired = errors.New("conversations: pi runner requires a TokenIssuer")

	// piForbiddenExactEnvKeys are control-plane secrets that MUST NEVER enter child env.
	piForbiddenExactEnvKeys = map[string]struct{}{
		"DATABASE_URL":                  {},
		"DATABASE_DIRECT_URL":           {},
		"FDBASE_DATABASE_URL":           {},
		"FDBASE_DATABASE_DIRECT_URL":    {},
		"STELLQORE_DATABASE_URL":        {},
		"STELLQORE_DATABASE_DIRECT_URL": {},
		"FDBASE_MASTER_KEY":             {},
		"FDBASE_MASTER_KEY_PREV":        {},
		"STELLQORE_MASTER_KEY":          {},
		"STELLQORE_MASTER_KEY_PREV":     {},
		"FDBASE_CLUSTER_SECRET":         {},
		"STELLQORE_CLUSTER_SECRET":      {},
		"FDBASE_API_TOKEN":              {},
		"API_KEY":                       {},
		"AWS_SECRET_ACCESS_KEY":         {},
		"AWS_SESSION_TOKEN":             {},
	}

	// piForbiddenEnvSuffixes block arbitrary upstream provider credentials (*_API_KEY, etc.).
	piForbiddenEnvSuffixes = []string{
		"_API_KEY",
		"_SECRET_KEY",
		"_MASTER_KEY",
		"_PRIVATE_KEY",
		"_DATABASE_URL",
		"_CLUSTER_SECRET",
	}
)

// TokenIssuerFunc mints a short-lived RunToken scoped to a single agent run.
// The returned revoke callback is guaranteed to be called upon run completion, error,
// or cancellation. Implementations MUST NEVER return a raw upstream model API key.
type TokenIssuerFunc func(ctx context.Context, req RunRequest) (token string, revoke func(), err error)

// PiRunnerConfig configures a production PiRPCRunner.
type PiRunnerConfig struct {
	// Driver launches isolated child processes (ProcessRuntime, ContainerRuntime, etc.).
	// Defaults to drivers.NewProcessRuntime(AgentUID, AgentGID) when nil.
	Driver drivers.RuntimeDriver

	// Admission is deprecated on PiRunnerConfig and ignored by PiRPCRunner.Run.
	// Memory admission for KindPi is owned exclusively by conversations.Service
	// so each agent run deducts quota once rather than 2x. Retained for source compatibility.
	Admission *memory.Admission

	// Binary is the pi executable path or command name. Defaults to "pi".
	Binary string

	// ExtraArgs are optional arguments prepended before standard pi RPC flags
	// (e.g. Go test helper flags such as "-test.run=^TestHelperPiRPCProcess$", "--").
	ExtraArgs []string

	// ExtraEnv are optional non-secret environment variables merged into the child allowlist.
	// Any forbidden control-plane or upstream API key name is rejected with drivers.ErrForbiddenEnvVar.
	ExtraEnv map[string]string

	// TokenDir stores per-run 0640 RunToken files (<TokenDir>/run-<id>.token) readable by fdbase-agent (GID 10002).
	// Defaults to filepath.Join(os.TempDir(), "fdbase-tokens").
	TokenDir string

	// GatewayURL points to the local control-plane OpenAI-compatible gateway
	// (e.g. "http://127.0.0.1:8080/gateway/openai/v1").
	GatewayURL string

	// TokenIssuer issues a short-lived per-run RunToken and optional revoke callback.
	TokenIssuer TokenIssuerFunc

	// WorkDirResolver optionally resolves a per-run working directory (e.g. space root).
	WorkDirResolver func(req RunRequest) string

	// DefaultWorkDir is used when WorkDirResolver is nil or returns empty.
	DefaultWorkDir string

	// DefaultMemoryMB specifies the memory admission weight & child memory ceiling in MiB.
	// When <= 0, Admission uses its configured default weight for memory.KindPi (384 MiB).
	DefaultMemoryMB int

	// GracefulStopTimeout bounds how long Run waits after closing stdin on normal completion
	// before terminating an idle RPC worker via KillTree. Defaults to 200ms (capped at 500ms).
	GracefulStopTimeout time.Duration

	// AgentUID / AgentGID / RequireDualUID forward non-root dual-UID isolation settings to Driver.
	AgentUID       int
	AgentGID       int
	RequireDualUID bool

	// ChildOOMScoreAdj configures Linux OOM score adjustment for child processes (default +500).
	ChildOOMScoreAdj int
}

// PiRPCRunner implements Runner by supervising isolated `pi --mode rpc --offline --no-approve`
// subprocesses via drivers.RuntimeDriver and 0750/0640 ephemeral RunToken files (owned by fdbased,
// group-readable by fdbase-agent, zero-scrubbed and deleted on exit).
type PiRPCRunner struct {
	cfg PiRunnerConfig
}

// Compile-time checks ensuring *PiRPCRunner satisfies Runner and AgentRunner.
var (
	_ Runner      = (*PiRPCRunner)(nil)
	_ AgentRunner = (*PiRPCRunner)(nil)
)

// NewPiRPCRunner validates cfg and constructs a production PiRPCRunner.
func NewPiRPCRunner(cfg PiRunnerConfig) (*PiRPCRunner, error) {
	if err := validateExtraEnv(cfg.ExtraEnv); err != nil {
		return nil, err
	}

	if strings.TrimSpace(cfg.Binary) == "" {
		cfg.Binary = DefaultPiBinary
	} else {
		cfg.Binary = strings.TrimSpace(cfg.Binary)
	}

	if strings.TrimSpace(cfg.TokenDir) == "" {
		cfg.TokenDir = filepath.Join(os.TempDir(), "fdbase-tokens")
	} else {
		cfg.TokenDir = strings.TrimSpace(cfg.TokenDir)
	}

	cfg.GatewayURL = strings.TrimSpace(cfg.GatewayURL)
	cfg.DefaultWorkDir = strings.TrimSpace(cfg.DefaultWorkDir)

	if cfg.Driver == nil {
		cfg.Driver = drivers.NewProcessRuntime(cfg.AgentUID, cfg.AgentGID)
	}
	if cfg.ChildOOMScoreAdj == 0 {
		cfg.ChildOOMScoreAdj = drivers.DefaultChildOOMScoreAdj
	}
	if cfg.ChildOOMScoreAdj < 0 || cfg.ChildOOMScoreAdj > 1000 {
		return nil, fmt.Errorf("%w: child_oom_score_adj=%d must be within [0, 1000]", ErrInvalid, cfg.ChildOOMScoreAdj)
	}
	if cfg.DefaultMemoryMB < 0 {
		return nil, fmt.Errorf("%w: default_memory_mb must be non-negative", ErrInvalid)
	}
	if cfg.GracefulStopTimeout <= 0 {
		cfg.GracefulStopTimeout = DefaultPiGracefulStopTimeout
	} else if cfg.GracefulStopTimeout > MaxPiGracefulStopTimeout {
		cfg.GracefulStopTimeout = MaxPiGracefulStopTimeout
	}

	if len(cfg.ExtraArgs) > 0 {
		copied := make([]string, len(cfg.ExtraArgs))
		copy(copied, cfg.ExtraArgs)
		cfg.ExtraArgs = copied
	}
	if len(cfg.ExtraEnv) > 0 {
		copied := make(map[string]string, len(cfg.ExtraEnv))
		for k, v := range cfg.ExtraEnv {
			copied[k] = v
		}
		cfg.ExtraEnv = copied
	}

	return &PiRPCRunner{cfg: cfg}, nil
}

// Config returns a shallow snapshot of the normalized PiRunnerConfig.
func (r *PiRPCRunner) Config() PiRunnerConfig {
	return r.cfg
}

// Engine returns the canonical engine identifier ("pi") for PiRPCRunner.
func (r *PiRPCRunner) Engine() string {
	return "pi"
}

// Capabilities returns the runtime capability profile of the Tier 1 Pi RPC runner.
func (r *PiRPCRunner) Capabilities() RunnerCapabilities {
	locality := LocalityServerProcess
	if r != nil && r.cfg.Driver != nil && r.cfg.Driver.Capabilities().SupportsContainerIsolation {
		locality = LocalityServerContainer
	}
	return RunnerCapabilities{
		Engine:            "pi",
		DisplayName:       "Pi Coding Agent",
		Protocol:          "pi-rpc",
		BillingMode:       BillingModeBYOK,
		SupportsStreaming: true,
		SupportsSteer:     true,
		SupportsFork:      true,
		SupportsHITL:      false,
		SupportsLocalOnly: true,
		Locality:          locality,
		Tools:             []string{"read", "write", "edit", "bash"},
	}
}

// Probe checks whether the configured pi binary is installed and reports its version.
// Probe never reads or transmits any credentials.
func (r *PiRPCRunner) Probe(ctx context.Context) ProbeResult {
	caps := r.Capabilities()
	if r == nil {
		return ProbeResult{Available: false, Error: "pi runner is nil", Caps: caps}
	}
	bin := strings.TrimSpace(r.cfg.Binary)
	if bin == "" {
		bin = DefaultPiBinary
	}
	resolved, err := exec.LookPath(bin)
	if err != nil {
		return ProbeResult{
			Available: false,
			AuthReady: false,
			Binary:    bin,
			Error:     fmt.Sprintf("binary %q not found in PATH", bin),
			Caps:      caps,
		}
	}
	version, verErr := probeBinaryVersion(ctx, resolved, []string{"--version"})
	res := ProbeResult{
		Available: true,
		AuthReady: r.cfg.TokenIssuer != nil,
		Version:   version,
		Binary:    resolved,
		Caps:      caps,
	}
	if verErr != nil {
		res.Error = verErr.Error()
	}
	return res
}

type piTrackedToolCall struct {
	ToolCallID string          `json:"tool_call_id"`
	ToolName   string          `json:"tool_name"`
	Args       json.RawMessage `json:"args,omitempty"`
	Result     json.RawMessage `json:"result,omitempty"`
	Status     string          `json:"status"`
	IsError    bool            `json:"is_error,omitempty"`
	DurationMs int64           `json:"duration_ms,omitempty"`
}

// Run executes a single agent_run inside an isolated `pi --mode rpc --offline --no-approve`
// subprocess with 0750/0640 dual-UID temporary RunToken rotation/scrubbing,
// strict environment allowlisting, real-time JSONL streaming, and <= 1s KillTree cancellation.
// Note: KindPi memory admission is acquired and released once by conversations.Service.
func (r *PiRPCRunner) Run(ctx context.Context, req RunRequest, emit func(RunEvent)) (RunResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return RunResult{}, err
	}
	if emit == nil {
		emit = func(RunEvent) {}
	}
	if r.cfg.TokenIssuer == nil {
		return RunResult{}, ErrTokenIssuerRequired
	}

	runID := strings.TrimSpace(req.Run.ID)
	if runID == "" {
		runID = uuid.NewString()
	}

	// Step 1: Issue a per-run short-lived RunToken and atomically materialize it as 0640
	// inside a 0750 directory so fdbased (UID 10001) writes and fdbase-agent (GID 10002) reads.
	token, revoke, err := r.cfg.TokenIssuer(ctx, req)
	if err != nil {
		return RunResult{}, fmt.Errorf("conversations: issue run token: %w", err)
	}
	if strings.TrimSpace(token) == "" {
		if revoke != nil {
			revoke()
		}
		return RunResult{}, fmt.Errorf("%w: token issuer returned empty run token", ErrInvalid)
	}

	tokenPath := filepath.Join(r.cfg.TokenDir, fmt.Sprintf("run-%s.token", sanitizeRunTokenFilename(runID)))
	if err := writeEphemeralTokenFile(tokenPath, token, r.cfg.AgentGID); err != nil {
		if revoke != nil {
			revoke()
		}
		return RunResult{}, fmt.Errorf("conversations: write ephemeral token file: %w", err)
	}

	var agentDir string
	if r.cfg.GatewayURL != "" {
		agentDir = filepath.Join(r.cfg.TokenDir, fmt.Sprintf("agent-%s", sanitizeRunTokenFilename(runID)))
		if err := writeEphemeralPiAgentDir(agentDir, r.cfg.GatewayURL, tokenPath, req.ModelAlias, r.cfg.AgentGID); err != nil {
			if revoke != nil {
				revoke()
			}
			scrubAndRemoveTokenFile(tokenPath)
			_ = os.RemoveAll(agentDir)
			return RunResult{}, fmt.Errorf("conversations: write ephemeral pi agent dir: %w", err)
		}
	}

	var credCleanupOnce sync.Once
	cleanupCreds := func() {
		credCleanupOnce.Do(func() {
			if revoke != nil {
				revoke()
			}
			scrubAndRemoveTokenFile(tokenPath)
			if agentDir != "" {
				_ = os.RemoveAll(agentDir)
			}
		})
	}
	defer cleanupCreds()

	if err := ctx.Err(); err != nil {
		return RunResult{}, err
	}

	// Step 3: Build CLI arguments & strict Env whitelist (never inherit parent secrets).
	workDir := r.resolveWorkDir(req)
	args := r.buildPiArgs(req, agentDir)
	envWhitelist, err := r.buildEnvWhitelist(req, runID, tokenPath, agentDir, workDir)
	if err != nil {
		return RunResult{}, err
	}

	procCfg := drivers.DefaultProcessConfig(r.cfg.Binary, args, workDir)
	procCfg.EnvWhitelist = envWhitelist
	procCfg.AgentUID = r.cfg.AgentUID
	procCfg.AgentGID = r.cfg.AgentGID
	procCfg.RequireDualUID = r.cfg.RequireDualUID
	procCfg.ChildOOMScoreAdj = r.cfg.ChildOOMScoreAdj
	procCfg.MemoryLimitMB = r.cfg.DefaultMemoryMB
	procCfg.Setpgid = true

	// Step 4: Spawn isolated child process via RuntimeDriver.
	// Use a dedicated spawnCtx so on post-spawn cancellation we run handle.KillTree()
	// (killing the entire process group) before canceling spawnCtx.
	spawnCtx, cancelSpawn := context.WithCancel(context.Background())
	defer cancelSpawn()

	spawnDone := make(chan struct{})
	go func() {
		select {
		case <-ctx.Done():
			cancelSpawn()
		case <-spawnDone:
		}
	}()
	handle, err := r.cfg.Driver.Spawn(spawnCtx, procCfg)
	close(spawnDone)
	if err != nil {
		if ctx.Err() != nil {
			return RunResult{}, ctx.Err()
		}
		return RunResult{}, fmt.Errorf("conversations: spawn pi rpc process: %w", err)
	}

	var (
		canceledByCtx atomic.Bool
		killOnce      sync.Once
		runDone       = make(chan struct{})
	)
	terminateTree := func() {
		killOnce.Do(func() {
			_ = handle.KillTree()
			cleanupCreds()
			cancelSpawn()
		})
	}

	// Watch ctx cancellation and immediately tear down the full process tree + credentials.
	go func() {
		select {
		case <-ctx.Done():
			canceledByCtx.Store(true)
			terminateTree()
		case <-runDone:
		}
	}()
	defer close(runDone)

	// Drain stderr concurrently in a bounded buffer so the child can never deadlock on stderr.
	// Do not close stderr here; handle.Wait() owns closing pipes after all reads finish.
	stderrBuf := newBoundedBuffer(maxPiStderrBytes)
	stderrDone := make(chan struct{})
	go func() {
		defer close(stderrDone)
		if se := handle.Stderr(); se != nil {
			_, _ = io.Copy(stderrBuf, se)
		}
	}()

	// If ctx canceled right as Spawn returned, tear down immediately and reap.
	if ctx.Err() != nil {
		canceledByCtx.Store(true)
		terminateTree()
		if si := handle.Stdin(); si != nil {
			_ = si.Close()
		}
		<-stderrDone
		_ = handle.Wait()
		return RunResult{}, ctx.Err()
	}

	// Write JSONL prompt frame to child stdin.
	promptPayload := map[string]any{
		"id":              "req-1",
		"type":            "prompt",
		"message":         req.UserMessage.ContentMD,
		"run_id":          runID,
		"conversation_id": req.Conversation.ID,
		"mode":            defaultIfEmpty(strings.TrimSpace(req.Mode), RunModeExecute),
	}
	if sMode := strings.TrimSpace(req.StreamingMode); sMode != "" {
		promptPayload["streamingBehavior"] = sMode
	}
	if model := strings.TrimSpace(req.ModelAlias); model != "" {
		promptPayload["model"] = model
	}

	promptLine, err := json.Marshal(promptPayload)
	if err != nil {
		terminateTree()
		<-stderrDone
		_ = handle.Wait()
		return RunResult{}, fmt.Errorf("conversations: encode pi prompt frame: %w", err)
	}
	promptLine = append(promptLine, '\n')

	stdin := handle.Stdin()
	var stdinCloseOnce sync.Once
	closeStdin := func() {
		stdinCloseOnce.Do(func() {
			if stdin != nil {
				_ = stdin.Close()
			}
		})
	}
	defer closeStdin()

	if stdin == nil {
		terminateTree()
		<-stderrDone
		_ = handle.Wait()
		return RunResult{}, errors.New("conversations: pi process handle has nil stdin")
	}
	if _, err := stdin.Write(promptLine); err != nil {
		if canceledByCtx.Load() || ctx.Err() != nil {
			terminateTree()
			<-stderrDone
			_ = handle.Wait()
			return RunResult{}, ctx.Err()
		}
		terminateTree()
		<-stderrDone
		_ = handle.Wait()
		return RunResult{}, fmt.Errorf("conversations: write pi prompt frame: %w", err)
	}

	// Step 5: Stream and parse JSONL frames from stdout in real time.
	state := &piStreamState{
		emit:      emit,
		toolIndex: make(map[string]int),
	}

	stdout := handle.Stdout()
	if stdout != nil {
		reader := bufio.NewReaderSize(stdout, 64*1024)
		for {
			line, readErr := reader.ReadBytes('\n')
			if len(line) > 0 {
				trimmed := bytes.TrimSpace(line)
				if len(trimmed) > 0 {
					state.handleFrame(trimmed)
				}
			}
			if state.done || state.aborted || state.protocolErr != nil {
				break
			}
			if readErr != nil {
				if !errors.Is(readErr, io.EOF) && state.readErr == nil {
					state.readErr = readErr
				}
				break
			}
		}
	}

	// Close stdin to signal clean shutdown to persistent RPC workers, drain stderr before Wait(),
	// and force KillTree if the worker does not exit within GracefulStopTimeout.
	closeStdin()

	if canceledByCtx.Load() || ctx.Err() != nil {
		terminateTree()
		<-stderrDone
	} else if state.done || state.aborted || state.protocolErr != nil {
		timer := time.NewTimer(r.cfg.GracefulStopTimeout)
		select {
		case <-stderrDone:
			timer.Stop()
		case <-ctx.Done():
			timer.Stop()
			canceledByCtx.Store(true)
			terminateTree()
			<-stderrDone
		case <-timer.C:
			terminateTree()
			<-stderrDone
		}
	} else {
		<-stderrDone
	}

	waitCh := make(chan error, 1)
	go func() {
		waitCh <- handle.Wait()
	}()

	var waitErr error
	if canceledByCtx.Load() || ctx.Err() != nil {
		terminateTree()
		waitErr = <-waitCh
	} else if state.done || state.aborted || state.protocolErr != nil {
		timer := time.NewTimer(r.cfg.GracefulStopTimeout)
		select {
		case waitErr = <-waitCh:
			timer.Stop()
		case <-timer.C:
			terminateTree()
			waitErr = <-waitCh
		}
	} else {
		waitErr = <-waitCh
	}
	cleanupCreds()

	res := state.buildResult(req.Run.SessionDir)

	if canceledByCtx.Load() || ctx.Err() != nil {
		if err := ctx.Err(); err != nil {
			return res, err
		}
		return res, context.Canceled
	}
	if state.aborted {
		return res, context.Canceled
	}
	if state.protocolErr != nil {
		return res, state.protocolErr
	}
	if !state.done && waitErr != nil {
		stderrMsg := strings.TrimSpace(stderrBuf.String())
		if stderrMsg != "" {
			return res, fmt.Errorf("conversations: pi rpc exited: %w: %s", waitErr, stderrMsg)
		}
		return res, fmt.Errorf("conversations: pi rpc exited: %w", waitErr)
	}
	if state.readErr != nil && !state.done {
		return res, fmt.Errorf("conversations: read pi stdout: %w", state.readErr)
	}

	return res, nil
}

func (r *PiRPCRunner) resolveWorkDir(req RunRequest) string {
	if r.cfg.WorkDirResolver != nil {
		if wd := strings.TrimSpace(r.cfg.WorkDirResolver(req)); wd != "" {
			return wd
		}
	}
	return r.cfg.DefaultWorkDir
}

func (r *PiRPCRunner) buildPiArgs(req RunRequest, agentDir string) []string {
	args := make([]string, 0, len(r.cfg.ExtraArgs)+16)
	args = append(args, r.cfg.ExtraArgs...)
	args = append(args, "--mode", "rpc", "--offline", "--no-approve")

	model := strings.TrimSpace(req.ModelAlias)
	if agentDir != "" {
		if model == "" {
			model = "default"
		}
		args = append(args, "--agent-dir", agentDir, "--provider", "fdbase", "--model", model)
	} else if model != "" {
		args = append(args, "--model", model)
	}
	if req.Mode == RunModePlan || req.Mode == RunModeDeepPlan {
		args = append(args, "--tools", "read,grep,find,ls")
	} else if req.AgentPolicy != nil && len(req.AgentPolicy.AllowedTools) > 0 {
		piTools := filterPiTools(req.AgentPolicy.AllowedTools)
		if len(piTools) > 0 {
			args = append(args, "--tools", strings.Join(piTools, ","))
		}
	}
	if header := BuildCompactPersonaSkillsHeader(req.AgentPolicy, nil); header != "" {
		args = append(args, "--append-system-prompt", header)
	}
	if sessDir := strings.TrimSpace(req.Run.SessionDir); sessDir != "" {
		args = append(args, "--session-dir", sessDir)
	} else if agentDir != "" {
		args = append(args, "--no-session")
	}
	return args
}

func filterPiTools(allowed []string) []string {
	known := map[string]bool{"read": true, "write": true, "edit": true, "bash": true, "grep": true, "find": true, "ls": true}
	var out []string
	for _, t := range allowed {
		k := strings.ToLower(strings.TrimSpace(t))
		if known[k] {
			out = append(out, k)
		}
	}
	return out
}

func (r *PiRPCRunner) buildEnvWhitelist(req RunRequest, runID, tokenPath, agentDir, workDir string) (map[string]string, error) {
	if err := validateExtraEnv(r.cfg.ExtraEnv); err != nil {
		return nil, err
	}

	env := make(map[string]string, 10+len(r.cfg.ExtraEnv))

	// Strictly cherry-pick only safe runtime environment keys from host.
	// Parent secrets (DATABASE_URL, FDBASE_MASTER_KEY, *_API_KEY, etc.) are NEVER copied.
	if pathVal := strings.TrimSpace(os.Getenv("PATH")); pathVal != "" {
		env["PATH"] = pathVal
	} else {
		env["PATH"] = "/usr/local/bin:/usr/bin:/bin"
	}
	if homeVal := strings.TrimSpace(os.Getenv("HOME")); homeVal != "" {
		env["HOME"] = homeVal
	} else if workDir != "" {
		env["HOME"] = workDir
	}
	if tmpVal := strings.TrimSpace(os.Getenv("TMPDIR")); tmpVal != "" {
		env["TMPDIR"] = tmpVal
	} else if tmpDir := strings.TrimSpace(os.TempDir()); tmpDir != "" {
		env["TMPDIR"] = tmpDir
	}

	if r.cfg.GatewayURL != "" {
		env["FDBASE_GATEWAY_URL"] = r.cfg.GatewayURL
	}
	if agentDir != "" {
		env["PI_CODING_AGENT_DIR"] = agentDir
	}
	env["FDBASE_TOKEN_FILE"] = tokenPath
	env["FDBASE_RUN_ID"] = runID

	spaceSlug := strings.TrimSpace(req.Conversation.SpaceSlug)
	if spaceSlug == "" {
		spaceSlug = strings.TrimSpace(req.SpaceID)
	}
	if spaceSlug != "" {
		env["FDBASE_SPACE_SLUG"] = spaceSlug
	}

	for k, v := range r.cfg.ExtraEnv {
		env[k] = v
	}

	// Defense-in-depth re-check on final map.
	for k := range env {
		if isForbiddenChildEnvKey(k) {
			return nil, fmt.Errorf("%w: %s", drivers.ErrForbiddenEnvVar, k)
		}
	}

	return env, nil
}

func validateExtraEnv(extra map[string]string) error {
	for k := range extra {
		trimmed := strings.TrimSpace(k)
		if trimmed == "" || strings.ContainsAny(trimmed, "= \t\r\n\x00") {
			return fmt.Errorf("%w: invalid extra env key %q", ErrInvalid, k)
		}
		if isForbiddenChildEnvKey(trimmed) {
			return fmt.Errorf("%w: %s", drivers.ErrForbiddenEnvVar, k)
		}
	}
	return nil
}

func isForbiddenChildEnvKey(key string) bool {
	upper := strings.ToUpper(strings.TrimSpace(key))
	if upper == "" {
		return false
	}
	if _, banned := piForbiddenExactEnvKeys[upper]; banned {
		return true
	}
	for _, suffix := range piForbiddenEnvSuffixes {
		if strings.HasSuffix(upper, suffix) {
			return true
		}
	}
	return false
}

func sanitizeRunTokenFilename(runID string) string {
	var b strings.Builder
	b.Grow(len(runID))
	for i := 0; i < len(runID); i++ {
		ch := runID[i]
		if (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '-' || ch == '_' {
			b.WriteByte(ch)
		} else {
			b.WriteByte('_')
		}
		if b.Len() >= 64 {
			break
		}
	}
	out := strings.Trim(b.String(), "_-")
	if out == "" {
		return uuid.NewString()
	}
	return out
}

// writeEphemeralTokenFile atomically writes token to path with 0750 dir / 0640 file permissions
// (create temp -> chmod 0640 -> optional chgrp agentGID -> write -> fsync -> close -> atomic rename)
// so fdbased (UID 10001) owns the file while fdbase-agent (GID 10002) can read it and others cannot.
func writeEphemeralTokenFile(path, token string, agentGID int) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return fmt.Errorf("create token dir: %w", err)
	}

	tmp, err := os.CreateTemp(dir, ".run-token-*")
	if err != nil {
		return fmt.Errorf("create temp token file: %w", err)
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			scrubAndRemoveTokenFile(tmpPath)
		}
	}()

	if err := tmp.Chmod(0o640); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("chmod temp token file: %w", err)
	}
	if _, err := tmp.WriteString(token); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("write temp token file: %w", err)
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return fmt.Errorf("sync temp token file: %w", err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("close temp token file: %w", err)
	}
	if err := os.Chmod(tmpPath, 0o640); err != nil {
		return fmt.Errorf("enforce 0640 on temp token file: %w", err)
	}
	if agentGID > 0 {
		// Best-effort group alignment for dual-UID Linux hosts; unprivileged dev hosts may return EPERM.
		_ = os.Chown(tmpPath, -1, agentGID)
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return fmt.Errorf("atomic rename token file: %w", err)
	}
	cleanup = false
	return nil
}

// scrubAndRemoveTokenFile overwrites the token file with zero bytes, syncs, and removes it.
func scrubAndRemoveTokenFile(path string) {
	if strings.TrimSpace(path) == "" {
		return
	}
	if f, err := os.OpenFile(path, os.O_WRONLY, 0); err == nil {
		size := int64(64)
		if info, sErr := f.Stat(); sErr == nil && info.Size() > 0 {
			size = info.Size()
		}
		if size > 1<<20 {
			size = 1 << 20
		}
		zeros := make([]byte, size)
		_, _ = f.WriteAt(zeros, 0)
		_ = f.Sync()
		_ = f.Close()
	}
	_ = os.Remove(path)
}

func shellSingleQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'"'"'`) + "'"
}

// writeEphemeralPiAgentDir creates an isolated 0750 pi --agent-dir containing 0640 models.json
// and settings.json routed exclusively to the local FDBase gateway via the 0640 RunToken file.
// This ensures real `pi` (running as fdbase-agent GID 10002) can read its ephemeral config while
// never reading host ~/.pi/agent credentials and never seeing upstream API keys.
func writeEphemeralPiAgentDir(agentDir, gatewayURL, tokenPath, modelAlias string, agentGID int) error {
	if err := os.MkdirAll(agentDir, 0o750); err != nil {
		return fmt.Errorf("create pi agent dir: %w", err)
	}
	if err := os.Chmod(agentDir, 0o750); err != nil {
		return fmt.Errorf("chmod pi agent dir: %w", err)
	}
	if agentGID > 0 {
		_ = os.Chown(agentDir, -1, agentGID)
	}

	effectiveModel := strings.TrimSpace(modelAlias)
	if effectiveModel == "" {
		effectiveModel = "default"
	}

	modelEntry := func(id string) map[string]any {
		return map[string]any{
			"id":            id,
			"name":          id,
			"api":           "openai-completions",
			"reasoning":     true,
			"input":         []string{"text", "image"},
			"contextWindow": 128000,
			"maxTokens":     16384,
		}
	}
	models := []map[string]any{modelEntry(effectiveModel)}
	if effectiveModel != "default" {
		models = append(models, modelEntry("default"))
	}

	modelsDoc := map[string]any{
		"providers": map[string]any{
			"fdbase": map[string]any{
				"name":    "FDBase Control-Plane Gateway",
				"baseUrl": strings.TrimRight(strings.TrimSpace(gatewayURL), "/"),
				"api":     "openai-completions",
				"apiKey":  "!cat " + shellSingleQuote(tokenPath),
				"models":  models,
			},
		},
	}
	modelsRaw, err := json.Marshal(modelsDoc)
	if err != nil {
		return fmt.Errorf("marshal pi models.json: %w", err)
	}
	modelsPath := filepath.Join(agentDir, "models.json")
	if err := os.WriteFile(modelsPath, modelsRaw, 0o640); err != nil {
		return fmt.Errorf("write pi models.json: %w", err)
	}
	if err := os.Chmod(modelsPath, 0o640); err != nil {
		return fmt.Errorf("chmod pi models.json: %w", err)
	}
	if agentGID > 0 {
		_ = os.Chown(modelsPath, -1, agentGID)
	}

	settingsDoc := map[string]any{
		"defaultProvider": "fdbase",
		"defaultModel":    effectiveModel,
	}
	settingsRaw, err := json.Marshal(settingsDoc)
	if err != nil {
		return fmt.Errorf("marshal pi settings.json: %w", err)
	}
	settingsPath := filepath.Join(agentDir, "settings.json")
	if err := os.WriteFile(settingsPath, settingsRaw, 0o640); err != nil {
		return fmt.Errorf("write pi settings.json: %w", err)
	}
	if err := os.Chmod(settingsPath, 0o640); err != nil {
		return fmt.Errorf("chmod pi settings.json: %w", err)
	}
	if agentGID > 0 {
		_ = os.Chown(settingsPath, -1, agentGID)
	}

	return nil
}

type piStreamState struct {
	emit func(RunEvent)

	content   strings.Builder
	toolCalls []piTrackedToolCall
	toolIndex map[string]int

	tokenUsage json.RawMessage
	citations  json.RawMessage

	done        bool
	aborted     bool
	protocolErr error
	readErr     error
}

func (s *piStreamState) handleFrame(raw []byte) {
	var env struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(raw, &env); err != nil {
		return
	}

	switch env.Type {
	case "response":
		var resp struct {
			Command string `json:"command"`
			Success bool   `json:"success"`
			Error   string `json:"error"`
		}
		if json.Unmarshal(raw, &resp) == nil && !resp.Success {
			msg := strings.TrimSpace(resp.Error)
			if msg == "" {
				msg = "command rejected"
			}
			s.protocolErr = fmt.Errorf("conversations: pi rpc %s rejected: %s", resp.Command, msg)
		}

	case "agent_start":
		s.emit(RunEvent{
			Type:    RunEventStatus,
			Payload: json.RawMessage(`{"status":"running"}`),
		})

	case "thinking_delta":
		var ev struct {
			Delta string `json:"delta"`
			Text  string `json:"text"`
		}
		if json.Unmarshal(raw, &ev) != nil {
			return
		}
		delta := ev.Delta
		if delta == "" {
			delta = ev.Text
		}
		if delta != "" {
			s.emit(RunEvent{
				Type:  RunEventThinkingDelta,
				Delta: delta,
			})
		}

	case "text_delta":
		var ev struct {
			Delta string `json:"delta"`
			Text  string `json:"text"`
		}
		if json.Unmarshal(raw, &ev) != nil {
			return
		}
		delta := ev.Delta
		if delta == "" {
			delta = ev.Text
		}
		if delta != "" {
			s.content.WriteString(delta)
			s.emit(RunEvent{
				Type:  RunEventTextDelta,
				Delta: delta,
			})
		}

	case "message_update":
		var ev struct {
			AssistantMessageEvent struct {
				Type    string `json:"type"`
				Delta   string `json:"delta"`
				Content string `json:"content"`
			} `json:"assistantMessageEvent"`
		}
		if json.Unmarshal(raw, &ev) != nil {
			return
		}
		switch ev.AssistantMessageEvent.Type {
		case "thinking_delta":
			if ev.AssistantMessageEvent.Delta != "" {
				s.emit(RunEvent{
					Type:  RunEventThinkingDelta,
					Delta: ev.AssistantMessageEvent.Delta,
				})
			}
		case "text_delta":
			if ev.AssistantMessageEvent.Delta != "" {
				s.content.WriteString(ev.AssistantMessageEvent.Delta)
				s.emit(RunEvent{
					Type:  RunEventTextDelta,
					Delta: ev.AssistantMessageEvent.Delta,
				})
			}
		case "text_end":
			if ev.AssistantMessageEvent.Content != "" && s.content.Len() == 0 {
				s.content.WriteString(ev.AssistantMessageEvent.Content)
			}
		}

	case "tool_start", "tool_execution_start":
		var ev struct {
			ToolCallID      string          `json:"tool_call_id"`
			ToolCallIDCamel string          `json:"toolCallId"`
			ToolName        string          `json:"tool_name"`
			ToolNameCamel   string          `json:"toolName"`
			Args            json.RawMessage `json:"args"`
			Payload         json.RawMessage `json:"payload"`
		}
		if json.Unmarshal(raw, &ev) != nil {
			return
		}
		callID := defaultIfEmpty(ev.ToolCallID, ev.ToolCallIDCamel)
		toolName := defaultIfEmpty(ev.ToolName, ev.ToolNameCamel)
		args := ev.Args
		if len(args) == 0 {
			args = ev.Payload
		}
		tc := piTrackedToolCall{
			ToolCallID: callID,
			ToolName:   toolName,
			Args:       cloneRawJSON(args),
			Status:     "running",
		}
		if callID != "" {
			s.toolIndex[callID] = len(s.toolCalls)
		}
		s.toolCalls = append(s.toolCalls, tc)
		s.emit(RunEvent{
			Type:       RunEventToolStart,
			ToolCallID: callID,
			ToolName:   toolName,
			Payload:    cloneRawJSON(args),
		})

	case "tool_update", "tool_execution_update":
		var ev struct {
			ToolCallID      string          `json:"tool_call_id"`
			ToolCallIDCamel string          `json:"toolCallId"`
			ToolName        string          `json:"tool_name"`
			ToolNameCamel   string          `json:"toolName"`
			PartialResult   json.RawMessage `json:"partial_result"`
			PartialCamel    json.RawMessage `json:"partialResult"`
			Payload         json.RawMessage `json:"payload"`
		}
		if json.Unmarshal(raw, &ev) != nil {
			return
		}
		callID := defaultIfEmpty(ev.ToolCallID, ev.ToolCallIDCamel)
		toolName := defaultIfEmpty(ev.ToolName, ev.ToolNameCamel)
		payload := ev.PartialResult
		if len(payload) == 0 {
			payload = ev.PartialCamel
		}
		if len(payload) == 0 {
			payload = ev.Payload
		}
		s.emit(RunEvent{
			Type:       RunEventToolUpdate,
			ToolCallID: callID,
			ToolName:   toolName,
			Payload:    cloneRawJSON(payload),
		})

	case "tool_end", "tool_execution_end":
		var ev struct {
			ToolCallID      string          `json:"tool_call_id"`
			ToolCallIDCamel string          `json:"toolCallId"`
			ToolName        string          `json:"tool_name"`
			ToolNameCamel   string          `json:"toolName"`
			Result          json.RawMessage `json:"result"`
			Payload         json.RawMessage `json:"payload"`
			IsError         bool            `json:"is_error"`
			IsErrorCamel    bool            `json:"isError"`
			DurationMs      int64           `json:"duration_ms"`
			DurationCamel   int64           `json:"durationMs"`
		}
		if json.Unmarshal(raw, &ev) != nil {
			return
		}
		callID := defaultIfEmpty(ev.ToolCallID, ev.ToolCallIDCamel)
		toolName := defaultIfEmpty(ev.ToolName, ev.ToolNameCamel)
		result := ev.Result
		if len(result) == 0 {
			result = ev.Payload
		}
		isErr := ev.IsError || ev.IsErrorCamel
		durMs := ev.DurationMs
		if durMs == 0 {
			durMs = ev.DurationCamel
		}
		status := "done"
		if isErr {
			status = "error"
		}
		if idx, ok := s.toolIndex[callID]; ok && callID != "" && idx < len(s.toolCalls) {
			s.toolCalls[idx].Result = cloneRawJSON(result)
			s.toolCalls[idx].Status = status
			s.toolCalls[idx].IsError = isErr
			s.toolCalls[idx].DurationMs = durMs
		} else {
			s.toolCalls = append(s.toolCalls, piTrackedToolCall{
				ToolCallID: callID,
				ToolName:   toolName,
				Result:     cloneRawJSON(result),
				Status:     status,
				IsError:    isErr,
				DurationMs: durMs,
			})
		}
		s.emit(RunEvent{
			Type:       RunEventToolEnd,
			ToolCallID: callID,
			ToolName:   toolName,
			Payload: FormatJSON(map[string]any{
				"result":      cloneRawJSON(result),
				"is_error":    isErr,
				"duration_ms": durMs,
			}),
		})

	case "usage":
		usageRaw := extractUsagePayload(raw)
		if len(usageRaw) > 0 {
			s.tokenUsage = usageRaw
			s.emit(RunEvent{
				Type:    RunEventUsage,
				Payload: cloneRawJSON(usageRaw),
			})
		}

	case "status":
		s.emit(RunEvent{
			Type:    RunEventStatus,
			Payload: cloneRawJSON(raw),
		})

	case "message_end":
		var ev struct {
			Message struct {
				Role         string          `json:"role"`
				ErrorMessage string          `json:"errorMessage"`
				StopReason   string          `json:"stopReason"`
				Usage        json.RawMessage `json:"usage"`
				Content      []struct {
					Type string `json:"type"`
					Text string `json:"text"`
				} `json:"content"`
			} `json:"message"`
		}
		if json.Unmarshal(raw, &ev) != nil || ev.Message.Role != "assistant" {
			return
		}
		if s.content.Len() == 0 && len(ev.Message.Content) > 0 {
			for _, blk := range ev.Message.Content {
				if blk.Type == "text" && blk.Text != "" {
					s.content.WriteString(blk.Text)
				}
			}
		}
		if len(ev.Message.Usage) > 0 && string(ev.Message.Usage) != "null" {
			s.tokenUsage = cloneRawJSON(ev.Message.Usage)
			s.emit(RunEvent{
				Type:    RunEventUsage,
				Payload: cloneRawJSON(ev.Message.Usage),
			})
		}
		if ev.Message.StopReason == "aborted" {
			s.aborted = true
		} else if msg := strings.TrimSpace(ev.Message.ErrorMessage); msg != "" {
			s.protocolErr = fmt.Errorf("conversations: pi rpc error: %s", msg)
		} else if ev.Message.StopReason == "error" {
			s.protocolErr = errors.New("conversations: pi rpc error: assistant turn ended with stopReason=error")
		}

	case "done":
		var ev struct {
			Content   string          `json:"content"`
			Usage     json.RawMessage `json:"usage"`
			Citations json.RawMessage `json:"citations"`
		}
		if json.Unmarshal(raw, &ev) == nil {
			if ev.Content != "" && s.content.Len() == 0 {
				s.content.WriteString(ev.Content)
			}
			if len(ev.Usage) > 0 && string(ev.Usage) != "null" {
				s.tokenUsage = cloneRawJSON(ev.Usage)
			}
			if len(ev.Citations) > 0 && string(ev.Citations) != "null" {
				s.citations = cloneRawJSON(ev.Citations)
			}
		}
		s.done = true

	case "agent_end":
		if !s.aborted && s.protocolErr == nil {
			s.done = true
		}

	case "agent_settled":
		var ev struct {
			Aborted bool `json:"aborted"`
		}
		_ = json.Unmarshal(raw, &ev)
		if ev.Aborted {
			s.aborted = true
		} else {
			s.done = true
		}

	case "error":
		var ev struct {
			Error   string `json:"error"`
			Message string `json:"message"`
		}
		_ = json.Unmarshal(raw, &ev)
		msg := strings.TrimSpace(defaultIfEmpty(ev.Error, ev.Message))
		if msg == "" {
			msg = "unknown pi rpc error"
		}
		s.protocolErr = fmt.Errorf("conversations: pi rpc error: %s", msg)
	}
}

func (s *piStreamState) buildResult(sessionDir string) RunResult {
	res := RunResult{
		ContentMD:  s.content.String(),
		TokenUsage: cloneRawJSON(s.tokenUsage),
		Citations:  cloneRawJSON(s.citations),
		SessionDir: sessionDir,
	}
	if len(s.toolCalls) > 0 {
		res.ToolMeta = FormatJSON(s.toolCalls)
	}
	return res
}

func extractUsagePayload(raw []byte) json.RawMessage {
	var wrapper struct {
		Usage json.RawMessage `json:"usage"`
	}
	if json.Unmarshal(raw, &wrapper) == nil && len(wrapper.Usage) > 0 && string(wrapper.Usage) != "null" {
		return cloneRawJSON(wrapper.Usage)
	}
	var fields map[string]any
	if json.Unmarshal(raw, &fields) != nil {
		return nil
	}
	delete(fields, "type")
	if len(fields) == 0 {
		return nil
	}
	return FormatJSON(fields)
}

func cloneRawJSON(raw json.RawMessage) json.RawMessage {
	if len(raw) == 0 {
		return nil
	}
	out := make(json.RawMessage, len(raw))
	copy(out, raw)
	return out
}

type boundedBuffer struct {
	mu  sync.Mutex
	max int
	buf bytes.Buffer
}

func newBoundedBuffer(max int) *boundedBuffer {
	return &boundedBuffer{max: max}
}

func (b *boundedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.buf.Len() < b.max {
		rem := b.max - b.buf.Len()
		if len(p) > rem {
			_, _ = b.buf.Write(p[:rem])
		} else {
			_, _ = b.buf.Write(p)
		}
	}
	return len(p), nil
}

func (b *boundedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}
