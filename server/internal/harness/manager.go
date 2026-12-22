package harness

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

	"github.com/realchendahuang/fdbase/server/internal/storage"
)

// ToolCallView represents a single tool invocation tracked inside an assistant message.
type ToolCallView struct {
	ToolCallID string          `json:"tool_call_id"`
	ToolName   string          `json:"tool_name"`
	Args       json.RawMessage `json:"args,omitempty"`
	Result     json.RawMessage `json:"result,omitempty"`
	Status     string          `json:"status"` // running | done | error
	DurationMs int64           `json:"duration_ms,omitempty"`
}

// MessageView is the persisted and rendered chat turn representation.
type MessageView struct {
	ID        string         `json:"id"`
	Role      string         `json:"role"` // user | assistant
	Content   string         `json:"content"`
	Thinking  string         `json:"thinking,omitempty"`
	ToolCalls []ToolCallView `json:"tool_calls,omitempty"`
	Status    string         `json:"status"` // streaming | done | error | aborted
	Error     string         `json:"error,omitempty"`
	CreatedAt time.Time      `json:"created_at"`
}

// StreamEvent is emitted over SSE with monotonically increasing Seq for Last-Event-ID replay.
type StreamEvent struct {
	Seq       int64           `json:"seq"`
	Type      string          `json:"type"`
	Timestamp time.Time       `json:"timestamp"`
	Data      json.RawMessage `json:"data"`
}

// CommandBuilder constructs the exec.Cmd used to launch a pi RPC worker.
type CommandBuilder func(ctx context.Context, spec SessionSpec) *exec.Cmd

// Manager supervises active `pi --mode rpc` processes across legacy sessions.
//
// Deprecated: Legacy harness manager spawns child processes directly via exec.CommandContext
// without drivers.RuntimeDriver dual-UID isolation, memory.Admission, or ephemeral RunTokens.
// Production agent execution MUST use internal/core/conversations.PiRPCRunner instead.
// Retained only for backward compatibility with legacy local-store / non-pi fallback callers;
// defaultCommandBuilder strips all control-plane and provider secret environment variables.
type Manager struct {
	piBin      string
	dataDir    string
	store      storage.Store
	cmdBuilder CommandBuilder

	mu     sync.Mutex
	actors map[string]*SessionActor
	closed bool
}

// NewManager creates a legacy Harness Manager backed by store and dataDir.
//
// Deprecated: Use internal/core/conversations.NewPiRPCRunner for all production agent runs.
func NewManager(piBin, dataDir string, store storage.Store, cmdBuilder CommandBuilder) *Manager {
	if piBin == "" {
		piBin = "pi"
	}
	if cmdBuilder == nil {
		cmdBuilder = defaultCommandBuilder(piBin)
	}
	return &Manager{
		piBin:      piBin,
		dataDir:    dataDir,
		store:      store,
		cmdBuilder: cmdBuilder,
		actors:     make(map[string]*SessionActor),
	}
}

// safeLegacyEnvKeys defines the strict environment variable allowlist inherited by legacy
// harness subprocesses. Control-plane secrets (DATABASE_URL, FDBASE_MASTER_KEY,
// FDBASE_CLUSTER_SECRET, *_API_KEY, etc.) are never forwarded to child processes.
var safeLegacyEnvKeys = []string{
	"PATH",
	"HOME",
	"TMPDIR",
	"LANG",
	"LC_ALL",
	"TERM",
	"USER",
	"LOGNAME",
	"TZ",
}

// buildSafeChildEnv constructs a minimal allowlisted environment slice for legacy subprocesses,
// stripping all control-plane credentials and upstream provider API keys from os.Environ().
func buildSafeChildEnv(workDir string) []string {
	env := make([]string, 0, len(safeLegacyEnvKeys)+2)
	seen := make(map[string]bool, len(safeLegacyEnvKeys))
	for _, key := range safeLegacyEnvKeys {
		if val := strings.TrimSpace(os.Getenv(key)); val != "" {
			env = append(env, key+"="+val)
			seen[key] = true
		}
	}
	if !seen["PATH"] {
		env = append(env, "PATH=/usr/local/bin:/usr/bin:/bin")
	}
	if !seen["HOME"] && strings.TrimSpace(workDir) != "" {
		env = append(env, "HOME="+strings.TrimSpace(workDir))
	}
	if !seen["TMPDIR"] {
		if tmpDir := strings.TrimSpace(os.TempDir()); tmpDir != "" {
			env = append(env, "TMPDIR="+tmpDir)
		}
	}
	return env
}

