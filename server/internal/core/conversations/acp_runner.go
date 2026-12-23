package conversations

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	acp "github.com/coder/acp-go-sdk"
	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
)

const (
	defaultACPInitTimeout = 15 * time.Second
	defaultACPStopWait    = 250 * time.Millisecond
	maxACPStepStderrBytes = 16 * 1024
)

// ACPMCPServerConfig describes an MCP server injected into an ACP agent during `session/new`.
type ACPMCPServerConfig struct {
	Name    string            `json:"name"`
	Type    string            `json:"type,omitempty"` // "http" | "sse" | "stdio"
	URL     string            `json:"url,omitempty"`
	Command string            `json:"command,omitempty"`
	Args    []string          `json:"args,omitempty"`
	Headers map[string]string `json:"headers,omitempty"`
}

// LocalCLIAgentSpec defines a compliance-vetted host CLI agent in the strict discovery allowlist.
type LocalCLIAgentSpec struct {
	ID                string
	Engine            string
	DisplayName       string
	Binary            string
	ACPArgs           []string
	VersionArgs       []string
	Protocol          string
	BillingMode       string
	SupportsLocalOnly bool
	Tools             []string
}

// DefaultLocalCLIAgentSpecs is the frozen allowlist of 9 host CLI agents supported for
// zero-credential read-only discovery and allowlisted ACP execution.
var DefaultLocalCLIAgentSpecs = []LocalCLIAgentSpec{
	{
		ID:                "pi",
		Engine:            "pi",
		DisplayName:       "Pi Coding Agent",
		Binary:            "pi",
		ACPArgs:           []string{"--mode", "rpc"},
		VersionArgs:       []string{"--version"},
		Protocol:          "pi-rpc",
		BillingMode:       BillingModeBYOK,
		SupportsLocalOnly: true,
		Tools:             []string{"read", "write", "edit", "bash"},
	},
	{
		ID:                "opencode",
		Engine:            "acp:opencode",
		DisplayName:       "OpenCode",
		Binary:            "opencode",
		ACPArgs:           []string{"acp"},
		VersionArgs:       []string{"--version"},
		Protocol:          "acp-stdio",
		BillingMode:       BillingModeBYOK,
		SupportsLocalOnly: false,
	},
	{
		ID:                "goose",
		Engine:            "acp:goose",
		DisplayName:       "Goose",
		Binary:            "goose",
		ACPArgs:           []string{"acp"},
		VersionArgs:       []string{"--version"},
		Protocol:          "acp-stdio",
		BillingMode:       BillingModeBYOK,
		SupportsLocalOnly: false,
	},
	{
		ID:                "dsh",
		Engine:            "acp:dsh",
		DisplayName:       "DeepSeek Harness",
		Binary:            "dsh",
		ACPArgs:           []string{"--profile", "acp"},
		VersionArgs:       []string{"--version"},
		Protocol:          "acp-stdio",
		BillingMode:       BillingModeBYOK,
		SupportsLocalOnly: false,
	},
	{
		ID:                "codex",
		Engine:            "acp:codex",
		DisplayName:       "OpenAI Codex CLI",
		Binary:            "codex",
		ACPArgs:           []string{"app-server", "--listen", "stdio://"},
		VersionArgs:       []string{"--version"},
		Protocol:          "codex-app-server",
		BillingMode:       BillingModeBYOS,
		SupportsLocalOnly: false,
	},
	{
		ID:                "claude",
		Engine:            "acp:claude",
		DisplayName:       "Claude Code CLI",
		Binary:            "claude",
		ACPArgs:           []string{},
		VersionArgs:       []string{"--version"},
		Protocol:          "acp-stdio",
		BillingMode:       BillingModeBYOK,
		SupportsLocalOnly: false,
	},
	{
		ID:                "gemini",
		Engine:            "acp:gemini",
		DisplayName:       "Gemini CLI",
		Binary:            "gemini",
		ACPArgs:           []string{"--acp"},
		VersionArgs:       []string{"--version"},
		Protocol:          "acp-stdio",
		BillingMode:       BillingModeBYOS,
		SupportsLocalOnly: false,
	},
	{
		ID:                "qwen",
		Engine:            "acp:qwen",
		DisplayName:       "Qwen Code",
		Binary:            "qwen",
		ACPArgs:           []string{"--acp"},
		VersionArgs:       []string{"--version"},
		Protocol:          "acp-stdio",
		BillingMode:       BillingModeBYOS,
		SupportsLocalOnly: false,
	},
	{
		ID:                "agy",
		Engine:            "acp:agy",
		DisplayName:       "Antigravity CLI",
		Binary:            "agy",
		ACPArgs:           []string{"acp"},
		VersionArgs:       []string{"--version"},
		Protocol:          "acp-stdio",
		BillingMode:       BillingModeBYOS,
		SupportsLocalOnly: false,
	},
}

