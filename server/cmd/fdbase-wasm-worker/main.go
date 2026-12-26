// Command fdbase-wasm-worker is FDBase's standalone out-of-process Tier 1.8 Wasm plugin host
// (running under unprivileged UID 10002, never inside UID 10001 fdbased).
//
// It connects to fdbased over Wire v2 (Unix Domain Socket or Reverse WebSocket) and executes
// WASI plugin modules using wazero (pure Go, CGO_ENABLED=0) with:
//   - AOT compilation cache (<0.3ms instantiation)
//   - <=16 MiB hard linear memory cap (256 Wasm pages)
//   - WithCloseOnContextDone(true) deterministic CPU deadline enforcement
//   - Zero ambient filesystem and zero ambient network
//   - Host-injected `fdbase_netsec.http_request` import strictly enforcing ManifestV2 egressDomains + SSRF rules.
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/wireclient"
)

func main() {
	var (
		wasmPath     string
		manifestPath string
		cacheDir     string
		slug         string
		version      string
		socketPath   string
		endpoint     string
		token        string
		egressCSV    string
		maxMemMiB    int
		callTimeout  time.Duration
	)
	flag.StringVar(&wasmPath, "wasm", os.Getenv("FDBASE_WASM_MODULE"), "Path to compiled WASI .wasm plugin module")
	flag.StringVar(&manifestPath, "manifest", os.Getenv("FDBASE_WASM_MANIFEST"), "Optional path to fdbase-extension.json")
	flag.StringVar(&cacheDir, "cache-dir", os.Getenv("FDBASE_WASM_CACHE_DIR"), "Optional directory for wazero AOT compilation cache")
	flag.StringVar(&slug, "slug", os.Getenv("FDBASE_PLUGIN_SLUG"), "Plugin slug")
	flag.StringVar(&version, "version", "0.12.0", "Plugin version")
	flag.StringVar(&socketPath, "socket", os.Getenv("FDBASE_WIRE_SOCKET"), "Wire v2 Unix Domain Socket path")
	flag.StringVar(&endpoint, "endpoint", os.Getenv("FDBASE_WIRE_ENDPOINT"), "Wire v2 Reverse WS endpoint URL")
	flag.StringVar(&token, "token", os.Getenv("FDBASE_PLUGIN_TOKEN"), "X-FDBase-Plugin-Token")
	flag.StringVar(&egressCSV, "egress-domains", os.Getenv("FDBASE_EGRESS_DOMAINS"), "Comma-separated allowed egressDomains")
	flag.IntVar(&maxMemMiB, "max-memory-mib", DefaultMaxMemoryMiB, "Hard Wasm linear memory cap in MiB (<= 16)")
	flag.DurationVar(&callTimeout, "call-timeout", DefaultCallTimeout, "Per-invocation CPU deadline")
	flag.Parse()

	if strings.TrimSpace(wasmPath) == "" {
		log.Fatal("fdbase-wasm-worker: --wasm module path is required")
	}
	wasmBytes, err := os.ReadFile(wasmPath)
	if err != nil {
		log.Fatalf("fdbase-wasm-worker: read wasm module: %v", err)
	}

	var manifest *extsdk.ManifestV2
	var egressDomains []string
	if strings.TrimSpace(manifestPath) != "" {
		raw, rErr := os.ReadFile(manifestPath)
		if rErr != nil {
			log.Fatalf("fdbase-wasm-worker: read manifest: %v", rErr)
		}
		manifest, err = extsdk.ParseManifestV2(raw)
		if err != nil {
			log.Fatalf("fdbase-wasm-worker: invalid manifest: %v", err)
		}
		if slug == "" {
			slug = manifest.Slug
		}
		if version == "0.12.0" && manifest.Version != "" {
			version = manifest.Version
		}
		egressDomains = append(egressDomains, manifest.Permissions.EgressDomains...)
	}
	if strings.TrimSpace(egressCSV) != "" {
		for _, d := range strings.Split(egressCSV, ",") {
			if d = strings.TrimSpace(d); d != "" {
				egressDomains = append(egressDomains, d)
			}
		}
	}
	if strings.TrimSpace(slug) == "" {
		slug = "wasm-plugin"
	}

	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()

	host, err := NewWasmPluginHost(ctx, WasmHostConfig{
		Slug:          slug,
		WasmBytes:     wasmBytes,
		CacheDir:      cacheDir,
		EgressDomains: egressDomains,
		MaxMemoryMiB:  maxMemMiB,
		CallTimeout:   callTimeout,
	})
	if err != nil {
		log.Fatalf("fdbase-wasm-worker: init wazero runtime: %v", err)
	}
	defer func() { _ = host.Close(context.Background()) }()

	client := wireclient.New(wireclient.Config{
		Slug:       slug,
		Version:    version,
		SocketPath: socketPath,
		Endpoint:   endpoint,
		Token:      token,
		Manifest:   manifest,
	})
	BindWireClient(client, host)

	log.Printf("fdbase-wasm-worker: starting slug=%s mem_cap=%dMiB egress=%v", slug, host.maxMemMiB, egressDomains)
	if err := client.RunWithReconnect(ctx); err != nil {
		log.Fatalf("fdbase-wasm-worker: wire client exited: %v", err)
	}
}

