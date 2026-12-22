package conversations

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/platform/memory"
)

type testEnvAuditReport struct {
	Args          []string `json:"args"`
	Environ       []string `json:"environ"`
	TokenFile     string   `json:"token_file"`
	TokenMode     uint32   `json:"token_mode"`
	TokenContent  string   `json:"token_content"`
	TokenErr      string   `json:"token_err,omitempty"`
	AgentDirMode  uint32   `json:"agent_dir_mode"`
	ModelsMode    uint32   `json:"models_mode"`
	SettingsMode  uint32   `json:"settings_mode"`
	PromptSeen    string   `json:"prompt_seen"`
}

// TestHelperPiRPCProcess is a real OS child-process harness simulating `pi --mode rpc`
// over stdin/stdout JSONL without requiring an external `pi` binary on the host.
func TestHelperPiRPCProcess(t *testing.T) {
	if os.Getenv("FDBASE_TEST_PI_HELPER") != "1" {
		return
	}

	mode := os.Getenv("FDBASE_TEST_PI_MODE")
	if mode == "grandchild_sleep" {
		time.Sleep(30 * time.Second)
		os.Exit(0)
	}

	emit := func(v any) {
		b, _ := json.Marshal(v)
		_, _ = os.Stdout.Write(append(b, '\n'))
	}

	reader := bufio.NewReader(os.Stdin)
	line, err := reader.ReadBytes('\n')
	if err != nil {
		os.Exit(2)
	}
	var promptCmd map[string]any
	if err := json.Unmarshal(line, &promptCmd); err != nil {
		os.Exit(3)
	}
	promptMsg, _ := promptCmd["message"].(string)
	reqID, _ := promptCmd["id"].(string)

	switch mode {
	case "stream":
		emit(map[string]any{
			"type":  "thinking_delta",
			"delta": "分析问题中...",
		})
		emit(map[string]any{
			"type":         "tool_start",
			"tool_call_id": "call_1",
			"tool_name":    "kb_search",
			"args":         map[string]any{"query": promptMsg},
		})
		emit(map[string]any{
			"type":           "tool_update",
			"tool_call_id":   "call_1",
			"tool_name":      "kb_search",
			"partial_result": map[string]any{"progress": 50},
		})
		emit(map[string]any{
			"type":        "tool_end",
			"tool_call_id": "call_1",
			"tool_name":   "kb_search",
			"result":      map[string]any{"hits": 3},
			"is_error":    false,
			"duration_ms": 18,
		})
		emit(map[string]any{
			"type":  "text_delta",
			"delta": "结论：",
		})
		emit(map[string]any{
			"type":  "text_delta",
			"delta": "已检索到 " + promptMsg + " 相关数据。",
		})
		emit(map[string]any{
			"type":          "usage",
			"input_tokens":  120,
			"output_tokens": 45,
			"total_tokens":  165,
		})
		emit(map[string]any{
			"type": "done",
		})
		// Stay alive waiting for stdin EOF (simulates persistent RPC worker).
		_, _ = reader.ReadBytes('\n')
		os.Exit(0)

	case "nested_pi":
		emit(map[string]any{
			"id":      reqID,
			"type":    "response",
			"command": "prompt",
			"success": true,
		})
		emit(map[string]any{"type": "agent_start"})
		emit(map[string]any{
			"type":    "message_start",
			"message": map[string]any{"role": "assistant"},
		})
		emit(map[string]any{
			"type": "message_update",
			"assistantMessageEvent": map[string]any{
				"type":  "thinking_delta",
				"delta": "规划步骤...",
			},
		})
		emit(map[string]any{
			"type":       "tool_execution_start",
			"toolCallId": "tc_nested_1",
			"toolName":   "read",
			"args":       map[string]any{"path": "README.md"},
		})
		emit(map[string]any{
			"type":       "tool_execution_end",
			"toolCallId": "tc_nested_1",
			"toolName":   "read",
			"result":     map[string]any{"bytes": 1024},
			"isError":    false,
			"durationMs": 9,
		})
		emit(map[string]any{
			"type": "message_update",
			"assistantMessageEvent": map[string]any{
				"type":  "text_delta",
				"delta": "Nested OK: " + promptMsg,
			},
		})
		emit(map[string]any{
			"type": "message_end",
			"message": map[string]any{
				"role":       "assistant",
				"stopReason": "stop",
				"usage": map[string]any{
					"input_tokens":  80,
					"output_tokens": 20,
					"total_tokens":  100,
				},
			},
		})
		emit(map[string]any{"type": "agent_settled", "aborted": false})
		_, _ = reader.ReadBytes('\n')
		os.Exit(0)

	case "pi_v19_agent_end":
		emit(map[string]any{
			"id":      reqID,
			"type":    "response",
			"command": "prompt",
			"success": true,
			"data":    map[string]any{"disposition": "started"},
		})
		emit(map[string]any{"type": "agent_start"})
		emit(map[string]any{"type": "turn_start"})
		emit(map[string]any{
			"type":    "message_start",
			"message": map[string]any{"role": "assistant"},
		})
		emit(map[string]any{
			"type": "message_update",
			"assistantMessageEvent": map[string]any{
				"type":  "text_delta",
				"delta": "PI19_OK: " + promptMsg,
			},
		})
		emit(map[string]any{
			"type": "message_end",
			"message": map[string]any{
				"role":       "assistant",
				"stopReason": "stop",
				"content":    []map[string]any{{"type": "text", "text": "PI19_OK: " + promptMsg}},
				"usage": map[string]any{
					"input":       25,
					"output":      7,
					"totalTokens": 32,
				},
			},
		})
		emit(map[string]any{"type": "turn_end"})
		emit(map[string]any{"type": "agent_end", "messages": []any{}})
		// Persistent RPC worker waits on stdin EOF.
		_, _ = reader.ReadBytes('\n')
		os.Exit(0)

	case "env_audit":
		tokenFile := os.Getenv("FDBASE_TOKEN_FILE")
		report := testEnvAuditReport{
			Args:       os.Args,
			Environ:    os.Environ(),
			TokenFile:  tokenFile,
			PromptSeen: promptMsg,
		}
		if info, sErr := os.Stat(tokenFile); sErr != nil {
			report.TokenErr = "stat: " + sErr.Error()
		} else {
			report.TokenMode = uint32(info.Mode().Perm())
			data, rErr := os.ReadFile(tokenFile)
			if rErr != nil {
				report.TokenErr = "read: " + rErr.Error()
			} else {
				report.TokenContent = string(data)
			}
		}
		if agentDir := os.Getenv("PI_CODING_AGENT_DIR"); agentDir != "" {
			if info, err := os.Stat(agentDir); err == nil {
				report.AgentDirMode = uint32(info.Mode().Perm())
			}
			if info, err := os.Stat(filepath.Join(agentDir, "models.json")); err == nil {
				report.ModelsMode = uint32(info.Mode().Perm())
			}
			if info, err := os.Stat(filepath.Join(agentDir, "settings.json")); err == nil {
				report.SettingsMode = uint32(info.Mode().Perm())
			}
		}
		rawReport, _ := json.Marshal(report)
		emit(map[string]any{
			"type":  "text_delta",
			"delta": string(rawReport),
		})
		emit(map[string]any{"type": "done"})
		os.Exit(0)

	case "hang_with_child":
		// Spawn a real grandchild inside the same process group to prove KillTree wipes the whole tree.
		gc := exec.Command(os.Args[0], "-test.run=^TestHelperPiRPCProcess$")
		gc.Env = append(os.Environ(), "FDBASE_TEST_PI_HELPER=1", "FDBASE_TEST_PI_MODE=grandchild_sleep")
		if err := gc.Start(); err != nil {
			emit(map[string]any{"type": "error", "error": "failed to start grandchild: " + err.Error()})
			os.Exit(4)
		}
		emit(map[string]any{
			"type":           "status",
			"pid":            os.Getpid(),
			"grandchild_pid": gc.Process.Pid,
			"token_file":     os.Getenv("FDBASE_TOKEN_FILE"),
		})
		emit(map[string]any{
			"type":  "text_delta",
			"delta": "working...",
		})
		// Block until killed by KillTree.
		time.Sleep(30 * time.Second)
		os.Exit(0)

	case "error_frame":
		emit(map[string]any{
			"type":  "error",
			"error": "upstream rate limit exceeded",
		})
		os.Exit(1)

	default:
		emit(map[string]any{"type": "error", "error": "unknown helper mode: " + mode})
		os.Exit(5)
	}
}