// ACPRunnerConfig configures an ACP JSON-RPC 2.0 over stdio driver backed by github.com/coder/acp-go-sdk.
type ACPRunnerConfig struct {
	Driver            drivers.RuntimeDriver
	Engine            string // e.g. "acp:opencode", "acp:dsh", "acp:goose"
	DisplayName       string
	Binary            string
	Args              []string
	AllowedBinaries   []string // Optional override/extension of the strict CLI binary allowlist (e.g. test helper binary).
	ExtraEnv          map[string]string
	DefaultWorkDir    string
	WorkDirResolver   func(req RunRequest) string
	MCPServers        []ACPMCPServerConfig
	BillingMode       string // Defaults to BillingModeBYOK
	SupportsLocalOnly bool   // Defaults to false; set true ONLY when traffic never leaves local/private boundary.
	HITLApproval      HITLApprovalFunc
	HITLTimeout       time.Duration // Hard ceiling for permission callback; defaults to 5m (capped at 5m).
	InitTimeout       time.Duration // Handshake timeout; defaults to 15s.
	AgentUID          int
	AgentGID          int
	RequireDualUID    bool
	ChildOOMScoreAdj  int
	DefaultMemoryMB   int
}

// ACPRunner implements AgentRunner using the official github.com/coder/acp-go-sdk client
// connection over NDJSON stdio (initialize -> session/new -> session/prompt -> session/update
// & session/request_permission -> session/cancel + KillTree).
type ACPRunner struct {
	cfg ACPRunnerConfig
}

var _ AgentRunner = (*ACPRunner)(nil)

// NewACPRunner validates cfg against binary allowlist and secret-env rules and returns an ACPRunner.
func NewACPRunner(cfg ACPRunnerConfig) (*ACPRunner, error) {
	if err := validateACPExtraEnv(cfg.ExtraEnv); err != nil {
		return nil, err
	}
	cfg.Binary = strings.TrimSpace(cfg.Binary)
	if cfg.Binary == "" {
		return nil, fmt.Errorf("%w: acp binary is required", ErrInvalid)
	}
	if !isAllowedACPBinary(cfg.Binary, cfg.AllowedBinaries) {
		return nil, fmt.Errorf("%w: acp binary %q is not in the allowlist", ErrInvalid, cfg.Binary)
	}
	cfg.Engine = normalizeEngineName(cfg.Engine)
	if cfg.Engine == "" {
		base := strings.ToLower(strings.TrimSuffix(filepath.Base(cfg.Binary), filepath.Ext(cfg.Binary)))
		cfg.Engine = "acp:" + base
	}
	if strings.TrimSpace(cfg.DisplayName) == "" {
		cfg.DisplayName = cfg.Engine
	}
	if strings.TrimSpace(cfg.BillingMode) == "" {
		cfg.BillingMode = BillingModeBYOK
	}
	if cfg.Driver == nil {
		cfg.Driver = drivers.NewProcessRuntime(cfg.AgentUID, cfg.AgentGID)
	}
	if cfg.ChildOOMScoreAdj == 0 {
		cfg.ChildOOMScoreAdj = drivers.DefaultChildOOMScoreAdj
	}
	if cfg.ChildOOMScoreAdj < 0 || cfg.ChildOOMScoreAdj > 1000 {
		return nil, fmt.Errorf("%w: child_oom_score_adj=%d must be within [0, 1000]", ErrInvalid, cfg.ChildOOMScoreAdj)
	}
	if cfg.HITLTimeout <= 0 || cfg.HITLTimeout > DefaultACPHITLTimeout {
		cfg.HITLTimeout = DefaultACPHITLTimeout
	}
	if cfg.InitTimeout <= 0 {
		cfg.InitTimeout = defaultACPInitTimeout
	}
	cfg.Args = append([]string(nil), cfg.Args...)
	cfg.AllowedBinaries = append([]string(nil), cfg.AllowedBinaries...)
	cfg.MCPServers = append([]ACPMCPServerConfig(nil), cfg.MCPServers...)
	if len(cfg.ExtraEnv) > 0 {
		cp := make(map[string]string, len(cfg.ExtraEnv))
		for k, v := range cfg.ExtraEnv {
			cp[k] = v
		}
		cfg.ExtraEnv = cp
	}
	return &ACPRunner{cfg: cfg}, nil
}

