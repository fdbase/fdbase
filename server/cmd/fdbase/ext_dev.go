package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/coder/websocket"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/netsec"
	"github.com/fdbase/fdbase/server/pkg/extsdk/wireclient"
)

// extDevMockHost is a zero-PG, zero-Docker embedded in-memory Wire v2 UDS & Reverse-WS host
// powering `fdbase ext dev` with:
//   - In-memory `host.kv.{get,set,delete}` and `host.vault.{put,get,delete}`
//   - Temp-dir L2-CAS-01 (`HEAD/PUT/GET/DELETE /api/v1/ext/cas/{org}/{sha256}` + `host.cas.put_stream`)
//   - Runtime Principal / RBAC role toggle (`POST /_dev/principal`)
//   - Simulated `netsec` egress allowlist verifier (`POST /_dev/egress-check`)
//   - Live Tone IR validator/preview (`GET/POST /_dev/tone-ir`)
//   - Live `/apps/<slug>/*` & `/api/v1/ext/routes/<slug>/*` proxy forwarding via Wire v2 `http.invoke`
//   - Fast (<300ms) directory file-watcher with automatic plugin restart.
type extDevMockHost struct {
	slug          string
	pluginDir     string
	casDir        string
	egressDomains []string

	mu        sync.RWMutex
	principal extsdk.Principal
	kv        map[string]devKVEntry
	vault     map[string]string
	toneIR    json.RawMessage
	peer      *devWirePeer
	reloads   atomic.Int64

	httpSrv    *http.Server
	httpAddr   string
	udsPath    string
	udsLn      net.Listener
	wireToken  string
	closeOnce  sync.Once
}

type devKVEntry struct {
	ValueB64  string
	UpdatedAt time.Time
}

type devWirePeer struct {
	tr        wireclient.Transport
	sendMu    sync.Mutex
	pendingMu sync.Mutex
	pending   map[uint64]chan wireclient.Frame
	nextID    atomic.Uint64
	slug      string
}

func newExtDevMockHost(pluginDir, casDir, role string) (*extDevMockHost, error) {
	manifestPath := filepath.Join(pluginDir, "fdbase-extension.json")
	var slug string
	var egress []string
	if b, err := os.ReadFile(manifestPath); err == nil {
		if m, pErr := extsdk.ParseManifestV2(b); pErr == nil {
			slug = m.Slug
			egress = append([]string(nil), m.Permissions.EgressDomains...)
		}
	}
	if slug == "" {
		slug = filepath.Base(pluginDir)
	}
	if casDir == "" {
		var err error
		casDir, err = os.MkdirTemp("", "fdbase-ext-dev-cas-*")
		if err != nil {
			return nil, err
		}
	} else if err := os.MkdirAll(casDir, 0o700); err != nil {
		return nil, err
	}
	if role == "" {
		role = extsdk.RoleAdmin
	}
	return &extDevMockHost{
		slug:          slug,
		pluginDir:     pluginDir,
		casDir:        casDir,
		egressDomains: egress,
		principal: extsdk.Principal{
			UserID:    "dev-user-1",
			OrgID:     "dev-org",
			Role:      role,
			SpaceSlug: "dev-space",
			Scopes:    []string{"*"},
		},
		kv:        make(map[string]devKVEntry),
		vault:     make(map[string]string),
		wireToken: "dev-local-token",
	}, nil
}