func newTestPiRunner(t *testing.T, mode string, adm *memory.Admission, memMB int, tokenDir string, issuer TokenIssuerFunc) *PiRPCRunner {
	t.Helper()
	runner, err := NewPiRPCRunner(PiRunnerConfig{
		Driver:          drivers.NewProcessRuntime(0, 0),
		Admission:       adm,
		Binary:          os.Args[0],
		ExtraArgs:       []string{"-test.run=^TestHelperPiRPCProcess$", "--"},
		ExtraEnv:        map[string]string{"FDBASE_TEST_PI_HELPER": "1", "FDBASE_TEST_PI_MODE": mode},
		TokenDir:        tokenDir,
		GatewayURL:      "http://127.0.0.1:18080/gateway/openai/v1",
		TokenIssuer:     issuer,
		DefaultMemoryMB: memMB,
	})
	if err != nil {
		t.Fatalf("NewPiRPCRunner(%s): %v", mode, err)
	}
	return runner
}

func TestPiRPCRunner_StreamEventsAndToolLifecycle(t *testing.T) {
	t.Run("flat_jsonl_protocol", func(t *testing.T) {
		tokenDir := t.TempDir()
		adm := memory.NewAdmission(memory.Config{HostMemoryMB: 4096})

		var revoked atomic.Int32
		issuer := func(ctx context.Context, req RunRequest) (string, func(), error) {
			return "fdrt_v1.stream-test-token", func() { revoked.Add(1) }, nil
		}

		runner := newTestPiRunner(t, "stream", adm, 256, tokenDir, issuer)

		var (
			mu     sync.Mutex
			events []RunEvent
		)
		res, err := runner.Run(context.Background(), RunRequest{
			OrgID:   "org-1",
			SpaceID: "space-1",
			Conversation: Conversation{
				ID:        "conv-1",
				SpaceSlug: "finance",
			},
			Run: AgentRun{
				ID:         "run-stream-001",
				SessionDir: filepath.Join(t.TempDir(), "sess"),
			},
			UserMessage: Message{
				ContentMD: "Q4财报",
			},
			Mode:       RunModeExecute,
			ModelAlias: "deepseek-chat",
		}, func(ev RunEvent) {
			mu.Lock()
			events = append(events, ev)
			mu.Unlock()
		})
		if err != nil {
			t.Fatalf("PiRPCRunner.Run failed: %v", err)
		}

		wantContent := "结论：已检索到 Q4财报 相关数据。"
		if res.ContentMD != wantContent {
			t.Fatalf("ContentMD = %q, want %q", res.ContentMD, wantContent)
		}

		// Verify all expected event kinds arrived in sequence.
		var gotTypes []RunEventType
		var thinkingText string
		for _, ev := range events {
			gotTypes = append(gotTypes, ev.Type)
			if ev.Type == RunEventThinkingDelta {
				thinkingText += ev.Delta
			}
		}
		wantTypes := []RunEventType{
			RunEventThinkingDelta,
			RunEventToolStart,
			RunEventToolUpdate,
			RunEventToolEnd,
			RunEventTextDelta,
			RunEventTextDelta,
			RunEventUsage,
		}
		if len(gotTypes) != len(wantTypes) {
			t.Fatalf("events count = %d (%v), want %d (%v)", len(gotTypes), gotTypes, len(wantTypes), wantTypes)
		}
		for i := range wantTypes {
			if gotTypes[i] != wantTypes[i] {
				t.Fatalf("event[%d].Type = %q, want %q (all=%v)", i, gotTypes[i], wantTypes[i], gotTypes)
			}
		}
		if thinkingText != "分析问题中..." {
			t.Fatalf("thinking delta = %q, want %q", thinkingText, "分析问题中...")
		}

		// Verify ToolMeta & TokenUsage populated on RunResult.
		var tools []piTrackedToolCall
		if err := json.Unmarshal(res.ToolMeta, &tools); err != nil {
			t.Fatalf("unmarshal ToolMeta (%s): %v", string(res.ToolMeta), err)
		}
		if len(tools) != 1 || tools[0].ToolCallID != "call_1" || tools[0].ToolName != "kb_search" || tools[0].Status != "done" || tools[0].DurationMs != 18 {
			t.Fatalf("unexpected ToolMeta: %+v", tools)
		}

		var usage map[string]int
		if err := json.Unmarshal(res.TokenUsage, &usage); err != nil {
			t.Fatalf("unmarshal TokenUsage (%s): %v", string(res.TokenUsage), err)
		}
		if usage["input_tokens"] != 120 || usage["output_tokens"] != 45 || usage["total_tokens"] != 165 {
			t.Fatalf("unexpected TokenUsage: %+v", usage)
		}

		// Verify token file deleted, revoke called, and memory released.
		tokenPath := filepath.Join(tokenDir, "run-run-stream-001.token")
		if _, err := os.Stat(tokenPath); !os.IsNotExist(err) {
			t.Fatalf("expected token file %s to be deleted after run, stat err=%v", tokenPath, err)
		}
		if revoked.Load() != 1 {
			t.Fatalf("revoke called %d times, want 1", revoked.Load())
		}
		if snap := adm.Snapshot(); snap.UsedMB != 0 || len(snap.ActiveByKind) != 0 {
			t.Fatalf("expected admission released to 0, got %+v", snap)
		}
	})

	t.Run("nested_pi_rpc_protocol", func(t *testing.T) {
		tokenDir := t.TempDir()
		adm := memory.NewAdmission(memory.Config{HostMemoryMB: 4096})

		var revoked atomic.Int32
		runner := newTestPiRunner(t, "nested_pi", adm, 256, tokenDir, func(ctx context.Context, req RunRequest) (string, func(), error) {
			return "fdrt_v1.nested-token", func() { revoked.Add(1) }, nil
		})

		var events []RunEvent
		res, err := runner.Run(context.Background(), RunRequest{
			Run:          AgentRun{ID: "run-nested-001"},
			Conversation: Conversation{ID: "conv-2", SpaceSlug: "org-all"},
			UserMessage:  Message{ContentMD: "hello pi"},
			Mode:         RunModePlan,
		}, func(ev RunEvent) {
			events = append(events, ev)
		})
		if err != nil {
			t.Fatalf("nested PiRPCRunner.Run failed: %v", err)
		}
		if res.ContentMD != "Nested OK: hello pi" {
			t.Fatalf("ContentMD = %q, want %q", res.ContentMD, "Nested OK: hello pi")
		}
		if len(res.ToolMeta) == 0 || len(res.TokenUsage) == 0 {
			t.Fatalf("expected ToolMeta and TokenUsage populated, got toolMeta=%s usage=%s", res.ToolMeta, res.TokenUsage)
		}
		if revoked.Load() != 1 {
			t.Fatalf("revoke called %d times, want 1", revoked.Load())
		}
		if snap := adm.Snapshot(); snap.UsedMB != 0 {
			t.Fatalf("expected admission UsedMB=0, got %d", snap.UsedMB)
		}
	})

	t.Run("pi_v19_agent_end_termination", func(t *testing.T) {
		tokenDir := t.TempDir()
		adm := memory.NewAdmission(memory.Config{HostMemoryMB: 4096})

		var revoked atomic.Int32
		runner := newTestPiRunner(t, "pi_v19_agent_end", adm, 256, tokenDir, func(ctx context.Context, req RunRequest) (string, func(), error) {
			return "fdrt_v1.pi19-token", func() { revoked.Add(1) }, nil
		})

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		res, err := runner.Run(ctx, RunRequest{
			Run:          AgentRun{ID: "run-pi19-001"},
			Conversation: Conversation{ID: "conv-pi19", SpaceSlug: "org-all"},
			UserMessage:  Message{ContentMD: "ping"},
			Mode:         RunModeExecute,
		}, nil)
		if err != nil {
			t.Fatalf("pi_v19_agent_end run failed: %v", err)
		}
		if res.ContentMD != "PI19_OK: ping" {
			t.Fatalf("ContentMD = %q, want %q", res.ContentMD, "PI19_OK: ping")
		}
		if len(res.TokenUsage) == 0 {
			t.Fatal("expected TokenUsage populated from message_end")
		}
		if revoked.Load() != 1 {
			t.Fatalf("revoke called %d times, want 1", revoked.Load())
		}
		if _, err := os.Stat(filepath.Join(tokenDir, "agent-run-pi19-001")); !os.IsNotExist(err) {
			t.Fatalf("expected ephemeral agent dir deleted, stat err=%v", err)
		}
	})
}

