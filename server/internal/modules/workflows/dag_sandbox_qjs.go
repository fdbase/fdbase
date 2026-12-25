package workflows

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/fastschema/qjs"
)

const (
	// DefaultJSSandboxMemoryBytes caps QuickJS Wasm heap memory at 32 MiB.
	DefaultJSSandboxMemoryBytes = 32 * 1024 * 1024
	// DefaultJSSandboxStackBytes caps QuickJS Wasm JS stack at 1 MiB.
	DefaultJSSandboxStackBytes = 1 * 1024 * 1024
	// DefaultJSSandboxTimeout is the default hard wall-clock deadline for Code nodes.
	DefaultJSSandboxTimeout = 3 * time.Second
	// MaxJSSandboxTimeout caps user-configured Code node timeouts.
	MaxJSSandboxTimeout = 15 * time.Second
	// maxJSSandboxCodeBytes caps script source size at 128 KiB.
	maxJSSandboxCodeBytes = 128 * 1024
	// maxJSSandboxLogBytes caps captured console output at 64 KiB.
	maxJSSandboxLogBytes = 64 * 1024
	// MaxJSSandboxOutputBytes caps JSON output returned from a Code node at 256 KiB to protect PG WAL.
	MaxJSSandboxOutputBytes = 256 * 1024
)

// JSSandboxRequest defines inputs and resource limits for a sandboxed QuickJS Wasm execution.
type JSSandboxRequest struct {
	Code             string         `json:"code"`
	Input            map[string]any `json:"input,omitempty"`
	Timeout          time.Duration  `json:"-"`
	MemoryLimitBytes int            `json:"-"`
	MaxOutputBytes   int            `json:"-"`
}

// JSSandboxResult holds the JSON-serialized output and captured bounded logs of a Code node.
type JSSandboxResult struct {
	Output     json.RawMessage `json:"output"`
	Logs       string          `json:"logs,omitempty"`
	DurationMS int64           `json:"duration_ms"`
}

type boundedLogWriter struct {
	mu    sync.Mutex
	buf   bytes.Buffer
	limit int
}

func (w *boundedLogWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	rem := w.limit - w.buf.Len()
	if rem > 0 {
		if len(p) > rem {
			_, _ = w.buf.Write(p[:rem])
		} else {
			_, _ = w.buf.Write(p)
		}
	}
	return len(p), nil
}

func (w *boundedLogWriter) String() string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.buf.String()
}

var (
	qjsEmptyDirOnce sync.Once
	qjsEmptyDirPath string
	qjsEmptyDirErr  error

	qjsWarmupOnce sync.Once
	qjsWarmupErr  error
)

// getSandboxEmptyDir returns a dedicated read-only empty directory mounted as WASI "/"
// so the QuickJS Wasm instance can never see or access host workspace files.
func getSandboxEmptyDir() (string, error) {
	qjsEmptyDirOnce.Do(func() {
		dir, err := os.MkdirTemp("", "fdbase-qjs-sandbox-*")
		if err != nil {
			qjsEmptyDirErr = err
			return
		}
		_ = os.Chmod(dir, 0o500)
		qjsEmptyDirPath = dir
	})
	return qjsEmptyDirPath, qjsEmptyDirErr
}

// warmupQJSCompiledModule compiles and caches the QuickJS Wasm binary once with CloseOnContextDone
// enabled, decoupled from per-invocation script execution deadlines.
func warmupQJSCompiledModule(emptyDir string) error {
	qjsWarmupOnce.Do(func() {
		sink := &boundedLogWriter{limit: 1024}
		rt, err := qjs.New(qjs.Option{
			CWD:                emptyDir,
			Context:            context.Background(),
			CloseOnContextDone: true,
			MemoryLimit:        DefaultJSSandboxMemoryBytes,
			MaxStackSize:       DefaultJSSandboxStackBytes,
			Stdout:             sink,
			Stderr:             sink,
		})
		if err != nil {
			qjsWarmupErr = err
			return
		}
		safeCloseQJSRuntime(rt)
	})
	return qjsWarmupErr
}

func safeCloseQJSRuntime(rt *qjs.Runtime) {
	if rt == nil {
		return
	}
	defer func() { _ = recover() }()
	rt.Close()
}