func defaultCommandBuilder(piBin string) CommandBuilder {
	return func(ctx context.Context, spec SessionSpec) *exec.Cmd {
		args := spec.BuildArgs()
		if spec.WorkingDir != "" {
			args = append(args, "--append-system-prompt",
				fmt.Sprintf("You are running inside FDBase Space (%s). Working directory: %s.", spec.SpaceID, spec.WorkingDir),
			)
		}
		cmd := exec.CommandContext(ctx, piBin, args...)
		cmd.Env = buildSafeChildEnv(spec.WorkingDir)
		if spec.WorkingDir != "" {
			cmd.Dir = spec.WorkingDir
		}
		return cmd
	}
}

// CreateSession initializes a new persisted Agent session tied to a Space directory.
func (m *Manager) CreateSession(ctx context.Context, space storage.Space, title, mode, modelPattern string) (storage.SessionRecord, error) {
	if title == "" {
		title = "新任务"
	}
	if mode == "" {
		mode = "execute"
	}
	id := uuid.NewString()
	sessDir := filepath.Join(m.dataDir, "sessions", space.Slug, id)
	if err := os.MkdirAll(sessDir, 0o755); err != nil {
		return storage.SessionRecord{}, err
	}

	now := time.Now().UTC()
	rec := storage.SessionRecord{
		ID:           id,
		SpaceSlug:    space.Slug,
		SpaceID:      space.ID,
		Title:        title,
		Mode:         mode,
		Status:       "idle",
		ModelPattern: modelPattern,
		SessionDir:   sessDir,
		LastSeq:      0,
		Messages:     json.RawMessage(`[]`),
		CreatedAt:    now,
		UpdatedAt:    now,
	}
	if err := m.store.SaveSession(ctx, rec); err != nil {
		return storage.SessionRecord{}, err
	}
	return rec, nil
}

// GetSession returns the live snapshot if an actor is active, otherwise the stored record.
func (m *Manager) GetSession(ctx context.Context, id string) (storage.SessionRecord, error) {
	m.mu.Lock()
	actor := m.actors[id]
	m.mu.Unlock()
	if actor != nil {
		return actor.Snapshot(), nil
	}
	return m.store.GetSession(ctx, id)
}

// SendPrompt submits a user prompt to the session's `pi --mode rpc` worker and returns
// once the RPC worker acknowledges acceptance.
func (m *Manager) SendPrompt(ctx context.Context, sessionID, message, streamingBehavior string) (storage.SessionRecord, error) {
	actor, err := m.getOrStartActor(ctx, sessionID)
	if err != nil {
		return storage.SessionRecord{}, err
	}
	if err := actor.SendPrompt(ctx, message, streamingBehavior); err != nil {
		return storage.SessionRecord{}, err
	}
	return actor.Snapshot(), nil
}

// Abort cancels the currently active run in the session's pi RPC worker.
func (m *Manager) Abort(ctx context.Context, sessionID string) error {
	m.mu.Lock()
	actor := m.actors[sessionID]
	m.mu.Unlock()
	if actor == nil {
		return nil
	}
	return actor.Abort(ctx)
}

// Subscribe returns missed events after afterSeq plus a live channel and unsubscribe callback.
func (m *Manager) Subscribe(ctx context.Context, sessionID string, afterSeq int64) ([]StreamEvent, <-chan StreamEvent, func(), error) {
	actor, err := m.getOrStartActor(ctx, sessionID)
	if err != nil {
		return nil, nil, nil, err
	}
	missed, ch, cancel := actor.Subscribe(afterSeq)
	return missed, ch, cancel, nil
}

