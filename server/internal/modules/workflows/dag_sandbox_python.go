package workflows

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

const (
	// DefaultPythonSandboxMemoryBytes caps Python subprocess virtual memory on Linux at 128 MiB.
	DefaultPythonSandboxMemoryBytes = 128 * 1024 * 1024
	// MaxPythonSandboxMemoryBytes caps user-configured Python memory limit at 256 MiB.
	MaxPythonSandboxMemoryBytes = 256 * 1024 * 1024
	// DefaultPythonSandboxTimeout is the default wall-clock timeout for Python Code nodes.
	DefaultPythonSandboxTimeout = DefaultJSSandboxTimeout
	// MaxPythonSandboxTimeout caps user-configured Python Code node timeouts.
	MaxPythonSandboxTimeout = MaxJSSandboxTimeout
	// SandboxUnprivilegedUID is the unprivileged UID/GID dropped to when the daemon runs as root (ADR-0010).
	SandboxUnprivilegedUID = 10002

	pythonResultSentinel = "__FDBASE_PY_RESULT_JSON__:"
)

// ErrPythonRuntimeUnavailable is returned when `python3` is not installed on the host.
var ErrPythonRuntimeUnavailable = errors.New("workflows sandbox: python3 runtime is not installed")

// PythonSandboxRequest defines inputs and resource bounds for an isolated ADR-0010 Python subprocess run.
type PythonSandboxRequest struct {
	Code             string         `json:"code"`
	Input            map[string]any `json:"input,omitempty"`
	Timeout          time.Duration  `json:"-"`
	MemoryLimitBytes int            `json:"-"`
	MaxOutputBytes   int            `json:"-"`
	PythonBinary     string         `json:"-"` // Optional override for testing missing-binary fallback
}

// PythonSandboxResult holds the JSON-serialized output and captured bounded logs of a Python Code node.
type PythonSandboxResult struct {
	Output     json.RawMessage `json:"output"`
	Logs       string          `json:"logs,omitempty"`
	DurationMS int64           `json:"duration_ms"`
}

const pythonSandboxHarness = `import builtins
import inspect
import json
import os
import resource
import sys
import textwrap

def _run():
    raw_req = sys.stdin.buffer.read()
    req = json.loads(raw_req.decode("utf-8"))
    code = req["code"]
    inp = req.get("input") or {}
    mem_bytes = int(req.get("mem_bytes") or 0)
    cpu_sec = max(1, int(req.get("cpu_sec") or 3))
    sandbox_dir = os.path.realpath(req["sandbox_dir"])
    sentinel = req["sentinel"]

    try:
        resource.setrlimit(resource.RLIMIT_CPU, (cpu_sec, cpu_sec + 1))
    except Exception:
        pass
    try:
        resource.setrlimit(resource.RLIMIT_NOFILE, (32, 32))
    except Exception:
        pass
    if mem_bytes > 0 and sys.platform.startswith("linux"):
        try:
            resource.setrlimit(resource.RLIMIT_AS, (mem_bytes, mem_bytes))
        except Exception:
            pass

    real_stdout = sys.stdout
    sys.stdout = sys.stderr

    if "def main(" in code or "def main (" in code:
        wrapped_src = code
        use_main = True
    else:
        indented = textwrap.indent(code, "    ")
        wrapped_src = "def __fdbase_inline__(input, nodes, steps, trigger, vars, item, index):\n" + indented + "\n"
        use_main = False

    compiled = compile(wrapped_src, "code_node.py", "exec")

    blocked_prefixes = (
        "socket.", "urllib.", "http.", "ftplib.", "smtplib.",
        "poplib.", "imaplib.", "telnetlib.", "ssl.", "webbrowser.",
    )
    blocked_exact = {
        "os.system", "os.exec", "os.posix_spawn", "os.posix_spawnp",
        "os.fork", "os.forkpty", "os.spawn", "os.kill", "os.killpg",
        "os.chmod", "os.chown", "os.link", "os.symlink", "os.truncate",
        "subprocess.Popen", "ctypes.dlopen", "ctypes.dlsym",
        "sys.addaudithook", "pty.spawn", " mmap.__new__",
    }

    def _audit_hook(event, args):
        if event in blocked_exact or event.startswith(blocked_prefixes):
            raise PermissionError(f"sandbox: forbidden operation '{event}'")
        if event == "open" and len(args) >= 1:
            target = args[0]
            if isinstance(target, int):
                raise PermissionError("sandbox: raw file-descriptor open is disabled")
            if isinstance(target, (str, bytes, os.PathLike)):
                p = os.fsdecode(target)
                rp = os.path.realpath(p if os.path.isabs(p) else os.path.join(sandbox_dir, p))
                if rp != sandbox_dir and not rp.startswith(sandbox_dir + os.sep):
                    raise PermissionError("sandbox: filesystem access outside sandbox directory is denied")
        if event.startswith("os.") and event in (
            "os.listdir", "os.scandir", "os.remove", "os.unlink",
            "os.rmdir", "os.mkdir", "os.rename", "os.replace", "os.chdir",
        ) and len(args) >= 1:
            target = args[0]
            if isinstance(target, (str, bytes, os.PathLike)):
                p = os.fsdecode(target)
                rp = os.path.realpath(p if os.path.isabs(p) else os.path.join(sandbox_dir, p))
                if rp != sandbox_dir and not rp.startswith(sandbox_dir + os.sep):
                    raise PermissionError("sandbox: filesystem access outside sandbox directory is denied")

    nodes_val = inp.get("nodes") or inp.get("steps") or {}
    steps_val = inp.get("steps") or nodes_val
    trigger_val = inp.get("trigger") or {}
    vars_val = inp.get("vars") or {}
    item_val = inp.get("item")
    index_val = inp.get("index", 0)

    user_globals = {
        "__name__": "__main__",
        "__builtins__": builtins,
        "input": inp,
        "nodes": nodes_val,
        "steps": steps_val,
        "trigger": trigger_val,
        "vars": vars_val,
        "item": item_val,
        "index": index_val,
    }

    sys.addaudithook(_audit_hook)

    exec(compiled, user_globals, user_globals)
    if use_main:
        fn = user_globals.get("main")
        if not callable(fn):
            raise RuntimeError("expected callable main(input)")
        sig = inspect.signature(fn)
        if len(sig.parameters) == 0:
            res = fn()
        else:
            res = fn(inp)
    else:
        fn = user_globals["__fdbase_inline__"]
        res = fn(inp, nodes_val, steps_val, trigger_val, vars_val, item_val, index_val)
        if res is None and "result" in user_globals:
            res = user_globals["result"]

    if isinstance(res, dict):
        out_obj = res
    else:
        out_obj = {"result": res}

    encoded = json.dumps(out_obj, ensure_ascii=False, separators=(",", ":"))
    real_stdout.write("\n" + sentinel + encoded + "\n")
    real_stdout.flush()

_run()
`

