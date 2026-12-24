package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func (r *hostRunner) hasAuthCredentials() bool {
	return strings.TrimSpace(r.cfg.Token) != "" || strings.TrimSpace(r.cfg.Cookie) != ""
}

func (r *hostRunner) applyAuthHeaders(req *http.Request) {
	if tok := strings.TrimSpace(r.cfg.Token); tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	if ck := strings.TrimSpace(r.cfg.Cookie); ck != "" {
		if !strings.Contains(ck, "=") {
			ck = "fdbase_session=" + ck
		}
		req.Header.Set("Cookie", ck)
	}
}

func (r *hostRunner) runHostLiveVerifyChecks(ctx context.Context, rep *Report) {
	if !r.hasAuthCredentials() {
		rep.addCheck(CheckResult{
			ID:       "live.auth_credentials",
			Category: "live",
			Name:     "Live-Verify Credentials Precondition",
			Status:   StatusFail,
			Required: true,
			Detail:   "--live-verify requires --token or --cookie to exercise authenticated host contracts",
		})
		return
	}
	rep.addCheck(r.checkLiveUIManifestAuth(ctx, rep))
	rep.addCheck(r.checkLiveMCPProtocol(ctx, rep))
	rep.addCheck(r.checkLiveResourcesResolve(ctx))
	rep.addCheck(r.checkLiveAuthNegativeIsolation(ctx, rep))
}

