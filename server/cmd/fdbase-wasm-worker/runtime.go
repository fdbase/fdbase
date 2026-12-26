package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/tetratelabs/wazero"
	"github.com/tetratelabs/wazero/api"
	"github.com/tetratelabs/wazero/imports/wasi_snapshot_preview1"

	"github.com/fdbase/fdbase/server/pkg/extsdk/netsec"
)

const (
	// DefaultMaxMemoryMiB enforces the blueprint's <=16 MiB linear memory ceiling per Wasm instance.
	DefaultMaxMemoryMiB = 16
	// HardCeilingMemoryMiB prevents misconfiguration above the 16 MiB Tier 1.8 budget.
	HardCeilingMemoryMiB = 16
	// WasmPageSize is the WebAssembly specification memory page size (64 KiB).
	WasmPageSize = 64 * 1024

	// DefaultCallTimeout bounds CPU execution per Wasm invocation.
	DefaultCallTimeout = 5 * time.Second
	// HardMaxCallTimeout caps maximum per-invocation CPU time.
	HardMaxCallTimeout = 30 * time.Second

	// MaxGuestOutputBytes caps stdout/stderr captured from a Wasm guest (4 MiB).
	MaxGuestOutputBytes = 4 << 20
	// MaxNetsecHTTPBodyBytes caps outbound HTTP response bodies returned to Wasm guests (2 MiB).
	MaxNetsecHTTPBodyBytes = 2 << 20
)

// WasmHostConfig configures a sandboxed Tier 1.8 WasmPluginHost.
type WasmHostConfig struct {
	Slug          string
	WasmBytes     []byte
	CacheDir      string
	EgressDomains []string
	AllowPrivate  bool // ONLY for unit tests targeting httptest.Server; production always false
	MaxMemoryMiB  int
	CallTimeout   time.Duration
	HTTPClient    *http.Client // Optional override; defaults to netsec.NewHardenedHTTPClient
}

// WasmPluginHost pre-compiles a WASI module into an AOT compilation cache and executes each
// invocation in a fresh, memory-capped, deadline-enforced, zero-ambient-capability instance.
type WasmPluginHost struct {
	slug          string
	maxMemMiB     int
	callTimeout   time.Duration
	egressDomains []string
	allowPrivate  bool
	httpClient    *http.Client

	cache    wazero.CompilationCache
	rt       wazero.Runtime
	compiled wazero.CompiledModule
}

type netsecHTTPRequest struct {
	Method  string            `json:"method"`
	URL     string            `json:"url"`
	Headers map[string]string `json:"headers,omitempty"`
	Body    string            `json:"body,omitempty"`
}

type netsecHTTPResponse struct {
	Status int    `json:"status,omitempty"`
	Body   string `json:"body,omitempty"`
	Error  string `json:"error,omitempty"`
}

