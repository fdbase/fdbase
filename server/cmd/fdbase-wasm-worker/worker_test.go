package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk/wireclient"
)

// Helper to build minimal valid WebAssembly v1 binary sections without external tools.
func encodeULEB(v uint32) []byte {
	var out []byte
	for {
		b := byte(v & 0x7f)
		v >>= 7
		if v != 0 {
			b |= 0x80
		}
		out = append(out, b)
		if v == 0 {
			break
		}
	}
	return out
}

func wasmSection(id byte, payload []byte) []byte {
	var out []byte
	out = append(out, id)
	out = append(out, encodeULEB(uint32(len(payload)))...)
	out = append(out, payload...)
	return out
}

func wasmString(s string) []byte {
	var out []byte
	out = append(out, encodeULEB(uint32(len(s)))...)
	out = append(out, s...)
	return out
}

// buildWasmInfiniteLoop constructs a WASI module whose `_start` runs an infinite loop:
// (module (memory 1) (export "memory" (memory 0)) (func (export "_start") (loop (br 0))))
func buildWasmInfiniteLoop() []byte {
	var mod bytes.Buffer
	mod.Write([]byte{0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00})
	// Type section: 1 func () -> ()
	mod.Write(wasmSection(1, []byte{0x01, 0x60, 0x00, 0x00}))
	// Function section: 1 func of type 0
	mod.Write(wasmSection(3, []byte{0x01, 0x00}))
	// Memory section: 1 memory min=1 page
	mod.Write(wasmSection(5, []byte{0x01, 0x00, 0x01}))
	// Export section: "memory" (mem 0), "_start" (func 0)
	var exp bytes.Buffer
	exp.WriteByte(0x02)
	exp.Write(wasmString("memory"))
	exp.Write([]byte{0x02, 0x00})
	exp.Write(wasmString("_start"))
	exp.Write([]byte{0x00, 0x00})
	mod.Write(wasmSection(7, exp.Bytes()))
	// Code section: loop (blocktype void=0x40), br 0, end, end
	body := []byte{0x00, 0x03, 0x40, 0x0c, 0x00, 0x0b, 0x0b}
	code := append([]byte{0x01}, append(encodeULEB(uint32(len(body))), body...)...)
	mod.Write(wasmSection(10, code))
	return mod.Bytes()
}

// buildWasmMemoryBomb declares a module requesting 300 pages (> 256 pages = 16 MiB cap!).
func buildWasmMemoryBomb() []byte {
	var mod bytes.Buffer
	mod.Write([]byte{0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00})
	mod.Write(wasmSection(1, []byte{0x01, 0x60, 0x00, 0x00}))
	mod.Write(wasmSection(3, []byte{0x01, 0x00}))
	// Memory min=300 pages (0xac 0x02 in uleb128)
	memSec := append([]byte{0x01, 0x00}, encodeULEB(300)...)
	mod.Write(wasmSection(5, memSec))
	var exp bytes.Buffer
	exp.WriteByte(0x02)
	exp.Write(wasmString("memory"))
	exp.Write([]byte{0x02, 0x00})
	exp.Write(wasmString("_start"))
	exp.Write([]byte{0x00, 0x00})
	mod.Write(wasmSection(7, exp.Bytes()))
	body := []byte{0x00, 0x0b}
	code := append([]byte{0x01}, append(encodeULEB(uint32(len(body))), body...)...)
	mod.Write(wasmSection(10, code))
	return mod.Bytes()
}

