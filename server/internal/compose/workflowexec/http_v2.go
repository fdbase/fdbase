package workflowexec

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/modules/workflows"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
)

const (
	// maxHTTPv2ResponseBytes caps inline HTTP response body capture at 64 KiB
	// (upgraded from legacy 4 KiB to prevent premature JSON truncation while
	// keeping PG17 WAL payloads bounded).
	maxHTTPv2ResponseBytes = 64 * 1024

	// maxHTTPv2BlobBytes caps out-of-band blob spillover capture at 8 MiB.
	maxHTTPv2BlobBytes = 8 * 1024 * 1024

	defaultHTTPv2Timeout = 15 * time.Second
	maxHTTPv2Timeout     = 60 * time.Second
)

// ErrCredentialDomainBlocked indicates a workflow credential was rejected because the
// target host does not match its allowed_domains allowlist.
var ErrCredentialDomainBlocked = errors.New("workflows: credential not allowed for target domain")

// ResolvedCredential holds a decrypted workflow credential ready for outbound HTTP auth injection.
// Secret and Fields MUST NEVER be echoed into step outputs, logs, or error messages.
type ResolvedCredential struct {
	ID             string
	Kind           string
	AllowedDomains []string
	Secret         string
	Fields         map[string]string
}

// CredentialResolver resolves and domain-validates a workflow credential for outbound requests.
type CredentialResolver interface {
	ResolveForDomain(ctx context.Context, orgID, spaceID, credentialID, targetHost string) (ResolvedCredential, error)
}

// CredentialResolverFunc adapts a plain function to CredentialResolver.
type CredentialResolverFunc func(ctx context.Context, orgID, spaceID, credentialID, targetHost string) (ResolvedCredential, error)

func (fn CredentialResolverFunc) ResolveForDomain(ctx context.Context, orgID, spaceID, credentialID, targetHost string) (ResolvedCredential, error) {
	return fn(ctx, orgID, spaceID, credentialID, targetHost)
}

type httpRequestV2Config struct {
	URL            string            `json:"url"`
	Method         string            `json:"method"`
	Headers        map[string]string `json:"headers"`
	QueryParams    map[string]string `json:"query_params"`
	Body           json.RawMessage   `json:"body"`
	CredentialID   string            `json:"credential_id"`
	TimeoutSeconds int               `json:"timeout_seconds"`
	TimeoutMS      int               `json:"timeout_ms"`
	FailOnError    *bool             `json:"fail_on_error"`
}

// HTTPExecutorV2 executes SSRF-hardened HTTP requests with JSON auto-parsing,
// 64 KiB inline capture (with optional BlobStore spillover), and domain-allowlisted
// credential auth header injection.
type HTTPExecutorV2 struct {
	AllowPrivate bool
	Credentials  CredentialResolver
	BlobStore    drivers.BlobStore
}

// NewHTTPExecutorV2 constructs a hardened HTTP v2 executor.
func NewHTTPExecutorV2(allowPrivate bool, creds CredentialResolver, blobStore drivers.BlobStore) *HTTPExecutorV2 {
	return &HTTPExecutorV2{
		AllowPrivate: allowPrivate,
		Credentials:  creds,
		BlobStore:    blobStore,
	}
}

// ExecuteInput runs a typed workflows.HTTPRequestV2Input (implementing workflows.V2NodeExecutor.HTTPRequestV2),
// honoring any pre-resolved credential supplied by mod-workflows while enforcing SSRF, domain allowlist,
// redirect credential stripping, 64 KiB capture, JSON auto-parsing, and zero plaintext echo.
func (e *HTTPExecutorV2) ExecuteInput(ctx context.Context, sc workflows.StepContext, in workflows.HTTPRequestV2Input) (json.RawMessage, error) {
	cfg := httpRequestV2Config{
		URL:            in.URL,
		Method:         in.Method,
		Headers:        in.Headers,
		QueryParams:    in.QueryParams,
		Body:           in.Body,
		CredentialID:   in.CredentialID,
		TimeoutSeconds: in.TimeoutSeconds,
	}
	var preResolved *ResolvedCredential
	if in.Credential != nil {
		converted := convertWorkflowCredential(in.Credential)
		preResolved = &converted
	}
	return e.executeConfig(ctx, sc, cfg, false, preResolved)
}