// Engine returns the canonical engine identifier for this ACP runner (e.g. "acp:opencode").
func (r *ACPRunner) Engine() string {
	if r == nil {
		return ""
	}
	return r.cfg.Engine
}

// Capabilities returns the declared capability profile of this ACP runner.
func (r *ACPRunner) Capabilities() RunnerCapabilities {
	locality := LocalityServerProcess
	if r != nil && r.cfg.Driver != nil && r.cfg.Driver.Capabilities().SupportsContainerIsolation {
		locality = LocalityServerContainer
	}
	return RunnerCapabilities{
		Engine:            r.cfg.Engine,
		DisplayName:       r.cfg.DisplayName,
		Protocol:          "acp-stdio",
		BillingMode:       r.cfg.BillingMode,
		SupportsStreaming: true,
		SupportsSteer:     false,
		SupportsFork:      false,
		SupportsHITL:      true,
		SupportsLocalOnly: r.cfg.SupportsLocalOnly,
		Locality:          locality,
	}
}

// Probe checks binary presence and CLI version using a scrubbed PATH-only environment.
func (r *ACPRunner) Probe(ctx context.Context) ProbeResult {
	caps := r.Capabilities()
	if r == nil {
		return ProbeResult{Available: false, Error: "acp runner is nil", Caps: caps}
	}
	resolved, err := exec.LookPath(r.cfg.Binary)
	if err != nil {
		return ProbeResult{
			Available: false,
			Binary:    r.cfg.Binary,
			Error:     fmt.Sprintf("binary %q not found in PATH", r.cfg.Binary),
			Caps:      caps,
		}
	}
	ver, verErr := probeBinaryVersion(ctx, resolved, []string{"--version"})
	res := ProbeResult{
		Available: true,
		AuthReady: true,
		Version:   ver,
		Binary:    resolved,
		Caps:      caps,
	}
	if verErr != nil {
		res.Error = verErr.Error()
	}
	return res
}

// DiscoverLocalCLIAgents probes the 9 allowlisted host CLI agents with short timeouts
// and scrubbed minimal environments. It NEVER reads or uploads any OAuth/API credentials.
func DiscoverLocalCLIAgents(ctx context.Context) []ProbeResult {
	if ctx == nil {
		ctx = context.Background()
	}
	results := make([]ProbeResult, len(DefaultLocalCLIAgentSpecs))
	var wg sync.WaitGroup
	for i, spec := range DefaultLocalCLIAgentSpecs {
		wg.Add(1)
		go func(idx int, s LocalCLIAgentSpec) {
			defer wg.Done()
			caps := RunnerCapabilities{
				Engine:            s.Engine,
				DisplayName:       s.DisplayName,
				Protocol:          s.Protocol,
				BillingMode:       s.BillingMode,
				SupportsStreaming: true,
				SupportsSteer:     s.ID == "pi",
				SupportsFork:      s.ID == "pi",
				SupportsHITL:      s.Protocol == "acp-stdio",
				SupportsLocalOnly: s.SupportsLocalOnly,
				Locality:          LocalityServerProcess,
				Tools:             append([]string(nil), s.Tools...),
			}
			resolved, err := exec.LookPath(s.Binary)
			if err != nil {
				results[idx] = ProbeResult{
					Available: false,
					AuthReady: false,
					Binary:    s.Binary,
					Caps:      caps,
				}
				return
			}
			ver, verErr := probeBinaryVersion(ctx, resolved, s.VersionArgs)
			pr := ProbeResult{
				Available: true,
				AuthReady: false, // Read-only probe never inspects OAuth/API secrets.
				Version:   ver,
				Binary:    resolved,
				Caps:      caps,
			}
			if verErr != nil {
				pr.Error = verErr.Error()
			}
			results[idx] = pr
		}(i, spec)
	}
	wg.Wait()
	return results
}

