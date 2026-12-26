package main

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	maxResponseBytes    = 10 << 20 // 10 MiB safety cap for conformance HTTP reads
	brandPlaceholder    = "<!--FDBASE_BRAND-->"
	brandWindowVar      = "window.__FDBASE_BRAND__"
	HostProfileCore     = "core"
	HostProfileFlagship = "flagship"
)

// Core microkernel OpenAPI 3.1 paths required for --profile core (minimal pure PG17 distribution).
var requiredCoreOpenAPIPaths = []string{
	"/api/v1/brand",
	"/api/v1/setup/status",
	"/api/v1/auth/me",
	"/api/v1/system/info",
	"/api/v1/approvals",
	"/api/v1/extensions",
	"/api/v1/extensions/ui-manifest",
	"/api/v1/shell/bootstrap",
	"/api/v1/ext/wire/ws",
	"/api/v1/ext/wire/stream",
}

// Flagship OpenAPI 3.1 paths required for an FDBase Compatible flagship host distribution
// (aligned with default FDBASE_PROFILE=fde per DECISIONS #29/#40 as well as base/workspace/enterprise).
var requiredOpenAPIPaths = []string{
	"/api/v1/brand",
	"/api/v1/setup/status",
	"/api/v1/auth/me",
	"/api/v1/system/info",
	"/api/v1/spaces",
	"/api/v1/approvals",
	"/api/v1/extensions/ui-manifest",
	"/api/v1/shell/bootstrap",
	"/api/v1/ext/wire/ws",
	"/api/v1/ext/wire/stream",
	"/api/v1/resources/resolve",
	"/api/v1/tables",
}

func normalizeHostProfile(raw string) (string, error) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", HostProfileFlagship:
		return HostProfileFlagship, nil
	case HostProfileCore:
		return HostProfileCore, nil
	default:
		return "", fmt.Errorf("invalid --profile %q: expected %q or %q", raw, HostProfileCore, HostProfileFlagship)
	}
}

type hostConfig struct {
	BaseURL       string
	Token         string
	Cookie        string
	Profile       string
	Timeout       time.Duration
	MinExtensions int
	LiveVerify    bool
	HTTPClient    *http.Client
}

type hostRunner struct {
	cfg    hostConfig
	client *http.Client
}

func runHostSuite(ctx context.Context, cfg hostConfig) *Report {
	started := time.Now()
	baseURL := strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/")
	cfg.BaseURL = baseURL
	if cfg.Timeout <= 0 {
		cfg.Timeout = 15 * time.Second
	}
	client := cfg.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: cfg.Timeout}
	}

	profile, err := normalizeHostProfile(cfg.Profile)
	if err != nil {
		profile = HostProfileFlagship
	}
	cfg.Profile = profile

	r := &hostRunner{cfg: cfg, client: client}
	standard := "FDBase Compatible"
	if profile == HostProfileCore {
		standard = "FDBase Core Compatible"
	}
	rep := newReport("host", standard, baseURL)
	rep.Metadata["profile"] = profile

	// 1. Probes & Prometheus /metrics
	rep.addCheck(r.checkHealthz(ctx))
	rep.addCheck(r.checkReadyz(ctx))
	rep.addCheck(r.checkMetrics(ctx))

	// 2. OpenAPI 3.1 contract
	rep.addCheck(r.checkOpenAPI(ctx))

	// 3. Zero-FOUC bilingual white-label brand contract
	rep.addCheck(r.checkBrandConfig(ctx))
	rep.addCheck(r.checkZeroFOUC(ctx))

	// 4. Cold-start setup & authentication boundary
	rep.addCheck(r.checkSetupStatus(ctx))
	rep.addCheck(r.checkAuthBoundary(ctx, rep))

	// 5. Open extension registry, dynamic UI manifest, shell bootstrap, wire v2, MCP & resource resolver contracts
	rep.addCheck(r.checkExtensionsRegistry(ctx, rep))
	rep.addCheck(r.checkUIManifest(ctx, rep))
	rep.addCheck(r.checkShellBootstrap(ctx, rep))
	rep.addCheck(r.checkWireTransportEndpoints(ctx, rep))
	rep.addCheck(r.checkMCPEndpoint(ctx, rep))
	rep.addCheck(r.checkResourceResolveEndpoint(ctx, rep))

	// 6. Local FDBase protocol invariants (fdb:// URI, AbstractCardIR <=32B, CloudEvents v1.0, Reverse WS JSON-RPC 2.0, Wire v2 Ecosystem & Host-RPC)
	rep.addCheck(runURIContractCheck())
	rep.addCheck(runCardIRContractCheck())
	rep.addCheck(runCloudEventsContractCheck())
	rep.addCheck(runReverseWSJSONRPCContractCheck())
	rep.addCheck(runWireV2EcosystemContractCheck())

	// 7. Optional authenticated live verification (--live-verify) exercising ui-manifest, MCP, resolve & negative isolation.
	if cfg.LiveVerify {
		rep.Metadata["live_verify"] = true
		r.runHostLiveVerifyChecks(ctx, rep)
	}

	rep.finalizeHost(started)
	return rep
}