func (h *extDevMockHost) start(ctx context.Context, listenAddr, udsPath string) error {
	if listenAddr == "" {
		listenAddr = "127.0.0.1:0"
	}
	ln, err := net.Listen("tcp", listenAddr)
	if err != nil {
		return err
	}
	h.httpAddr = ln.Addr().String()

	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/ext/wire/ws", h.handleWireWS)
	mux.HandleFunc("/api/v1/ext/cas/", h.handleCAS)
	mux.HandleFunc("/_dev/principal", h.handleDevPrincipal)
	mux.HandleFunc("/_dev/egress-check", h.handleDevEgressCheck)
	mux.HandleFunc("/_dev/tone-ir", h.handleDevToneIR)
	mux.HandleFunc("/_dev/status", h.handleDevStatus)
	mux.HandleFunc("/apps/", h.handlePluginHTTPProxy)
	mux.HandleFunc("/api/v1/ext/routes/", h.handlePluginHTTPProxy)

	h.httpSrv = &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	go func() { _ = h.httpSrv.Serve(ln) }()

	if udsPath == "" {
		candidate := filepath.Join(h.casDir, "wire.sock")
		if len(candidate) > 96 {
			candidate = filepath.Join("/tmp", fmt.Sprintf("fdb-dev-%d.sock", time.Now().UnixNano()))
		}
		udsPath = candidate
	}
	_ = os.Remove(udsPath)
	udsLn, err := net.Listen("unix", udsPath)
	if err != nil {
		_ = h.Close()
		return err
	}
	_ = os.Chmod(udsPath, 0o600)
	h.udsPath = udsPath
	h.udsLn = udsLn
	go h.acceptUDS(ctx, udsLn)

	return nil
}

func (h *extDevMockHost) Close() error {
	h.closeOnce.Do(func() {
		if h.httpSrv != nil {
			shutCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			_ = h.httpSrv.Shutdown(shutCtx)
			cancel()
		}
		if h.udsLn != nil {
			_ = h.udsLn.Close()
		}
		if h.udsPath != "" {
			_ = os.Remove(h.udsPath)
		}
	})
	return nil
}

func (h *extDevMockHost) acceptUDS(ctx context.Context, ln net.Listener) {
	for {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		go h.serveWireTransport(ctx, wireclient.NewUDSTransport(conn, wireclient.DefaultMaxFrameBytes, 30*time.Second))
	}
}

func (h *extDevMockHost) handleWireWS(w http.ResponseWriter, r *http.Request) {
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	h.serveWireTransport(r.Context(), wireclient.NewWSTransport(conn, wireclient.DefaultMaxFrameBytes))
}

func (h *extDevMockHost) serveWireTransport(ctx context.Context, tr wireclient.Transport) {
	defer tr.Close()
	peer := &devWirePeer{
		tr:      tr,
		pending: make(map[uint64]chan wireclient.Frame),
		slug:    h.slug,
	}
	h.mu.Lock()
	h.peer = peer
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		if h.peer == peer {
			h.peer = nil
		}
		h.mu.Unlock()
	}()

	for {
		raw, err := tr.ReadFrame(ctx)
		if err != nil {
			return
		}
		var f wireclient.Frame
		if json.Unmarshal(raw, &f) != nil {
			continue
		}
		if f.Method == "" && f.ID != 0 {
			peer.pendingMu.Lock()
			ch, ok := peer.pending[f.ID]
			if ok {
				delete(peer.pending, f.ID)
			}
			peer.pendingMu.Unlock()
			if ok {
				ch <- f
			}
			continue
		}
		resp := h.handlePluginRPC(f)
		if f.ID != 0 {
			b, _ := json.Marshal(resp)
			peer.sendMu.Lock()
			_ = tr.WriteFrame(ctx, b)
			peer.sendMu.Unlock()
		}
	}
}

