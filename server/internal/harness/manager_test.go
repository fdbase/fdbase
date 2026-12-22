package harness_test

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/harness"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

// TestHelperPiRPCProcess simulates `pi --mode rpc` over stdin/stdout JSONL for deterministic tests.
func TestHelperPiRPCProcess(t *testing.T) {
	if os.Getenv("STELLQORE_TEST_PI_HELPER") != "1" {
		return
	}
	reader := bufio.NewReader(os.Stdin)
	for {
		line, err := reader.ReadBytes('\n')
		if err != nil {
			os.Exit(0)
		}
		var cmd map[string]any
		if json.Unmarshal(line, &cmd) != nil {
			continue
		}
		id, _ := cmd["id"].(string)
		typ, _ := cmd["type"].(string)

		switch typ {
		case "prompt":
			msg, _ := cmd["message"].(string)
			emitJSON(map[string]any{
				"id":      id,
				"type":    "response",
				"command": "prompt",
				"success": true,
				"data":    map[string]any{"disposition": "started"},
			})
			emitJSON(map[string]any{"type": "agent_start"})
			emitJSON(map[string]any{
				"type":    "message_start",
				"message": map[string]any{"role": "assistant"},
			})
			emitJSON(map[string]any{
				"type": "message_update",
				"assistantMessageEvent": map[string]any{
					"type":  "thinking_delta",
					"delta": "思考中...",
				},
			})
			emitJSON(map[string]any{
				"type":       "tool_execution_start",
				"toolCallId": "call_1",
				"toolName":   "ls",
				"args":       map[string]any{"path": "."},
			})
			emitJSON(map[string]any{
				"type":       "tool_execution_end",
				"toolCallId": "call_1",
				"toolName":   "ls",
				"result":     map[string]any{"ok": true},
				"isError":    false,
				"durationMs": 12,
			})
			emitJSON(map[string]any{
				"type": "message_update",
				"assistantMessageEvent": map[string]any{
					"type":  "text_delta",
					"delta": "已收到任务：" + msg,
				},
			})
			emitJSON(map[string]any{
				"type":    "message_end",
				"message": map[string]any{"role": "assistant", "stopReason": "stop"},
			})
			emitJSON(map[string]any{"type": "agent_settled", "aborted": false})
		case "abort":
			emitJSON(map[string]any{
				"id":      id,
				"type":    "response",
				"command": "abort",
				"success": true,
			})
		}
	}
}

func emitJSON(v any) {
	b, _ := json.Marshal(v)
	fmt.Println(string(b))
}