func (r *hostRunner) doGET(ctx context.Context, path string, withAuth bool) (int, http.Header, []byte, error) {
	reqURL := r.cfg.BaseURL + path
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, reqURL, nil)
	if err != nil {
		return 0, nil, nil, err
	}
	req.Header.Set("User-Agent", "fdbase-conformance/"+config.Version)
	if withAuth {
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
	resp, err := r.client.Do(req)
	if err != nil {
		return 0, nil, nil, err
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes))
	if err != nil {
		return resp.StatusCode, resp.Header, nil, err
	}
	return resp.StatusCode, resp.Header, body, nil
}

func (r *hostRunner) checkHealthz(ctx context.Context) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "probes.healthz",
		Category: "probes",
		Name:     "Liveness Probe (/api/v1/healthz)",
		Required: true,
	}
	status, _, body, err := r.doGET(ctx, "/api/v1/healthz", false)
	res.DurationMS = time.Since(start).Milliseconds()
	if err != nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("request failed: %v", err)
		return res
	}
	if status != http.StatusOK {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("expected HTTP 200, got %d", status)
		return res
	}
	if len(strings.TrimSpace(string(body))) == 0 {
		res.Status = StatusFail
		res.Detail = "empty response body"
		return res
	}
	var payload map[string]any
	if err := json.Unmarshal(body, &payload); err == nil {
		if st, ok := payload["status"].(string); ok && strings.EqualFold(st, "down") {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("healthz reported status=%q", st)
			return res
		}
	}
	res.Status = StatusPass
	res.Detail = "HTTP 200 OK"
	return res
}

func (r *hostRunner) checkReadyz(ctx context.Context) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "probes.readyz",
		Category: "probes",
		Name:     "Readiness Probe (/api/v1/readyz)",
		Required: true,
	}
	status, _, body, err := r.doGET(ctx, "/api/v1/readyz", false)
	res.DurationMS = time.Since(start).Milliseconds()
	if err != nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("request failed: %v", err)
		return res
	}
	if status != http.StatusOK {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("expected HTTP 200, got %d", status)
		return res
	}
	if len(strings.TrimSpace(string(body))) == 0 {
		res.Status = StatusFail
		res.Detail = "empty response body"
		return res
	}
	var payload struct {
		Status    string `json:"status"`
		Ready     *bool  `json:"ready"`
		Migrating bool   `json:"migrating"`
	}
	if err := json.Unmarshal(body, &payload); err == nil {
		if payload.Ready != nil && !*payload.Ready {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("readyz reported ready=false (status=%q migrating=%v)", payload.Status, payload.Migrating)
			return res
		}
		if strings.EqualFold(payload.Status, "down") {
			res.Status = StatusFail
			res.Detail = "readyz reported status=down"
			return res
		}
	}
	res.Status = StatusPass
	res.Detail = "HTTP 200 OK (ready)"
	return res
}

func (r *hostRunner) checkMetrics(ctx context.Context) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "probes.metrics",
		Category: "probes",
		Name:     "Prometheus Metrics Exposition (/metrics)",
		Required: true,
	}
	status, hdr, body, err := r.doGET(ctx, "/metrics", false)
	res.DurationMS = time.Since(start).Milliseconds()
	if err != nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("request failed: %v", err)
		return res
	}
	if status != http.StatusOK {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("expected HTTP 200, got %d", status)
		return res
	}
	ct := strings.ToLower(hdr.Get("Content-Type"))
	if ct != "" && !strings.Contains(ct, "text/plain") && !strings.Contains(ct, "openmetrics") {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("unexpected Content-Type %q (expected text/plain Prometheus exposition)", ct)
		return res
	}

	helpCount, typeCount, sampleCount, badLines := parsePrometheusText(string(body))
	if typeCount == 0 || sampleCount == 0 {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("invalid Prometheus text exposition (HELP=%d TYPE=%d samples=%d)", helpCount, typeCount, sampleCount)
		return res
	}
	if badLines > 0 {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("Prometheus exposition contains %d malformed line(s)", badLines)
		return res
	}

	res.Status = StatusPass
	res.Detail = fmt.Sprintf("HTTP 200 OK (%d TYPE families, %d samples)", typeCount, sampleCount)
	return res
}

func parsePrometheusText(body string) (helpCount, typeCount, sampleCount, badLines int) {
	scanner := bufio.NewScanner(strings.NewReader(body))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		if strings.HasPrefix(line, "#") {
			if strings.HasPrefix(line, "# HELP ") {
				helpCount++
			} else if strings.HasPrefix(line, "# TYPE ") {
				typeCount++
			}
			continue
		}
		if isValidPromSampleLine(line) {
			sampleCount++
		} else {
			badLines++
		}
	}
	return helpCount, typeCount, sampleCount, badLines
}