// Execute runs an HTTP v2 request (supporting both `http_request` and legacy `http_webhook`).
func (e *HTTPExecutorV2) Execute(ctx context.Context, sc workflows.StepContext, rawCfg json.RawMessage, legacyWebhookDefaults bool) (json.RawMessage, error) {
	var cfg httpRequestV2Config
	if len(rawCfg) > 0 {
		if err := json.Unmarshal(rawCfg, &cfg); err != nil {
			return nil, fmt.Errorf("workflows http_request: invalid config: %w", err)
		}
	}
	return e.executeConfig(ctx, sc, cfg, legacyWebhookDefaults, nil)
}

func (e *HTTPExecutorV2) executeConfig(
	ctx context.Context,
	sc workflows.StepContext,
	cfg httpRequestV2Config,
	legacyWebhookDefaults bool,
	preResolved *ResolvedCredential,
) (json.RawMessage, error) {

	rawURL := strings.TrimSpace(cfg.URL)
	u, err := validateWebhookURL(ctx, rawURL, e.AllowPrivate)
	if err != nil {
		return nil, err
	}

	if len(cfg.QueryParams) > 0 {
		q := u.Query()
		for k, v := range cfg.QueryParams {
			k = strings.TrimSpace(k)
			if k != "" {
				q.Set(k, v)
			}
		}
		u.RawQuery = q.Encode()
	}

	method := strings.ToUpper(strings.TrimSpace(cfg.Method))
	if method == "" {
		if legacyWebhookDefaults {
			method = http.MethodPost
		} else {
			method = http.MethodGet
		}
	}

	// Resolve optional credential with strict domain allowlist enforcement.
	var (
		injectedHeaders map[string]string
		redactions      []string
		allowedDomains  []string
		hasCredential   bool
	)
	credID := strings.TrimSpace(cfg.CredentialID)
	if preResolved != nil || credID != "" {
		targetHost := normalizeHost(u.Hostname())
		var cred ResolvedCredential
		if preResolved != nil {
			cred = *preResolved
		} else {
			if e.Credentials == nil {
				return nil, fmt.Errorf("workflows http_request: credential resolver unavailable for credential %q", credID)
			}
			var cErr error
			cred, cErr = e.Credentials.ResolveForDomain(ctx, sc.OrgID, sc.SpaceID, credID, targetHost)
			if cErr != nil {
				return nil, fmt.Errorf("workflows http_request: resolve credential: %w", cErr)
			}
		}
		// Defense-in-depth domain allowlist check even if resolver already verified.
		if len(cred.AllowedDomains) > 0 && !MatchAllowedDomains(targetHost, cred.AllowedDomains) {
			return nil, fmt.Errorf("workflows http_request: %w: host %q is not in credential allowlist", ErrCredentialDomainBlocked, targetHost)
		}
		var hErr error
		injectedHeaders, redactions, hErr = buildCredentialAuthHeaders(cred)
		if hErr != nil {
			return nil, fmt.Errorf("workflows http_request: build credential headers: %w", hErr)
		}
		allowedDomains = append([]string(nil), cred.AllowedDomains...)
		hasCredential = true
	}

	var bodyReader io.Reader
	bodyBytes := bytes.TrimSpace(cfg.Body)
	if len(bodyBytes) == 0 && legacyWebhookDefaults && methodAllowsBody(method) {
		bodyBytes, _ = json.Marshal(map[string]any{
			"workflow_id":   sc.WorkflowID,
			"workflow_name": sc.WorkflowName,
			"run_id":        sc.RunID,
			"step_index":    sc.StepIndex,
			"trigger_event": sc.TriggerEvent,
		})
	}
	if len(bodyBytes) > 0 && !bytes.Equal(bodyBytes, []byte("null")) {
		// Unwrap plain JSON string bodies when caller explicitly sets non-JSON content-type.
		if len(bodyBytes) >= 2 && bodyBytes[0] == '"' && bodyBytes[len(bodyBytes)-1] == '"' {
			if ct := findHeaderInsensitive(cfg.Headers, "Content-Type"); ct != "" && !isJSONContentType(ct) {
				var plain string
				if json.Unmarshal(bodyBytes, &plain) == nil {
					bodyBytes = []byte(plain)
				}
			}
		}
		bodyReader = bytes.NewReader(bodyBytes)
	}

	req, err := http.NewRequestWithContext(ctx, method, u.String(), bodyReader)
	if err != nil {
		return nil, fmt.Errorf("workflows http_request: build request: %w", err)
	}
	if bodyReader != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range cfg.Headers {
		if strings.TrimSpace(k) != "" {
			req.Header.Set(k, v)
		}
	}
	// Credential-injected headers take precedence so user config cannot accidentally
	// shadow them and we track exact keys to strip on cross-host redirects.
	injectedHeaderKeys := make([]string, 0, len(injectedHeaders))
	for k, v := range injectedHeaders {
		req.Header.Set(k, v)
		injectedHeaderKeys = append(injectedHeaderKeys, k)
	}

	timeout := defaultHTTPv2Timeout
	if cfg.TimeoutSeconds > 0 {
		timeout = time.Duration(cfg.TimeoutSeconds) * time.Second
	} else if cfg.TimeoutMS > 0 {
		timeout = time.Duration(cfg.TimeoutMS) * time.Millisecond
	}
	if timeout > maxHTTPv2Timeout {
		timeout = maxHTTPv2Timeout
	}

	client := newHardenedHTTPv2Client(e.AllowPrivate, timeout, hasCredential, allowedDomains, injectedHeaderKeys)
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("workflows http_request: request failed: %s", redactSecrets(err.Error(), redactions))
	}
	defer resp.Body.Close()

	readCap := int64(maxHTTPv2ResponseBytes + 1)
	if e.BlobStore != nil {
		readCap = maxHTTPv2BlobBytes + 1
	}
	rawBody, err := io.ReadAll(io.LimitReader(resp.Body, readCap))
	if err != nil {
		return nil, fmt.Errorf("workflows http_request: read response body: %s", redactSecrets(err.Error(), redactions))
	}

	totalBytes := len(rawBody)
	truncated := totalBytes > maxHTTPv2ResponseBytes
	snippetBytes := rawBody
	if truncated {
		snippetBytes = rawBody[:maxHTTPv2ResponseBytes]
	}
	snippet := redactSecrets(string(snippetBytes), redactions)

	failOnError := true
	if cfg.FailOnError != nil {
		failOnError = *cfg.FailOnError
	}
	if failOnError && resp.StatusCode >= 400 {
		errSnippet := strings.TrimSpace(snippet)
		if len(errSnippet) > 256 {
			errSnippet = errSnippet[:256]
		}
		return nil, fmt.Errorf("workflows http_webhook: remote returned HTTP %d: %s", resp.StatusCode, errSnippet)
	}

	// Spill full payload to BlobStore when exceeding 64 KiB inline threshold.
	blobURI := ""
	if truncated && e.BlobStore != nil {
		spillBytes := rawBody
		if len(spillBytes) > maxHTTPv2BlobBytes {
			spillBytes = spillBytes[:maxHTTPv2BlobBytes]
		}
		if len(redactions) > 0 {
			spillBytes = []byte(redactSecrets(string(spillBytes), redactions))
		}
		blobKey := fmt.Sprintf("workflows/%s/%s/%s", firstNonEmpty(sc.OrgID, "default"), firstNonEmpty(sc.RunID, "run"), uuid.NewString())
		if info, putErr := e.BlobStore.Put(ctx, blobKey, bytes.NewReader(spillBytes), int64(len(spillBytes)), resp.Header.Get("Content-Type")); putErr == nil {
			storedKey := firstNonEmpty(info.Key, blobKey)
			blobURI = "fdb://blobs/" + strings.TrimPrefix(storedKey, "/")
		}
	}

	contentType := strings.TrimSpace(resp.Header.Get("Content-Type"))
	var (
		parsedJSON any
		hasJSON    bool
	)
	redactedSnippetBytes := []byte(snippet)
	if !truncated && len(bytes.TrimSpace(redactedSnippetBytes)) > 0 {
		trimmed := bytes.TrimSpace(redactedSnippetBytes)
		if isJSONContentType(contentType) || looksLikeJSONObjectOrArray(trimmed) {
			if err := json.Unmarshal(trimmed, &parsedJSON); err == nil {
				hasJSON = true
			}
		}
	}

	respHeaders := make(map[string]string, len(resp.Header))
	for k, vals := range resp.Header {
		if len(vals) == 0 {
			continue
		}
		lower := strings.ToLower(k)
		if lower == "set-cookie" || lower == "authorization" || lower == "proxy-authorization" {
			continue
		}
		respHeaders[k] = redactSecrets(strings.Join(vals, ", "), redactions)
	}

	outMap := map[string]any{
		"dispatched":    true,
		"status_code":   resp.StatusCode,
		"url":           redactSecrets(u.String(), redactions),
		"headers":       respHeaders,
		"body":          snippet,
		"response_body": snippet,
		"truncated":     truncated,
		"mode":          "kernel",
	}
	if contentType != "" {
		outMap["content_type"] = contentType
	}
	if hasJSON {
		outMap["json"] = parsedJSON
	}
	if blobURI != "" {
		outMap["output_blob_uri"] = blobURI
		outMap["_blob_uri"] = blobURI
		outMap["_bytes"] = totalBytes
	}

	out, err := json.Marshal(outMap)
	if err != nil {
		return nil, fmt.Errorf("workflows http_request: marshal output: %w", err)
	}
	return out, nil
}