type acpSession struct {
	runner    *ACPRunner
	runCtx    context.Context
	req       RunRequest
	runID     string
	emit      func(RunEvent)
	approve   HITLApprovalFunc
	sessionID atomic.Value // acp.SessionId

	stateMu    sync.Mutex
	content    strings.Builder
	toolCalls  []piTrackedToolCall
	tokenUsage json.RawMessage
}

var _ acp.Client = (*acpSession)(nil)

// Run executes a single turn over JSON-RPC 2.0 ACP stdio with strict local_only enforcement,
// process isolation via drivers.RuntimeDriver, HITL permission callbacks with 5m auto-deny,
// and process-group KillTree cancellation.
func (r *ACPRunner) Run(ctx context.Context, req RunRequest, emit func(RunEvent)) (RunResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return RunResult{}, err
	}
	if r == nil {
		return RunResult{}, ErrRunnerUnavailable
	}
	if resolveEffectiveSpacePolicy(ctx, req) == SpaceModelPolicyLocalOnly && !r.Capabilities().SupportsLocalOnly {
		return RunResult{}, fmt.Errorf("%w: acp engine %q is blocked in local_only space", ErrLocalOnlyViolation, r.cfg.Engine)
	}
	if emit == nil {
		emit = func(RunEvent) {}
	}

	runID := strings.TrimSpace(req.Run.ID)
	if runID == "" {
		runID = uuid.NewString()
	}

	workDir := r.resolveWorkDir(req)
	envWhitelist, err := r.buildEnvWhitelist(req, runID)
	if err != nil {
		return RunResult{}, err
	}

	procCfg := drivers.DefaultProcessConfig(r.cfg.Binary, append([]string(nil), r.cfg.Args...), workDir)
	procCfg.EnvWhitelist = envWhitelist
	procCfg.AgentUID = r.cfg.AgentUID
	procCfg.AgentGID = r.cfg.AgentGID
	procCfg.RequireDualUID = r.cfg.RequireDualUID
	procCfg.ChildOOMScoreAdj = r.cfg.ChildOOMScoreAdj
	procCfg.MemoryLimitMB = r.cfg.DefaultMemoryMB
	procCfg.Setpgid = true

	spawnCtx, cancelSpawn := context.WithCancel(context.Background())
	defer cancelSpawn()
	handle, err := r.cfg.Driver.Spawn(spawnCtx, procCfg)
	if err != nil {
		if ctx.Err() != nil {
			return RunResult{}, ctx.Err()
		}
		return RunResult{}, fmt.Errorf("conversations: spawn acp process %q: %w", r.cfg.Engine, err)
	}

	sess := &acpSession{
		runner:  r,
		runCtx:  ctx,
		req:     req,
		runID:   runID,
		emit:    emit,
		approve: resolveHITLApproval(ctx, req, r.cfg.HITLApproval),
	}

	conn := acp.NewClientSideConnection(sess, handle.Stdin(), handle.Stdout())
	conn.SetLogger(slog.New(slog.DiscardHandler))

	var (
		canceledByCtx atomic.Bool
		killOnce      sync.Once
		runDone       = make(chan struct{})
		stderrBuf     = newBoundedBuffer(maxACPStepStderrBytes)
		stderrWG      sync.WaitGroup
	)
	stderrWG.Add(1)
	go func() {
		defer stderrWG.Done()
		_, _ = io.Copy(stderrBuf, handle.Stderr())
	}()

	terminateTree := func() {
		killOnce.Do(func() {
			if sid, ok := sess.sessionID.Load().(acp.SessionId); ok && sid != "" {
				_ = conn.Cancel(context.Background(), acp.CancelNotification{SessionId: sid})
			}
			_ = handle.KillTree()
			_ = handle.Stdin().Close()
			cancelSpawn()
		})
	}

	go func() {
		select {
		case <-ctx.Done():
			canceledByCtx.Store(true)
			terminateTree()
		case <-runDone:
		}
	}()

	abortCleanup := func() {
		close(runDone)
		terminateTree()
		<-conn.Done()
		stderrWG.Wait()
		_ = handle.Wait()
	}

	// Step 1: ACP initialize handshake.
	initCtx, initCancel := context.WithTimeout(ctx, r.cfg.InitTimeout)
	_, err = conn.Initialize(initCtx, acp.InitializeRequest{
		ProtocolVersion: acp.ProtocolVersionNumber,
		ClientInfo: &acp.Implementation{
			Name:    "fdbase",
			Version: "0.2.0",
		},
		ClientCapabilities: acp.ClientCapabilities{
			Fs: acp.FileSystemCapabilities{
				ReadTextFile:  false,
				WriteTextFile: false,
			},
		},
	})
	initCancel()
	if err != nil {
		abortCleanup()
		if canceledByCtx.Load() || ctx.Err() != nil {
			return RunResult{}, ctx.Err()
		}
		return RunResult{}, fmt.Errorf("conversations: acp initialize failed: %w%s", err, formatStderrSuffix(stderrBuf.String()))
	}

	// Step 2: ACP session/new.
	newCtx, newCancel := context.WithTimeout(ctx, r.cfg.InitTimeout)
	newResp, err := conn.NewSession(newCtx, acp.NewSessionRequest{
		Cwd:        workDir,
		McpServers: toACPMCPServers(r.cfg.MCPServers),
	})
	newCancel()
	if err != nil {
		abortCleanup()
		if canceledByCtx.Load() || ctx.Err() != nil {
			return RunResult{}, ctx.Err()
		}
		return RunResult{}, fmt.Errorf("conversations: acp session/new failed: %w%s", err, formatStderrSuffix(stderrBuf.String()))
	}

	sessionID := acp.SessionId(strings.TrimSpace(string(newResp.SessionId)))
	if sessionID == "" {
		sessionID = acp.SessionId(runID)
	}
	sess.sessionID.Store(sessionID)

	// Step 3: ACP session/prompt (streams session/update & handles session/request_permission).
	promptText := req.UserMessage.ContentMD
	if header := BuildCompactPersonaSkillsHeader(req.AgentPolicy, nil); header != "" {
		promptText = header + "\n\n---\n\n" + promptText
	}
	promptResp, promptErr := conn.Prompt(ctx, acp.PromptRequest{
		SessionId: sessionID,
		Prompt:    []acp.ContentBlock{acp.TextBlock(promptText)},
	})

	// Clean teardown: close stdin and wait briefly before KillTree.
	close(runDone)
	_ = handle.Stdin().Close()
	waitCh := make(chan error, 1)
	go func() {
		<-conn.Done()
		stderrWG.Wait()
		waitCh <- handle.Wait()
	}()

	select {
	case <-waitCh:
	case <-time.After(defaultACPStopWait):
		terminateTree()
		<-waitCh
	}

	if canceledByCtx.Load() || ctx.Err() != nil {
		return RunResult{}, ctx.Err()
	}
	if promptErr != nil {
		return RunResult{}, fmt.Errorf("conversations: acp session/prompt failed: %w%s", promptErr, formatStderrSuffix(stderrBuf.String()))
	}

	return sess.buildResult(promptResp, workDir), nil
}

