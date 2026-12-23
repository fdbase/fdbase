package conversations

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
)

// TestHelperACPProcess acts as a deterministic fake ACP JSON-RPC 2.0 stdio subprocess
// when invoked with GO_WANT_HELPER_ACP_PROCESS=1.
func TestHelperACPProcess(t *testing.T) {
	if os.Getenv("GO_WANT_HELPER_ACP_PROCESS") != "1" {
		return
	}
	scenario := os.Getenv("ACP_TEST_SCENARIO")
	reader := bufio.NewReader(os.Stdin)
	writeJSON := func(v any) {
		b, _ := json.Marshal(v)
		_, _ = fmt.Fprintln(os.Stdout, string(b))
	}

	var sessionID = "acp-sess-1"
	for {
		line, err := reader.ReadBytes('\n')
		if len(line) == 0 && err != nil {
			os.Exit(0)
		}
		var msg struct {
			JSONRPC string          `json:"jsonrpc"`
			ID      json.RawMessage `json:"id,omitempty"`
			Method  string          `json:"method,omitempty"`
			Params  json.RawMessage `json:"params,omitempty"`
			Result  json.RawMessage `json:"result,omitempty"`
		}
		if json.Unmarshal(line, &msg) != nil {
			if err != nil {
				os.Exit(0)
			}
			continue
		}

		switch msg.Method {
		case "initialize":
			// Verify no control-plane secrets leaked into child env.
			for _, secretKey := range []string{"FDBASE_MASTER_KEY", "DATABASE_URL", "FDBASE_DATABASE_URL", "CLAUDE_CODE_OAUTH_TOKEN"} {
				if os.Getenv(secretKey) != "" {
					writeJSON(map[string]any{
						"jsonrpc": "2.0",
						"id":      msg.ID,
						"error":   map[string]any{"code": -32099, "message": "leaked secret env: " + secretKey},
					})
					os.Exit(2)
				}
			}
			writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"id":      msg.ID,
				"result": map[string]any{
					"protocolVersion": 1,
					"agentInfo":       map[string]any{"name": "fake-acp", "version": "1.0.0"},
				},
			})

		case "session/new":
			writeJSON(map[string]any{
				"jsonrpc": "2.0",
				"id":      msg.ID,
				"result":  map[string]any{"sessionId": sessionID},
			})

		case "session/prompt":
			switch scenario {
			case "stream":
				writeJSON(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": sessionID,
						"update": map[string]any{
							"sessionUpdate": "agent_thought_chunk",
							"content":       map[string]any{"type": "text", "text": "planning..."},
						},
					},
				})
				writeJSON(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": sessionID,
						"update": map[string]any{
							"sessionUpdate": "tool_call",
							"toolCallId":    "tc-1",
							"title":         "read_file",
						},
					},
				})
				writeJSON(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": sessionID,
						"update": map[string]any{
							"sessionUpdate": "tool_call_update",
							"toolCallId":    "tc-1",
							"title":         "read_file",
							"status":        "completed",
						},
					},
				})
				writeJSON(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": sessionID,
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"content":       map[string]any{"type": "text", "text": "Hello "},
						},
					},
				})
				writeJSON(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": sessionID,
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"content":       map[string]any{"type": "text", "text": "from ACP!"},
						},
					},
				})
				writeJSON(map[string]any{
					"jsonrpc": "2.0",
					"id":      msg.ID,
					"result":  map[string]any{"stopReason": "end_turn"},
				})

			case "permission":
				// Ask host for permission before producing final text.
				writeJSON(map[string]any{
					"jsonrpc": "2.0",
					"id":      "perm-1",
					"method":  "session/request_permission",
					"params": map[string]any{
						"sessionId": sessionID,
						"toolCall":  map[string]any{"toolCallId": "tc-perm-1", "title": "bash_exec", "kind": "execute"},
						"options": []map[string]any{
							{"optionId": "allow_once", "name": "Allow once", "kind": "allow_once"},
							{"optionId": "reject_once", "name": "Reject once", "kind": "reject_once"},
						},
					},
				})
				// Wait for host JSON-RPC response to perm-1.
				respLine, rErr := reader.ReadBytes('\n')
				if rErr != nil && len(respLine) == 0 {
					os.Exit(1)
				}
				var permResp struct {
					Result json.RawMessage `json:"result,omitempty"`
				}
				_ = json.Unmarshal(respLine, &permResp)
				var permResult struct {
					Outcome struct {
						Outcome  string `json:"outcome"`
						OptionID string `json:"optionId"`
					} `json:"outcome"`
					Meta map[string]any `json:"_meta"`
				}
				_ = json.Unmarshal(permResp.Result, &permResult)

				reason, _ := permResult.Meta["reason"].(string)
				reply := "DENIED:" + reason
				if permResult.Outcome.Outcome == "selected" {
					reply = "APPROVED:executed"
				}
				writeJSON(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": sessionID,
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"content":       map[string]any{"type": "text", "text": reply},
						},
					},
				})
				writeJSON(map[string]any{
					"jsonrpc": "2.0",
					"id":      msg.ID,
					"result":  map[string]any{"stopReason": "end_turn"},
				})

			case "hang":
				writeJSON(map[string]any{
					"jsonrpc": "2.0",
					"method":  "session/update",
					"params": map[string]any{
						"sessionId": sessionID,
						"update": map[string]any{
							"sessionUpdate": "agent_message_chunk",
							"content":       map[string]any{"type": "text", "text": "starting..."},
						},
					},
				})
				time.Sleep(30 * time.Second)
				os.Exit(0)
			}
		}

		if err != nil {
			os.Exit(0)
		}
	}
}