func (r *hostRunner) checkLiveUIManifestAuth(ctx context.Context, rep *Report) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "live.ui_manifest_auth",
		Category: "live",
		Name:     "Live Authenticated UI Manifest & Tone IR Contract",
		Required: true,
	}

	status, hdr, body, err := r.doGET(ctx, "/api/v1/extensions/ui-manifest", true)
	if err != nil {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("authenticated GET /api/v1/extensions/ui-manifest failed: %v", err)
		return res
	}
	if status != http.StatusOK {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("authenticated GET /api/v1/extensions/ui-manifest expected HTTP 200, got %d", status)
		return res
	}

	var payload struct {
		Profile      string          `json:"profile"`
		ETag         string          `json:"etag"`
		Capabilities map[string]bool `json:"capabilities"`
		Extensions   []any           `json:"extensions"`
		Slots        []struct {
			ID       string         `json:"id"`
			Slot     string         `json:"slot"`
			EntryURL string         `json:"entry_url"`
			Meta     map[string]any `json:"meta"`
		} `json:"slots"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("invalid authenticated ui-manifest JSON: %v", err)
		return res
	}
	etag := strings.TrimSpace(hdr.Get("ETag"))
	if etag == "" {
		etag = strings.TrimSpace(payload.ETag)
	}
	if etag == "" || payload.Capabilities == nil {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = "authenticated ui-manifest missing required etag or capabilities map"
		return res
	}
	for i, sl := range payload.Slots {
		if !extsdk.IsStandardUISlot(sl.Slot) {
			res.DurationMS = time.Since(start).Milliseconds()
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("authenticated ui-manifest slots[%d] (%s) uses non-standard slot %q", i, sl.ID, sl.Slot)
			return res
		}
		if hasInlineToneIR(sl.Meta) {
			if _, irErr := extsdk.ValidateToneIRProps(sl.Meta); irErr != nil {
				res.DurationMS = time.Since(start).Milliseconds()
				res.Status = StatusFail
				res.Detail = fmt.Sprintf("authenticated ui-manifest slots[%d] (%s) Tone IR invalid: %v", i, sl.ID, irErr)
				return res
			}
		}
	}

	// Verify 304 caching with auth credentials attached.
	condReq, err := http.NewRequestWithContext(ctx, http.MethodGet, r.cfg.BaseURL+"/api/v1/extensions/ui-manifest", nil)
	if err != nil {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("build conditional request: %v", err)
		return res
	}
	condReq.Header.Set("User-Agent", "fdbase-conformance/"+config.Version)
	condReq.Header.Set("If-None-Match", etag)
	r.applyAuthHeaders(condReq)
	condResp, err := r.client.Do(condReq)
	if err != nil {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("conditional ui-manifest request failed: %v", err)
		return res
	}
	_ = condResp.Body.Close()
	if condResp.StatusCode != http.StatusNotModified {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("authenticated ui-manifest If-None-Match expected 304, got %d", condResp.StatusCode)
		return res
	}

	res.DurationMS = time.Since(start).Milliseconds()
	rep.Metadata["live_ui_manifest_slots"] = len(payload.Slots)
	res.Status = StatusPass
	res.Detail = fmt.Sprintf("authenticated HTTP 200 + 304 (profile=%q, slots=%d, extensions=%d)",
		payload.Profile, len(payload.Slots), len(payload.Extensions))
	return res
}

func (r *hostRunner) postMCPJSONRPC(ctx context.Context, sessionID, payload string) (int, http.Header, []byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, r.cfg.BaseURL+"/api/v1/mcp", strings.NewReader(payload))
	if err != nil {
		return 0, nil, nil, err
	}
	req.Header.Set("User-Agent", "fdbase-conformance/"+config.Version)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json, text/event-stream")
	if sessionID != "" {
		req.Header.Set("Mcp-Session-Id", sessionID)
	}
	r.applyAuthHeaders(req)

	resp, err := r.client.Do(req)
	if err != nil {
		return 0, nil, nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes))
	return resp.StatusCode, resp.Header, body, err
}

func extractJSONRPCBody(contentType string, raw []byte) []byte {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil
	}
	if strings.Contains(strings.ToLower(contentType), "text/event-stream") || bytes.HasPrefix(trimmed, []byte("event:")) || bytes.HasPrefix(trimmed, []byte("data:")) {
		scanner := bufio.NewScanner(bytes.NewReader(trimmed))
		var dataLines []string
		for scanner.Scan() {
			line := scanner.Text()
			if strings.HasPrefix(line, "data:") {
				chunk := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
				if chunk != "" {
					dataLines = append(dataLines, chunk)
				}
			}
		}
		if len(dataLines) > 0 {
			return []byte(dataLines[len(dataLines)-1])
		}
	}
	return trimmed
}

func (r *hostRunner) checkLiveMCPProtocol(ctx context.Context, rep *Report) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "live.mcp_protocol",
		Category: "live",
		Name:     "Live Authenticated MCP initialize + tools/list (/api/v1/mcp)",
		Required: true,
	}

	initReq := fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"fdbase-conformance","version":%q}}}`, config.Version)
	status, hdr, raw, err := r.postMCPJSONRPC(ctx, "", initReq)
	if err != nil {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("MCP initialize request failed: %v", err)
		return res
	}
	if status == http.StatusNotFound && r.cfg.Profile == HostProfileCore {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusPass
		res.Detail = "/api/v1/mcp not mounted (optional in bare core profile)"
		return res
	}
	if status != http.StatusOK {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("authenticated MCP initialize expected HTTP 200, got %d: %s", status, truncateDetail(string(raw), 180))
		return res
	}

	var initResp struct {
		JSONRPC string `json:"jsonrpc"`
		Error   *struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
		Result struct {
			ProtocolVersion string `json:"protocolVersion"`
			ServerInfo      struct {
				Name string `json:"name"`
			} `json:"serverInfo"`
		} `json:"result"`
	}
	initJSON := extractJSONRPCBody(hdr.Get("Content-Type"), raw)
	if err := json.Unmarshal(initJSON, &initResp); err != nil {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("decode MCP initialize JSON-RPC response: %v", err)
		return res
	}
	if initResp.JSONRPC != "2.0" || initResp.Error != nil || strings.TrimSpace(initResp.Result.ProtocolVersion) == "" {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("invalid MCP initialize result: jsonrpc=%q error=%+v protocolVersion=%q",
			initResp.JSONRPC, initResp.Error, initResp.Result.ProtocolVersion)
		return res
	}

	sessionID := strings.TrimSpace(hdr.Get("Mcp-Session-Id"))
	if sessionID != "" {
		_, _, _, _ = r.postMCPJSONRPC(ctx, sessionID, `{"jsonrpc":"2.0","method":"notifications/initialized"}`)
		defer func() {
			delReq, dErr := http.NewRequestWithContext(ctx, http.MethodDelete, r.cfg.BaseURL+"/api/v1/mcp", nil)
			if dErr == nil {
				delReq.Header.Set("Mcp-Session-Id", sessionID)
				r.applyAuthHeaders(delReq)
				if delResp, doErr := r.client.Do(delReq); doErr == nil {
					_ = delResp.Body.Close()
				}
			}
		}()
	}

	listStatus, listHdr, listRaw, listErr := r.postMCPJSONRPC(ctx, sessionID, `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`)
	if listErr != nil {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("MCP tools/list request failed: %v", listErr)
		return res
	}
	if listStatus != http.StatusOK {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("authenticated MCP tools/list expected HTTP 200, got %d: %s", listStatus, truncateDetail(string(listRaw), 180))
		return res
	}
	var listResp struct {
		JSONRPC string `json:"jsonrpc"`
		Error   *struct {
			Code    int    `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
		Result struct {
			Tools []struct {
				Name string `json:"name"`
			} `json:"tools"`
		} `json:"result"`
	}
	listJSON := extractJSONRPCBody(listHdr.Get("Content-Type"), listRaw)
	if err := json.Unmarshal(listJSON, &listResp); err != nil {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("decode MCP tools/list JSON-RPC response: %v", err)
		return res
	}
	if listResp.JSONRPC != "2.0" || listResp.Error != nil || listResp.Result.Tools == nil {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("invalid MCP tools/list result: jsonrpc=%q error=%+v", listResp.JSONRPC, listResp.Error)
		return res
	}

	res.DurationMS = time.Since(start).Milliseconds()
	rep.Metadata["live_mcp_protocol_version"] = initResp.Result.ProtocolVersion
	rep.Metadata["live_mcp_tools_count"] = len(listResp.Result.Tools)
	res.Status = StatusPass
	res.Detail = fmt.Sprintf("MCP initialize (protocol=%s, server=%q) + tools/list (%d tools) verified",
		initResp.Result.ProtocolVersion, initResp.Result.ServerInfo.Name, len(listResp.Result.Tools))
	return res
}

func (r *hostRunner) checkLiveResourcesResolve(ctx context.Context) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "live.resources_resolve",
		Category: "live",
		Name:     "Live Authenticated fdb:// Resource Resolver Contract",
		Required: true,
	}

	validProbe := "/api/v1/resources/resolve?uri=" + url.QueryEscape("fdb://org-all/vfs/file/conformance-probe.md")
	status, _, body, err := r.doGET(ctx, validProbe, true)
	if err != nil {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("authenticated GET /api/v1/resources/resolve failed: %v", err)
		return res
	}
	if status == http.StatusNotFound && r.cfg.Profile == HostProfileCore {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusPass
		res.Detail = "/api/v1/resources/resolve not mounted (optional in bare core profile)"
		return res
	}
	if status != http.StatusOK && status != http.StatusNotFound {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("authenticated /api/v1/resources/resolve expected 200 or 404, got %d: %s", status, truncateDetail(string(body), 160))
		return res
	}
	if status == http.StatusOK {
		var resolved struct {
			URI string `json:"uri"`
		}
		if err := json.Unmarshal(body, &resolved); err != nil || strings.TrimSpace(resolved.URI) == "" {
			res.DurationMS = time.Since(start).Milliseconds()
			res.Status = StatusFail
			res.Detail = "authenticated /api/v1/resources/resolve HTTP 200 returned invalid payload (missing uri)"
			return res
		}
	}

	// Negative check: non-fdb:// URI must be rejected fail-closed with 400/422.
	badProbe := "/api/v1/resources/resolve?uri=" + url.QueryEscape("http://invalid.example/escape")
	badStatus, _, _, badErr := r.doGET(ctx, badProbe, true)
	res.DurationMS = time.Since(start).Milliseconds()
	if badErr != nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("negative /api/v1/resources/resolve request failed: %v", badErr)
		return res
	}
	if badStatus != http.StatusBadRequest && badStatus != http.StatusUnprocessableEntity {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("invalid non-fdb:// URI expected HTTP 400/422, got %d", badStatus)
		return res
	}

	res.Status = StatusPass
	res.Detail = fmt.Sprintf("authenticated fdb:// resolve=%d and invalid-scheme rejection=%d verified", status, badStatus)
	return res
}

func (r *hostRunner) checkLiveAuthNegativeIsolation(ctx context.Context, rep *Report) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "live.auth_negative_isolation",
		Category: "live",
		Name:     "Live Unauthorized & Cross-Space Isolation Negative Checks",
		Required: true,
	}
	authEnabled, _ := rep.Metadata["auth_enabled"].(bool)

	// 1. Invalid bearer token on /api/v1/auth/me MUST fail with 401 when auth is enabled.
	if authEnabled {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, r.cfg.BaseURL+"/api/v1/auth/me", nil)
		if err != nil {
			res.DurationMS = time.Since(start).Milliseconds()
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("build invalid-token request: %v", err)
			return res
		}
		req.Header.Set("Authorization", "Bearer fdb_invalid_conformance_probe_token_0000")
		resp, err := r.client.Do(req)
		if err != nil {
			res.DurationMS = time.Since(start).Milliseconds()
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("invalid-token /api/v1/auth/me request failed: %v", err)
			return res
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusUnauthorized && resp.StatusCode != http.StatusForbidden {
			res.DurationMS = time.Since(start).Milliseconds()
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("invalid bearer token on /api/v1/auth/me expected 401/403, got %d", resp.StatusCode)
			return res
		}
	}

	// 2. Unauthorized / non-existent cross-space probe MUST return 403 or 404 (never 200 or 5xx).
	crossSpacePath := "/api/v1/extensions/fitouts/conformance-probe-nonexistent/effective?space_id=00000000-0000-0000-0000-000000000099"
	csStatus, _, _, csErr := r.doGET(ctx, crossSpacePath, true)
	res.DurationMS = time.Since(start).Milliseconds()
	if csErr != nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("cross-space isolation probe failed: %v", csErr)
		return res
	}
	if csStatus != http.StatusForbidden && csStatus != http.StatusNotFound {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("cross-space probe expected HTTP 403/404, got %d", csStatus)
		return res
	}

	res.Status = StatusPass
	res.Detail = fmt.Sprintf("invalid-token rejection (auth_enabled=%v) and cross-space isolation (%d) verified", authEnabled, csStatus)
	return res
}

type fitoutPlanSpecDoc struct {
	Slug                 string         `json:"slug"`
	Version              string         `json:"version"`
	RequiresCoreVersion  string         `json:"requires_core_version,omitempty"`
	RequiredCapabilities []string       `json:"required_capabilities,omitempty"`
	DefaultsFile         string         `json:"defaults_file,omitempty"`
	Defaults             map[string]any `json:"defaults,omitempty"`
	Assets               map[string]any `json:"assets,omitempty"`
}

func runFitoutLivePlanCheck(ctx context.Context, bundleDir string, opts fitoutSuiteOptions, rep *Report) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "fitout.live_plan",
		Category: "live",
		Name:     "Live Control Plane Dry-Run Fit-Out Plan & Compatibility Check",
		Required: true,
	}

	baseURL, err := validateBaseURL(opts.BaseURL)
	if err != nil {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("--live-verify requires valid --url: %v", err)
		return res
	}
	if strings.TrimSpace(opts.Token) == "" && strings.TrimSpace(opts.Cookie) == "" {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = "--live-verify requires --token or --cookie to invoke control plane /plan endpoint"
		return res
	}

	specRaw, err := os.ReadFile(filepath.Join(bundleDir, fitoutSpecFile))
	if err != nil {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("read %s for live plan: %v", fitoutSpecFile, err)
		return res
	}
	var spec fitoutPlanSpecDoc
	if err := json.Unmarshal(specRaw, &spec); err != nil {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("parse %s for live plan: %v", fitoutSpecFile, err)
		return res
	}
	slug := strings.TrimSpace(spec.Slug)
	ver := strings.TrimSpace(spec.Version)
	if slug == "" || ver == "" {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = "fitout.json must specify non-empty slug and version for live plan"
		return res
	}

	defaults := resolveLivePlanDefaults(bundleDir, spec)
	reqBody := map[string]any{
		"version":               ver,
		"defaults":              defaults,
		"requires_core_version": spec.RequiresCoreVersion,
		"required_capabilities": spec.RequiredCapabilities,
	}
	if len(spec.Assets) > 0 {
		reqBody["assets"] = spec.Assets
	}
	rawPayload, err := json.Marshal(reqBody)
	if err != nil {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("marshal live plan request: %v", err)
		return res
	}

	planURL := baseURL + "/api/v1/extensions/fitouts/" + url.PathEscape(slug) + "/plan"
	if sid := strings.TrimSpace(opts.SpaceID); sid != "" {
		planURL += "?space_id=" + url.QueryEscape(sid)
	}

	if ctx == nil {
		ctx = context.Background()
	}
	client := opts.HTTPClient
	if client == nil {
		timeout := opts.Timeout
		if timeout <= 0 {
			timeout = 15 * time.Second
		}
		client = &http.Client{Timeout: timeout}
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, planURL, bytes.NewReader(rawPayload))
	if err != nil {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("build live plan request: %v", err)
		return res
	}
	req.Header.Set("User-Agent", "fdbase-conformance/"+config.Version)
	req.Header.Set("Content-Type", "application/json")
	if tok := strings.TrimSpace(opts.Token); tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}
	if ck := strings.TrimSpace(opts.Cookie); ck != "" {
		if !strings.Contains(ck, "=") {
			ck = "fdbase_session=" + ck
		}
		req.Header.Set("Cookie", ck)
	}

	resp, err := client.Do(req)
	if err != nil {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("POST %s failed: %v", planURL, err)
		return res
	}
	defer resp.Body.Close()
	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes))
	res.DurationMS = time.Since(start).Milliseconds()

	if resp.StatusCode != http.StatusOK {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("live plan rejected with HTTP %d: %s", resp.StatusCode, truncateDetail(string(respBody), 240))
		return res
	}

	var planResp struct {
		Slug                       string   `json:"slug"`
		Action                     string   `json:"action"`
		ToVersion                  string   `json:"to_version"`
		AddedKeys                  []string `json:"added_keys"`
		UpdatedKeys                []string `json:"updated_keys"`
		ConflictingTenantOverrides []string `json:"conflicting_tenant_overrides"`
	}
	if err := json.Unmarshal(respBody, &planResp); err != nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("decode live plan JSON response: %v", err)
		return res
	}
	if strings.TrimSpace(planResp.Action) == "" || strings.TrimSpace(planResp.ToVersion) != ver {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("unexpected live plan response: action=%q to_version=%q (want %q)", planResp.Action, planResp.ToVersion, ver)
		return res
	}

	rep.Metadata["live_plan_action"] = planResp.Action
	rep.Metadata["live_plan_to_version"] = planResp.ToVersion
	res.Status = StatusPass
	res.Detail = fmt.Sprintf("live control plane plan accepted %s@%s (action=%s, added=%d, updated=%d, conflicts=%d)",
		slug, ver, planResp.Action, len(planResp.AddedKeys), len(planResp.UpdatedKeys), len(planResp.ConflictingTenantOverrides))
	return res
}

func resolveLivePlanDefaults(bundleDir string, spec fitoutPlanSpecDoc) map[string]any {
	out := make(map[string]any)
	var filePath string
	if df := strings.TrimSpace(spec.DefaultsFile); df != "" {
		if clean, err := sanitizeArchiveRelPath(df); err == nil && clean != "" {
			filePath = filepath.Join(bundleDir, filepath.FromSlash(clean))
		}
	} else if len(spec.Defaults) == 0 {
		if entries, err := os.ReadDir(bundleDir); err == nil {
			var ovs []string
			for _, e := range entries {
				if !e.IsDir() && strings.HasPrefix(e.Name(), "overlay-v") && strings.HasSuffix(e.Name(), ".json") {
					ovs = append(ovs, e.Name())
				}
			}
			sort.Strings(ovs)
			if len(ovs) > 0 {
				filePath = filepath.Join(bundleDir, ovs[len(ovs)-1])
			}
		}
	}
	if filePath != "" {
		if raw, err := os.ReadFile(filePath); err == nil {
			var fileDefs map[string]any
			if err := json.Unmarshal(raw, &fileDefs); err == nil {
				for k, v := range fileDefs {
					out[k] = v
				}
			}
		}
	}
	for k, v := range spec.Defaults {
		out[k] = v
	}
	return out
}

func truncateDetail(s string, maxLen int) string {
	s = strings.TrimSpace(collapseNewlines(s))
	if len(s) <= maxLen {
		return s
	}
	return s[:maxLen] + "..."
}