func TestPiRPCRunner_ZeroSecretLeakageAndTokenLifecycle(t *testing.T) {
	// Deliberately poison parent process environment with control-plane & upstream secrets.
	t.Setenv("DATABASE_URL", "secret-db-pass")
	t.Setenv("FDBASE_DATABASE_URL", "secret-fdbase-db-pass")
	t.Setenv("FDBASE_MASTER_KEY", "secret-master")
	t.Setenv("FDBASE_CLUSTER_SECRET", "secret-cluster-hmac")
	t.Setenv("OPENAI_API_KEY", "sk-real-secret")
	t.Setenv("ANTHROPIC_API_KEY", "sk-ant-real-secret")

	tokenDir := t.TempDir()
	adm := memory.NewAdmission(memory.Config{HostMemoryMB: 4096})

	const shortLivedRunToken = "fdrt_v1.ephemeral-run-token-only.sig123456"
	var revoked atomic.Int32
	issuer := func(ctx context.Context, req RunRequest) (string, func(), error) {
		return shortLivedRunToken, func() { revoked.Add(1) }, nil
	}

	runner := newTestPiRunner(t, "env_audit", adm, 256, tokenDir, issuer)

	res, err := runner.Run(context.Background(), RunRequest{
		OrgID:   "org-sec",
		SpaceID: "space-sec",
		Conversation: Conversation{
			ID:        "conv-sec",
			SpaceSlug: "legal-vault",
		},
		Run: AgentRun{
			ID: "run-zero-leak-99",
		},
		UserMessage: Message{ContentMD: "audit my env"},
		Mode:        RunModeExecute,
		ModelAlias:  "gpt-4o-mini",
	}, nil)
	if err != nil {
		t.Fatalf("env_audit run failed: %v", err)
	}

	var report testEnvAuditReport
	if err := json.Unmarshal([]byte(res.ContentMD), &report); err != nil {
		t.Fatalf("parse child env audit report (%q): %v", res.ContentMD, err)
	}
	if report.TokenErr != "" {
		t.Fatalf("child failed to read token file: %s", report.TokenErr)
	}

	// 1. Assert 0 entries in child os.Environ() contain any parent secret keys or values.
	forbiddenNeedles := []string{
		"DATABASE_URL",
		"FDBASE_DATABASE_URL",
		"FDBASE_MASTER_KEY",
		"FDBASE_CLUSTER_SECRET",
		"OPENAI_API_KEY",
		"ANTHROPIC_API_KEY",
		"secret-db-pass",
		"secret-fdbase-db-pass",
		"secret-master",
		"secret-cluster-hmac",
		"sk-real-secret",
		"sk-ant-real-secret",
	}
	envMap := make(map[string]string, len(report.Environ))
	for _, kv := range report.Environ {
		for _, needle := range forbiddenNeedles {
			if strings.Contains(kv, needle) {
				t.Fatalf("SECRET LEAKED into child process env: matched %q in %q", needle, kv)
			}
		}
		if k, v, ok := strings.Cut(kv, "="); ok {
			envMap[k] = v
		}
	}

	// 2. Assert whitelisted control-plane context vars ARE present and accurate.
	if envMap["FDBASE_GATEWAY_URL"] != "http://127.0.0.1:18080/gateway/openai/v1" {
		t.Fatalf("FDBASE_GATEWAY_URL = %q, want local gateway URL", envMap["FDBASE_GATEWAY_URL"])
	}
	if envMap["FDBASE_SPACE_SLUG"] != "legal-vault" {
		t.Fatalf("FDBASE_SPACE_SLUG = %q, want %q", envMap["FDBASE_SPACE_SLUG"], "legal-vault")
	}
	if envMap["FDBASE_RUN_ID"] != "run-zero-leak-99" {
		t.Fatalf("FDBASE_RUN_ID = %q, want %q", envMap["FDBASE_RUN_ID"], "run-zero-leak-99")
	}
	if envMap["PATH"] == "" {
		t.Fatal("expected PATH in child env whitelist")
	}
	expectedTokenPath := filepath.Join(tokenDir, "run-run-zero-leak-99.token")
	if envMap["FDBASE_TOKEN_FILE"] != expectedTokenPath || report.TokenFile != expectedTokenPath {
		t.Fatalf("FDBASE_TOKEN_FILE = %q, want %q", envMap["FDBASE_TOKEN_FILE"], expectedTokenPath)
	}

	// 3. Assert dual-UID permissions: token file & agent JSON configs are 0640, agent dir is 0750,
	//    and the token file held ONLY the short-lived RunToken.
	if report.TokenMode != 0o640 {
		t.Fatalf("token file mode = %#o, want 0640", report.TokenMode)
	}
	if report.AgentDirMode != 0o750 {
		t.Fatalf("agent dir mode = %#o, want 0750", report.AgentDirMode)
	}
	if report.ModelsMode != 0o640 {
		t.Fatalf("models.json mode = %#o, want 0640", report.ModelsMode)
	}
	if report.SettingsMode != 0o640 {
		t.Fatalf("settings.json mode = %#o, want 0640", report.SettingsMode)
	}
	if report.TokenContent != shortLivedRunToken {
		t.Fatalf("token file content = %q, want %q", report.TokenContent, shortLivedRunToken)
	}

	// 4. Assert mandatory CLI flags were passed: --mode rpc --offline --no-approve --model gpt-4o-mini
	// plus isolated --agent-dir & --provider fdbase so real pi never reads host ~/.pi/agent.
	argsJoined := strings.Join(report.Args, " ")
	expectedAgentDir := filepath.Join(tokenDir, "agent-run-zero-leak-99")
	for _, flagSeq := range []string{"--mode rpc", "--offline", "--no-approve", "--provider fdbase", "--model gpt-4o-mini", "--agent-dir " + expectedAgentDir} {
		if !strings.Contains(argsJoined, flagSeq) {
			t.Fatalf("expected child args to contain %q, got %v", flagSeq, report.Args)
		}
	}
	if envMap["PI_CODING_AGENT_DIR"] != expectedAgentDir {
		t.Fatalf("PI_CODING_AGENT_DIR = %q, want %q", envMap["PI_CODING_AGENT_DIR"], expectedAgentDir)
	}

	// 5. Assert after Run exits: token file & ephemeral agent dir are physically deleted AND revoke was called!
	if _, err := os.Stat(expectedTokenPath); !os.IsNotExist(err) {
		t.Fatalf("expected token file %s to be physically deleted, stat err=%v", expectedTokenPath, err)
	}
	if _, err := os.Stat(expectedAgentDir); !os.IsNotExist(err) {
		t.Fatalf("expected ephemeral agent dir %s to be physically deleted, stat err=%v", expectedAgentDir, err)
	}
	if revoked.Load() != 1 {
		t.Fatalf("expected revoke called once, got %d", revoked.Load())
	}

	// 6. Defense-in-depth: attempting to pass secrets via ExtraEnv must be rejected.
	for _, bannedKey := range []string{"OPENAI_API_KEY", "FDBASE_MASTER_KEY", "DATABASE_URL", "FDBASE_CLUSTER_SECRET", "CUSTOM_API_KEY"} {
		_, err := NewPiRPCRunner(PiRunnerConfig{
			ExtraEnv: map[string]string{bannedKey: "forbidden"},
		})
		if !errors.Is(err, drivers.ErrForbiddenEnvVar) {
			t.Fatalf("NewPiRPCRunner with ExtraEnv[%s] err = %v, want drivers.ErrForbiddenEnvVar", bannedKey, err)
		}
	}
}