func newTestACPRunner(t *testing.T, scenario string, extraCfg func(*ACPRunnerConfig)) *ACPRunner {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("resolve test binary: %v", err)
	}
	cfg := ACPRunnerConfig{
		Engine:          "acp:opencode",
		DisplayName:     "Fake ACP",
		Binary:          exe,
		Args:            []string{"-test.run=^TestHelperACPProcess$"},
		AllowedBinaries: []string{exe},
		ExtraEnv: map[string]string{
			"GO_WANT_HELPER_ACP_PROCESS": "1",
			"ACP_TEST_SCENARIO":          scenario,
		},
		DefaultWorkDir:    t.TempDir(),
		SupportsLocalOnly: false,
	}
	if extraCfg != nil {
		extraCfg(&cfg)
	}
	r, err := NewACPRunner(cfg)
	if err != nil {
		t.Fatalf("NewACPRunner failed: %v", err)
	}
	return r
}

func TestACPRunner_StreamingAndSecretIsolation(t *testing.T) {
	// Plant parent secrets to prove ACPRunner never leaks them into child process.
	t.Setenv("FDBASE_MASTER_KEY", "super-secret-master-key")
	t.Setenv("DATABASE_URL", "postgres://secret@localhost/db")
	t.Setenv("CLAUDE_CODE_OAUTH_TOKEN", "forbidden-oauth-token")

	runner := newTestACPRunner(t, "stream", nil)

	var (
		mu     sync.Mutex
		events []RunEvent
	)
	res, err := runner.Run(context.Background(), RunRequest{
		SpaceID: "space-1",
		Conversation: Conversation{
			ID: "conv-1",
		},
		Run:         AgentRun{ID: "run-stream-1", Engine: "acp:opencode"},
		UserMessage: Message{ContentMD: "say hello"},
	}, func(ev RunEvent) {
		mu.Lock()
		events = append(events, ev)
		mu.Unlock()
	})
	if err != nil {
		t.Fatalf("ACPRunner.Run failed: %v", err)
	}
	if res.ContentMD != "Hello from ACP!" {
		t.Fatalf("expected ContentMD %q, got %q", "Hello from ACP!", res.ContentMD)
	}
	if len(res.ToolMeta) == 0 || !strings.Contains(string(res.ToolMeta), "read_file") {
		t.Fatalf("expected ToolMeta containing read_file, got %s", string(res.ToolMeta))
	}

	mu.Lock()
	defer mu.Unlock()
	var sawThinking, sawToolStart, sawToolEnd, sawText bool
	for _, ev := range events {
		switch ev.Type {
		case RunEventThinkingDelta:
			sawThinking = true
		case RunEventToolStart:
			sawToolStart = true
		case RunEventToolEnd:
			sawToolEnd = true
		case RunEventTextDelta:
			sawText = true
		}
	}
	if !sawThinking || !sawToolStart || !sawToolEnd || !sawText {
		t.Fatalf("missing expected normalized events: thinking=%v toolStart=%v toolEnd=%v text=%v",
			sawThinking, sawToolStart, sawToolEnd, sawText)
	}
}