// buildWasmNetsecCaller constructs a WASI module that calls:
//  1. fdbase_netsec.http_request(reqPtr=0, reqLen, respPtr=1024, respCap=2048) -> i32
//  2. If return value < 0, traps with `unreachable`; otherwise writes response bytes to WASI stdout (fd=1)!
func buildWasmNetsecCaller(reqJSON string) []byte {
	var mod bytes.Buffer
	mod.Write([]byte{0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00})

	// Type section:
	// type 0: (i32, i32, i32, i32) -> (i32)  [fdbase_netsec.http_request & wasi.fd_write]
	// type 1: () -> ()                       [_start]
	typeSec := []byte{
		0x02,
		0x60, 0x04, 0x7f, 0x7f, 0x7f, 0x7f, 0x01, 0x7f,
		0x60, 0x00, 0x00,
	}
	mod.Write(wasmSection(1, typeSec))

	// Import section:
	// func 0: fdbase_netsec.http_request (type 0)
	// func 1: wasi_snapshot_preview1.fd_write (type 0)
	var imp bytes.Buffer
	imp.WriteByte(0x02)
	imp.Write(wasmString("fdbase_netsec"))
	imp.Write(wasmString("http_request"))
	imp.Write([]byte{0x00, 0x00})
	imp.Write(wasmString("wasi_snapshot_preview1"))
	imp.Write(wasmString("fd_write"))
	imp.Write([]byte{0x00, 0x00})
	mod.Write(wasmSection(2, imp.Bytes()))

	// Function section: func 2 (_start) has type 1
	mod.Write(wasmSection(3, []byte{0x01, 0x01}))

	// Memory section: 1 page (64 KiB)
	mod.Write(wasmSection(5, []byte{0x01, 0x00, 0x01}))

	// Export section: "memory" (mem 0), "_start" (func 2)
	var exp bytes.Buffer
	exp.WriteByte(0x02)
	exp.Write(wasmString("memory"))
	exp.Write([]byte{0x02, 0x00})
	exp.Write(wasmString("_start"))
	exp.Write([]byte{0x00, 0x02})
	mod.Write(wasmSection(7, exp.Bytes()))

	// Code section for _start:
	// local 0 (i32) = nbytes returned by http_request
	// call 0 (http_request(0, len(reqJSON), 1024, 2048))
	// local.tee 0
	// i32.const 0; i32.lt_s -> if { unreachable }
	// store iovec at offset 512: [512]=1024, [516]=local 0
	// call 1 (fd_write(1, 512, 1, 520)); drop
	var fn bytes.Buffer
	fn.Write([]byte{0x01, 0x01, 0x7f}) // 1 local of type i32
	// i32.const 0
	fn.WriteByte(0x41)
	fn.Write(encodeULEB(0))
	// i32.const len(reqJSON)
	fn.WriteByte(0x41)
	fn.Write(encodeULEB(uint32(len(reqJSON))))
	// i32.const 1024
	fn.WriteByte(0x41)
	fn.Write(encodeULEB(1024))
	// i32.const 2048
	fn.WriteByte(0x41)
	fn.Write(encodeULEB(2048))
	// call 0
	fn.Write([]byte{0x10, 0x00})
	// local.tee 0
	fn.Write([]byte{0x22, 0x00})
	// i32.const 0; i32.lt_s
	fn.Write([]byte{0x41, 0x00, 0x48})
	// if (void) unreachable end
	fn.Write([]byte{0x04, 0x40, 0x00, 0x0b})
	// iovec.buf = 1024 at addr 512
	fn.WriteByte(0x41)
	fn.Write(encodeULEB(512))
	fn.WriteByte(0x41)
	fn.Write(encodeULEB(1024))
	fn.Write([]byte{0x36, 0x02, 0x00})
	// iovec.len = local 0 at addr 516
	fn.WriteByte(0x41)
	fn.Write(encodeULEB(516))
	fn.Write([]byte{0x20, 0x00})
	fn.Write([]byte{0x36, 0x02, 0x00})
	// fd_write(1, 512, 1, 520)
	fn.Write([]byte{0x41, 0x01})
	fn.WriteByte(0x41)
	fn.Write(encodeULEB(512))
	fn.Write([]byte{0x41, 0x01})
	fn.WriteByte(0x41)
	fn.Write(encodeULEB(520))
	fn.Write([]byte{0x10, 0x01, 0x1a}) // call 1; drop
	fn.WriteByte(0x0b)                 // end func

	codeSec := append([]byte{0x01}, append(encodeULEB(uint32(fn.Len())), fn.Bytes()...)...)
	mod.Write(wasmSection(10, codeSec))

	// Data section: place reqJSON at offset 0 of memory 0.
	var data bytes.Buffer
	data.Write([]byte{0x01, 0x00, 0x41, 0x00, 0x0b})
	data.Write(encodeULEB(uint32(len(reqJSON))))
	data.WriteString(reqJSON)
	mod.Write(wasmSection(11, data.Bytes()))
	return mod.Bytes()
}

func encodeSLEB(v int32) []byte {
	var out []byte
	for {
		b := byte(v & 0x7f)
		v >>= 7
		if (v == 0 && b&0x40 == 0) || (v == -1 && b&0x40 != 0) {
			out = append(out, b)
			break
		}
		out = append(out, b|0x80)
	}
	return out
}