func TestPiRPCRunner_CancelKillsProcessTreeAndReleasesMemory(t *testing.T) {
	tokenDir := t.TempDir()
	adm := memory.NewAdmission(memory.Config{HostMemoryMB: 4096})

	var revoked atomic.Int32
	issuer := func(ctx context.Context, req RunRequest) (string, func(), error) {
		return "fdrt_v1.cancel-test-token", func() { revoked.Add(1) }, nil
	}

	runner := newTestPiRunner(t, "hang_with_child", adm, 256, tokenDir, issuer)

	type procInfo struct {
		PID           int    `json:"pid"`
		GrandchildPID int    `json:"grandchild_pid"`
		TokenFile     string `json:"token_file"`
	}
	startedCh := make(chan procInfo, 1)

	runCtx, cancel := context.WithCancel(context.Background())
	defer cancel()

	type runOutcome struct {
		res RunResult
		err error
	}
	doneCh := make(chan runOutcome, 1)

	go func() {
		res, err := runner.Run(runCtx, RunRequest{
			Run:          AgentRun{ID: "run-cancel-tree-1"},
			Conversation: Conversation{ID: "conv-cancel", SpaceSlug: "ops"},
			UserMessage:  Message{ContentMD: "sleep forever"},
			Mode:         RunModeExecute,
		}, func(ev RunEvent) {
			if ev.Type == RunEventStatus && len(ev.Payload) > 0 {
				var info procInfo
				if json.Unmarshal(ev.Payload, &info) == nil && info.PID > 0 {
					select {
					case startedCh <- info:
					default:
					}
				}
			}
		})
		doneCh <- runOutcome{res: res, err: err}
	}()

	var info procInfo
	select {
	case info = <-startedCh:
	case outcome := <-doneCh:
		t.Fatalf("run exited prematurely before status event: res=%+v err=%v", outcome.res, outcome.err)
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for hang_with_child subprocess to start")
	}

	// Verify active state before cancel: PiRPCRunner does not double-acquire admission (owned by Service),
	// and the 0640 dual-UID token file exists while running.
	if snap := adm.Snapshot(); snap.UsedMB != 0 || len(snap.ActiveByKind) != 0 {
		t.Fatalf("expected PiRPCRunner.Run not to double-acquire admission, got %+v", snap)
	}
	if st, err := os.Stat(info.TokenFile); err != nil {
		t.Fatalf("expected token file %s to exist while running: %v", info.TokenFile, err)
	} else if st.Mode().Perm() != 0o640 {
		t.Fatalf("expected token file mode 0640 while running, got %#o", st.Mode().Perm())
	}

	// Wait 200ms as required, then cancel and measure teardown latency.
	time.Sleep(200 * time.Millisecond)
	cancelAt := time.Now()
	cancel()

	var outcome runOutcome
	select {
	case outcome = <-doneCh:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for canceled PiRPCRunner.Run to return")
	}
	cancelElapsed := time.Since(cancelAt)

	if cancelElapsed > time.Second {
		t.Fatalf("cancel teardown took %v, exceeds <= 1s SLA", cancelElapsed)
	}
	if !errors.Is(outcome.err, context.Canceled) {
		t.Fatalf("expected context.Canceled error, got %v", outcome.err)
	}

	// Verify both child AND grandchild PIDs are dead.
	assertProcessDead := func(label string, pid int) {
		t.Helper()
		if pid <= 0 {
			return
		}
		deadline := time.Now().Add(500 * time.Millisecond)
		for time.Now().Before(deadline) {
			err := syscall.Kill(pid, 0)
			if errors.Is(err, syscall.ESRCH) {
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		t.Fatalf("expected %s (pid=%d) to be dead after KillTree, but signal 0 succeeded", label, pid)
	}
	assertProcessDead("child", info.PID)
	assertProcessDead("grandchild", info.GrandchildPID)

	// Verify token file physically deleted, revoke invoked, and memory admission back to 0.
	if _, err := os.Stat(info.TokenFile); !os.IsNotExist(err) {
		t.Fatalf("expected token file %s deleted after cancel, stat err=%v", info.TokenFile, err)
	}
	if revoked.Load() != 1 {
		t.Fatalf("expected revoke called once on cancel, got %d", revoked.Load())
	}
	if snap := adm.Snapshot(); snap.UsedMB != 0 || len(snap.ActiveByKind) != 0 {
		t.Fatalf("expected admission UsedMB=0 after cancel, got %+v", snap)
	}
}

func TestPiRPCRunner_ProtocolErrorCleansUp(t *testing.T) {
	tokenDir := t.TempDir()
	adm := memory.NewAdmission(memory.Config{HostMemoryMB: 4096})

	var revoked atomic.Int32
	runner := newTestPiRunner(t, "error_frame", adm, 256, tokenDir, func(ctx context.Context, req RunRequest) (string, func(), error) {
		return "fdrt_v1.err-token", func() { revoked.Add(1) }, nil
	})

	_, err := runner.Run(context.Background(), RunRequest{
		Run:          AgentRun{ID: "run-err-1"},
		Conversation: Conversation{ID: "conv-err", SpaceSlug: "ops"},
		UserMessage:  Message{ContentMD: "trigger error"},
	}, nil)
	if err == nil || !strings.Contains(err.Error(), "upstream rate limit exceeded") {
		t.Fatalf("expected protocol error containing 'upstream rate limit exceeded', got %v", err)
	}

	tokenPath := filepath.Join(tokenDir, "run-run-err-1.token")
	if _, sErr := os.Stat(tokenPath); !os.IsNotExist(sErr) {
		t.Fatalf("expected token file %s deleted after error, stat err=%v", tokenPath, sErr)
	}
	if revoked.Load() != 1 {
		t.Fatalf("expected revoke called once on error, got %d", revoked.Load())
	}
	if snap := adm.Snapshot(); snap.UsedMB != 0 {
		t.Fatalf("expected admission UsedMB=0 after error, got %+v", snap)
	}
}

func TestPiRPCRunner_NoDoubleMemoryAdmissionAcquire(t *testing.T) {
	tokenDir := t.TempDir()
	// Budget allows exactly 1x KindPi (384 MiB). If PiRPCRunner acquired a second lease,
	// this run would block or fail with ErrAdmissionDenied while Service holds the single lease.
	adm := memory.NewAdmission(memory.Config{
		HostMemoryMB:  1024,
		TotalBudgetMB: 384,
	})

	serviceLease, err := adm.Acquire(context.Background(), memory.KindPi, 384)
	if err != nil {
		t.Fatalf("simulate Service.Acquire(KindPi): %v", err)
	}
	defer serviceLease.Release()

	runner := newTestPiRunner(t, "stream", adm, 384, tokenDir, func(ctx context.Context, req RunRequest) (string, func(), error) {
		return "fdrt_v1.single-quota-token", func() {}, nil
	})

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	res, err := runner.Run(ctx, RunRequest{
		Run:          AgentRun{ID: "run-single-quota-1"},
		Conversation: Conversation{ID: "conv-quota", SpaceSlug: "ops"},
		UserMessage:  Message{ContentMD: "single-quota"},
		Mode:         RunModeExecute,
	}, nil)
	if err != nil {
		t.Fatalf("expected PiRPCRunner.Run to succeed under 1x KindPi budget held by Service, got %v", err)
	}
	if !strings.Contains(res.ContentMD, "single-quota") {
		t.Fatalf("unexpected ContentMD: %q", res.ContentMD)
	}
	if snap := adm.Snapshot(); snap.UsedMB != 384 || snap.ActiveByKind[memory.KindPi] != 1 {
		t.Fatalf("expected exactly 1x KindPi (384 MiB) held by Service, got %+v", snap)
	}
}
