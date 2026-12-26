package workflows

import (
	"context"
	"encoding/json"
	"errors"
	"os/exec"
	"strings"
	"testing"
	"time"
)

func TestRunPythonCode_ExecutionAndADR0010SandboxIsolation(t *testing.T) {
	if _, err := exec.LookPath("python3"); err != nil {
		t.Skip("python3 not installed on test host")
	}
	ctx := context.Background()

	// 1. Missing binary fails closed with ErrPythonRuntimeUnavailable.
	if _, err := RunPythonCode(ctx, PythonSandboxRequest{
		Code:         "return {'ok': True}",
		PythonBinary: "python3-nonexistent-binary-xyz",
	}); !errors.Is(err, ErrPythonRuntimeUnavailable) {
		t.Fatalf("expected ErrPythonRuntimeUnavailable, got %v", err)
	}

	// 2. Supports `def main(input):` and captures print() into Logs without corrupting stdout JSON.
	resMain, err := RunPythonCode(ctx, PythonSandboxRequest{
		Code: `
def main(inp):
    print("debug trace", inp["vars"]["rate"])
    items = inp["trigger"]["prices"]
    return {"total": sum(items) * inp["vars"]["rate"], "count": len(items)}
`,
		Input: map[string]any{
			"trigger": map[string]any{"prices": []any{10, 20, 30}},
			"vars":    map[string]any{"rate": 2},
		},
	})
	if err != nil {
		t.Fatalf("RunPythonCode def main: %v", err)
	}
	var outMain map[string]any
	if err := json.Unmarshal(resMain.Output, &outMain); err != nil {
		t.Fatalf("unmarshal main output: %v", err)
	}
	if outMain["total"] != float64(120) || outMain["count"] != float64(3) {
		t.Fatalf("unexpected main output: %+v", outMain)
	}
	if !strings.Contains(resMain.Logs, "debug trace 2") {
		t.Fatalf("expected print() captured in Logs, got %q", resMain.Logs)
	}

	// 3. Supports inline `return` body via `executeCodeNode` with `language: "python"`.
	t.Setenv("FDBASE_TEST_SECRET_LEAK_CHECK", "TOP_SECRET_DO_NOT_LEAK")
	codeOutcome, err := executeCodeNode(ctx, json.RawMessage(`{
		"language": "python",
		"code": "import os\nreturn {'has_secret': 'FDBASE_TEST_SECRET_LEAK_CHECK' in os.environ, 'sum': vars['x'] + 5}"
	}`), map[string]any{
		"vars": map[string]any{"x": 37},
	})
	if err != nil {
		t.Fatalf("executeCodeNode python: %v", err)
	}
	var envCheck map[string]any
	if err := json.Unmarshal(codeOutcome.Output, &envCheck); err != nil {
		t.Fatalf("unmarshal inline output: %v", err)
	}
	if envCheck["has_secret"] != false || envCheck["sum"] != float64(42) {
		t.Fatalf("SECURITY FAILURE or wrong result in python code node: %+v", envCheck)
	}

	// 4. Unsupported language fails closed (never falls through to QuickJS!).
	if _, err := executeCodeNode(ctx, json.RawMessage(`{"language":"bash","code":"id"}`), nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for unsupported language 'bash', got %v", err)
	}

	// 5. PEP 578 audit hook blocks network sockets, subprocess spawning, and host filesystem reads.
	escapeAttempts := []struct {
		name string
		code string
	}{
		{
			name: "network socket",
			code: "import socket\ns = socket.socket(socket.AF_INET, socket.SOCK_STREAM)\nreturn {'ok': True}",
		},
		{
			name: "subprocess spawn",
			code: "import subprocess\nsubprocess.run(['id'])\nreturn {'ok': True}",
		},
		{
			name: "host filesystem read outside sandbox dir",
			code: "with open('/etc/hosts', 'r') as f:\n    return {'hosts': f.read()}",
		},
	}
	for _, tc := range escapeAttempts {
		t.Run("blocks_"+tc.name, func(t *testing.T) {
			_, err := RunPythonCode(ctx, PythonSandboxRequest{
				Code:    tc.code,
				Timeout: 2 * time.Second,
			})
			if err == nil {
				t.Fatalf("SECURITY FAILURE: python sandbox allowed %s", tc.name)
			}
			if !strings.Contains(err.Error(), "PermissionError") && !strings.Contains(err.Error(), "sandbox:") {
				t.Fatalf("expected sandbox PermissionError for %s, got: %v", tc.name, err)
			}
		})
	}

	// 6. Infinite loop terminates deterministically on timeout.
	_, err = RunPythonCode(ctx, PythonSandboxRequest{
		Code:    "while True:\n    pass",
		Timeout: 250 * time.Millisecond,
	})
	if err == nil || !strings.Contains(err.Error(), "timed out") {
		t.Fatalf("expected timeout error on infinite loop, got %v", err)
	}
}