// RunJSCode executes untrusted JavaScript inside an isolated, pure-Go (CGO_ENABLED=0)
// wazero + QuickJS WebAssembly runtime with strict memory (<= 32 MiB), stack (1 MiB),
// and context-deadline termination guarantees.
//
// Supported user script styles:
//  1. Defining `function main(input) { return { ... }; }` (invoked automatically with `input`).
//  2. Inline body with `return ...` referencing `input`, `nodes`, `trigger`, `vars`, `item`, `index`.
func RunJSCode(ctx context.Context, req JSSandboxRequest) (res JSSandboxResult, err error) {
	code := strings.TrimSpace(req.Code)
	if code == "" {
		return JSSandboxResult{}, fmt.Errorf("%w: code is required", ErrInvalidInput)
	}
	if len(code) > maxJSSandboxCodeBytes {
		return JSSandboxResult{}, fmt.Errorf("%w: code exceeds maximum size (%d bytes)", ErrInvalidInput, maxJSSandboxCodeBytes)
	}

	timeout := req.Timeout
	if timeout <= 0 {
		timeout = DefaultJSSandboxTimeout
	}
	if timeout > MaxJSSandboxTimeout {
		timeout = MaxJSSandboxTimeout
	}

	memLimit := req.MemoryLimitBytes
	if memLimit <= 0 || memLimit > DefaultJSSandboxMemoryBytes {
		memLimit = DefaultJSSandboxMemoryBytes
	}

	emptyDir, err := getSandboxEmptyDir()
	if err != nil {
		return JSSandboxResult{}, fmt.Errorf("workflows sandbox: prepare isolated dir: %w", err)
	}
	if err := warmupQJSCompiledModule(emptyDir); err != nil {
		return JSSandboxResult{}, fmt.Errorf("workflows sandbox: warmup quickjs wasm: %w", err)
	}

	inputMap := req.Input
	if inputMap == nil {
		inputMap = map[string]any{}
	}
	inputJSON, err := json.Marshal(inputMap)
	if err != nil {
		return JSSandboxResult{}, fmt.Errorf("workflows sandbox: marshal input: %w", err)
	}

	start := time.Now()
	if ctx == nil {
		ctx = context.Background()
	}
	execCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	logs := &boundedLogWriter{limit: maxJSSandboxLogBytes}

	// Guard against wazero/qjs panics triggered when CloseOnContextDone aborts an active Wasm call
	// or when an OOM trap closes the underlying Wasm module mid-evaluation.
	defer func() {
		if r := recover(); r != nil {
			rErr := fmt.Errorf("%v", r)
			res = JSSandboxResult{
				Logs:       strings.TrimSpace(logs.String()),
				DurationMS: time.Since(start).Milliseconds(),
			}
			err = classifyJSSandboxError(execCtx, rErr)
		}
	}()

	maxExecSec := int(math.Ceil(timeout.Seconds()))
	if maxExecSec < 1 {
		maxExecSec = 1
	}

	rt, err := qjs.New(qjs.Option{
		CWD:                emptyDir,
		Context:            execCtx,
		CloseOnContextDone: true,
		MemoryLimit:        memLimit,
		MaxStackSize:       DefaultJSSandboxStackBytes,
		MaxExecutionTime:   maxExecSec,
		Stdout:             logs,
		Stderr:             logs,
	})
	if err != nil {
		return JSSandboxResult{DurationMS: time.Since(start).Milliseconds()}, classifyJSSandboxError(execCtx, err)
	}
	defer safeCloseQJSRuntime(rt)

	// Inject serialized input JSON as an immutable global string so user code cannot inject syntax.
	jsCtx := rt.Context()
	global := jsCtx.Global()
	inputStrVal := jsCtx.NewString(string(inputJSON))
	global.SetPropertyStr("__fdbase_input_json__", inputStrVal)

	// Capture console.log / console.warn / console.error into boundedLogWriter.
	jsCtx.SetFunc("__fdbase_log__", func(this *qjs.This) (*qjs.Value, error) {
		args := this.Args()
		parts := make([]string, 0, len(args))
		for _, a := range args {
			parts = append(parts, a.String())
		}
		_, _ = logs.Write([]byte(strings.Join(parts, " ") + "\n"))
		return this.Context().NewUndefined(), nil
	})

	wrapped := buildJSSandboxWrapper(code)
	val, evalErr := rt.Eval("code_node.js", qjs.Code(wrapped))
	durMS := time.Since(start).Milliseconds()

	if evalErr != nil {
		return JSSandboxResult{
			Logs:       strings.TrimSpace(logs.String()),
			DurationMS: durMS,
		}, classifyJSSandboxError(execCtx, evalErr)
	}
	defer func() {
		defer func() { _ = recover() }()
		val.Free()
	}()

	maxOutBytes := req.MaxOutputBytes
	if maxOutBytes <= 0 || maxOutBytes > MaxJSSandboxOutputBytes {
		maxOutBytes = MaxJSSandboxOutputBytes
	}

	rawStr := strings.TrimSpace(val.String())
	if len(rawStr) > maxOutBytes {
		return JSSandboxResult{
			Logs:       strings.TrimSpace(logs.String()),
			DurationMS: durMS,
		}, fmt.Errorf("%w: %d bytes > limit %d bytes", ErrSandboxOutputTooLarge, len(rawStr), maxOutBytes)
	}
	if rawStr == "" || rawStr == "undefined" {
		rawStr = "{}"
	}
	if !json.Valid([]byte(rawStr)) {
		encoded, _ := json.Marshal(map[string]any{"result": rawStr})
		rawStr = string(encoded)
	}

	// Ensure top-level output is always a JSON object for uniform downstream {{nodes.<id>.*}} access.
	trimmedBytes := bytes.TrimSpace([]byte(rawStr))
	if len(trimmedBytes) == 0 || trimmedBytes[0] != '{' {
		var parsed any
		_ = json.Unmarshal(trimmedBytes, &parsed)
		wrappedObj, _ := json.Marshal(map[string]any{"result": parsed})
		trimmedBytes = wrappedObj
	}
	if len(trimmedBytes) > maxOutBytes {
		return JSSandboxResult{
			Logs:       strings.TrimSpace(logs.String()),
			DurationMS: durMS,
		}, fmt.Errorf("%w: %d bytes > limit %d bytes", ErrSandboxOutputTooLarge, len(trimmedBytes), maxOutBytes)
	}

	return JSSandboxResult{
		Output:     json.RawMessage(trimmedBytes),
		Logs:       strings.TrimSpace(logs.String()),
		DurationMS: durMS,
	}, nil
}