// RunPythonCode executes untrusted Python 3 code inside an isolated subprocess per ADR-0010:
//   - Hard context timeout with process-group SIGKILL (`Setpgid: true`) so child processes cannot leak;
//   - Stripped environment (zero host secrets/DSNs/tokens) and ephemeral `0700` per-run directory;
//   - Unprivileged UID/GID `10002` credential drop when running as root;
//   - OS resource limits (`RLIMIT_CPU`, `RLIMIT_NOFILE`, Linux `RLIMIT_AS`) + unremovable PEP 578
//     `sys.addaudithook` blocking all network sockets, subprocess/FFI calls, and host filesystem reads/writes;
//   - Bounded stdin/stdout JSON envelope (`<= 256 KiB` output, `<= 64 KiB` logs).
func RunPythonCode(ctx context.Context, req PythonSandboxRequest) (PythonSandboxResult, error) {
	code := strings.TrimSpace(req.Code)
	if code == "" {
		return PythonSandboxResult{}, fmt.Errorf("%w: code is required", ErrInvalidInput)
	}
	if len(code) > maxJSSandboxCodeBytes {
		return PythonSandboxResult{}, fmt.Errorf("%w: code exceeds maximum size (%d bytes)", ErrInvalidInput, maxJSSandboxCodeBytes)
	}

	binName := strings.TrimSpace(req.PythonBinary)
	if binName == "" {
		binName = "python3"
	}
	pythonBin, err := exec.LookPath(binName)
	if err != nil {
		return PythonSandboxResult{}, fmt.Errorf("%w: %v", ErrPythonRuntimeUnavailable, err)
	}

	timeout := req.Timeout
	if timeout <= 0 {
		timeout = DefaultPythonSandboxTimeout
	}
	if timeout > MaxPythonSandboxTimeout {
		timeout = MaxPythonSandboxTimeout
	}

	memLimit := req.MemoryLimitBytes
	if memLimit <= 0 {
		memLimit = DefaultPythonSandboxMemoryBytes
	}
	if memLimit > MaxPythonSandboxMemoryBytes {
		memLimit = MaxPythonSandboxMemoryBytes
	}

	maxOutBytes := req.MaxOutputBytes
	if maxOutBytes <= 0 || maxOutBytes > MaxJSSandboxOutputBytes {
		maxOutBytes = MaxJSSandboxOutputBytes
	}

	workDir, err := os.MkdirTemp("", "fdbase-py-sandbox-*")
	if err != nil {
		return PythonSandboxResult{}, fmt.Errorf("workflows python sandbox: create temp dir: %w", err)
	}
	defer func() { _ = os.RemoveAll(workDir) }()
	_ = os.Chmod(workDir, 0o700)

	dropRoot := os.Geteuid() == 0
	if dropRoot {
		_ = os.Chown(workDir, SandboxUnprivilegedUID, SandboxUnprivilegedUID)
	}

	inputMap := req.Input
	if inputMap == nil {
		inputMap = map[string]any{}
	}
	cpuSec := int(math.Ceil(timeout.Seconds()))
	if cpuSec < 1 {
		cpuSec = 1
	}

	stdinPayload, err := json.Marshal(map[string]any{
		"code":        code,
		"input":       inputMap,
		"mem_bytes":   memLimit,
		"cpu_sec":     cpuSec,
		"sandbox_dir": workDir,
		"sentinel":    pythonResultSentinel,
	})
	if err != nil {
		return PythonSandboxResult{}, fmt.Errorf("workflows python sandbox: marshal input: %w", err)
	}

	start := time.Now()
	if ctx == nil {
		ctx = context.Background()
	}
	execCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	// `-I` runs Python in isolated mode (ignores PYTHON* env vars, user site-packages, and script cwd on sys.path).
	cmd := exec.CommandContext(execCtx, pythonBin, "-I", "-c", pythonSandboxHarness)
	cmd.Dir = workDir
	safePath := "/usr/bin:/bin:/usr/local/bin"
	if binDir := filepath.Dir(pythonBin); binDir != "" && binDir != "." {
		safePath = binDir + ":" + safePath
	}
	cmd.Env = []string{
		"PATH=" + safePath,
		"HOME=" + workDir,
		"TMPDIR=" + workDir,
		"PYTHONDONTWRITEBYTECODE=1",
		"PYTHONNOUSERSITE=1",
		"PYTHONSAFEPATH=1",
		"PYTHONUNBUFFERED=1",
		"LC_ALL=C.UTF-8",
	}

	sysAttr := &syscall.SysProcAttr{
		Setpgid: true,
	}
	if dropRoot {
		sysAttr.Credential = &syscall.Credential{
			Uid:         SandboxUnprivilegedUID,
			Gid:         SandboxUnprivilegedUID,
			NoSetGroups: true,
		}
	}
	cmd.SysProcAttr = sysAttr
	cmd.Cancel = func() error {
		if cmd.Process != nil && cmd.Process.Pid > 0 {
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			return cmd.Process.Kill()
		}
		return nil
	}
	cmd.WaitDelay = 200 * time.Millisecond

	cmd.Stdin = bytes.NewReader(stdinPayload)
	stdoutCap := &boundedLogWriter{limit: maxOutBytes + len(pythonResultSentinel) + 1024}
	stderrCap := &boundedLogWriter{limit: maxJSSandboxLogBytes}
	cmd.Stdout = stdoutCap
	cmd.Stderr = stderrCap

	runErr := cmd.Run()
	durMS := time.Since(start).Milliseconds()
	logsStr := strings.TrimSpace(stderrCap.String())

	if runErr != nil {
		if errors.Is(execCtx.Err(), context.DeadlineExceeded) {
			return PythonSandboxResult{Logs: logsStr, DurationMS: durMS},
				fmt.Errorf("workflows python sandbox: execution timed out after %s", timeout)
		}
		if errors.Is(execCtx.Err(), context.Canceled) {
			return PythonSandboxResult{Logs: logsStr, DurationMS: durMS}, execCtx.Err()
		}
		msg := logsStr
		if msg == "" {
			msg = runErr.Error()
		}
		return PythonSandboxResult{Logs: logsStr, DurationMS: durMS},
			fmt.Errorf("workflows python sandbox: %s", msg)
	}

	rawStdout := stdoutCap.String()
	idx := strings.LastIndex(rawStdout, pythonResultSentinel)
	if idx < 0 {
		return PythonSandboxResult{Logs: logsStr, DurationMS: durMS},
			errors.New("workflows python sandbox: script did not produce a valid JSON result envelope")
	}
	jsonPart := strings.TrimSpace(rawStdout[idx+len(pythonResultSentinel):])
	if len(jsonPart) > maxOutBytes {
		return PythonSandboxResult{Logs: logsStr, DurationMS: durMS},
			fmt.Errorf("workflows python sandbox: output exceeds maximum size (%d bytes)", maxOutBytes)
	}
	var parsed map[string]any
	if err := json.Unmarshal([]byte(jsonPart), &parsed); err != nil {
		return PythonSandboxResult{Logs: logsStr, DurationMS: durMS},
			fmt.Errorf("workflows python sandbox: invalid JSON output: %w", err)
	}
	normOut, err := json.Marshal(parsed)
	if err != nil {
		return PythonSandboxResult{Logs: logsStr, DurationMS: durMS}, err
	}

	return PythonSandboxResult{
		Output:     normOut,
		Logs:       logsStr,
		DurationMS: durMS,
	}, nil
}