func isValidPromSampleLine(line string) bool {
	// Format: metric_name[{labels}] value [timestamp]
	idx := 0
	n := len(line)
	if n == 0 {
		return false
	}
	// Parse metric name: [a-zA-Z_:][a-zA-Z0-9_:]*
	for idx < n {
		c := line[idx]
		if c == '{' || c == ' ' || c == '\t' {
			break
		}
		valid := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_' || c == ':' || (idx > 0 && c >= '0' && c <= '9')
		if !valid {
			return false
		}
		idx++
	}
	if idx == 0 || idx >= n {
		return false
	}
	if line[idx] == '{' {
		// Scan until matching '}' accounting for quoted strings.
		inQuote := false
		escaped := false
		closed := false
		for idx++; idx < n; idx++ {
			c := line[idx]
			if escaped {
				escaped = false
				continue
			}
			if c == '\\' && inQuote {
				escaped = true
				continue
			}
			if c == '"' {
				inQuote = !inQuote
				continue
			}
			if c == '}' && !inQuote {
				closed = true
				idx++
				break
			}
		}
		if !closed {
			return false
		}
	}
	rest := strings.TrimSpace(line[idx:])
	if rest == "" {
		return false
	}
	fields := strings.Fields(rest)
	valStr := fields[0]
	if valStr == "NaN" || valStr == "+Inf" || valStr == "-Inf" {
		return true
	}
	_, err := strconv.ParseFloat(valStr, 64)
	return err == nil
}

func (r *hostRunner) checkOpenAPI(ctx context.Context) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "openapi.spec",
		Category: "openapi",
		Name:     "OpenAPI 3.1 Specification (/openapi.json)",
		Required: true,
	}
	status, _, body, err := r.doGET(ctx, "/openapi.json", false)
	res.DurationMS = time.Since(start).Milliseconds()
	if err != nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("request failed: %v", err)
		return res
	}
	if status != http.StatusOK {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("expected HTTP 200, got %d", status)
		return res
	}
	stats, vErr := validateOpenAPISpecBytes(body, r.cfg.Profile)
	if vErr != nil {
		res.Status = StatusFail
		res.Detail = vErr.Error()
		return res
	}
	res.Status = StatusPass
	res.Detail = fmt.Sprintf("OpenAPI %s (%q v%s, %d paths, %d ops, %d refs, %d securitySchemes verified, %d/%d %s paths present)",
		stats.OpenAPIVersion, stats.Title, stats.Version, stats.PathCount, stats.OperationCount, stats.RefCount, stats.SecurityCount, stats.RequiredCount, stats.RequiredCount, r.cfg.Profile)
	return res
}

type brandPayload struct {
	SchemaVersion string `json:"schemaVersion"`
	BrandName     string `json:"brandName"`
	DefaultLocale string `json:"defaultLocale"`
	Tagline       string `json:"tagline"`
	Locales       map[string]struct {
		BrandName string `json:"brandName"`
		Tagline   string `json:"tagline"`
	} `json:"locales"`
	DesignSystem struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	} `json:"designSystem"`
	Palette struct {
		AccentColor string `json:"accentColor"`
	} `json:"palette"`
}

func (r *hostRunner) checkBrandConfig(ctx context.Context) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "brand.config",
		Category: "brand",
		Name:     "Bilingual White-Label Brand Contract (/api/v1/brand)",
		Required: true,
	}
	status, _, body, err := r.doGET(ctx, "/api/v1/brand", false)
	res.DurationMS = time.Since(start).Milliseconds()
	if err != nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("request failed: %v", err)
		return res
	}
	if status != http.StatusOK {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("expected HTTP 200, got %d", status)
		return res
	}
	var bp brandPayload
	if err := json.Unmarshal(body, &bp); err != nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("invalid brand.json: %v", err)
		return res
	}
	if strings.TrimSpace(bp.BrandName) == "" {
		res.Status = StatusFail
		res.Detail = "brandName is required"
		return res
	}
	if strings.TrimSpace(bp.DefaultLocale) == "" {
		res.Status = StatusFail
		res.Detail = "defaultLocale is required"
		return res
	}
	if strings.TrimSpace(bp.Tagline) == "" {
		res.Status = StatusFail
		res.Detail = "tagline is required"
		return res
	}
	if len(bp.Locales) < 2 {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("expected bilingual locales (>=2 entries including en and zh-CN), got %d", len(bp.Locales))
		return res
	}
	hasEn, hasZh := false, false
	for loc, entry := range bp.Locales {
		if strings.TrimSpace(entry.BrandName) == "" || strings.TrimSpace(entry.Tagline) == "" {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("locale %q must define non-empty brandName and tagline", loc)
			return res
		}
		lower := strings.ToLower(loc)
		if lower == "en" || strings.HasPrefix(lower, "en-") {
			hasEn = true
		}
		if lower == "zh-cn" || lower == "zh" || strings.HasPrefix(lower, "zh-") {
			hasZh = true
		}
	}
	if !hasEn || !hasZh {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("locales must include both English (en) and Simplified Chinese (zh-CN); got hasEn=%v hasZh=%v", hasEn, hasZh)
		return res
	}
	if strings.TrimSpace(bp.DesignSystem.Name) == "" && strings.TrimSpace(bp.DesignSystem.ID) == "" {
		res.Status = StatusFail
		res.Detail = "designSystem metadata is missing"
		return res
	}
	if strings.TrimSpace(bp.Palette.AccentColor) == "" {
		res.Status = StatusFail
		res.Detail = "palette.accentColor is required"
		return res
	}

	res.Status = StatusPass
	res.Detail = fmt.Sprintf("brand=%q defaultLocale=%q locales=%d designSystem=%q",
		bp.BrandName, bp.DefaultLocale, len(bp.Locales), bp.DesignSystem.Name)
	return res
}