func TestACPRunner_HITLPermissionApproveDenyAndTimeout(t *testing.T) {
	t.Run("approved", func(t *testing.T) {
		var seenReq HITLPermissionRequest
		runner := newTestACPRunner(t, "permission", func(cfg *ACPRunnerConfig) {
			cfg.HITLApproval = func(ctx context.Context, req HITLPermissionRequest) (HITLPermissionDecision, error) {
				seenReq = req
				return HITLPermissionDecision{ApprovalID: "appr-1", Approved: true}, nil
			}
		})
		res, err := runner.Run(context.Background(), RunRequest{
			SpaceID:      "space-1",
			Conversation: Conversation{ID: "conv-1"},
			Run:          AgentRun{ID: "run-perm-ok"},
			UserMessage:  Message{ContentMD: "run command"},
		}, nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if res.ContentMD != "APPROVED:executed" {
			t.Fatalf("expected APPROVED:executed, got %q", res.ContentMD)
		}
		if seenReq.ToolName != "bash_exec" || seenReq.RunID != "run-perm-ok" {
			t.Fatalf("unexpected HITL request: %+v", seenReq)
		}
	})

	t.Run("denied", func(t *testing.T) {
		runner := newTestACPRunner(t, "permission", func(cfg *ACPRunnerConfig) {
			cfg.HITLApproval = func(ctx context.Context, req HITLPermissionRequest) (HITLPermissionDecision, error) {
				return HITLPermissionDecision{ApprovalID: "appr-2", Approved: false, Note: "policy rejected"}, nil
			}
		})
		res, err := runner.Run(context.Background(), RunRequest{
			Run:         AgentRun{ID: "run-perm-deny"},
			UserMessage: Message{ContentMD: "run command"},
		}, nil)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if !strings.Contains(res.ContentMD, "DENIED:policy rejected") {
			t.Fatalf("expected DENIED:policy rejected, got %q", res.ContentMD)
		}
	})

	t.Run("timeout auto-deny prevents hang", func(t *testing.T) {
		runner := newTestACPRunner(t, "permission", func(cfg *ACPRunnerConfig) {
			cfg.HITLTimeout = 150 * time.Millisecond
			cfg.HITLApproval = func(ctx context.Context, req HITLPermissionRequest) (HITLPermissionDecision, error) {
				<-ctx.Done()
				return HITLPermissionDecision{}, ctx.Err()
			}
		})
		start := time.Now()
		res, err := runner.Run(context.Background(), RunRequest{
			Run:         AgentRun{ID: "run-perm-timeout"},
			UserMessage: Message{ContentMD: "run command"},
		}, nil)
		elapsed := time.Since(start)
		if err != nil {
			t.Fatalf("unexpected error on auto-deny timeout: %v", err)
		}
		if !strings.Contains(res.ContentMD, "DENIED:denied (timeout)") {
			t.Fatalf("expected timeout auto-deny message, got %q", res.ContentMD)
		}
		if elapsed > 2*time.Second {
			t.Fatalf("expected fast auto-deny, took %v", elapsed)
		}
	})
}

func TestACPRunner_LocalOnlyViolationBlocked(t *testing.T) {
	runner := newTestACPRunner(t, "stream", func(cfg *ACPRunnerConfig) {
		cfg.SupportsLocalOnly = false
	})

	_, err := runner.Run(context.Background(), RunRequest{
		SpaceModelPolicy: SpaceModelPolicyLocalOnly,
		Run:              AgentRun{ID: "run-local-only-blocked"},
		UserMessage:      Message{ContentMD: "sensitive data"},
	}, nil)
	if !errors.Is(err, ErrLocalOnlyViolation) {
		t.Fatalf("expected ErrLocalOnlyViolation, got %v", err)
	}
}

func TestACPRunner_ContextCancelKillsTreePromptly(t *testing.T) {
	runner := newTestACPRunner(t, "hang", nil)
	ctx, cancel := context.WithCancel(context.Background())

	started := make(chan struct{})
	var once sync.Once
	go func() {
		<-started
		cancel()
	}()

	start := time.Now()
	_, err := runner.Run(ctx, RunRequest{
		Run:         AgentRun{ID: "run-cancel-1"},
		UserMessage: Message{ContentMD: "hang forever"},
	}, func(ev RunEvent) {
		if ev.Type == RunEventTextDelta {
			once.Do(func() { close(started) })
		}
	})
	elapsed := time.Since(start)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
	if elapsed > 2*time.Second {
		t.Fatalf("expected prompt KillTree cancellation (<2s), took %v", elapsed)
	}
}

func TestNewACPRunner_ValidationGuards(t *testing.T) {
	if _, err := NewACPRunner(ACPRunnerConfig{Binary: "/bin/sh"}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected non-allowlisted binary to be rejected, got %v", err)
	}
	if _, err := NewACPRunner(ACPRunnerConfig{
		Binary:   "opencode",
		ExtraEnv: map[string]string{"CLAUDE_CODE_OAUTH_TOKEN": "tok"},
	}); !errors.Is(err, drivers.ErrForbiddenEnvVar) {
		t.Fatalf("expected CLAUDE_CODE_OAUTH_TOKEN to be rejected, got %v", err)
	}
	if _, err := NewACPRunner(ACPRunnerConfig{
		Binary:   "opencode",
		ExtraEnv: map[string]string{"FDBASE_MASTER_KEY": "secret"},
	}); !errors.Is(err, drivers.ErrForbiddenEnvVar) {
		t.Fatalf("expected FDBASE_MASTER_KEY to be rejected, got %v", err)
	}
}

func TestDiscoverLocalCLIAgents_MockPATH(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell script test skipped on windows")
	}
	tmpBin := t.TempDir()
	script := "#!/bin/sh\necho 'opencode v1.4.2'\n"
	opencodeBin := filepath.Join(tmpBin, "opencode")
	if err := os.WriteFile(opencodeBin, []byte(script), 0o755); err != nil {
		t.Fatalf("write mock binary: %v", err)
	}
	t.Setenv("PATH", tmpBin)

	results := DiscoverLocalCLIAgents(context.Background())
	if len(results) != len(DefaultLocalCLIAgentSpecs) {
		t.Fatalf("expected %d discovery results, got %d", len(DefaultLocalCLIAgentSpecs), len(results))
	}

	var foundOpenCode *ProbeResult
	for i := range results {
		if results[i].Caps.Engine == "acp:opencode" {
			foundOpenCode = &results[i]
		}
		// Never mark auth_ready=true from read-only host discovery without reading credentials.
		if results[i].AuthReady {
			t.Fatalf("expected read-only DiscoverLocalCLIAgents to leave AuthReady=false for %s", results[i].Caps.Engine)
		}
	}
	if foundOpenCode == nil || !foundOpenCode.Available || foundOpenCode.Version != "1.4.2" {
		t.Fatalf("expected available opencode 1.4.2, got %+v", foundOpenCode)
	}
}