// SessionUpdate implements acp.Client, mapping ACP session/update notifications to normalized RunEvents.
func (s *acpSession) SessionUpdate(_ context.Context, params acp.SessionNotification) error {
	u := params.Update
	switch {
	case u.AgentMessageChunk != nil:
		if delta := extractACPContentBlockText(u.AgentMessageChunk.Content); delta != "" {
			s.stateMu.Lock()
			s.content.WriteString(delta)
			s.stateMu.Unlock()
			s.emit(RunEvent{Type: RunEventTextDelta, Delta: delta})
		}

	case u.AgentThoughtChunk != nil:
		if delta := extractACPContentBlockText(u.AgentThoughtChunk.Content); delta != "" {
			s.emit(RunEvent{Type: RunEventThinkingDelta, Delta: delta})
		}

	case u.ToolCall != nil:
		tc := u.ToolCall
		callID := string(tc.ToolCallId)
		var toolName string
		if tc.Name != nil {
			toolName = *tc.Name
		}
		name := firstNonEmptyString(tc.Title, toolName, "tool")
		rawPayload, _ := json.Marshal(tc)
		s.stateMu.Lock()
		s.toolCalls = append(s.toolCalls, piTrackedToolCall{
			ToolCallID: callID,
			ToolName:   name,
			Args:       rawPayload,
			Status:     "running",
		})
		s.stateMu.Unlock()
		s.emit(RunEvent{
			Type:       RunEventToolStart,
			ToolCallID: callID,
			ToolName:   name,
			Payload:    rawPayload,
		})

	case u.ToolCallUpdate != nil:
		tu := u.ToolCallUpdate
		callID := string(tu.ToolCallId)
		title, _ := tu.Title.Value()
		toolName, _ := tu.Name.Value()
		name := firstNonEmptyString(title, toolName)
		stVal, _ := tu.Status.Value()
		status := strings.ToLower(string(stVal))
		rawPayload, _ := json.Marshal(tu)

		evType := RunEventToolUpdate
		if status == "completed" || status == "failed" || status == "error" {
			evType = RunEventToolEnd
			s.stateMu.Lock()
			for i := range s.toolCalls {
				if callID != "" && s.toolCalls[i].ToolCallID == callID {
					s.toolCalls[i].Status = defaultIfEmpty(status, "completed")
					s.toolCalls[i].Result = rawPayload
					s.toolCalls[i].IsError = status == "failed" || status == "error"
					break
				}
			}
			s.stateMu.Unlock()
		}
		s.emit(RunEvent{
			Type:       evType,
			ToolCallID: callID,
			ToolName:   name,
			Payload:    rawPayload,
		})

	case u.UsageUpdate != nil:
		rawPayload, _ := json.Marshal(u.UsageUpdate)
		s.stateMu.Lock()
		s.tokenUsage = rawPayload
		s.stateMu.Unlock()
		s.emit(RunEvent{Type: RunEventUsage, Payload: rawPayload})

	default:
		rawPayload, _ := json.Marshal(u)
		s.emit(RunEvent{Type: RunEventStatus, Payload: rawPayload})
	}
	return nil
}