// buildWasmExpectReturnCode constructs a WASI module that calls fdbase_netsec.http_request
// and traps with `unreachable` if the returned i32 does NOT equal wantCode.
func buildWasmExpectReturnCode(reqJSON string, wantCode int32) []byte {
	var mod bytes.Buffer
	mod.Write([]byte{0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00})
	mod.Write(wasmSection(1, []byte{
		0x02,
		0x60, 0x04, 0x7f, 0x7f, 0x7f, 0x7f, 0x01, 0x7f,
		0x60, 0x00, 0x00,
	}))
	var imp bytes.Buffer
	imp.WriteByte(0x01)
	imp.Write(wasmString("fdbase_netsec"))
	imp.Write(wasmString("http_request"))
	imp.Write([]byte{0x00, 0x00})
	mod.Write(wasmSection(2, imp.Bytes()))
	mod.Write(wasmSection(3, []byte{0x01, 0x01}))
	mod.Write(wasmSection(5, []byte{0x01, 0x00, 0x01}))
	var exp bytes.Buffer
	exp.WriteByte(0x02)
	exp.Write(wasmString("memory"))
	exp.Write([]byte{0x02, 0x00})
	exp.Write(wasmString("_start"))
	exp.Write([]byte{0x00, 0x01})
	mod.Write(wasmSection(7, exp.Bytes()))

	var fn bytes.Buffer
	fn.WriteByte(0x00) // 0 locals
	fn.WriteByte(0x41)
	fn.Write(encodeULEB(0))
	fn.WriteByte(0x41)
	fn.Write(encodeULEB(uint32(len(reqJSON))))
	fn.WriteByte(0x41)
	fn.Write(encodeULEB(1024))
	fn.WriteByte(0x41)
	fn.Write(encodeULEB(2048))
	fn.Write([]byte{0x10, 0x00}) // call http_request
	fn.WriteByte(0x41)
	fn.Write(encodeSLEB(wantCode)) // i32.const wantCode
	fn.WriteByte(0x47)             // i32.ne
	fn.Write([]byte{0x04, 0x40, 0x00, 0x0b}) // if unreachable end
	fn.WriteByte(0x0b)                       // end func
	codeSec := append([]byte{0x01}, append(encodeULEB(uint32(fn.Len())), fn.Bytes()...)...)
	mod.Write(wasmSection(10, codeSec))

	var data bytes.Buffer
	data.Write([]byte{0x01, 0x00, 0x41, 0x00, 0x0b})
	data.Write(encodeULEB(uint32(len(reqJSON))))
	data.WriteString(reqJSON)
	mod.Write(wasmSection(11, data.Bytes()))
	return mod.Bytes()
}