// Close gracefully terminates all active pi child processes.
func (m *Manager) Close() {
	m.mu.Lock()
	m.closed = true
	actors := make([]*SessionActor, 0, len(m.actors))
	for _, a := range m.actors {
		actors = append(actors, a)
	}
	m.actors = make(map[string]*SessionActor)
	m.mu.Unlock()

	for _, a := range actors {
		a.Stop()
	}
}

func (m *Manager) getOrStartActor(ctx context.Context, sessionID string) (*SessionActor, error) {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil, errors.New("harness manager is closed")
	}
	if actor, ok := m.actors[sessionID]; ok {
		m.mu.Unlock()
		return actor, nil
	}
	m.mu.Unlock()

	rec, err := m.store.GetSession(ctx, sessionID)
	if err != nil {
		return nil, err
	}

	workDir := filepath.Join(m.dataDir, "spaces", rec.SpaceSlug)
	agentDir := filepath.Join(m.dataDir, "agents", rec.SpaceSlug)
	if err := os.MkdirAll(workDir, 0o755); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(rec.SessionDir, 0o755); err != nil {
		return nil, err
	}
	if err := os.MkdirAll(agentDir, 0o755); err != nil {
		return nil, err
	}

	spec := SessionSpec{
		SessionID:    rec.ID,
		SpaceID:      rec.SpaceSlug,
		SessionDir:   rec.SessionDir,
		AgentDir:     agentDir,
		WorkingDir:   workDir,
		ModelPattern: rec.ModelPattern,
	}
	if rec.Mode == "plan" || rec.Mode == "deep_plan" {
		spec.AllowedTools = []string{"read", "grep", "find", "ls"}
	}

	actor, err := newSessionActor(rec, spec, m.store, m.cmdBuilder)
	if err != nil {
		return nil, err
	}

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		actor.Stop()
		return nil, errors.New("harness manager is closed")
	}
	if existing, ok := m.actors[sessionID]; ok {
		m.mu.Unlock()
		actor.Stop()
		return existing, nil
	}
	m.actors[sessionID] = actor
	m.mu.Unlock()
	return actor, nil
}

// SessionActor wraps one live `pi --mode rpc` subprocess and its SSE stream buffer.
type SessionActor struct {
	spec       SessionSpec
	store      storage.Store
	cmdBuilder CommandBuilder

	mu        sync.Mutex
	record    storage.SessionRecord
	messages  []MessageView
	streaming bool
	seq       int64
	events    []StreamEvent
	subs      map[chan StreamEvent]struct{}
	pending   map[string]chan rpcResponse

	persistMu       sync.Mutex
	lastSavedSeq    int64
	persistTrackMu  sync.Mutex
	persistInFlight int
	persistIdleCh   chan struct{}

	procMu   sync.Mutex
	cmd      *exec.Cmd
	stdin    io.WriteCloser
	cancel   context.CancelFunc
	running  bool
	readDone chan struct{}
	reqSeq   atomic.Int64
}

type rpcResponse struct {
	ID      string          `json:"id"`
	Type    string          `json:"type"`
	Command string          `json:"command"`
	Success bool            `json:"success"`
	Error   string          `json:"error"`
	Data    json.RawMessage `json:"data"`
}

func newSessionActor(rec storage.SessionRecord, spec SessionSpec, store storage.Store, builder CommandBuilder) (*SessionActor, error) {
	var msgs []MessageView
	if len(rec.Messages) > 0 {
		_ = json.Unmarshal(rec.Messages, &msgs)
	}
	return &SessionActor{
		spec:       spec,
		store:      store,
		cmdBuilder: builder,
		record:     rec,
		messages:   msgs,
		seq:        rec.LastSeq,
		subs:       make(map[chan StreamEvent]struct{}),
		pending:    make(map[string]chan rpcResponse),
	}, nil
}