func (r *hostRunner) checkZeroFOUC(ctx context.Context) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "brand.zero_fouc",
		Category: "brand",
		Name:     "Zero-FOUC HTML Brand Injection (GET /)",
		Required: true,
	}
	status, hdr, body, err := r.doGET(ctx, "/", false)
	res.DurationMS = time.Since(start).Milliseconds()
	if err != nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("request failed: %v", err)
		return res
	}
	if status == http.StatusNotFound && r.cfg.Profile == HostProfileCore {
		res.Status = StatusPass
		res.Detail = "headless core profile without SPA WebDistDir (GET / returned 404)"
		return res
	}
	if status != http.StatusOK {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("expected HTTP 200 for GET /, got %d", status)
		return res
	}
	ct := strings.ToLower(hdr.Get("Content-Type"))
	if ct != "" && !strings.Contains(ct, "text/html") {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("expected text/html Content-Type on GET /, got %q", ct)
		return res
	}
	html := string(body)
	if strings.Contains(html, brandPlaceholder) {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("unreplaced placeholder %s found in HTML", brandPlaceholder)
		return res
	}
	if !strings.Contains(html, brandWindowVar) {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("missing %s injection in HTML", brandWindowVar)
		return res
	}

	res.Status = StatusPass
	res.Detail = fmt.Sprintf("HTTP 200 HTML injects %s with zero unreplaced %s markers", brandWindowVar, brandPlaceholder)
	return res
}

