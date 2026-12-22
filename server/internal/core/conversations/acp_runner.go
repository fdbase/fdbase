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
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
)

const (
	defaultACPInitTimeout  = 15 * time.Second
	defaultACPMaxLineBytes = 4 << 20 // 4 MiB max NDJSON line
	defaultACPStopWait     = 250 * time.Millisecond
	maxACPStepStderrBytes  = 16 * 1024
)

// ACPMCPServerConfig describes an MCP server injected into an ACP agent during `session/new`.
type ACPMCPServerConfig struct {
	Name    string            `json:"name"`
	Type    string            `json:"type,omitempty"` // "http" | "stdio"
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

// ACPRunnerConfig configures a pure-Go stdlib JSON-RPC 2.0 over stdio ACP driver.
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

// ACPRunner implements AgentRunner using pure Go stdlib JSON-RPC 2.0 over NDJSON stdio
// (Agent Client Protocol: initialize -> session/new -> session/prompt -> session/update &
// session/request_permission -> session/cancel + KillTree).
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

type acpRPCMessage struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *acpRPCError    `json:"error,omitempty"`
}

type acpRPCError struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data,omitempty"`
}

type acpSession struct {
	runner    *ACPRunner
	req       RunRequest
	runID     string
	handle    drivers.ProcessHandle
	emit      func(RunEvent)
	approve   HITLApprovalFunc
	sessionID atomic.Value // string

	writeMu   sync.Mutex
	nextID    atomic.Int64
	pendingMu sync.Mutex
	pending   map[string]chan acpRPCMessage
	closedCh  chan struct{}
	closeOnce sync.Once

	stateMu    sync.Mutex
	content    strings.Builder
	toolCalls  []piTrackedToolCall
	tokenUsage json.RawMessage
}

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
		runner:   r,
		req:      req,
		runID:    runID,
		handle:   handle,
		emit:     emit,
		approve:  resolveHITLApproval(ctx, req, r.cfg.HITLApproval),
		pending:  make(map[string]chan acpRPCMessage),
		closedCh: make(chan struct{}),
	}

	var (
		canceledByCtx atomic.Bool
		killOnce      sync.Once
		runDone       = make(chan struct{})
		stderrBuf     = newBoundedBuffer(maxACPStepStderrBytes)
	)
	terminateTree := func() {
		killOnce.Do(func() {
			if sid, ok := sess.sessionID.Load().(string); ok && sid != "" {
				_ = sess.sendNotification("session/cancel", map[string]any{"sessionId": sid})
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

	var ioWG sync.WaitGroup
	ioWG.Add(2)
	go func() {
		defer ioWG.Done()
		_, _ = io.Copy(stderrBuf, handle.Stderr())
	}()
	go func() {
		defer ioWG.Done()
		sess.readLoop(ctx)
	}()

	// Step 1: ACP initialize handshake.
	initCtx, initCancel := context.WithTimeout(ctx, r.cfg.InitTimeout)
	_, err = sess.call(initCtx, "initialize", map[string]any{
		"protocolVersion": 1,
		"clientInfo": map[string]any{
			"name":    "fdbase",
			"version": "0.2.0",
		},
		"clientCapabilities": map[string]any{
			"fs": map[string]any{
				"readTextFile":  false,
				"writeTextFile": false,
			},
		},
	})
	initCancel()
	if err != nil {
		close(runDone)
		terminateTree()
		ioWG.Wait()
		_ = handle.Wait()
		if canceledByCtx.Load() || ctx.Err() != nil {
			return RunResult{}, ctx.Err()
		}
		return RunResult{}, fmt.Errorf("conversations: acp initialize failed: %w%s", err, formatStderrSuffix(stderrBuf.String()))
	}

	// Step 2: ACP session/new.
	newCtx, newCancel := context.WithTimeout(ctx, r.cfg.InitTimeout)
	mcpServers := r.cfg.MCPServers
	if mcpServers == nil {
		mcpServers = []ACPMCPServerConfig{}
	}
	newRaw, err := sess.call(newCtx, "session/new", map[string]any{
		"cwd":        workDir,
		"mcpServers": mcpServers,
	})
	newCancel()
	if err != nil {
		close(runDone)
		terminateTree()
		ioWG.Wait()
		_ = handle.Wait()
		if canceledByCtx.Load() || ctx.Err() != nil {
			return RunResult{}, ctx.Err()
		}
		return RunResult{}, fmt.Errorf("conversations: acp session/new failed: %w%s", err, formatStderrSuffix(stderrBuf.String()))
	}

	var newResp struct {
		SessionID      string `json:"sessionId"`
		SessionIDSnake string `json:"session_id"`
	}
	_ = json.Unmarshal(newRaw, &newResp)
	sessionID := defaultIfEmpty(strings.TrimSpace(newResp.SessionID), strings.TrimSpace(newResp.SessionIDSnake))
	if sessionID == "" {
		sessionID = runID
	}
	sess.sessionID.Store(sessionID)

	// Step 3: ACP session/prompt (streams session/update & handles session/request_permission).
	promptText := req.UserMessage.ContentMD
	if header := BuildCompactPersonaSkillsHeader(req.AgentPolicy, nil); header != "" {
		promptText = header + "\n\n---\n\n" + promptText
	}
	promptRaw, promptErr := sess.call(ctx, "session/prompt", map[string]any{
		"sessionId": sessionID,
		"prompt": []map[string]any{
			{
				"type": "text",
				"text": promptText,
			},
		},
	})

	// Clean teardown: close stdin and wait briefly before KillTree.
	close(runDone)
	_ = handle.Stdin().Close()
	waitCh := make(chan error, 1)
	go func() {
		ioWG.Wait()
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

	return sess.buildResult(promptRaw, workDir), nil
}

func (s *acpSession) readLoop(ctx context.Context) {
	defer func() {
		s.closeOnce.Do(func() { close(s.closedCh) })
		s.pendingMu.Lock()
		for id, ch := range s.pending {
			close(ch)
			delete(s.pending, id)
		}
		s.pendingMu.Unlock()
	}()

	reader := bufio.NewReaderSize(s.handle.Stdout(), 64*1024)
	for {
		line, err := readBoundedLine(reader, defaultACPMaxLineBytes)
		if len(line) > 0 {
			var msg acpRPCMessage
			if uErr := json.Unmarshal(line, &msg); uErr == nil {
				s.handleMessage(ctx, msg)
			}
		}
		if err != nil {
			return
		}
	}
}

func (s *acpSession) handleMessage(ctx context.Context, msg acpRPCMessage) {
	hasMethod := strings.TrimSpace(msg.Method) != ""
	hasID := len(bytes.TrimSpace(msg.ID)) > 0 && string(bytes.TrimSpace(msg.ID)) != "null"

	if hasMethod && !hasID {
		if msg.Method == "session/update" {
			s.handleSessionUpdate(msg.Params)
		}
		return
	}
	if hasMethod && hasID {
		switch msg.Method {
		case "session/request_permission":
			go s.handlePermissionRequest(ctx, msg.ID, msg.Params)
		default:
			_ = s.sendErrorResponse(msg.ID, -32601, fmt.Sprintf("unsupported client method %q", msg.Method))
		}
		return
	}
	if hasID {
		key := canonicalRPCID(msg.ID)
		s.pendingMu.Lock()
		ch, ok := s.pending[key]
		if ok {
			delete(s.pending, key)
		}
		s.pendingMu.Unlock()
		if ok {
			ch <- msg
			close(ch)
		}
	}
}

func (s *acpSession) handleSessionUpdate(params json.RawMessage) {
	if len(params) == 0 {
		return
	}
	var env struct {
		Update map[string]any `json:"update"`
		Type   string         `json:"type"`
		Kind   string         `json:"kind"`
		Text   string         `json:"text"`
		Delta  string         `json:"delta"`
	}
	if err := json.Unmarshal(params, &env); err != nil {
		return
	}

	upd := env.Update
	if upd == nil {
		var flat map[string]any
		if json.Unmarshal(params, &flat) == nil {
			upd = flat
		}
	}
	if upd == nil {
		return
	}

	kind := firstNonEmptyString(
		strField(upd, "sessionUpdate"),
		strField(upd, "type"),
		strField(upd, "kind"),
		env.Type,
		env.Kind,
	)

	switch kind {
	case "agent_message_chunk", "text_delta", "message":
		delta := extractACPUpdateText(upd)
		if delta == "" {
			delta = firstNonEmptyString(env.Delta, env.Text)
		}
		if delta != "" {
			s.stateMu.Lock()
			s.content.WriteString(delta)
			s.stateMu.Unlock()
			s.emit(RunEvent{Type: RunEventTextDelta, Delta: delta})
		}

	case "agent_thought_chunk", "thinking_delta", "thought":
		delta := extractACPUpdateText(upd)
		if delta != "" {
			s.emit(RunEvent{Type: RunEventThinkingDelta, Delta: delta})
		}

	case "tool_call", "tool_start":
		callID := firstNonEmptyString(strField(upd, "toolCallId"), strField(upd, "tool_call_id"), strField(upd, "id"))
		name := firstNonEmptyString(strField(upd, "title"), strField(upd, "name"), strField(upd, "tool_name"), "tool")
		rawPayload, _ := json.Marshal(upd)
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

	case "tool_call_update", "tool_update", "tool_result", "tool_end":
		callID := firstNonEmptyString(strField(upd, "toolCallId"), strField(upd, "tool_call_id"), strField(upd, "id"))
		name := firstNonEmptyString(strField(upd, "title"), strField(upd, "name"), strField(upd, "tool_name"))
		status := strings.ToLower(strField(upd, "status"))
		rawPayload, _ := json.Marshal(upd)

		evType := RunEventToolUpdate
		if kind == "tool_result" || kind == "tool_end" || status == "completed" || status == "failed" || status == "error" {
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

	case "usage":
		rawPayload, _ := json.Marshal(upd)
		s.stateMu.Lock()
		s.tokenUsage = rawPayload
		s.stateMu.Unlock()
		s.emit(RunEvent{Type: RunEventUsage, Payload: rawPayload})

	default:
		rawPayload, _ := json.Marshal(upd)
		s.emit(RunEvent{Type: RunEventStatus, Payload: rawPayload})
	}
}

func (s *acpSession) handlePermissionRequest(ctx context.Context, id json.RawMessage, params json.RawMessage) {
	var parsed struct {
		ToolCall struct {
			Title string `json:"title"`
			Kind  string `json:"kind"`
		} `json:"toolCall"`
		ToolName string `json:"tool_name"`
		Summary  string `json:"summary"`
		Options  []struct {
			OptionID string `json:"optionId"`
			ID       string `json:"id"`
			Kind     string `json:"kind"`
		} `json:"options"`
	}
	_ = json.Unmarshal(params, &parsed)

	toolName := firstNonEmptyString(parsed.ToolName, parsed.ToolCall.Title, parsed.ToolCall.Kind, "acp_tool")
	summary := firstNonEmptyString(parsed.Summary, parsed.ToolCall.Title, "Permission requested by ACP agent")

	allowOptionID := "allow_once"
	for _, opt := range parsed.Options {
		k := strings.ToLower(opt.Kind)
		if strings.HasPrefix(k, "allow") {
			allowOptionID = firstNonEmptyString(opt.OptionID, opt.ID, allowOptionID)
			break
		}
	}

	if s.approve == nil {
		_ = s.sendResultResponse(id, map[string]any{
			"outcome":  map[string]any{"outcome": "cancelled"},
			"approved": false,
			"reason":   "no HITL approval handler configured",
		})
		return
	}

	timeout := s.runner.cfg.HITLTimeout
	if timeout <= 0 || timeout > DefaultACPHITLTimeout {
		timeout = DefaultACPHITLTimeout
	}
	hctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	hitlReq := HITLPermissionRequest{
		RunID:          s.runID,
		ConversationID: s.req.Conversation.ID,
		SpaceID:        s.req.SpaceID,
		ToolName:       toolName,
		Summary:        summary,
		Payload:        cloneRawJSON(params),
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
		_ = s.sendResultResponse(id, map[string]any{
			"outcome":     map[string]any{"outcome": "cancelled"},
			"approved":    false,
			"approval_id": dec.ApprovalID,
			"reason":      reason,
		})
		return
	}

	_ = s.sendResultResponse(id, map[string]any{
		"outcome": map[string]any{
			"outcome":  "selected",
			"optionId": allowOptionID,
		},
		"approved":    true,
		"approval_id": dec.ApprovalID,
		"note":        dec.Note,
	})
}

func (s *acpSession) call(ctx context.Context, method string, params any) (json.RawMessage, error) {
	idNum := s.nextID.Add(1)
	idRaw := json.RawMessage(strconv.FormatInt(idNum, 10))
	key := canonicalRPCID(idRaw)

	respCh := make(chan acpRPCMessage, 1)
	s.pendingMu.Lock()
	select {
	case <-s.closedCh:
		s.pendingMu.Unlock()
		return nil, io.EOF
	default:
		s.pending[key] = respCh
	}
	s.pendingMu.Unlock()

	paramsRaw, err := json.Marshal(params)
	if err != nil {
		s.removePending(key)
		return nil, err
	}
	if err := s.writeFrame(acpRPCMessage{
		JSONRPC: "2.0",
		ID:      idRaw,
		Method:  method,
		Params:  paramsRaw,
	}); err != nil {
		s.removePending(key)
		return nil, err
	}

	select {
	case msg, ok := <-respCh:
		if !ok {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, fmt.Errorf("acp stream closed while waiting for %s", method)
		}
		if msg.Error != nil {
			return nil, fmt.Errorf("acp rpc error %d: %s", msg.Error.Code, msg.Error.Message)
		}
		return msg.Result, nil
	case <-ctx.Done():
		s.removePending(key)
		return nil, ctx.Err()
	}
}

func (s *acpSession) removePending(key string) {
	s.pendingMu.Lock()
	delete(s.pending, key)
	s.pendingMu.Unlock()
}

func (s *acpSession) sendNotification(method string, params any) error {
	paramsRaw, err := json.Marshal(params)
	if err != nil {
		return err
	}
	return s.writeFrame(acpRPCMessage{
		JSONRPC: "2.0",
		Method:  method,
		Params:  paramsRaw,
	})
}

func (s *acpSession) sendResultResponse(id json.RawMessage, result any) error {
	resRaw, err := json.Marshal(result)
	if err != nil {
		return err
	}
	return s.writeFrame(acpRPCMessage{
		JSONRPC: "2.0",
		ID:      id,
		Result:  resRaw,
	})
}

func (s *acpSession) sendErrorResponse(id json.RawMessage, code int, msg string) error {
	return s.writeFrame(acpRPCMessage{
		JSONRPC: "2.0",
		ID:      id,
		Error:   &acpRPCError{Code: code, Message: msg},
	})
}

func (s *acpSession) writeFrame(msg acpRPCMessage) error {
	b, err := json.Marshal(msg)
	if err != nil {
		return err
	}
	b = append(b, '\n')
	s.writeMu.Lock()
	defer s.writeMu.Unlock()
	_, err = s.handle.Stdin().Write(b)
	return err
}

func (s *acpSession) buildResult(promptRaw json.RawMessage, workDir string) RunResult {
	s.stateMu.Lock()
	content := s.content.String()
	toolCalls := append([]piTrackedToolCall(nil), s.toolCalls...)
	usage := cloneRawJSON(s.tokenUsage)
	s.stateMu.Unlock()

	if content == "" && len(promptRaw) > 0 {
		var resp struct {
			ContentMD string          `json:"content_md"`
			Text      string          `json:"text"`
			Usage     json.RawMessage `json:"usage"`
		}
		if json.Unmarshal(promptRaw, &resp) == nil {
			content = firstNonEmptyString(resp.ContentMD, resp.Text)
			if len(usage) == 0 && len(resp.Usage) > 0 && string(resp.Usage) != "null" {
				usage = cloneRawJSON(resp.Usage)
			}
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

func canonicalRPCID(raw json.RawMessage) string {
	trimmed := strings.TrimSpace(string(raw))
	var s string
	if json.Unmarshal([]byte(trimmed), &s) == nil {
		return "s:" + s
	}
	return "n:" + trimmed
}

func readBoundedLine(r *bufio.Reader, maxBytes int) ([]byte, error) {
	var buf bytes.Buffer
	for {
		chunk, isPrefix, err := r.ReadLine()
		if len(chunk) > 0 {
			if buf.Len()+len(chunk) > maxBytes {
				// Drain rest of oversized line to keep framing intact.
				for isPrefix && err == nil {
					_, isPrefix, err = r.ReadLine()
				}
				return nil, err
			}
			buf.Write(chunk)
		}
		if err != nil {
			return bytes.TrimSpace(buf.Bytes()), err
		}
		if !isPrefix {
			return bytes.TrimSpace(buf.Bytes()), nil
		}
	}
}

func extractACPUpdateText(upd map[string]any) string {
	if t := strField(upd, "delta"); t != "" {
		return t
	}
	if t := strField(upd, "text"); t != "" {
		return t
	}
	if content, ok := upd["content"].(map[string]any); ok {
		if t := strField(content, "text"); t != "" {
			return t
		}
	}
	if content, ok := upd["content"].(string); ok {
		return content
	}
	return ""
}

func strField(m map[string]any, key string) string {
	if m == nil {
		return ""
	}
	if v, ok := m[key].(string); ok {
		return v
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