func (h *extDevMockHost) callPeer(ctx context.Context, method string, params any) (json.RawMessage, error) {
	h.mu.RLock()
	p := h.peer
	h.mu.RUnlock()
	if p == nil {
		return nil, errors.New("no plugin connected to dev mock host")
	}
	id := p.nextID.Add(1)
	rawP, err := json.Marshal(params)
	if err != nil {
		return nil, err
	}
	ch := make(chan wireclient.Frame, 1)
	p.pendingMu.Lock()
	p.pending[id] = ch
	p.pendingMu.Unlock()

	frameBytes, _ := json.Marshal(wireclient.Frame{
		JSONRPC: wireclient.JSONRPCVersion,
		ID:      id,
		Method:  method,
		Params:  rawP,
	})
	p.sendMu.Lock()
	wErr := p.tr.WriteFrame(ctx, frameBytes)
	p.sendMu.Unlock()
	if wErr != nil {
		return nil, wErr
	}
	select {
	case resp := <-ch:
		if resp.Error != nil {
			return nil, resp.Error
		}
		return resp.Result, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (h *extDevMockHost) handlePluginRPC(f wireclient.Frame) wireclient.Frame {
	resp := wireclient.Frame{JSONRPC: wireclient.JSONRPCVersion, ID: f.ID, Traceparent: f.Traceparent}
	switch f.Method {
	case wireclient.MethodPluginRegister:
		var rp wireclient.RegisterParams
		_ = json.Unmarshal(f.Params, &rp)
		slug := rp.PluginSlug
		if slug == "" {
			slug = h.slug
		}
		b, _ := json.Marshal(wireclient.RegisterResult{Accepted: true, PluginSlug: slug, ProtocolVersion: wireclient.WireProtocolVersion})
		resp.Result = b
	case wireclient.MethodPluginHealth:
		b, _ := json.Marshal(wireclient.HealthAckResult{OK: true, PluginSlug: h.slug, ReceivedAt: time.Now().UTC()})
		resp.Result = b
	case wireclient.MethodHostKVSet:
		var p extsdk.WireHostKVParams
		_ = json.Unmarshal(f.Params, &p)
		now := time.Now().UTC()
		h.mu.Lock()
		h.kv[p.Key] = devKVEntry{ValueB64: p.ValueB64, UpdatedAt: now}
		h.mu.Unlock()
		b, _ := json.Marshal(extsdk.WireHostKVResult{Found: true, Key: p.Key, ValueB64: p.ValueB64, UpdatedAt: &now})
		resp.Result = b
	case wireclient.MethodHostKVGet:
		var p extsdk.WireHostKVParams
		_ = json.Unmarshal(f.Params, &p)
		h.mu.RLock()
		ent, ok := h.kv[p.Key]
		h.mu.RUnlock()
		res := extsdk.WireHostKVResult{Found: ok, Key: p.Key}
		if ok {
			res.ValueB64 = ent.ValueB64
			res.UpdatedAt = &ent.UpdatedAt
		}
		b, _ := json.Marshal(res)
		resp.Result = b
	case wireclient.MethodHostKVDelete:
		var p extsdk.WireHostKVParams
		_ = json.Unmarshal(f.Params, &p)
		h.mu.Lock()
		_, existed := h.kv[p.Key]
		delete(h.kv, p.Key)
		h.mu.Unlock()
		b, _ := json.Marshal(extsdk.WireHostKVResult{Deleted: existed, Key: p.Key})
		resp.Result = b
	case wireclient.MethodHostVaultPut:
		var p extsdk.WireHostVaultParams
		_ = json.Unmarshal(f.Params, &p)
		now := time.Now().UTC()
		h.mu.Lock()
		h.vault[p.Key] = p.Value
		h.mu.Unlock()
		b, _ := json.Marshal(extsdk.WireHostVaultResult{Found: true, Key: p.Key, UpdatedAt: &now})
		resp.Result = b
	case wireclient.MethodHostVaultGet:
		var p extsdk.WireHostVaultParams
		_ = json.Unmarshal(f.Params, &p)
		h.mu.RLock()
		v, ok := h.vault[p.Key]
		h.mu.RUnlock()
		b, _ := json.Marshal(extsdk.WireHostVaultResult{Found: ok, Key: p.Key, Value: v})
		resp.Result = b
	case wireclient.MethodHostVaultDelete:
		var p extsdk.WireHostVaultParams
		_ = json.Unmarshal(f.Params, &p)
		h.mu.Lock()
		_, ok := h.vault[p.Key]
		delete(h.vault, p.Key)
		h.mu.Unlock()
		b, _ := json.Marshal(extsdk.WireHostVaultResult{Deleted: ok, Key: p.Key})
		resp.Result = b
	case wireclient.MethodHostCASPutStream:
		var p extsdk.WireHostCASPutStreamParams
		_ = json.Unmarshal(f.Params, &p)
		org := p.OrgID
		if org == "" {
			org = "dev-org"
		}
		b, _ := json.Marshal(extsdk.WireHostCASPutStreamResult{
			UploadURL: fmt.Sprintf("http://%s/api/v1/ext/cas/%s/%s", h.httpAddr, org, strings.ToLower(p.SHA256)),
			Method:    http.MethodPut,
			SHA256:    strings.ToLower(p.SHA256),
			ExpiresAt: time.Now().UTC().Add(time.Minute),
		})
		resp.Result = b
	default:
		resp.Result = json.RawMessage(`{"ok":true}`)
	}
	return resp
}

func (h *extDevMockHost) handleCAS(w http.ResponseWriter, r *http.Request) {
	rel := strings.TrimPrefix(r.URL.Path, "/api/v1/ext/cas/")
	parts := strings.Split(rel, "/")
	if len(parts) != 2 || len(parts[1]) != 64 {
		http.Error(w, "invalid cas path", http.StatusBadRequest)
		return
	}
	casFile := filepath.Join(h.casDir, "cas_"+parts[0]+"_"+strings.ToLower(parts[1]))
	switch r.Method {
	case http.MethodHead:
		fi, err := os.Stat(casFile)
		if err != nil {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Length", fmt.Sprintf("%d", fi.Size()))
		w.WriteHeader(http.StatusOK)
	case http.MethodPut:
		data, err := io.ReadAll(io.LimitReader(r.Body, 64<<20))
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		sum := sha256.Sum256(data)
		if hex.EncodeToString(sum[:]) != strings.ToLower(parts[1]) {
			http.Error(w, "sha256 mismatch", http.StatusBadRequest)
			return
		}
		if err := os.WriteFile(casFile, data, 0o600); err != nil {
			http.Error(w, "write cas blob: "+err.Error(), http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusCreated)
	case http.MethodGet:
		data, err := os.ReadFile(casFile)
		if err != nil {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		_, _ = w.Write(data)
	case http.MethodDelete:
		_ = os.Remove(casFile)
		w.WriteHeader(http.StatusNoContent)
	default:
		w.WriteHeader(http.StatusMethodNotAllowed)
	}
}

func (h *extDevMockHost) handleDevPrincipal(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if r.Method == http.MethodGet {
		h.mu.RLock()
		p := h.principal
		h.mu.RUnlock()
		_ = json.NewEncoder(w).Encode(p)
		return
	}
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	var p extsdk.Principal
	if err := json.NewDecoder(r.Body).Decode(&p); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if strings.EqualFold(p.Role, extsdk.RoleChannelPublic) {
		p = extsdk.DerivePublicChannelPrincipal(p, p.SpaceSlug, nil)
	}
	h.mu.Lock()
	h.principal = p
	h.mu.Unlock()
	_ = json.NewEncoder(w).Encode(p)
}

func (h *extDevMockHost) handleDevEgressCheck(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	var req struct {
		Host string `json:"host"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	err := netsec.ValidateEgressHost(req.Host, h.egressDomains, false)
	resp := map[string]any{"host": req.Host, "allowed": err == nil, "egress_domains": h.egressDomains}
	if err != nil {
		resp["reason"] = err.Error()
	}
	_ = json.NewEncoder(w).Encode(resp)
}

func (h *extDevMockHost) handleDevToneIR(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	if r.Method == http.MethodPost {
		body, _ := io.ReadAll(io.LimitReader(r.Body, 2<<20))
		n, err := extsdk.ValidateToneIRDocument(body)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"valid": false, "error": err.Error()})
			return
		}
		h.mu.Lock()
		h.toneIR = body
		h.mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"valid": true, "block_count": n})
		return
	}
	h.mu.RLock()
	doc := h.toneIR
	h.mu.RUnlock()
	if len(doc) == 0 {
		// Try fetching /mobile/summary from connected plugin.
		if resRaw, err := h.callPeer(r.Context(), wireclient.MethodHTTPInvoke, wireclient.HTTPInvokeParams{
			Principal: h.currentPrincipal(),
			Method:    http.MethodGet,
			Path:      "/mobile/summary",
		}); err == nil {
			var httpRes wireclient.HTTPInvokeResult
			if json.Unmarshal(resRaw, &httpRes) == nil && len(httpRes.Body) > 0 {
				doc = httpRes.Body
			}
		}
	}
	if len(doc) == 0 {
		_, _ = w.Write([]byte(`{"schema_version":"tone.blocks/v2","root":{"type":"AppPage"}}`))
		return
	}
	_, _ = w.Write(doc)
}

func (h *extDevMockHost) handleDevStatus(w http.ResponseWriter, _ *http.Request) {
	h.mu.RLock()
	connected := h.peer != nil
	p := h.principal
	h.mu.RUnlock()
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"slug":           h.slug,
		"http_addr":      h.httpAddr,
		"uds_path":       h.udsPath,
		"cas_dir":        h.casDir,
		"connected":      connected,
		"reloads":        h.reloads.Load(),
		"principal":      p,
		"egress_domains": h.egressDomains,
	})
}

func (h *extDevMockHost) handlePluginHTTPProxy(w http.ResponseWriter, r *http.Request) {
	subPath := r.URL.Path
	for _, prefix := range []string{"/apps/" + h.slug, "/api/v1/ext/routes/" + h.slug} {
		if strings.HasPrefix(subPath, prefix) {
			subPath = strings.TrimPrefix(subPath, prefix)
			if subPath == "" {
				subPath = "/"
			}
			break
		}
	}
	bodyBytes, _ := io.ReadAll(io.LimitReader(r.Body, 4<<20))
	hdrs := make(map[string]string, len(r.Header))
	for k, vals := range r.Header {
		if len(vals) > 0 {
			hdrs[k] = vals[0]
		}
	}
	params := wireclient.HTTPInvokeParams{
		Principal: h.currentPrincipal(),
		Method:    r.Method,
		Path:      subPath,
		Query:     r.URL.RawQuery,
		Headers:   hdrs,
	}
	if len(bodyBytes) > 0 && json.Valid(bodyBytes) {
		params.Body = bodyBytes
	}
	resRaw, err := h.callPeer(r.Context(), wireclient.MethodHTTPInvoke, params)
	if err != nil {
		http.Error(w, "plugin http.invoke failed: "+err.Error(), http.StatusBadGateway)
		return
	}
	var out wireclient.HTTPInvokeResult
	if err := json.Unmarshal(resRaw, &out); err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	for k, v := range out.Headers {
		w.Header().Set(k, v)
	}
	status := out.StatusCode
	if status == 0 {
		status = http.StatusOK
	}
	w.WriteHeader(status)
	switch {
	case len(out.Body) > 0:
		_, _ = w.Write(out.Body)
	case out.BodyText != "":
		_, _ = io.WriteString(w, out.BodyText)
	}
}

func (h *extDevMockHost) currentPrincipal() extsdk.Principal {
	h.mu.RLock()
	defer h.mu.RUnlock()
	return h.principal
}

// watchDirFingerprint polls dir at interval (<300ms) and calls onChange whenever any file's mtime/size changes.
func watchDirFingerprint(ctx context.Context, dir string, interval time.Duration, onChange func()) {
	if interval <= 0 {
		interval = 120 * time.Millisecond
	}
	fingerprint := func() string {
		var b strings.Builder
		_ = filepath.WalkDir(dir, func(p string, d os.DirEntry, err error) error {
			if err != nil {
				return nil
			}
			if d.IsDir() {
				if d.Name() == ".git" || d.Name() == "node_modules" {
					return filepath.SkipDir
				}
				return nil
			}
			if fi, infoErr := d.Info(); infoErr == nil {
				fmt.Fprintf(&b, "%s:%d:%d;", p, fi.Size(), fi.ModTime().UnixNano())
			}
			return nil
		})
		sum := sha256.Sum256([]byte(b.String()))
		return hex.EncodeToString(sum[:])
	}
	prev := fingerprint()
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			cur := fingerprint()
			if cur != prev {
				prev = cur
				onChange()
			}
		}
	}
}

func cmdExtDev(ctx context.Context, env cliEnv, opts cliOptions, args []string) int {
	fs := flag.NewFlagSet("ext dev", flag.ContinueOnError)
	fs.SetOutput(env.stderr)
	cf := bindCommonFlags(fs, true)
	listenAddr := fs.String("listen", "127.0.0.1:8787", "Mock host HTTP/WS listen address")
	socketPath := fs.String("socket", "", "Optional Wire v2 UDS socket path (default temp dir)")
	role := fs.String("role", extsdk.RoleAdmin, "Initial Principal RBAC role")
	pluginCmd := fs.String("cmd", "", "Optional plugin command to launch and auto-reload on file edits")
	watch := fs.Bool("watch", true, "Enable <300ms file-watch hot reload")
	reloadMS := fs.Int("reload-ms", 120, "File-watch poll interval in milliseconds")

	pos, err := parseInterspersedFlags(fs, args)
	if err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return ExitOK
		}
		return ExitBadArgs
	}
	if opts, err = cf.apply(opts, env.getenv); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitBadArgs
	}
	dir := "."
	if len(pos) > 0 {
		dir = pos[0]
	}
	host, err := newExtDevMockHost(dir, "", *role)
	if err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}
	defer func() {
		_ = host.Close()
		_ = os.RemoveAll(host.casDir)
	}()

	runCtx, stop := signal.NotifyContext(ctx, syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	if err := host.start(runCtx, *listenAddr, *socketPath); err != nil {
		writeErrJSON(env.stderr, err.Error())
		return ExitServerError
	}

	fmt.Fprintf(env.stdout, "FDBase ext dev mock host running (zero-PG, zero-Docker)\n")
	fmt.Fprintf(env.stdout, "  Plugin:    %s\n", host.slug)
	fmt.Fprintf(env.stdout, "  Wire UDS:  %s\n", host.udsPath)
	fmt.Fprintf(env.stdout, "  Wire WS:   ws://%s/api/v1/ext/wire/ws\n", host.httpAddr)
	fmt.Fprintf(env.stdout, "  Apps Proxy:http://%s/apps/%s/\n", host.httpAddr, host.slug)
	fmt.Fprintf(env.stdout, "  Dev API:   http://%s/_dev/{status,principal,egress-check,tone-ir}\n", host.httpAddr)

	reloadCh := make(chan struct{}, 1)
	if *watch {
		go watchDirFingerprint(runCtx, dir, time.Duration(*reloadMS)*time.Millisecond, func() {
			host.reloads.Add(1)
			select {
			case reloadCh <- struct{}{}:
			default:
			}
		})
	}

	if cmdStr := strings.TrimSpace(*pluginCmd); cmdStr != "" {
		go func() {
			for {
				parts := strings.Fields(cmdStr)
				childCtx, childCancel := context.WithCancel(runCtx)
				cmd := exec.CommandContext(childCtx, parts[0], parts[1:]...)
				cmd.Dir = dir
				cmd.Stdout = env.stdout
				cmd.Stderr = env.stderr
				cmd.Env = append(os.Environ(),
					"FDBASE_WIRE_SOCKET="+host.udsPath,
					"FDBASE_WIRE_ENDPOINT=ws://"+host.httpAddr+"/api/v1/ext/wire/ws",
					"FDBASE_INTERNAL_URL=http://"+host.httpAddr,
					"FDBASE_PLUGIN_TOKEN="+host.wireToken,
				)
				_ = cmd.Start()
				select {
				case <-runCtx.Done():
					childCancel()
					if cmd.Process != nil {
						_ = cmd.Process.Kill()
					}
					return
				case <-reloadCh:
					childCancel()
					if cmd.Process != nil {
						_ = cmd.Process.Kill()
					}
					_ = cmd.Wait()
				}
			}
		}()
	}

	<-runCtx.Done()
	return ExitOK
}