func (r *hostRunner) checkSetupStatus(ctx context.Context) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "auth.setup_status",
		Category: "auth",
		Name:     "Cold-Start Setup Status (/api/v1/setup/status)",
		Required: true,
	}
	status, _, body, err := r.doGET(ctx, "/api/v1/setup/status", false)
	res.DurationMS = time.Since(start).Milliseconds()
	if err != nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("request failed: %v", err)
		return res
	}
	if status != http.StatusOK {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("expected HTTP 200, got %d", status)
		return res
	}
	var payload struct {
		Initialized     *bool        `json:"initialized"`
		Mode            string       `json:"mode"`
		BaseCurrency    string       `json:"base_currency"`
		DefaultLocale   string       `json:"default_locale"`
		DefaultTimezone string       `json:"default_timezone"`
		Brand           brandPayload `json:"brand"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("invalid JSON: %v", err)
		return res
	}
	if payload.Initialized == nil {
		res.Status = StatusFail
		res.Detail = "missing required boolean field 'initialized'"
		return res
	}
	if strings.TrimSpace(payload.Mode) == "" ||
		strings.TrimSpace(payload.BaseCurrency) == "" ||
		strings.TrimSpace(payload.DefaultLocale) == "" ||
		strings.TrimSpace(payload.DefaultTimezone) == "" {
		res.Status = StatusFail
		res.Detail = "setup status missing mode/base_currency/default_locale/default_timezone"
		return res
	}
	if strings.TrimSpace(payload.Brand.BrandName) == "" {
		res.Status = StatusFail
		res.Detail = "setup status missing embedded brand.brandName"
		return res
	}

	res.Status = StatusPass
	res.Detail = fmt.Sprintf("initialized=%v mode=%q currency=%q locale=%q",
		*payload.Initialized, payload.Mode, payload.BaseCurrency, payload.DefaultLocale)
	return res
}

func (r *hostRunner) checkAuthBoundary(ctx context.Context, rep *Report) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "auth.boundary",
		Category: "auth",
		Name:     "Protected Route Auth Boundary (/api/v1/auth/me)",
		Required: true,
	}

	// Detect whether host has auth enabled via /api/v1/system/info (default assume true).
	authEnabled := true
	if infoStatus, _, infoBody, err := r.doGET(ctx, "/api/v1/system/info", false); err == nil && infoStatus == http.StatusOK {
		var sysInfo struct {
			AuthEnabled *bool `json:"auth_enabled"`
		}
		if json.Unmarshal(infoBody, &sysInfo) == nil && sysInfo.AuthEnabled != nil {
			authEnabled = *sysInfo.AuthEnabled
		}
	}
	rep.Metadata["auth_enabled"] = authEnabled

	// Step 1: Unauthenticated request MUST be rejected with 401 when auth is enabled.
	unauthStatus, _, _, err := r.doGET(ctx, "/api/v1/auth/me", false)
	if err != nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("unauthenticated /api/v1/auth/me request failed: %v", err)
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	if !authEnabled {
		res.Status = StatusPass
		res.Detail = fmt.Sprintf("auth_enabled=false on host (unauthenticated /api/v1/auth/me returned HTTP %d)", unauthStatus)
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	if unauthStatus != http.StatusUnauthorized {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("expected HTTP 401 for unauthenticated /api/v1/auth/me, got %d", unauthStatus)
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	// Step 2: If caller supplied --token or --cookie, verify authenticated access succeeds with 200.
	hasCreds := strings.TrimSpace(r.cfg.Token) != "" || strings.TrimSpace(r.cfg.Cookie) != ""
	if hasCreds {
		authStatus, _, _, authErr := r.doGET(ctx, "/api/v1/auth/me", true)
		if authErr != nil {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("authenticated /api/v1/auth/me failed: %v", authErr)
			res.DurationMS = time.Since(start).Milliseconds()
			return res
		}
		if authStatus != http.StatusOK {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("unauth returned 401, but authenticated /api/v1/auth/me expected 200, got %d", authStatus)
			res.DurationMS = time.Since(start).Milliseconds()
			return res
		}
		res.Status = StatusPass
		res.Detail = "unauthenticated -> 401 Unauthorized; authenticated -> 200 OK"
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	res.Status = StatusPass
	res.Detail = "unauthenticated /api/v1/auth/me properly blocked with HTTP 401"
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

type extensionItemEnvelope struct {
	Slug     string               `json:"slug"`
	ID       string               `json:"id"`
	Version  string               `json:"version"`
	Manifest *extsdk.ManifestV2   `json:"manifest"`
	Health   *extsdk.HealthStatus `json:"health,omitempty"`
}

func (r *hostRunner) checkExtensionsRegistry(ctx context.Context, rep *Report) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "extensions.registry",
		Category: "extensions",
		Name:     "Open Extension Registry Contract (/api/v1/extensions)",
		Required: true,
	}

	status, _, body, err := r.doGET(ctx, "/api/v1/extensions", true)
	res.DurationMS = time.Since(start).Milliseconds()
	if err != nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("request failed: %v", err)
		return res
	}
	if status != http.StatusOK {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("expected HTTP 200 for /api/v1/extensions, got %d (pass --token or --cookie if protected)", status)
		return res
	}

	rawItems, err := extractExtensionItems(body)
	if err != nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("decode /api/v1/extensions payload: %v", err)
		return res
	}

	minExt := r.cfg.MinExtensions
	if minExt < 0 {
		minExt = 0
	}
	if len(rawItems) < minExt {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("expected at least %d registered extension(s), got %d", minExt, len(rawItems))
		return res
	}

	seenSlugs := make(map[string]bool, len(rawItems))
	seenIDs := make(map[string]bool, len(rawItems))
	slugs := make([]string, 0, len(rawItems))

	for i, raw := range rawItems {
		manifest, env, err := decodeExtensionEntry(raw)
		if err != nil {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("extensions[%d]: %v", i, err)
			return res
		}
		if err := manifest.Validate(); err != nil {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("extensions[%d] (%s) manifest.Validate() failed: %v", i, manifest.Slug, err)
			return res
		}
		if env.Slug != "" && env.Slug != manifest.Slug {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("extensions[%d]: envelope slug %q != manifest.slug %q", i, env.Slug, manifest.Slug)
			return res
		}
		if env.ID != "" && env.ID != manifest.ID {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("extensions[%d]: envelope id %q != manifest.id %q", i, env.ID, manifest.ID)
			return res
		}
		if env.Version != "" && env.Version != manifest.Version {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("extensions[%d]: envelope version %q != manifest.version %q", i, env.Version, manifest.Version)
			return res
		}
		if env.Health != nil && env.Health.State != "" && !env.Health.Healthy {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("extensions[%d] (%s) reported unhealthy state=%q message=%q", i, manifest.Slug, env.Health.State, env.Health.Message)
			return res
		}
		if seenSlugs[manifest.Slug] {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("duplicate extension slug %q", manifest.Slug)
			return res
		}
		if seenIDs[manifest.ID] {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("duplicate extension id %q", manifest.ID)
			return res
		}
		seenSlugs[manifest.Slug] = true
		seenIDs[manifest.ID] = true
		slugs = append(slugs, manifest.Slug)
	}

	rep.Metadata["extensions_count"] = len(slugs)
	rep.Metadata["extensions"] = slugs
	res.Status = StatusPass
	res.Detail = fmt.Sprintf("%d registered extension(s) validated via extsdk.ManifestV2.Validate(): [%s]",
		len(slugs), strings.Join(slugs, ", "))
	return res
}

func (r *hostRunner) checkUIManifest(ctx context.Context, rep *Report) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "extensions.ui_manifest",
		Category: "extensions",
		Name:     "Dynamic UI Manifest & ETag Contract (/api/v1/extensions/ui-manifest)",
		Required: true,
	}

	status, hdr, body, err := r.doGET(ctx, "/api/v1/extensions/ui-manifest", true)
	if err != nil {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("request failed: %v", err)
		return res
	}
	if status != http.StatusOK {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("expected HTTP 200 for /api/v1/extensions/ui-manifest, got %d", status)
		return res
	}

	type uiManifestSlot struct {
		ID       string         `json:"id"`
		Slot     string         `json:"slot"`
		EntryURL string         `json:"entry_url"`
		Meta     map[string]any `json:"meta"`
	}
	var payload struct {
		Profile      string           `json:"profile"`
		ETag         string           `json:"etag"`
		Capabilities map[string]bool  `json:"capabilities"`
		Extensions   []any            `json:"extensions"`
		Slots        []uiManifestSlot `json:"slots"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("invalid JSON from /api/v1/extensions/ui-manifest: %v", err)
		return res
	}
	etag := strings.TrimSpace(hdr.Get("ETag"))
	if etag == "" {
		etag = strings.TrimSpace(payload.ETag)
	}
	if etag == "" {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = "missing ETag header/field on /api/v1/extensions/ui-manifest"
		return res
	}

	// Validate every returned slot against 12-slot SSOT, entry_url safety, and L1 Tone IR contract.
	for i, s := range payload.Slots {
		if !extsdk.IsStandardUISlot(s.Slot) {
			res.DurationMS = time.Since(start).Milliseconds()
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("ui-manifest slots[%d] (%s) uses non-standard slot %q", i, s.ID, s.Slot)
			return res
		}
		if strings.TrimSpace(s.EntryURL) != "" {
			validEntry := false
			if strings.HasPrefix(s.EntryURL, "/") {
				_, validEntry = extsdk.ValidateUIEntryURL(s.EntryURL)
			} else if origin, ok := extsdk.NormalizeHTTPSOrigin(s.EntryURL); ok {
				_, validEntry = extsdk.ValidateUIEntryURL(s.EntryURL, origin)
			}
			if !validEntry {
				res.DurationMS = time.Since(start).Milliseconds()
				res.Status = StatusFail
				res.Detail = fmt.Sprintf("ui-manifest slots[%d] (%s) returned unsafe entry_url %q", i, s.ID, s.EntryURL)
				return res
			}
		}
		if hasInlineToneIR(s.Meta) {
			if _, irErr := extsdk.ValidateToneIRProps(s.Meta); irErr != nil {
				res.DurationMS = time.Since(start).Milliseconds()
				res.Status = StatusFail
				res.Detail = fmt.Sprintf("ui-manifest slots[%d] (%s) returned invalid Tone IR: %v", i, s.ID, irErr)
				return res
			}
		}
	}

	// Verify If-None-Match conditional 304 caching (fail closed on transport/request errors).
	condReq, reqErr := http.NewRequestWithContext(ctx, http.MethodGet, r.cfg.BaseURL+"/api/v1/extensions/ui-manifest", nil)
	if reqErr != nil {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("build conditional If-None-Match request: %v", reqErr)
		return res
	}
	condReq.Header.Set("If-None-Match", etag)
	if tok := strings.TrimSpace(r.cfg.Token); tok != "" {
		condReq.Header.Set("Authorization", "Bearer "+tok)
	}
	if ck := strings.TrimSpace(r.cfg.Cookie); ck != "" {
		if !strings.Contains(ck, "=") {
			ck = "fdbase_session=" + ck
		}
		condReq.Header.Set("Cookie", ck)
	}
	condResp, condErr := r.client.Do(condReq)
	if condErr != nil {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("conditional If-None-Match request failed: %v", condErr)
		return res
	}
	_ = condResp.Body.Close()
	if condResp.StatusCode != http.StatusNotModified {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("expected HTTP 304 Not Modified for matching If-None-Match=%s, got %d", etag, condResp.StatusCode)
		return res
	}

	res.DurationMS = time.Since(start).Milliseconds()
	rep.Metadata["ui_manifest_profile"] = payload.Profile
	rep.Metadata["ui_manifest_etag"] = etag
	res.Status = StatusPass
	res.Detail = fmt.Sprintf("HTTP 200 + 304 ETag=%s profile=%q slots=%d extensions=%d", etag, payload.Profile, len(payload.Slots), len(payload.Extensions))
	return res
}