func newHardenedHTTPv2Client(
	allowPrivate bool,
	timeout time.Duration,
	hasCredential bool,
	allowedDomains []string,
	injectedHeaderKeys []string,
) *http.Client {
	base := newHardenedWebhookClient(allowPrivate)
	base.Timeout = timeout
	base.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if len(via) >= 3 {
			return errors.New("workflows http_webhook: stopped after 3 redirects")
		}
		if _, err := validateWebhookURL(req.Context(), req.URL.String(), allowPrivate); err != nil {
			return err
		}
		if hasCredential && len(via) > 0 {
			prevURL := via[len(via)-1].URL
			// Block HTTPS -> HTTP downgrade redirects when credentials are attached (even same-host).
			if strings.EqualFold(prevURL.Scheme, "https") && !strings.EqualFold(req.URL.Scheme, "https") {
				for _, hk := range injectedHeaderKeys {
					req.Header.Del(hk)
				}
				req.Header.Del("Authorization")
				return fmt.Errorf("workflows http_request: %w: refusing HTTPS to HTTP downgrade redirect with credential", ErrCredentialDomainBlocked)
			}
			prevHost := normalizeHost(prevURL.Hostname())
			nextHost := normalizeHost(req.URL.Hostname())
			if prevHost != nextHost {
				if len(allowedDomains) > 0 && !MatchAllowedDomains(nextHost, allowedDomains) {
					return fmt.Errorf("workflows http_request: %w: redirect host %q not in credential allowlist", ErrCredentialDomainBlocked, nextHost)
				}
				// Strip injected credential headers when crossing host boundaries.
				for _, hk := range injectedHeaderKeys {
					req.Header.Del(hk)
				}
				req.Header.Del("Authorization")
			}
		}
		return nil
	}
	return base
}