// NewWasmPluginHost compiles wasmBytes with AOT caching, <=16 MiB linear memory limit,
// WithCloseOnContextDone CPU timeout, WASI preview1, and the host-injected `fdbase_netsec` import.
func NewWasmPluginHost(ctx context.Context, cfg WasmHostConfig) (*WasmPluginHost, error) {
	if len(cfg.WasmBytes) == 0 {
		return nil, errors.New("wasm-worker: wasm module bytes are empty")
	}
	maxMem := cfg.MaxMemoryMiB
	if maxMem <= 0 {
		maxMem = DefaultMaxMemoryMiB
	}
	if maxMem > HardCeilingMemoryMiB {
		maxMem = HardCeilingMemoryMiB
	}
	timeout := cfg.CallTimeout
	if timeout <= 0 {
		timeout = DefaultCallTimeout
	}
	if timeout > HardMaxCallTimeout {
		timeout = HardMaxCallTimeout
	}

	var cache wazero.CompilationCache
	if dir := strings.TrimSpace(cfg.CacheDir); dir != "" {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return nil, fmt.Errorf("wasm-worker: create AOT cache dir: %w", err)
		}
		var err error
		cache, err = wazero.NewCompilationCacheWithDir(dir)
		if err != nil {
			return nil, fmt.Errorf("wasm-worker: init AOT compilation cache: %w", err)
		}
	} else {
		cache = wazero.NewCompilationCache()
	}

	memPages := uint32((maxMem * 1024 * 1024) / WasmPageSize)
	rCfg := wazero.NewRuntimeConfig().
		WithCompilationCache(cache).
		WithMemoryLimitPages(memPages).
		WithCloseOnContextDone(true)

	rt := wazero.NewRuntimeWithConfig(ctx, rCfg)

	hc := cfg.HTTPClient
	if hc == nil {
		hc = netsec.NewHardenedHTTPClient(netsec.DialOptions{
			AllowPrivate: cfg.AllowPrivate,
			AllowDomains: cfg.EgressDomains,
		}, timeout)
	}

	h := &WasmPluginHost{
		slug:          cfg.Slug,
		maxMemMiB:     maxMem,
		callTimeout:   timeout,
		egressDomains: append([]string(nil), cfg.EgressDomains...),
		allowPrivate:  cfg.AllowPrivate,
		httpClient:    hc,
		cache:         cache,
		rt:            rt,
	}

	// Instantiate minimal WASI preview1 (NO ambient FS, NO sockets).
	if _, err := wasi_snapshot_preview1.Instantiate(ctx, rt); err != nil {
		_ = rt.Close(ctx)
		_ = cache.Close(ctx)
		return nil, fmt.Errorf("wasm-worker: instantiate WASI: %w", err)
	}

	// Register host-injected `fdbase_netsec` module with SSRF/egressDomains-enforced HTTP import!
	if _, err := rt.NewHostModuleBuilder("fdbase_netsec").
		NewFunctionBuilder().
		WithFunc(h.hostNetsecHTTPRequest).
		Export("http_request").
		Instantiate(ctx); err != nil {
		_ = rt.Close(ctx)
		_ = cache.Close(ctx)
		return nil, fmt.Errorf("wasm-worker: instantiate fdbase_netsec host module: %w", err)
	}

	compiled, err := rt.CompileModule(ctx, cfg.WasmBytes)
	if err != nil {
		_ = rt.Close(ctx)
		_ = cache.Close(ctx)
		return nil, fmt.Errorf("wasm-worker: compile wasm module: %w", err)
	}
	h.compiled = compiled
	return h, nil
}