func (r *hostRunner) checkShellBootstrap(ctx context.Context, rep *Report) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "shell.bootstrap",
		Category: "extensions",
		Name:     "1-RTT Shell Bootstrap Contract (/api/v1/shell/bootstrap)",
		Required: true,
	}
	status, hdr, body, err := r.doGET(ctx, "/api/v1/shell/bootstrap", true)
	if err != nil {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("request failed: %v", err)
		return res
	}
	if status != http.StatusOK {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("expected HTTP 200 for /api/v1/shell/bootstrap, got %d", status)
		return res
	}
	var boot struct {
		Profile    string          `json:"profile"`
		UIManifest json.RawMessage `json:"ui_manifest"`
	}
	if err := json.Unmarshal(body, &boot); err != nil || len(boot.UIManifest) == 0 {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = "invalid /api/v1/shell/bootstrap JSON or missing ui_manifest"
		return res
	}
	etag := strings.TrimSpace(hdr.Get("ETag"))
	if etag == "" {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = "missing ETag header on /api/v1/shell/bootstrap"
		return res
	}
	condReq, reqErr := http.NewRequestWithContext(ctx, http.MethodGet, r.cfg.BaseURL+"/api/v1/shell/bootstrap", nil)
	if reqErr != nil {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("build conditional bootstrap request: %v", reqErr)
		return res
	}
	condReq.Header.Set("If-None-Match", etag)
	if tok := strings.TrimSpace(r.cfg.Token); tok != "" {
		condReq.Header.Set("Authorization", "Bearer "+tok)
	}
	if ck := strings.TrimSpace(r.cfg.Cookie); ck != "" {
		if !strings.Contains(ck, "=") {
			ck = "fdbase_session=" + ck
		}
		condReq.Header.Set("Cookie", ck)
	}
	condResp, condErr := r.client.Do(condReq)
	if condErr != nil {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("conditional bootstrap request failed: %v", condErr)
		return res
	}
	_ = condResp.Body.Close()
	if condResp.StatusCode != http.StatusNotModified {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("expected HTTP 304 for /api/v1/shell/bootstrap If-None-Match=%s, got %d", etag, condResp.StatusCode)
		return res
	}
	res.DurationMS = time.Since(start).Milliseconds()
	res.Status = StatusPass
	res.Detail = fmt.Sprintf("HTTP 200 + 304 ETag=%s profile=%q", etag, boot.Profile)
	return res
}