// MatchAllowedDomains reports whether targetHost matches at least one entry in allowedDomains.
// Supports exact matches ("api.example.com"), wildcard subdomains ("*.example.com"),
// and leading-dot suffix matches (".example.com"). Empty allowlist returns true.
func MatchAllowedDomains(targetHost string, allowedDomains []string) bool {
	if len(allowedDomains) == 0 {
		return true
	}
	host := normalizeHost(targetHost)
	if host == "" {
		return false
	}
	for _, raw := range allowedDomains {
		pattern := normalizeHost(raw)
		if pattern == "" {
			continue
		}
		if pattern == "*" {
			return true
		}
		if strings.HasPrefix(pattern, "*.") {
			suffix := pattern[1:] // ".example.com"
			if strings.HasSuffix(host, suffix) && len(host) > len(suffix) {
				return true
			}
			continue
		}
		if strings.HasPrefix(pattern, ".") {
			if strings.HasSuffix(host, pattern) && len(host) > len(pattern) {
				return true
			}
			continue
		}
		if host == pattern {
			return true
		}
	}
	return false
}

func normalizeHost(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	if strings.Contains(s, "://") {
		if parsed, err := url.Parse(s); err == nil && parsed.Hostname() != "" {
			s = strings.ToLower(parsed.Hostname())
		}
	}
	return strings.TrimSuffix(s, ".")
}