// RequestPermission implements acp.Client, delegating to the configured HITL approval callback
// with a hard ceiling timeout and automatic deny/cancel on timeout or rejection.
func (s *acpSession) RequestPermission(ctx context.Context, params acp.RequestPermissionRequest) (acp.RequestPermissionResponse, error) {
	title, _ := params.ToolCall.Title.Value()
	name, _ := params.ToolCall.Name.Value()
	kind, _ := params.ToolCall.Kind.Value()

	toolName := firstNonEmptyString(name, title, string(kind), "acp_tool")
	summary := firstNonEmptyString(title, name, "Permission requested by ACP agent")

	allowOptionID := acp.PermissionOptionId("allow_once")
	for _, opt := range params.Options {
		if strings.HasPrefix(strings.ToLower(string(opt.Kind)), "allow") {
			if opt.OptionId != "" {
				allowOptionID = opt.OptionId
			}
			break
		}
	}

	if s.approve == nil {
		meta, _ := acp.NewMeta(map[string]any{
			"approved": false,
			"reason":   "no HITL approval handler configured",
		})
		return acp.RequestPermissionResponse{
			Outcome: acp.NewRequestPermissionOutcomeCancelled(),
			Meta:    meta,
		}, nil
	}

	timeout := s.runner.cfg.HITLTimeout
	if timeout <= 0 || timeout > DefaultACPHITLTimeout {
		timeout = DefaultACPHITLTimeout
	}
	parentCtx := s.runCtx
	if parentCtx == nil {
		parentCtx = ctx
	}
	hctx, cancel := context.WithTimeout(parentCtx, timeout)
	defer cancel()

	rawParams, _ := json.Marshal(params)
	hitlReq := HITLPermissionRequest{
		RunID:          s.runID,
		ConversationID: s.req.Conversation.ID,
		SpaceID:        s.req.SpaceID,
		ToolName:       toolName,
		Summary:        summary,
		Payload:        rawParams,
	}

	decisionCh := make(chan struct {
		dec HITLPermissionDecision
		err error
	}, 1)
	go func() {
		dec, err := s.approve(hctx, hitlReq)
		decisionCh <- struct {
			dec HITLPermissionDecision
			err error
		}{dec: dec, err: err}
	}()

	var (
		dec HITLPermissionDecision
		err error
	)
	select {
	case res := <-decisionCh:
		dec, err = res.dec, res.err
	case <-hctx.Done():
		err = ErrHITLTimeout
	case <-ctx.Done():
		err = ctx.Err()
	}

	if err != nil || !dec.Approved {
		reason := dec.Note
		if reason == "" {
			if errors.Is(err, ErrHITLTimeout) || errors.Is(err, context.DeadlineExceeded) {
				reason = "denied (timeout)"
			} else if err != nil {
				reason = err.Error()
			} else {
				reason = "denied by user"
			}
		}
		meta, _ := acp.NewMeta(map[string]any{
			"approved":    false,
			"approval_id": dec.ApprovalID,
			"reason":      reason,
		})
		return acp.RequestPermissionResponse{
			Outcome: acp.NewRequestPermissionOutcomeCancelled(),
			Meta:    meta,
		}, nil
	}

	meta, _ := acp.NewMeta(map[string]any{
		"approved":    true,
		"approval_id": dec.ApprovalID,
		"note":        dec.Note,
	})
	return acp.RequestPermissionResponse{
		Outcome: acp.NewRequestPermissionOutcomeSelected(allowOptionID),
		Meta:    meta,
	}, nil
}