func (r *hostRunner) checkWireTransportEndpoints(ctx context.Context, rep *Report) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "extensions.wire_endpoints",
		Category: "extensions",
		Name:     "Wire v2 Transport Endpoints (/api/v1/ext/wire/ws & /stream)",
		Required: true,
	}
	authEnabled, _ := rep.Metadata["auth_enabled"].(bool)
	// Probe /api/v1/ext/wire/ws (GET) and /api/v1/ext/wire/stream (POST without session header so SSE never hangs when auth is disabled).
	probes := []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/v1/ext/wire/ws"},
		{http.MethodPost, "/api/v1/ext/wire/stream"},
	}
	for _, p := range probes {
		req, reqErr := http.NewRequestWithContext(ctx, p.method, r.cfg.BaseURL+p.path, nil)
		if reqErr != nil {
			res.DurationMS = time.Since(start).Milliseconds()
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("%s %s build request: %v", p.method, p.path, reqErr)
			return res
		}
		resp, err := r.client.Do(req)
		if err != nil {
			res.DurationMS = time.Since(start).Milliseconds()
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("%s %s request failed: %v", p.method, p.path, err)
			return res
		}
		_ = resp.Body.Close()
		status := resp.StatusCode
		if status == http.StatusNotFound {
			res.DurationMS = time.Since(start).Milliseconds()
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("%s returned HTTP 404 (wire v2 endpoint not mounted)", p.path)
			return res
		}
		if authEnabled && status != http.StatusUnauthorized && status != http.StatusForbidden {
			res.DurationMS = time.Since(start).Milliseconds()
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("unauthenticated %s expected 401/403 with auth enabled, got %d", p.path, status)
			return res
		}
	}
	res.DurationMS = time.Since(start).Milliseconds()
	res.Status = StatusPass
	res.Detail = "/api/v1/ext/wire/ws and /api/v1/ext/wire/stream mounted and auth-guarded"
	return res
}