func buildCredentialAuthHeaders(cred ResolvedCredential) (headers map[string]string, redactions []string, err error) {
	headers = make(map[string]string, 2)
	fields := make(map[string]string, len(cred.Fields)+4)
	for k, v := range cred.Fields {
		fields[strings.ToLower(strings.TrimSpace(k))] = v
	}

	rawSecret := strings.TrimSpace(cred.Secret)
	var customHeaderMap map[string]string
	if strings.HasPrefix(rawSecret, "{") {
		var obj map[string]any
		if json.Unmarshal([]byte(rawSecret), &obj) == nil {
			for k, v := range obj {
				lk := strings.ToLower(strings.TrimSpace(k))
				switch tv := v.(type) {
				case string:
					if _, exists := fields[lk]; !exists {
						fields[lk] = tv
					}
				case map[string]any:
					if lk == "headers" {
						customHeaderMap = make(map[string]string, len(tv))
						for hk, hv := range tv {
							if s, ok := hv.(string); ok && strings.TrimSpace(hk) != "" {
								customHeaderMap[strings.TrimSpace(hk)] = s
							}
						}
					}
				}
			}
		}
	}

	addRedaction := func(v string) {
		v = strings.TrimSpace(v)
		if len(v) >= 4 {
			redactions = append(redactions, v)
		}
	}

	kind := strings.ToLower(strings.TrimSpace(cred.Kind))
	switch kind {
	case "", "http_bearer", "bearer", "oauth2", "bearer_token":
		token := firstNonEmpty(fields["access_token"], fields["token"], fields["bearer_token"], fields["api_key"], rawSecret)
		if token == "" {
			return nil, nil, errors.New("bearer credential has empty token")
		}
		val := token
		if !strings.HasPrefix(strings.ToLower(val), "bearer ") {
			val = "Bearer " + val
		}
		headers["Authorization"] = val
		addRedaction(token)
		addRedaction(val)

	case "api_key", "http_api_key", "apikey":
		key := firstNonEmpty(fields["api_key"], fields["key"], fields["token"], fields["secret"], rawSecret)
		if key == "" {
			return nil, nil, errors.New("api_key credential has empty key")
		}
		headerName := firstNonEmpty(fields["header_name"], fields["header"], "X-API-Key")
		prefix := fields["prefix"]
		if prefix != "" && !strings.HasSuffix(prefix, " ") {
			prefix += " "
		}
		val := prefix + key
		headers[headerName] = val
		addRedaction(key)
		addRedaction(val)

	case "http_basic", "basic", "basic_auth":
		user := firstNonEmpty(fields["username"], fields["user"])
		pass := firstNonEmpty(fields["password"], fields["pass"], fields["secret"])
		if user == "" && pass == "" {
			if tok := strings.TrimSpace(fields["token"]); strings.Contains(tok, ":") {
				parts := strings.SplitN(tok, ":", 2)
				user, pass = parts[0], parts[1]
			} else if !strings.HasPrefix(rawSecret, "{") && strings.Contains(rawSecret, ":") {
				parts := strings.SplitN(rawSecret, ":", 2)
				user, pass = parts[0], parts[1]
			}
		}
		if user == "" && pass == "" {
			return nil, nil, errors.New("basic credential requires username or password")
		}
		encoded := base64.StdEncoding.EncodeToString([]byte(user + ":" + pass))
		val := "Basic " + encoded
		headers["Authorization"] = val
		addRedaction(pass)
		addRedaction(encoded)
		addRedaction(val)

	case "custom_headers", "headers":
		if len(customHeaderMap) > 0 {
			for k, v := range customHeaderMap {
				headers[k] = v
				addRedaction(v)
			}
		} else {
			for k, v := range cred.Fields {
				if strings.TrimSpace(k) != "" && strings.TrimSpace(v) != "" {
					headers[strings.TrimSpace(k)] = v
					addRedaction(v)
				}
			}
		}
		if len(headers) == 0 {
			return nil, nil, errors.New("custom_headers credential has no headers")
		}

	default:
		// Graceful fallback: if token/api_key present, treat as bearer or api_key.
		if token := firstNonEmpty(fields["access_token"], fields["token"], fields["api_key"], rawSecret); token != "" {
			val := "Bearer " + token
			headers["Authorization"] = val
			addRedaction(token)
			addRedaction(val)
		} else {
			return nil, nil, fmt.Errorf("unsupported credential kind %q", cred.Kind)
		}
	}
	return headers, redactions, nil
}