// Close releases the wazero runtime and AOT compilation cache.
func (h *WasmPluginHost) Close(ctx context.Context) error {
	if h == nil {
		return nil
	}
	var firstErr error
	if h.rt != nil {
		if err := h.rt.Close(ctx); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	if h.cache != nil {
		if err := h.cache.Close(ctx); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}

// Invoke instantiates the pre-compiled Wasm module from AOT cache with zero ambient FS/net,
// feeds input on stdin, enforces CallTimeout via WithCloseOnContextDone, and returns stdout.
func (h *WasmPluginHost) Invoke(ctx context.Context, input []byte) ([]byte, error) {
	if h == nil || h.compiled == nil {
		return nil, errors.New("wasm-worker: host not initialized")
	}
	callCtx, cancel := context.WithTimeout(ctx, h.callTimeout)
	defer cancel()

	var stdout, stderr limitedBuffer
	stdout.max = MaxGuestOutputBytes
	stderr.max = 64 * 1024

	// Zero ambient FS (no WithFS), zero ambient env (only FDBASE_PLUGIN_SLUG), anonymous module name for concurrency.
	modCfg := wazero.NewModuleConfig().
		WithName("").
		WithStdin(bytes.NewReader(input)).
		WithStdout(&stdout).
		WithStderr(&stderr).
		WithEnv("FDBASE_PLUGIN_SLUG", h.slug)

	mod, err := h.rt.InstantiateModule(callCtx, h.compiled, modCfg)
	if mod != nil {
		_ = mod.Close(context.Background())
	}
	if err != nil {
		if callCtx.Err() != nil {
			return nil, fmt.Errorf("wasm-worker: execution timed out after %v: %w", h.callTimeout, callCtx.Err())
		}
		errMsg := strings.TrimSpace(stderr.buf.String())
		if errMsg != "" {
			return nil, fmt.Errorf("wasm-worker: module error (%s): %w", errMsg, err)
		}
		return nil, fmt.Errorf("wasm-worker: module error: %w", err)
	}
	return stdout.buf.Bytes(), nil
}

// hostNetsecHTTPRequest is the host-injected `fdbase_netsec.http_request` Wasm ABI import:
//
//	(reqPtr, reqLen, respPtr, respCap uint32) -> int32
//
// Returns >= 0 (number of response JSON bytes written into guest memory) on success,
// or negative error code (-1 memory error, -2 invalid request, -3 egress/SSRF blocked, -4 HTTP error, -5 buffer too small).
func (h *WasmPluginHost) hostNetsecHTTPRequest(ctx context.Context, m api.Module, reqPtr, reqLen, respPtr, respCap uint32) int32 {
	mem := m.Memory()
	if mem == nil || reqLen == 0 || reqLen > 1<<20 {
		return -1
	}
	reqBytes, ok := mem.Read(reqPtr, reqLen)
	if !ok {
		return -1
	}
	var req netsecHTTPRequest
	if err := json.Unmarshal(reqBytes, &req); err != nil {
		return writeGuestResp(mem, respPtr, respCap, netsecHTTPResponse{Error: "invalid request json"}, -2)
	}
	method := strings.ToUpper(strings.TrimSpace(req.Method))
	if method == "" {
		method = http.MethodGet
	}
	httpReq, err := http.NewRequestWithContext(ctx, method, strings.TrimSpace(req.URL), strings.NewReader(req.Body))
	if err != nil {
		return writeGuestResp(mem, respPtr, respCap, netsecHTTPResponse{Error: err.Error()}, -2)
	}
	// Pre-validate scheme, mandatory non-empty egressDomains (fail-closed!), and SSRF policy before dialing!
	if httpReq.URL.Scheme != "http" && httpReq.URL.Scheme != "https" {
		return writeGuestResp(mem, respPtr, respCap, netsecHTTPResponse{Error: "only http/https permitted"}, -3)
	}
	if len(h.egressDomains) == 0 {
		return writeGuestResp(mem, respPtr, respCap, netsecHTTPResponse{Error: "egressDomains is empty: outbound network disabled (fail-closed)"}, -3)
	}
	if err := netsec.ValidateEgressHost(httpReq.URL.Hostname(), h.egressDomains, h.allowPrivate); err != nil {
		return writeGuestResp(mem, respPtr, respCap, netsecHTTPResponse{Error: err.Error()}, -3)
	}
	for k, v := range req.Headers {
		httpReq.Header.Set(k, v)
	}

	resp, err := h.httpClient.Do(httpReq)
	if err != nil {
		code := int32(-4)
		if errors.Is(err, netsec.ErrSSRFBlocked) || errors.Is(err, netsec.ErrEgressDenied) {
			code = -3
		}
		return writeGuestResp(mem, respPtr, respCap, netsecHTTPResponse{Error: err.Error()}, code)
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, MaxNetsecHTTPBodyBytes))
	if err != nil {
		return writeGuestResp(mem, respPtr, respCap, netsecHTTPResponse{Error: err.Error()}, -4)
	}
	out, _ := json.Marshal(netsecHTTPResponse{Status: resp.StatusCode, Body: string(body)})
	if uint32(len(out)) > respCap {
		return -5
	}
	if !mem.Write(respPtr, out) {
		return -1
	}
	return int32(len(out))
}

func writeGuestResp(mem api.Memory, respPtr, respCap uint32, payload netsecHTTPResponse, errCode int32) int32 {
	out, _ := json.Marshal(payload)
	if uint32(len(out)) <= respCap {
		_ = mem.Write(respPtr, out)
	}
	return errCode
}

type limitedBuffer struct {
	buf bytes.Buffer
	max int
}

func (l *limitedBuffer) Write(p []byte) (int, error) {
	if l.buf.Len()+len(p) > l.max {
		return 0, fmt.Errorf("guest output exceeded %d bytes", l.max)
	}
	return l.buf.Write(p)
}