func buildJSSandboxWrapper(userCode string) string {
	return `
(function() {
  "use strict";
  const console = {
    log: (...a) => __fdbase_log__(...a),
    info: (...a) => __fdbase_log__(...a),
    warn: (...a) => __fdbase_log__(...a),
    error: (...a) => __fdbase_log__(...a),
  };
  const input = JSON.parse(__fdbase_input_json__ || "{}");
  const nodes = input.nodes || {};
  const steps = nodes;
  const trigger = input.trigger || {};
  const vars = input.vars || {};
  const item = input.item;
  const index = input.index || 0;
  const env = input.env || {};

  const __runUser = function(input, nodes, steps, trigger, vars, item, index, env, console) {
` + userCode + `
    if (typeof main === "function") {
      return main(input);
    }
    return undefined;
  };

  const __res = __runUser(input, nodes, steps, trigger, vars, item, index, env, console);
  if (__res === undefined) {
    return "{}";
  }
  return JSON.stringify(__res);
})();
`
}

func classifyJSSandboxError(execCtx context.Context, err error) error {
	if err == nil {
		return nil
	}
	msg := strings.ToLower(err.Error())
	if errors.Is(execCtx.Err(), context.DeadlineExceeded) ||
		strings.Contains(msg, "context deadline") ||
		strings.Contains(msg, "interrupted") ||
		strings.Contains(msg, "module closed with context") ||
		strings.Contains(msg, "execution time") {
		return fmt.Errorf("%w: %v", ErrSandboxTimeout, err)
	}
	if strings.Contains(msg, "out of memory") ||
		strings.Contains(msg, "memory limit") ||
		strings.Contains(msg, "cannot allocate") ||
		strings.Contains(msg, "allocation") ||
		strings.Contains(msg, "stack overflow") ||
		strings.Contains(msg, "string too long") {
		return fmt.Errorf("%w: %v", ErrSandboxOOM, err)
	}
	return fmt.Errorf("workflows sandbox: %w", err)
}