// Unsupported client-side capabilities (not advertised in InitializeRequest.ClientCapabilities).
func (s *acpSession) ReadTextFile(_ context.Context, _ acp.ReadTextFileRequest) (acp.ReadTextFileResponse, error) {
	return acp.ReadTextFileResponse{}, acp.NewMethodNotFound(acp.ClientMethodFsReadTextFile)
}
func (s *acpSession) WriteTextFile(_ context.Context, _ acp.WriteTextFileRequest) (acp.WriteTextFileResponse, error) {
	return acp.WriteTextFileResponse{}, acp.NewMethodNotFound(acp.ClientMethodFsWriteTextFile)
}
func (s *acpSession) CreateTerminal(_ context.Context, _ acp.CreateTerminalRequest) (acp.CreateTerminalResponse, error) {
	return acp.CreateTerminalResponse{}, acp.NewMethodNotFound(acp.ClientMethodTerminalCreate)
}
func (s *acpSession) KillTerminal(_ context.Context, _ acp.KillTerminalRequest) (acp.KillTerminalResponse, error) {
	return acp.KillTerminalResponse{}, acp.NewMethodNotFound(acp.ClientMethodTerminalKill)
}
func (s *acpSession) TerminalOutput(_ context.Context, _ acp.TerminalOutputRequest) (acp.TerminalOutputResponse, error) {
	return acp.TerminalOutputResponse{}, acp.NewMethodNotFound(acp.ClientMethodTerminalOutput)
}
func (s *acpSession) ReleaseTerminal(_ context.Context, _ acp.ReleaseTerminalRequest) (acp.ReleaseTerminalResponse, error) {
	return acp.ReleaseTerminalResponse{}, acp.NewMethodNotFound(acp.ClientMethodTerminalRelease)
}
func (s *acpSession) WaitForTerminalExit(_ context.Context, _ acp.WaitForTerminalExitRequest) (acp.WaitForTerminalExitResponse, error) {
	return acp.WaitForTerminalExitResponse{}, acp.NewMethodNotFound(acp.ClientMethodTerminalWaitForExit)
}
func (s *acpSession) CreateElicitation(_ context.Context, _ acp.CreateElicitationRequest) (acp.CreateElicitationResponse, error) {
	return acp.CreateElicitationResponse{}, acp.NewMethodNotFound(acp.ClientMethodElicitationCreate)
}
func (s *acpSession) CompleteElicitation(_ context.Context, _ acp.CompleteElicitationNotification) error {
	return nil
}

func (s *acpSession) buildResult(promptResp acp.PromptResponse, workDir string) RunResult {
	s.stateMu.Lock()
	content := s.content.String()
	toolCalls := append([]piTrackedToolCall(nil), s.toolCalls...)
	usage := cloneRawJSON(s.tokenUsage)
	s.stateMu.Unlock()

	if len(usage) == 0 && promptResp.Usage != nil {
		if rawUsage, err := json.Marshal(promptResp.Usage); err == nil {
			usage = rawUsage
		}
	}

	res := RunResult{
		ContentMD:  content,
		TokenUsage: usage,
		SessionDir: workDir,
	}
	if len(toolCalls) > 0 {
		res.ToolMeta = FormatJSON(toolCalls)
	}
	return res
}