// BindWireClient attaches WasmPluginHost handlers to a Wire v2 wireclient.Client.
func BindWireClient(client *wireclient.Client, host *WasmPluginHost) {
	client.HandleHealth(func(_ context.Context) extsdk.HealthStatus {
		return extsdk.HealthStatus{
			Healthy:   true,
			State:     "ready",
			Message:   fmt.Sprintf("wasm worker ready (%s)", host.slug),
			CheckedAt: time.Now().UTC(),
			Details: map[string]string{
				"runtime":    "wazero-tier-1.8",
				"memory_cap": fmt.Sprintf("%dMiB", host.maxMemMiB),
			},
		}
	})

	client.HandleHTTP(func(ctx context.Context, req wireclient.HTTPInvokeParams) (wireclient.HTTPInvokeResult, error) {
		inBytes, err := json.Marshal(map[string]any{"method": wireclient.MethodHTTPInvoke, "params": req})
		if err != nil {
			return wireclient.HTTPInvokeResult{}, err
		}
		outBytes, err := host.Invoke(ctx, inBytes)
		if err != nil {
			return wireclient.HTTPInvokeResult{}, err
		}
		var res wireclient.HTTPInvokeResult
		if err := json.Unmarshal(outBytes, &res); err != nil {
			return wireclient.TextResponse(200, "text/plain; charset=utf-8", string(outBytes)), nil
		}
		if res.StatusCode == 0 {
			res.StatusCode = 200
		}
		return res, nil
	})

	client.HandleMethod(wireclient.MethodToolInvoke, func(ctx context.Context, params json.RawMessage) (json.RawMessage, error) {
		inBytes, err := json.Marshal(map[string]any{"method": wireclient.MethodToolInvoke, "params": params})
		if err != nil {
			return nil, err
		}
		outBytes, err := host.Invoke(ctx, inBytes)
		if err != nil {
			return nil, err
		}
		if json.Valid(outBytes) {
			return json.RawMessage(outBytes), nil
		}
		return json.Marshal(extsdk.ToolResult{Content: string(outBytes)})
	})

	client.HandleMethod(wireclient.MethodConnectorIngestWebhook, func(ctx context.Context, params json.RawMessage) (json.RawMessage, error) {
		inBytes, err := json.Marshal(map[string]any{"method": wireclient.MethodConnectorIngestWebhook, "params": params})
		if err != nil {
			return nil, err
		}
		outBytes, err := host.Invoke(ctx, inBytes)
		if err != nil {
			return nil, err
		}
		return json.RawMessage(outBytes), nil
	})
}