func redactSecrets(s string, secrets []string) string {
	if s == "" || len(secrets) == 0 {
		return s
	}
	out := s
	for _, sec := range secrets {
		if sec != "" {
			out = strings.ReplaceAll(out, sec, "[REDACTED]")
		}
	}
	return out
}

func methodAllowsBody(method string) bool {
	switch method {
	case http.MethodPost, http.MethodPut, http.MethodPatch:
		return true
	default:
		return false
	}
}

func findHeaderInsensitive(headers map[string]string, key string) string {
	for k, v := range headers {
		if strings.EqualFold(strings.TrimSpace(k), key) {
			return strings.TrimSpace(v)
		}
	}
	return ""
}

func isJSONContentType(ct string) bool {
	ct = strings.TrimSpace(ct)
	if ct == "" {
		return false
	}
	mt, _, err := mime.ParseMediaType(ct)
	if err != nil {
		mt = strings.ToLower(strings.Split(ct, ";")[0])
	}
	mt = strings.ToLower(strings.TrimSpace(mt))
	return mt == "application/json" || mt == "text/json" || strings.HasSuffix(mt, "+json")
}

func looksLikeJSONObjectOrArray(b []byte) bool {
	if len(b) < 2 {
		return false
	}
	return (b[0] == '{' && b[len(b)-1] == '}') || (b[0] == '[' && b[len(b)-1] == ']')
}

// NewServiceCredentialResolver wraps a workflows.Service's Vault-backed ResolveCredentialForDomain
// into a CredentialResolver for outbound HTTP v2 / webhook credential injection.
func NewServiceCredentialResolver(svc *workflows.Service) CredentialResolver {
	return CredentialResolverFunc(func(ctx context.Context, orgID, spaceID, credID, targetHost string) (ResolvedCredential, error) {
		if svc == nil {
			return ResolvedCredential{}, workflows.ErrNotFound
		}
		targetURL := strings.TrimSpace(targetHost)
		if targetURL != "" && !strings.Contains(targetURL, "://") {
			targetURL = "https://" + targetURL
		}
		rc, err := svc.ResolveCredentialForDomain(ctx, orgID, spaceID, credID, targetURL)
		if err != nil {
			return ResolvedCredential{}, err
		}
		return convertWorkflowCredential(rc), nil
	})
}

func convertWorkflowCredential(rc *workflows.ResolvedCredential) ResolvedCredential {
	if rc == nil {
		return ResolvedCredential{}
	}
	fields := make(map[string]string, len(rc.Secret))
	for k, v := range rc.Secret {
		if s, ok := v.(string); ok {
			fields[k] = s
		}
	}
	return ResolvedCredential{
		ID:             rc.ID,
		Kind:           rc.Kind,
		AllowedDomains: append([]string(nil), rc.AllowedDomains...),
		Secret:         rc.RawSecret,
		Fields:         fields,
	}
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}