func (r *ACPRunner) resolveWorkDir(req RunRequest) string {
	if wd := strings.TrimSpace(req.WorkDir); wd != "" {
		return wd
	}
	if r.cfg.WorkDirResolver != nil {
		if wd := strings.TrimSpace(r.cfg.WorkDirResolver(req)); wd != "" {
			return wd
		}
	}
	if wd := strings.TrimSpace(req.Run.SessionDir); wd != "" {
		return wd
	}
	if wd := strings.TrimSpace(r.cfg.DefaultWorkDir); wd != "" {
		return wd
	}
	return os.TempDir()
}

func (r *ACPRunner) buildEnvWhitelist(req RunRequest, runID string) (map[string]string, error) {
	pathVal := os.Getenv("PATH")
	if pathVal == "" {
		pathVal = "/usr/local/bin:/usr/bin:/bin"
	}
	env := map[string]string{
		"PATH":                   pathVal,
		"TERM":                   "dumb",
		"LANG":                   "C.UTF-8",
		"NO_COLOR":               "1",
		"FDBASE_RUN_ID":          runID,
		"FDBASE_SPACE_ID":        req.SpaceID,
		"FDBASE_CONVERSATION_ID": req.Conversation.ID,
	}
	for k, v := range r.cfg.ExtraEnv {
		env[k] = v
	}
	if err := validateACPExtraEnv(env); err != nil {
		return nil, err
	}
	return env, nil
}

func validateACPExtraEnv(env map[string]string) error {
	if err := validateExtraEnv(env); err != nil {
		return err
	}
	for k := range env {
		if strings.EqualFold(strings.TrimSpace(k), "CLAUDE_CODE_OAUTH_TOKEN") {
			return fmt.Errorf("%w: CLAUDE_CODE_OAUTH_TOKEN is strictly forbidden", drivers.ErrForbiddenEnvVar)
		}
	}
	return nil
}

func isAllowedACPBinary(binary string, extraAllowed []string) bool {
	clean := strings.TrimSpace(binary)
	if clean == "" {
		return false
	}
	base := strings.ToLower(strings.TrimSuffix(filepath.Base(clean), filepath.Ext(clean)))
	for _, spec := range DefaultLocalCLIAgentSpecs {
		if base == spec.Binary || strings.EqualFold(clean, spec.Binary) {
			return true
		}
	}
	for _, allowed := range extraAllowed {
		a := strings.TrimSpace(allowed)
		if a == "" {
			continue
		}
		if clean == a || strings.EqualFold(filepath.Base(clean), filepath.Base(a)) {
			return true
		}
	}
	return false
}

func toACPMCPServers(cfgs []ACPMCPServerConfig) []acp.McpServer {
	out := make([]acp.McpServer, 0, len(cfgs))
	for _, c := range cfgs {
		hdrs := make([]acp.HttpHeader, 0, len(c.Headers))
		if len(c.Headers) > 0 {
			keys := make([]string, 0, len(c.Headers))
			for k := range c.Headers {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			for _, k := range keys {
				hdrs = append(hdrs, acp.HttpHeader{Name: k, Value: c.Headers[k]})
			}
		}

		typ := strings.ToLower(strings.TrimSpace(c.Type))
		switch {
		case typ == "http" || (typ == "" && c.URL != ""):
			out = append(out, acp.McpServer{
				Http: &acp.McpServerHttpInline{
					Type:    "http",
					Name:    c.Name,
					Url:     c.URL,
					Headers: hdrs,
				},
			})
		case typ == "sse":
			out = append(out, acp.McpServer{
				Sse: &acp.McpServerSseInline{
					Type:    "sse",
					Name:    c.Name,
					Url:     c.URL,
					Headers: hdrs,
				},
			})
		default:
			args := c.Args
			if args == nil {
				args = []string{}
			}
			out = append(out, acp.McpServer{
				Stdio: &acp.McpServerStdio{
					Name:    c.Name,
					Command: c.Command,
					Args:    args,
					Env:     []acp.EnvVariable{},
				},
			})
		}
	}
	return out
}

func extractACPContentBlockText(block acp.ContentBlock) string {
	if block.Text != nil {
		return block.Text.Text
	}
	return ""
}

func firstNonEmptyString(vals ...string) string {
	for _, v := range vals {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}

func formatStderrSuffix(stderr string) string {
	s := strings.TrimSpace(stderr)
	if s == "" {
		return ""
	}
	if len(s) > 300 {
		s = s[:300] + "..."
	}
	return fmt.Sprintf(" (stderr: %s)", s)
}