func (a *SessionActor) ensureRunning() error {
	a.procMu.Lock()
	defer a.procMu.Unlock()
	if a.running {
		return nil
	}

	procCtx, cancel := context.WithCancel(context.Background())
	cmd := a.cmdBuilder(procCtx, a.spec)
	if cmd.Env == nil {
		// Defense-in-depth: never allow nil cmd.Env to silently leak parent control-plane secrets.
		cmd.Env = buildSafeChildEnv(a.spec.WorkingDir)
	}
	stdin, err := cmd.StdinPipe()
	if err != nil {
		cancel()
		return fmt.Errorf("pi stdin pipe: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		cancel()
		return fmt.Errorf("pi stdout pipe: %w", err)
	}
	var stderrBuf bytes.Buffer
	cmd.Stderr = &stderrBuf

	if err := cmd.Start(); err != nil {
		cancel()
		return fmt.Errorf("start pi rpc: %w", err)
	}

	readDone := make(chan struct{})
	a.cmd = cmd
	a.stdin = stdin
	a.cancel = cancel
	a.running = true
	a.readDone = readDone

	go a.readLoop(stdout, cmd, &stderrBuf, cancel, readDone)
	return nil
}

func (a *SessionActor) readLoop(stdout io.Reader, cmd *exec.Cmd, stderrBuf *bytes.Buffer, cancel context.CancelFunc, done chan struct{}) {
	defer func() {
		cancel()
		a.procMu.Lock()
		if a.cmd == cmd {
			a.running = false
			a.stdin = nil
			a.cmd = nil
			a.cancel = nil
		}
		close(done)
		a.procMu.Unlock()
	}()

	reader := bufio.NewReaderSize(stdout, 64*1024)
	for {
		line, err := reader.ReadBytes('\n')
		if len(line) > 0 {
			trimmed := bytes.TrimRight(line, "\r\n")
			if len(trimmed) > 0 {
				a.handleLine(trimmed)
			}
		}
		if err != nil {
			break
		}
	}

	waitErr := cmd.Wait()

	a.failPending(waitErr)

	a.mu.Lock()
	wasStreaming := a.streaming
	a.streaming = false
	if wasStreaming {
		errMsg := "pi process exited unexpectedly"
		if waitErr != nil {
			errMsg = fmt.Sprintf("pi exited: %v", waitErr)
		}
		if s := bytes.TrimSpace(stderrBuf.Bytes()); len(s) > 0 {
			errMsg += ": " + string(s)
		}
		a.finishLastAssistantErrorLocked(errMsg)
		a.record.Status = "error"
		a.emitLocked("error", map[string]string{"message": errMsg})
		a.persistLocked()
	}
	a.mu.Unlock()
}

func (a *SessionActor) failPending(err error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	msg := "pi process exited"
	if err != nil {
		msg = err.Error()
	}
	for id, ch := range a.pending {
		ch <- rpcResponse{ID: id, Type: "response", Success: false, Error: msg}
		close(ch)
		delete(a.pending, id)
	}
}

func (a *SessionActor) handleLine(raw []byte) {
	var envelope struct {
		ID   string `json:"id"`
		Type string `json:"type"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return
	}

	if envelope.Type == "response" {
		var resp rpcResponse
		if err := json.Unmarshal(raw, &resp); err != nil {
			return
		}
		a.mu.Lock()
		ch, ok := a.pending[resp.ID]
		if ok {
			delete(a.pending, resp.ID)
		}
		a.mu.Unlock()
		if ok {
			ch <- resp
			close(ch)
		}
		return
	}

	a.processEvent(envelope.Type, raw)
}

func (a *SessionActor) processEvent(eventType string, raw []byte) {
	a.mu.Lock()
	defer a.mu.Unlock()

	switch eventType {
	case "agent_start":
		a.streaming = true
		a.record.Status = "running"
		a.emitLocked("session_status", map[string]string{"status": "running"})

	case "message_start":
		var ev struct {
			Message struct {
				Role string `json:"role"`
			} `json:"message"`
		}
		if json.Unmarshal(raw, &ev) == nil && ev.Message.Role == "assistant" {
			msg := MessageView{
				ID:        uuid.NewString(),
				Role:      "assistant",
				Status:    "streaming",
				CreatedAt: time.Now().UTC(),
			}
			a.messages = append(a.messages, msg)
			a.emitLocked("assistant_start", map[string]string{"message_id": msg.ID})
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
		last := a.ensureAssistantMsgLocked()
		switch ev.AssistantMessageEvent.Type {
		case "thinking_delta":
			last.Thinking += ev.AssistantMessageEvent.Delta
			a.emitLocked("thinking_delta", map[string]string{
				"message_id": last.ID,
				"delta":      ev.AssistantMessageEvent.Delta,
			})
		case "text_delta":
			last.Content += ev.AssistantMessageEvent.Delta
			a.emitLocked("text_delta", map[string]string{
				"message_id": last.ID,
				"delta":      ev.AssistantMessageEvent.Delta,
			})
		case "thinking_end":
			if ev.AssistantMessageEvent.Content != "" {
				last.Thinking = ev.AssistantMessageEvent.Content
			}
		case "text_end":
			if ev.AssistantMessageEvent.Content != "" {
				last.Content = ev.AssistantMessageEvent.Content
			}
		}

	case "tool_execution_start":
		var ev struct {
			ToolCallID string          `json:"toolCallId"`
			ToolName   string          `json:"toolName"`
			Args       json.RawMessage `json:"args"`
		}
		if json.Unmarshal(raw, &ev) != nil {
			return
		}
		last := a.ensureAssistantMsgLocked()
		last.ToolCalls = append(last.ToolCalls, ToolCallView{
			ToolCallID: ev.ToolCallID,
			ToolName:   ev.ToolName,
			Args:       ev.Args,
			Status:     "running",
		})
		a.emitLocked("tool_start", map[string]any{
			"message_id":   last.ID,
			"tool_call_id": ev.ToolCallID,
			"tool_name":    ev.ToolName,
			"args":         ev.Args,
		})

	case "tool_execution_update":
		var ev struct {
			ToolCallID    string          `json:"toolCallId"`
			ToolName      string          `json:"toolName"`
			PartialResult json.RawMessage `json:"partialResult"`
		}
		if json.Unmarshal(raw, &ev) != nil {
			return
		}
		a.emitLocked("tool_update", map[string]any{
			"tool_call_id":   ev.ToolCallID,
			"tool_name":      ev.ToolName,
			"partial_result": ev.PartialResult,
		})

	case "tool_execution_end":
		var ev struct {
			ToolCallID string          `json:"toolCallId"`
			ToolName   string          `json:"toolName"`
			Result     json.RawMessage `json:"result"`
			IsError    bool            `json:"isError"`
			DurationMs int64           `json:"durationMs"`
		}
		if json.Unmarshal(raw, &ev) != nil {
			return
		}
		last := a.ensureAssistantMsgLocked()
		status := "done"
		if ev.IsError {
			status = "error"
		}
		for i := range last.ToolCalls {
			if last.ToolCalls[i].ToolCallID == ev.ToolCallID {
				last.ToolCalls[i].Result = ev.Result
				last.ToolCalls[i].Status = status
				last.ToolCalls[i].DurationMs = ev.DurationMs
				break
			}
		}
		a.emitLocked("tool_end", map[string]any{
			"message_id":   last.ID,
			"tool_call_id": ev.ToolCallID,
			"tool_name":    ev.ToolName,
			"result":       ev.Result,
			"is_error":     ev.IsError,
			"duration_ms":  ev.DurationMs,
		})

	case "message_end":
		var ev struct {
			Message struct {
				Role         string `json:"role"`
				ErrorMessage string `json:"errorMessage"`
				StopReason   string `json:"stopReason"`
			} `json:"message"`
		}
		if json.Unmarshal(raw, &ev) != nil || ev.Message.Role != "assistant" {
			return
		}
		last := a.ensureAssistantMsgLocked()
		last.Status = "done"
		if ev.Message.StopReason == "aborted" {
			last.Status = "aborted"
		} else if ev.Message.ErrorMessage != "" {
			last.Status = "error"
			last.Error = ev.Message.ErrorMessage
		}
		a.emitLocked("assistant_end", map[string]any{
			"message_id": last.ID,
			"status":     last.Status,
			"error":      last.Error,
		})
		a.persistLocked()

	case "agent_settled":
		var ev struct {
			Aborted bool `json:"aborted"`
		}
		_ = json.Unmarshal(raw, &ev)
		a.streaming = false
		a.record.Status = "idle"
		a.emitLocked("agent_settled", map[string]bool{"aborted": ev.Aborted})
		a.emitLocked("session_status", map[string]string{"status": "idle"})
		a.persistLocked()
	}
}

func (a *SessionActor) ensureAssistantMsgLocked() *MessageView {
	if len(a.messages) > 0 && a.messages[len(a.messages)-1].Role == "assistant" {
		return &a.messages[len(a.messages)-1]
	}
	a.messages = append(a.messages, MessageView{
		ID:        uuid.NewString(),
		Role:      "assistant",
		Status:    "streaming",
		CreatedAt: time.Now().UTC(),
	})
	return &a.messages[len(a.messages)-1]
}

func (a *SessionActor) finishLastAssistantErrorLocked(errMsg string) {
	if len(a.messages) > 0 && a.messages[len(a.messages)-1].Role == "assistant" {
		last := &a.messages[len(a.messages)-1]
		if last.Status == "streaming" {
			last.Status = "error"
			last.Error = errMsg
		}
	}
}

func (a *SessionActor) emitLocked(eventType string, payload any) {
	data, _ := json.Marshal(payload)
	a.seq++
	ev := StreamEvent{
		Seq:       a.seq,
		Type:      eventType,
		Timestamp: time.Now().UTC(),
		Data:      data,
	}
	a.events = append(a.events, ev)
	if len(a.events) > 2000 {
		a.events = a.events[len(a.events)-2000:]
	}
	a.record.LastSeq = a.seq
	a.record.UpdatedAt = ev.Timestamp
	for ch := range a.subs {
		select {
		case ch <- ev:
		default:
			// Slow SSE subscribers recover via Last-Event-ID replay buffer.
		}
	}
}

func (a *SessionActor) persistLocked() {
	raw, err := json.Marshal(a.messages)
	if err == nil {
		a.record.Messages = raw
	}
	recCopy := a.record

	a.persistTrackMu.Lock()
	if a.persistInFlight == 0 {
		a.persistIdleCh = make(chan struct{})
	}
	a.persistInFlight++
	a.persistTrackMu.Unlock()

	go func() {
		defer func() {
			a.persistTrackMu.Lock()
			a.persistInFlight--
			if a.persistInFlight == 0 && a.persistIdleCh != nil {
				close(a.persistIdleCh)
				a.persistIdleCh = nil
			}
			a.persistTrackMu.Unlock()
		}()
		a.persistMu.Lock()
		defer a.persistMu.Unlock()
		if recCopy.LastSeq < a.lastSavedSeq {
			return
		}
		if err := a.store.SaveSession(context.Background(), recCopy); err == nil {
			a.lastSavedSeq = recCopy.LastSeq
		}
	}()
}

func (a *SessionActor) waitPersists() {
	for {
		a.persistTrackMu.Lock()
		ch := a.persistIdleCh
		a.persistTrackMu.Unlock()
		if ch == nil {
			return
		}
		<-ch
	}
}

// SendPrompt writes a JSONL prompt command to pi stdin and waits for acceptance response.
func (a *SessionActor) SendPrompt(ctx context.Context, message, streamingBehavior string) error {
	if message == "" {
		return fmt.Errorf("%w: message is required", storage.ErrInvalid)
	}
	if err := a.ensureRunning(); err != nil {
		return err
	}

	reqID := fmt.Sprintf("req-%d", a.reqSeq.Add(1))
	respCh := make(chan rpcResponse, 1)

	a.mu.Lock()
	userMsg := MessageView{
		ID:        uuid.NewString(),
		Role:      "user",
		Content:   message,
		Status:    "done",
		CreatedAt: time.Now().UTC(),
	}
	a.messages = append(a.messages, userMsg)
	if len(a.messages) == 1 && (a.record.Title == "" || a.record.Title == "新任务") {
		r := []rune(message)
		if len(r) > 36 {
			a.record.Title = string(r[:36]) + "…"
		} else {
			a.record.Title = message
		}
	}
	a.emitLocked("user_message", userMsg)
	a.persistLocked()
	isStreaming := a.streaming
	a.pending[reqID] = respCh
	a.mu.Unlock()

	cmdPayload := map[string]any{
		"id":      reqID,
		"type":    "prompt",
		"message": message,
	}
	if isStreaming {
		if streamingBehavior == "" {
			streamingBehavior = "steer"
		}
		cmdPayload["streamingBehavior"] = streamingBehavior
	}

	if err := a.writeCommand(cmdPayload); err != nil {
		a.mu.Lock()
		delete(a.pending, reqID)
		a.mu.Unlock()
		return err
	}

	waitCtx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()

	select {
	case resp, ok := <-respCh:
		if !ok {
			return errors.New("pi response channel closed")
		}
		if !resp.Success {
			return fmt.Errorf("pi rejected prompt: %s", resp.Error)
		}
		return nil
	case <-waitCtx.Done():
		a.mu.Lock()
		delete(a.pending, reqID)
		a.mu.Unlock()
		return waitCtx.Err()
	}
}

// Abort requests cancellation of the active run via RPC.
func (a *SessionActor) Abort(ctx context.Context) error {
	a.procMu.Lock()
	running := a.running
	a.procMu.Unlock()
	if !running {
		return nil
	}

	reqID := fmt.Sprintf("req-%d", a.reqSeq.Add(1))
	respCh := make(chan rpcResponse, 1)
	a.mu.Lock()
	a.pending[reqID] = respCh
	a.mu.Unlock()

	if err := a.writeCommand(map[string]any{
		"id":   reqID,
		"type": "abort",
	}); err != nil {
		a.mu.Lock()
		delete(a.pending, reqID)
		a.mu.Unlock()
		return err
	}

	waitCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	select {
	case <-respCh:
		return nil
	case <-waitCtx.Done():
		return waitCtx.Err()
	}
}

func (a *SessionActor) writeCommand(payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	raw = append(raw, '\n')

	a.procMu.Lock()
	defer a.procMu.Unlock()
	if !a.running || a.stdin == nil {
		return errors.New("pi process is not running")
	}
	_, err = a.stdin.Write(raw)
	return err
}

// Subscribe returns buffered events with Seq > afterSeq and subscribes to future events.
func (a *SessionActor) Subscribe(afterSeq int64) ([]StreamEvent, <-chan StreamEvent, func()) {
	ch := make(chan StreamEvent, 64)
	a.mu.Lock()
	var missed []StreamEvent
	for _, ev := range a.events {
		if ev.Seq > afterSeq {
			missed = append(missed, ev)
		}
	}
	a.subs[ch] = struct{}{}
	a.mu.Unlock()

	cancel := func() {
		a.mu.Lock()
		if _, ok := a.subs[ch]; ok {
			delete(a.subs, ch)
			close(ch)
		}
		a.mu.Unlock()
	}
	return missed, ch, cancel
}

// Snapshot returns an immutable copy of the session record with up-to-date messages.
func (a *SessionActor) Snapshot() storage.SessionRecord {
	a.mu.Lock()
	defer a.mu.Unlock()
	rec := a.record
	raw, err := json.Marshal(a.messages)
	if err == nil {
		rec.Messages = raw
	}
	return rec
}

// Stop shuts down the underlying pi RPC child process cleanly and waits for
// both the stdout/exit goroutine and any in-flight background snapshot persists to finish.
func (a *SessionActor) Stop() {
	a.procMu.Lock()
	stdin := a.stdin
	a.stdin = nil
	cancel := a.cancel
	running := a.running
	done := a.readDone
	a.procMu.Unlock()

	if running {
		if stdin != nil {
			_ = stdin.Close()
		}
		if done != nil {
			timer := time.NewTimer(2 * time.Second)
			select {
			case <-done:
				timer.Stop()
			case <-timer.C:
				if cancel != nil {
					cancel()
				}
				<-done
			}
		} else if cancel != nil {
			cancel()
		}
	} else if done != nil {
		<-done
	}

	a.waitPersists()
}