type fakeNodeBridge struct {
	mu          sync.Mutex
	nodes       []OnlineComputeNode
	dispatched  []RemoteDispatchRequest
	cancelledID string
}

func (f *fakeNodeBridge) DispatchRun(ctx context.Context, req RemoteDispatchRequest, emit func(RunEvent), _ HITLApprovalFunc) (RunResult, error) {
	f.mu.Lock()
	f.dispatched = append(f.dispatched, req)
	f.mu.Unlock()
	if emit != nil {
		emit(RunEvent{Type: RunEventTextDelta, Delta: "remote-ok"})
	}
	return RunResult{ContentMD: "remote-ok"}, nil
}

func (f *fakeNodeBridge) CancelRun(_ context.Context, _, runID, _ string) error {
	f.mu.Lock()
	f.cancelledID = runID
	f.mu.Unlock()
	return nil
}

func (f *fakeNodeBridge) IsNodeOnline(slug string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, n := range f.nodes {
		if n.Slug == slug {
			return true
		}
	}
	return false
}

func (f *fakeNodeBridge) ListOnlineNodes() []OnlineComputeNode {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]OnlineComputeNode, len(f.nodes))
	copy(out, f.nodes)
	return out
}

func TestRunnerRegistry_ListRuntimesAndLocalOnlyPolicy(t *testing.T) {
	piRunner, err := NewPiRPCRunner(PiRunnerConfig{
		Binary: "pi",
		TokenIssuer: func(ctx context.Context, req RunRequest) (string, func(), error) {
			return "tok", func() {}, nil
		},
	})
	if err != nil {
		t.Fatalf("NewPiRPCRunner: %v", err)
	}
	acpRunner := newTestACPRunner(t, "stream", func(cfg *ACPRunnerConfig) {
		cfg.Engine = "acp:opencode"
		cfg.SupportsLocalOnly = false
	})

	bridge := &fakeNodeBridge{
		nodes: []OnlineComputeNode{
			{
				Slug: "macbook-pro",
				Name: "Alice MacBook",
				InstalledAgents: []RemoteInstalledAgent{
					{ID: "codex", DisplayName: "Codex CLI", Available: true, AuthReady: true, Version: "0.2.0", Protocol: "codex-app-server"},
				},
				LocalModels: []RemoteLocalModel{
					{Engine: "mlx", Status: "online", Models: []string{"qwen3-32b"}},
				},
			},
		},
	}

	reg := NewRunnerRegistry(
		WithNodeBridge(bridge),
		WithLocalDiscovery(func(ctx context.Context) []ProbeResult {
			return []ProbeResult{
				{
					Available: true,
					Version:   "0.9.0",
					Binary:    "/usr/local/bin/goose",
					Caps: RunnerCapabilities{
						Engine:            "acp:goose",
						DisplayName:       "Goose",
						Protocol:          "acp-stdio",
						BillingMode:       BillingModeBYOK,
						SupportsLocalOnly: false,
						Locality:          LocalityServerProcess,
					},
				},
			}
		}),
	)
	if err := reg.Register(piRunner); err != nil {
		t.Fatalf("register pi: %v", err)
	}
	if err := reg.Register(acpRunner); err != nil {
		t.Fatalf("register acp: %v", err)
	}

	runtimes := reg.ListRuntimes(context.Background(), SpaceModelPolicyLocalOnly)
	byEngine := make(map[string]RuntimeInfo)
	for _, rt := range runtimes {
		byEngine[rt.Engine] = rt
	}
	if !byEngine["pi"].AllowedInSpace {
		t.Fatalf("expected pi to be allowed in local_only space: %+v", byEngine["pi"])
	}
	if byEngine["acp:opencode"].AllowedInSpace || byEngine["acp:opencode"].BlockedReason != "LOCAL_ONLY_VIOLATION" {
		t.Fatalf("expected acp:opencode blocked in local_only space: %+v", byEngine["acp:opencode"])
	}
	if byEngine["acp:goose"].AllowedInSpace {
		t.Fatalf("expected discovered acp:goose blocked in local_only space: %+v", byEngine["acp:goose"])
	}
	if codexRT, ok := byEngine["acp:codex"]; !ok || codexRT.NodeSlug != "macbook-pro" || codexRT.AllowedInSpace {
		t.Fatalf("expected remote macbook-pro acp:codex blocked in local_only space, got %+v", codexRT)
	}

	// Verify Resolve enforces local_only and routes remote node in "any" policy.
	if _, err := reg.Resolve(context.Background(), RunRequest{
		SpaceModelPolicy: SpaceModelPolicyLocalOnly,
		Run:              AgentRun{Engine: "acp:opencode"},
	}); !errors.Is(err, ErrLocalOnlyViolation) {
		t.Fatalf("expected ErrLocalOnlyViolation on Resolve, got %v", err)
	}

	res, err := reg.Run(context.Background(), RunRequest{
		SpaceModelPolicy: SpaceModelPolicyAny,
		ComputeNodeSlug:  "macbook-pro",
		Run:              AgentRun{ID: "run-remote-1", Engine: "acp:codex"},
		UserMessage:      Message{ContentMD: "hello remote"},
	}, nil)
	if err != nil {
		t.Fatalf("expected remote run success, got %v", err)
	}
	if res.ContentMD != "remote-ok" {
		t.Fatalf("expected remote-ok, got %q", res.ContentMD)
	}
	if len(bridge.dispatched) != 1 || bridge.dispatched[0].Engine != "codex" {
		t.Fatalf("expected remote engine stripped to 'codex', got %+v", bridge.dispatched)
	}
}