func (r *hostRunner) checkMCPEndpoint(ctx context.Context, rep *Report) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "mcp.endpoint",
		Category: "protocol",
		Name:     "Built-in MCP Streamable HTTP Endpoint (/api/v1/mcp)",
		Required: true,
	}
	authEnabled, _ := rep.Metadata["auth_enabled"].(bool)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, r.cfg.BaseURL+"/api/v1/mcp",
		strings.NewReader(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","clientInfo":{"name":"fdbase-conformance"}}}`))
	if err != nil {
		res.DurationMS = time.Since(start).Milliseconds()
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("build request: %v", err)
		return res
	}
	req.Header.Set("Content-Type", "application/json")
	resp, doErr := r.client.Do(req)
	res.DurationMS = time.Since(start).Milliseconds()
	if doErr != nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("POST /api/v1/mcp failed: %v", doErr)
		return res
	}
	_ = resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		if r.cfg.Profile == HostProfileCore {
			res.Status = StatusPass
			res.Detail = "POST /api/v1/mcp not mounted (optional in bare core microkernel)"
			return res
		}
		res.Status = StatusFail
		res.Detail = "POST /api/v1/mcp returned HTTP 404 (not mounted)"
		return res
	}
	if authEnabled && resp.StatusCode != http.StatusUnauthorized && resp.StatusCode != http.StatusForbidden {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("unauthenticated POST /api/v1/mcp expected 401/403 with auth enabled, got %d", resp.StatusCode)
		return res
	}
	res.Status = StatusPass
	res.Detail = fmt.Sprintf("POST /api/v1/mcp mounted (unauthenticated status=%d)", resp.StatusCode)
	return res
}

func (r *hostRunner) checkResourceResolveEndpoint(ctx context.Context, rep *Report) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "fabric.resources_resolve",
		Category: "protocol",
		Name:     "Global fdb:// Resource Resolver (/api/v1/resources/resolve)",
		Required: true,
	}
	authEnabled, _ := rep.Metadata["auth_enabled"].(bool)
	status, _, _, err := r.doGET(ctx, "/api/v1/resources/resolve?uri=fdb://demo/vfs/file/readme.md", false)
	res.DurationMS = time.Since(start).Milliseconds()
	if err != nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("request failed: %v", err)
		return res
	}
	if status == http.StatusNotFound && r.cfg.Profile == HostProfileCore {
		res.Status = StatusPass
		res.Detail = "/api/v1/resources/resolve not mounted (optional in bare core microkernel)"
		return res
	}
	if authEnabled {
		if status != http.StatusUnauthorized && status != http.StatusForbidden {
			res.Status = StatusFail
			res.Detail = fmt.Sprintf("unauthenticated /api/v1/resources/resolve expected 401/403 with auth enabled, got %d", status)
			return res
		}
		res.Status = StatusPass
		res.Detail = fmt.Sprintf("/api/v1/resources/resolve mounted and auth-guarded (status=%d)", status)
		return res
	}
	if status == http.StatusMethodNotAllowed || status >= 500 {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("/api/v1/resources/resolve returned unexpected status %d", status)
		return res
	}
	res.Status = StatusPass
	res.Detail = fmt.Sprintf("/api/v1/resources/resolve mounted (status=%d)", status)
	return res
}

func extractExtensionItems(body []byte) ([]json.RawMessage, error) {
	trimmed := strings.TrimSpace(string(body))
	if trimmed == "" {
		return nil, fmt.Errorf("empty response body")
	}
	if strings.HasPrefix(trimmed, "[") {
		var items []json.RawMessage
		if err := json.Unmarshal(body, &items); err != nil {
			return nil, err
		}
		return items, nil
	}
	var obj struct {
		Items      []json.RawMessage `json:"items"`
		Extensions []json.RawMessage `json:"extensions"`
	}
	if err := json.Unmarshal(body, &obj); err != nil {
		return nil, err
	}
	if obj.Items != nil {
		return obj.Items, nil
	}
	if obj.Extensions != nil {
		return obj.Extensions, nil
	}
	return nil, fmt.Errorf("expected JSON array or object with 'items'/'extensions' array")
}

func decodeExtensionEntry(raw json.RawMessage) (*extsdk.ManifestV2, extensionItemEnvelope, error) {
	var env extensionItemEnvelope
	if err := json.Unmarshal(raw, &env); err != nil {
		return nil, env, fmt.Errorf("invalid extension JSON: %w", err)
	}
	if env.Manifest != nil {
		return env.Manifest, env, nil
	}
	// Fallback: item itself may be a bare fdbase-extension.json manifest.
	var direct extsdk.ManifestV2
	if err := json.Unmarshal(raw, &direct); err != nil {
		return nil, env, fmt.Errorf("invalid manifest JSON: %w", err)
	}
	if direct.SchemaVersion == "" && direct.ID == "" && direct.Slug == "" {
		return nil, env, fmt.Errorf("extension entry missing manifest object")
	}
	return &direct, extensionItemEnvelope{}, nil
}

func validateBaseURL(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", fmt.Errorf("--url is required")
	}
	u, err := url.Parse(raw)
	if err != nil {
		return "", fmt.Errorf("invalid --url %q: %w", raw, err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return "", fmt.Errorf("--url scheme must be http or https, got %q", u.Scheme)
	}
	if u.Host == "" {
		return "", fmt.Errorf("--url host is required")
	}
	return strings.TrimRight(raw, "/"), nil
}