func TestWasmWorker_CPUTimeoutAndMemoryCap(t *testing.T) {
	ctx := context.Background()
	cacheDir := filepath.Join(t.TempDir(), "aot-cache")

	// 1. CPU deadline terminates infinite-loop Wasm module promptly!
	loopHost, err := NewWasmPluginHost(ctx, WasmHostConfig{
		Slug:         "loop-test",
		WasmBytes:    buildWasmInfiniteLoop(),
		CacheDir:     cacheDir,
		MaxMemoryMiB: 16,
		CallTimeout:  80 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewWasmPluginHost(loop): %v", err)
	}
	defer loopHost.Close(ctx)

	start := time.Now()
	if _, err := loopHost.Invoke(ctx, []byte(`{}`)); err == nil {
		t.Fatal("expected infinite loop wasm module to time out")
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("CPU timeout took too long: %v", elapsed)
	}

	// 2. Linear memory > 16 MiB (300 pages > 256 pages) is hard-rejected!
	if _, err := NewWasmPluginHost(ctx, WasmHostConfig{
		Slug:         "mem-bomb",
		WasmBytes:    buildWasmMemoryBomb(),
		MaxMemoryMiB: 16,
	}); err == nil {
		t.Fatal("expected 300-page (>16 MiB) wasm module to fail compilation/instantiation")
	}
}

func TestWasmWorker_NetsecHTTPImportAndWireDispatch(t *testing.T) {
	ctx := context.Background()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"status_code":200,"body":{"hello":"from-wasm"}}`))
	}))
	defer srv.Close()

	// 1. SSRF / IMDS target MUST be blocked fail-closed by fdbase_netsec!
	blockedReq := `{"method":"GET","url":"http://169.254.169.254/latest/meta-data/"}`
	blockedHost, err := NewWasmPluginHost(ctx, WasmHostConfig{
		Slug:          "ssrf-test",
		WasmBytes:     buildWasmNetsecCaller(blockedReq),
		EgressDomains: []string{"api.github.com"},
		AllowPrivate:  false,
		CallTimeout:   2 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewWasmPluginHost(ssrf): %v", err)
	}
	defer blockedHost.Close(ctx)
	if _, err := blockedHost.Invoke(ctx, nil); err == nil {
		t.Fatal("expected Wasm SSRF call to 169.254.169.254 to be blocked")
	}

	// 1b. Empty EgressDomains MUST fail CLOSED with exact code -3 even for public internet URLs!
	emptyEgressReq := `{"method":"GET","url":"https://api.github.com/zen"}`
	emptyEgressHost, err := NewWasmPluginHost(ctx, WasmHostConfig{
		Slug:          "empty-egress-test",
		WasmBytes:     buildWasmNetsecCaller(emptyEgressReq),
		EgressDomains: nil,
		AllowPrivate:  false,
		CallTimeout:   2 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewWasmPluginHost(empty-egress): %v", err)
	}
	defer emptyEgressHost.Close(ctx)
	if _, err := emptyEgressHost.Invoke(ctx, nil); err == nil {
		t.Fatal("expected Wasm call with empty EgressDomains to fail closed against public internet")
	}
	// Verify exact -3 return code from host-injected fdbase_netsec.http_request when EgressDomains is empty.
	probeHost, err := NewWasmPluginHost(ctx, WasmHostConfig{
		Slug:          "empty-egress-probe",
		WasmBytes:     buildWasmExpectReturnCode(emptyEgressReq, -3),
		EgressDomains: nil,
		AllowPrivate:  false,
		CallTimeout:   2 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewWasmPluginHost(probe): %v", err)
	}
	defer probeHost.Close(ctx)
	if _, err := probeHost.Invoke(ctx, nil); err != nil {
		t.Fatalf("expected exact -3 return code for empty EgressDomains, got error: %v", err)
	}

	// 2. Allowed target succeeds and wires cleanly through wireclient.Client Dispatch!
	allowedReq, _ := json.Marshal(netsecHTTPRequest{Method: http.MethodGet, URL: srv.URL + "/ok"})
	okHost, err := NewWasmPluginHost(ctx, WasmHostConfig{
		Slug:          "http-ok",
		WasmBytes:     buildWasmNetsecCaller(string(allowedReq)),
		EgressDomains: []string{"127.0.0.1"},
		AllowPrivate:  true, // local httptest loopback only
		CallTimeout:   2 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewWasmPluginHost(ok): %v", err)
	}
	defer okHost.Close(ctx)

	out, err := okHost.Invoke(ctx, []byte(`{"ping":true}`))
	if err != nil {
		t.Fatalf("allowed Wasm netsec HTTP call failed: %v", err)
	}
	if !strings.Contains(string(out), `"status":200`) || !strings.Contains(string(out), "from-wasm") {
		t.Fatalf("unexpected Wasm stdout: %s", out)
	}

	// Verify Wire v2 client binding dispatches plugin.health & http.invoke cleanly.
	wc := wireclient.New(wireclient.Config{Slug: "http-ok", Version: "0.12.0"})
	BindWireClient(wc, okHost)
	healthRaw, rpcErr := wc.Dispatch(ctx, wireclient.MethodPluginHealth, nil)
	if rpcErr != nil || !strings.Contains(string(healthRaw), "wazero-tier-1.8") {
		t.Fatalf("health dispatch failed: raw=%s err=%v", healthRaw, rpcErr)
	}
	httpParams, _ := json.Marshal(wireclient.HTTPInvokeParams{Method: http.MethodGet, Path: "/ping"})
	httpRaw, rpcErr := wc.Dispatch(ctx, wireclient.MethodHTTPInvoke, httpParams)
	if rpcErr != nil || !strings.Contains(string(httpRaw), "from-wasm") {
		t.Fatalf("http.invoke dispatch failed: raw=%s err=%v", httpRaw, rpcErr)
	}
}