func TestManagerPromptStreamAndReplay(t *testing.T) {
	dataDir := t.TempDir()
	store, err := storage.NewLocalStore(dataDir)
	if err != nil {
		t.Fatal(err)
	}

	builder := func(ctx context.Context, spec harness.SessionSpec) *exec.Cmd {
		cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=TestHelperPiRPCProcess")
		cmd.Env = append(os.Environ(), "STELLQORE_TEST_PI_HELPER=1")
		return cmd
	}

	mgr := harness.NewManager("pi", dataDir, store, builder)
	defer mgr.Close()

	sp, err := store.GetSpaceBySlug(context.Background(), "org-all")
	if err != nil {
		t.Fatal(err)
	}
	sess, err := mgr.CreateSession(context.Background(), sp, "", "execute", "")
	if err != nil {
		t.Fatal(err)
	}

	_, ch, cancel, err := mgr.Subscribe(context.Background(), sess.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer cancel()

	if _, err := mgr.SendPrompt(context.Background(), sess.ID, "盘点空间文档", ""); err != nil {
		t.Fatalf("send prompt failed: %v", err)
	}

	settled := false
	var lastSeq int64
	timeout := time.After(5 * time.Second)
	for !settled {
		select {
		case ev := <-ch:
			if ev.Seq <= lastSeq {
				t.Fatalf("expected strictly increasing seq, got %d after %d", ev.Seq, lastSeq)
			}
			lastSeq = ev.Seq
			if ev.Type == "agent_settled" {
				settled = true
			}
		case <-timeout:
			t.Fatal("timed out waiting for agent_settled")
		}
	}

	// Verify replay from afterSeq=1 returns subsequent events cleanly.
	missed, _, cancel2, err := mgr.Subscribe(context.Background(), sess.ID, 1)
	if err != nil {
		t.Fatal(err)
	}
	cancel2()
	if len(missed) == 0 || missed[0].Seq != 2 {
		t.Fatalf("expected replay starting at seq 2, got %#v", missed)
	}

	snap, err := mgr.GetSession(context.Background(), sess.ID)
	if err != nil {
		t.Fatal(err)
	}
	var msgs []harness.MessageView
	if err := json.Unmarshal(snap.Messages, &msgs); err != nil {
		t.Fatal(err)
	}
	if len(msgs) != 2 || msgs[1].Content != "已收到任务：盘点空间文档" || len(msgs[1].ToolCalls) != 1 {
		t.Fatalf("unexpected persisted messages snapshot: %#v", msgs)
	}
}

func TestLegacyManagerStripsParentSecretsWhenCmdEnvNil(t *testing.T) {
	t.Setenv("DATABASE_URL", "postgres://secret-db")
	t.Setenv("FDBASE_DATABASE_URL", "postgres://secret-fdbase-db")
	t.Setenv("FDBASE_MASTER_KEY", "secret-master-key")
	t.Setenv("FDBASE_CLUSTER_SECRET", "secret-cluster")
	t.Setenv("OPENAI_API_KEY", "sk-secret-openai")
	t.Setenv("ANTHROPIC_API_KEY", "sk-ant-secret")

	dataDir := t.TempDir()
	store, err := storage.NewLocalStore(dataDir)
	if err != nil {
		t.Fatal(err)
	}

	var gotEnvReport string
	envBuilder := func(ctx context.Context, spec harness.SessionSpec) *exec.Cmd {
		// Use sh -c with nil cmd.Env: SessionActor must populate safe allowlist before Start().
		script := `read line; printf '{"id":"req-1","type":"response","command":"prompt","success":true}\n'; ` +
			`printf '{"type":"message_start","message":{"role":"assistant"}}\n'; ` +
			`ENV_OUT=$(env | tr '\n' '|'); ` +
			`printf '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"%s"}}\n' "$ENV_OUT"; ` +
			`printf '{"type":"message_end","message":{"role":"assistant","stopReason":"stop"}}\n'; ` +
			`printf '{"type":"agent_settled","aborted":false}\n'`
		return exec.CommandContext(ctx, "sh", "-c", script)
	}

	mgr := harness.NewManager("pi", dataDir, store, envBuilder)
	defer mgr.Close()

	sp, err := store.GetSpaceBySlug(context.Background(), "org-all")
	if err != nil {
		t.Fatal(err)
	}
	sess, err := mgr.CreateSession(context.Background(), sp, "", "execute", "")
	if err != nil {
		t.Fatal(err)
	}

	_, ch, cancel, err := mgr.Subscribe(context.Background(), sess.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer cancel()

	if _, err := mgr.SendPrompt(context.Background(), sess.ID, "audit", ""); err != nil {
		t.Fatalf("send prompt failed: %v", err)
	}

	timeout := time.After(5 * time.Second)
	for {
		select {
		case ev := <-ch:
			if ev.Type == "agent_settled" {
				goto done
			}
		case <-timeout:
			t.Fatal("timed out waiting for agent_settled")
		}
	}

done:
	snap, err := mgr.GetSession(context.Background(), sess.ID)
	if err != nil {
		t.Fatal(err)
	}
	var msgs []harness.MessageView
	if err := json.Unmarshal(snap.Messages, &msgs); err != nil {
		t.Fatal(err)
	}
	if len(msgs) < 2 {
		t.Fatalf("expected >= 2 messages, got %#v", msgs)
	}
	gotEnvReport = msgs[1].Content

	for _, forbidden := range []string{
		"DATABASE_URL",
		"FDBASE_DATABASE_URL",
		"FDBASE_MASTER_KEY",
		"FDBASE_CLUSTER_SECRET",
		"OPENAI_API_KEY",
		"ANTHROPIC_API_KEY",
		"secret-db",
		"secret-master-key",
		"sk-secret-openai",
	} {
		if strings.Contains(gotEnvReport, forbidden) {
			t.Fatalf("legacy harness leaked secret %q into child env: %s", forbidden, gotEnvReport)
		}
	}
	if !strings.Contains(gotEnvReport, "PATH=") {
		t.Fatalf("expected PATH in sanitized child env, got: %s", gotEnvReport)
	}
}

type slowPersistStore struct {
	storage.Store
	delay    time.Duration
	inFlight atomic.Int64
	saves    atomic.Int64
}

func (s *slowPersistStore) SaveSession(ctx context.Context, sess storage.SessionRecord) error {
	s.inFlight.Add(1)
	defer s.inFlight.Add(-1)
	time.Sleep(s.delay)
	s.saves.Add(1)
	return s.Store.SaveSession(ctx, sess)
}

func TestSessionActorStopWaitsForBackgroundPersistAndReadLoop(t *testing.T) {
	dataDir := t.TempDir()
	baseStore, err := storage.NewLocalStore(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	store := &slowPersistStore{
		Store: baseStore,
		delay: 40 * time.Millisecond,
	}

	// Subprocess emits response + message_end + agent_settled and exits immediately,
	// exercising the !a.running path in SessionActor.Stop() while SaveSession is still in flight.
	fastExitBuilder := func(ctx context.Context, spec harness.SessionSpec) *exec.Cmd {
		script := `read line; printf '{"id":"req-1","type":"response","command":"prompt","success":true}\n'; ` +
			`printf '{"type":"message_start","message":{"role":"assistant"}}\n'; ` +
			`printf '{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"done"}}\n'; ` +
			`printf '{"type":"message_end","message":{"role":"assistant","stopReason":"stop"}}\n'; ` +
			`printf '{"type":"agent_settled","aborted":false}\n'`
		return exec.CommandContext(ctx, "sh", "-c", script)
	}

	mgr := harness.NewManager("pi", dataDir, store, fastExitBuilder)

	sp, err := store.GetSpaceBySlug(context.Background(), "org-all")
	if err != nil {
		t.Fatal(err)
	}
	sess, err := mgr.CreateSession(context.Background(), sp, "", "execute", "")
	if err != nil {
		t.Fatal(err)
	}

	_, ch, cancel, err := mgr.Subscribe(context.Background(), sess.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer cancel()

	if _, err := mgr.SendPrompt(context.Background(), sess.ID, "flush-on-stop", ""); err != nil {
		t.Fatalf("send prompt failed: %v", err)
	}

	timeout := time.After(5 * time.Second)
	for {
		select {
		case ev := <-ch:
			if ev.Type == "agent_settled" {
				goto closeNow
			}
		case <-timeout:
			t.Fatal("timed out waiting for agent_settled")
		}
	}

closeNow:
	// Close must block until readLoop and all background SaveSession goroutines have fully finished.
	mgr.Close()

	if got := store.inFlight.Load(); got != 0 {
		t.Fatalf("expected 0 in-flight SaveSession calls after Close(), got %d", got)
	}
	savesAfterClose := store.saves.Load()
	if savesAfterClose < 2 {
		t.Fatalf("expected persisted snapshots before Close() returned, got %d saves", savesAfterClose)
	}
	// Verify no straggler writes happen after Close() returns.
	time.Sleep(60 * time.Millisecond)
	if got := store.saves.Load(); got != savesAfterClose {
		t.Fatalf("unexpected SaveSession after Close(): before=%d after=%d", savesAfterClose, got)
	}
}
