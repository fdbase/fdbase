package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	OpenAIGatewayPrefix    = "/gateway/openai/v1"
	AnthropicGatewayPrefix = "/gateway/anthropic/v1"
	GeminiGatewayPrefix    = "/gateway/gemini/v1beta"

	maxProxyRequestBodyBytes  = 32 << 20 // 32 MiB
	maxJSONUsageCaptureBytes  = 2 << 20  // 2 MiB
	defaultAnthropicVersion   = "2023-06-01"
	detachedUsageWriteTimeout = 5 * time.Second
)

// ProxyBackend abstracts model resolution, space policy lookup, and usage ledger writes.
// *Store implements ProxyBackend directly (plus optional CandidateResolver, LocalProviderLister,
// SpacePIIPolicyProvider, and BudgetChecker extensions).
type ProxyBackend interface {
	ResolveModelForProtocol(ctx context.Context, orgID, protocol, aliasOrModel string) (*ResolvedModel, error)
	SpaceModelPolicy(ctx context.Context, orgID, spaceID string) (string, error)
	RecordUsage(ctx context.Context, rec UsageRecord) error
}

// Optional ProxyBackend extension interfaces implemented by *Store (and custom mocks).
type CandidateResolver interface {
	ResolveModelCandidates(ctx context.Context, orgID, protocol, aliasOrModel string) ([]*ResolvedModel, error)
}

type LocalProviderLister interface {
	ListLocalProviders(ctx context.Context, orgID string) ([]ProviderSecret, error)
}

type SpacePIIPolicyProvider interface {
	SpacePIIPolicy(ctx context.Context, spaceID string) (string, error)
}

type BudgetChecker interface {
	CheckBudgetLimit(ctx context.Context, orgID, spaceID, userID, model string, dailyBudgetMicros int64) error
}

// AsyncUsageRecorder is an optional ProxyBackend extension implemented by *Store
// that synchronously updates llm_budget_rollups while batching detail llm_usage_logs inserts.
type AsyncUsageRecorder interface {
	RecordUsageAsync(ctx context.Context, rec UsageRecord) error
	FlushUsage(ctx context.Context) error
}

// ProxyConfig configures SSRF network boundaries and default governance policies for ProxyHandler.
type ProxyConfig struct {
	AllowPrivateLAN  bool
	BlockedPorts     []int
	DefaultPIIPolicy string
}

// ProxyOption customizes ProxyHandler construction.
type ProxyOption func(*ProxyHandler)

// WithProxyConfig sets SSRF and governance configuration on ProxyHandler.
func WithProxyConfig(cfg ProxyConfig) ProxyOption {
	return func(h *ProxyHandler) {
		h.cfg = cfg
		h.rebuildSafeClients()
	}
}

// WithAllowPrivateLAN configures whether non-local providers may dial RFC1918 / Tailnet addresses.
func WithAllowPrivateLAN(allow bool) ProxyOption {
	return func(h *ProxyHandler) {
		h.cfg.AllowPrivateLAN = allow
		h.rebuildSafeClients()
	}
}

// WithBlockedPorts configures local/private destination ports denied to prevent self-loop DoS.
func WithBlockedPorts(ports ...int) ProxyOption {
	return func(h *ProxyHandler) {
		h.cfg.BlockedPorts = append([]int(nil), ports...)
		h.rebuildSafeClients()
	}
}

// WithDefaultPIIPolicy sets the fallback L0 PII Guard policy when a space does not configure one.
func WithDefaultPIIPolicy(policy string) ProxyOption {
	return func(h *ProxyHandler) {
		h.cfg.DefaultPIIPolicy = normalizePIIPolicy(policy)
	}
}

// WithFailoverManager injects a custom FailoverManager (e.g. with deterministic clock in tests).
func WithFailoverManager(fm *FailoverManager) ProxyOption {
	return func(h *ProxyHandler) {
		if fm != nil {
			h.failover = fm
		}
	}
}

// LocalLLMProxyRequest mirrors the JSON-RPC 2.0 `local_llm.proxy` payload sent over a
// connected compute node's Reverse WS tunnel (or forwarded across HA control-plane peers).
type LocalLLMProxyRequest struct {
	RequestID string `json:"request_id,omitempty"`
	Engine    string `json:"engine"`
	Method    string `json:"method"`
	Path      string `json:"path"`
	Body      any    `json:"body,omitempty"`
	TimeoutMs int64  `json:"timeout_ms,omitempty"`
}

// LocalLLMProxyResponse mirrors the JSON-RPC 2.0 result returned by `local_llm.proxy`.
type LocalLLMProxyResponse struct {
	Status      int             `json:"status"`
	ContentType string          `json:"content_type"`
	Body        json.RawMessage `json:"body"`
}

// LocalLLMNodeProxy decouples core/gateway from ext/bridge (ComputeNodeWSHub) while preserving
// strict unidirectional AST dependencies.
type LocalLLMNodeProxy interface {
	ProxyLocalLLM(ctx context.Context, nodeSlug string, req LocalLLMProxyRequest) (LocalLLMProxyResponse, error)
}

// WithLocalLLMNodeProxy wires a Reverse WS compute-node tunnel for `compute-node://<slug>/<engine>` providers.
func WithLocalLLMNodeProxy(p LocalLLMNodeProxy) ProxyOption {
	return func(h *ProxyHandler) {
		h.localLLMProxy = p
	}
}

// WithHTTPClient overrides the upstream HTTP client (must have Timeout == 0 for long streams).
// Primarily intended for unit tests targeting local httptest.Server fixtures.
func WithHTTPClient(c *http.Client) ProxyOption {
	return func(h *ProxyHandler) {
		if c != nil {
			h.httpPool.custom = c
		}
	}
}

// WithSyncUsage forces usage logging to complete synchronously before ServeHTTP returns.
func WithSyncUsage(syncMode bool) ProxyOption {
	return func(h *ProxyHandler) {
		h.syncUsage = syncMode
	}
}

// WithLogger configures the structured logger used by ProxyHandler.
func WithLogger(l *slog.Logger) ProxyOption {
	return func(h *ProxyHandler) {
		if l != nil {
			h.logger = l
		}
	}
}

// ProxyHandler is a standard http.Handler implementing FDBase's multi-protocol
// (/gateway/openai/v1/*, /gateway/anthropic/v1/*, /gateway/gemini/v1beta/*) zero-buffer streaming LLM proxy
// with SSRF protection, cross-protocol translation, L1/L2/L3 pre-first-chunk failover,
// RPM/TPM rate limiting, budget enforcement, and L0 pure-Go PII Guard.
// Mount it directly on chi outside any 60s request timeout or compression middleware.
type ProxyHandler struct {
	tokens        *RunTokenManager
	backend       ProxyBackend
	cfg           ProxyConfig
	httpPool      safeHTTPClientPool
	localLLMProxy LocalLLMNodeProxy
	failover      *FailoverManager
	syncUsage     bool
	logger        *slog.Logger
	wg            sync.WaitGroup
}

// NewProxyHandler constructs a ProxyHandler backed by netsec.NewSafeTransport with zero total timeout.
func NewProxyHandler(tokens *RunTokenManager, backend ProxyBackend, opts ...ProxyOption) (*ProxyHandler, error) {
	if tokens == nil {
		return nil, errors.New("gateway: RunTokenManager is required")
	}
	if backend == nil {
		return nil, errors.New("gateway: ProxyBackend is required")
	}
	h := &ProxyHandler{
		tokens:   tokens,
		backend:  backend,
		failover: NewFailoverManager(),
		logger:   slog.Default(),
	}
	h.rebuildSafeClients()
	for _, opt := range opts {
		if opt != nil {
			opt(h)
		}
	}
	return h, nil
}

func (h *ProxyHandler) rebuildSafeClients() {
	h.httpPool.allowPrivateLAN = h.cfg.AllowPrivateLAN
	h.httpPool.blockedPorts = h.cfg.BlockedPorts
	h.httpPool.rebuild()
}

// Wait blocks until all asynchronous usage ledger writes and any buffered detail flushes have completed.
func (h *ProxyHandler) Wait() {
	h.wg.Wait()
	if ar, ok := h.backend.(AsyncUsageRecorder); ok {
		ctx, cancel := context.WithTimeout(context.Background(), detachedUsageWriteTimeout)
		_ = ar.FlushUsage(ctx)
		cancel()
	}
}

// OpenAIHandler returns an http.Handler pinned to the OpenAI protocol (Chat Completions + Responses + Embeddings).
func (h *ProxyHandler) OpenAIHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		suffix := strings.TrimPrefix(r.URL.Path, OpenAIGatewayPrefix)
		proto := ProtocolOpenAI
		if suffix == "/responses" || strings.HasPrefix(suffix, "/responses/") {
			proto = ProtocolOpenAIResponses
		}
		h.serveProtocol(w, r, proto, suffix)
	})
}

// AnthropicHandler returns an http.Handler pinned to the Anthropic protocol (/gateway/anthropic/v1/*).
func (h *ProxyHandler) AnthropicHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		suffix := strings.TrimPrefix(r.URL.Path, AnthropicGatewayPrefix)
		h.serveProtocol(w, r, ProtocolAnthropic, suffix)
	})
}

// GeminiHandler returns an http.Handler pinned to the native Gemini protocol (/gateway/gemini/v1beta/*).
func (h *ProxyHandler) GeminiHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		suffix := strings.TrimPrefix(r.URL.Path, GeminiGatewayPrefix)
		h.serveProtocol(w, r, ProtocolGemini, suffix)
	})
}

// ServeHTTP dispatches /gateway/openai/v1/*, /gateway/anthropic/v1/*, and /gateway/gemini/v1beta/* requests.
func (h *ProxyHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if hasUnsafeProxyPath(r) {
		writeProxyError(w, http.StatusForbidden, "permission_error", "forbidden_gateway_route", "disallowed gateway path")
		return
	}
	path := r.URL.Path
	switch {
	case path == OpenAIGatewayPrefix || strings.HasPrefix(path, OpenAIGatewayPrefix+"/"):
		suffix := strings.TrimPrefix(path, OpenAIGatewayPrefix)
		proto := ProtocolOpenAI
		if suffix == "/responses" || strings.HasPrefix(suffix, "/responses/") {
			proto = ProtocolOpenAIResponses
		}
		h.serveProtocolChecked(w, r, proto, suffix, true)
	case path == AnthropicGatewayPrefix || strings.HasPrefix(path, AnthropicGatewayPrefix+"/"):
		h.serveProtocolChecked(w, r, ProtocolAnthropic, strings.TrimPrefix(path, AnthropicGatewayPrefix), true)
	case path == GeminiGatewayPrefix || strings.HasPrefix(path, GeminiGatewayPrefix+"/"):
		h.serveProtocolChecked(w, r, ProtocolGemini, strings.TrimPrefix(path, GeminiGatewayPrefix), true)
	default:
		writeProxyError(w, http.StatusNotFound, "not_found_error", "unknown_gateway_route", "unknown gateway route")
	}
}

func hasUnsafeProxyPath(r *http.Request) bool {
	if r == nil || r.URL == nil {
		return true
	}
	if isUnsafePathString(r.URL.Path) || isUnsafePathString(r.URL.RawPath) {
		return true
	}
	if r.RequestURI != "" {
		rawReqPath := r.RequestURI
		if q := strings.IndexByte(rawReqPath, '?'); q >= 0 {
			rawReqPath = rawReqPath[:q]
		}
		if isUnsafePathString(rawReqPath) {
			return true
		}
	}
	return false
}

// isUnsafePathString scans p in a single zero-allocation pass for NUL, backslash,
// path traversal (".."), double slash ("//"), and percent-encoded variants (%2e, %2f, %5c).
func isUnsafePathString(p string) bool {
	n := len(p)
	for i := 0; i < n; i++ {
		switch p[i] {
		case 0, '\\':
			return true
		case '.':
			if i+1 < n && p[i+1] == '.' {
				return true
			}
		case '/':
			if i+1 < n && p[i+1] == '/' {
				return true
			}
		case '%':
			if i+2 < n {
				h1, h2 := p[i+1], p[i+2]
				if h1 == '2' && (h2 == 'e' || h2 == 'E' || h2 == 'f' || h2 == 'F') {
					return true
				}
				if h1 == '5' && (h2 == 'c' || h2 == 'C') {
					return true
				}
			}
		}
	}
	return false
}

func isAllowedGatewayRoute(clientProtocol, method, suffix string) bool {
	if method != http.MethodPost {
		return false
	}
	switch clientProtocol {
	case ProtocolOpenAI:
		return suffix == "/chat/completions" || suffix == "/embeddings"
	case ProtocolOpenAIResponses:
		return suffix == "/responses"
	case ProtocolAnthropic:
		return suffix == "/messages"
	case ProtocolGemini:
		return isValidGeminiInferenceSuffix(suffix)
	default:
		return false
	}
}

func isValidGeminiInferenceSuffix(suffix string) bool {
	if !strings.HasPrefix(suffix, "/models/") {
		return false
	}
	rest := strings.TrimPrefix(suffix, "/models/")
	var modelPart string
	switch {
	case strings.HasSuffix(rest, ":generateContent"):
		modelPart = strings.TrimSuffix(rest, ":generateContent")
	case strings.HasSuffix(rest, ":streamGenerateContent"):
		modelPart = strings.TrimSuffix(rest, ":streamGenerateContent")
	default:
		return false
	}
	if modelPart == "" || len(modelPart) > 128 {
		return false
	}
	for i := 0; i < len(modelPart); i++ {
		c := modelPart[i]
		isValid := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-'
		if !isValid {
			return false
		}
	}
	return true
}

func (h *ProxyHandler) serveProtocol(w http.ResponseWriter, r *http.Request, clientProtocol, suffix string) {
	h.serveProtocolChecked(w, r, clientProtocol, suffix, false)
}

func (h *ProxyHandler) serveProtocolChecked(w http.ResponseWriter, r *http.Request, clientProtocol, suffix string, pathChecked bool) {
	start := time.Now()

	// 0. Strict (method, path) inference allowlist & traversal defense before touching backend/upstreams.
	if (!pathChecked && hasUnsafeProxyPath(r)) || !isAllowedGatewayRoute(clientProtocol, r.Method, suffix) {
		writeProxyError(w, http.StatusForbidden, "permission_error", "forbidden_gateway_route", "disallowed gateway method or route")
		return
	}

	// 1. Extract and verify RunToken from Authorization: Bearer, x-api-key, or x-goog-api-key.
	rawToken := extractRunToken(r)
	if rawToken == "" {
		writeProxyError(w, http.StatusUnauthorized, "authentication_error", "missing_run_token", "missing run token")
		return
	}
	claims, err := h.tokens.Verify(rawToken)
	if err != nil {
		code := "invalid_run_token"
		if errors.Is(err, ErrRunTokenExpired) {
			code = "expired_run_token"
		} else if errors.Is(err, ErrRunTokenRevoked) {
			code = "revoked_run_token"
		}
		writeProxyError(w, http.StatusUnauthorized, "authentication_error", code, err.Error())
		return
	}

	// 2. Read request body (bounded) and parse JSON ONCE for model extraction, PII Guard,
	//    compat rewriting, and cross-protocol translation.
	var body []byte
	if r.Body != nil {
		limited := io.LimitReader(r.Body, maxProxyRequestBodyBytes+1)
		body, err = io.ReadAll(limited)
		if err != nil {
			writeProxyError(w, http.StatusBadRequest, "invalid_request_error", "body_read_error", "failed to read request body")
			return
		}
		if len(body) > maxProxyRequestBodyBytes {
			writeProxyError(w, http.StatusRequestEntityTooLarge, "invalid_request_error", "body_too_large", "request body exceeds 32 MiB limit")
			return
		}
	}

	parsedReq := parseRequestBodyOnce(body)
	requestedModel := parsedReq.extractModel(r, clientProtocol, suffix)

	// 3. Resolve candidate list (primary + fallback_chain) with decrypted secrets in memory only.
	candidates, err := h.resolveCandidates(r.Context(), claims.OrgID, clientProtocol, requestedModel)
	if err != nil {
		if errors.Is(err, ErrNotFound) || errors.Is(err, ErrModelNotFound) {
			writeProxyError(w, http.StatusNotFound, "not_found_error", ErrCodeModelNotFound, "no matching enabled model provider configured")
			return
		}
		writeProxyError(w, http.StatusInternalServerError, "server_error", "resolve_failed", "failed to resolve model provider")
		return
	}

	// 4. Hard local_only gate (checks both signed token policy and live org-scoped space policy).
	localOnly := claims.ModelPolicy == ModelPolicyLocalOnly
	if !localOnly && claims.SpaceID != "" {
		spacePolicy, policyErr := h.backend.SpaceModelPolicy(r.Context(), claims.OrgID, claims.SpaceID)
		if policyErr != nil {
			writeProxyError(w, http.StatusInternalServerError, "server_error", "policy_check_failed", "failed to verify space model_policy")
			return
		}
		if spacePolicy == ModelPolicyLocalOnly {
			localOnly = true
		}
	}
	if localOnly {
		if !candidates[0].Provider.IsLocal {
			writeProxyError(w, http.StatusForbidden, "permission_error", ErrCodeLocalOnlyViolation, ErrLocalOnlyViolation.Error())
			return
		}
		candidates = filterLocalCandidates(candidates)
	}

	primary := candidates[0]

	// 5. In-memory sliding-window RPM / TPM rate limit enforcement.
	if primary.RateLimitRPM > 0 || primary.RateLimitTPM > 0 {
		scopeKey := claims.OrgID + ":" + primary.Alias
		estTokens := max(1, (len(body)+3)/4)
		if rlErr := h.failover.CheckRateLimit(scopeKey, primary.RateLimitRPM, primary.RateLimitTPM, estTokens); rlErr != nil {
			writeProxyError(w, http.StatusTooManyRequests, "rate_limit_error", ErrCodeRateLimited, rlErr.Error())
			return
		}
	}

	// 6. Space / user monthly & alias daily budget enforcement with atomic pre-auth streaming reservation
	//    (fail closed on DB errors and prevent N concurrent streams from breaching quota ceilings).
	var budgetRes *BudgetReservation
	defer func() {
		if budgetRes != nil {
			_ = budgetRes.Release(r.Context())
		}
	}()
	modelForBudget := primary.UpstreamModel
	if modelForBudget == "" {
		modelForBudget = primary.Alias
	}
	if reserver, ok := h.backend.(BudgetReserver); ok {
		estMicros := reserver.EstimateReservationMicros(r.Context(), claims.OrgID, primary, body)
		res, bErr := reserver.ReserveBudget(r.Context(), BudgetReservationInput{
			OrgID:             claims.OrgID,
			SpaceID:           claims.SpaceID,
			UserID:            claims.UserID,
			Model:             modelForBudget,
			DailyBudgetMicros: primary.DailyBudgetMicros,
			ReserveMicros:     estMicros,
		})
		if bErr != nil {
			if ge, ok := AsGatewayError(bErr); ok && ge.Code == ErrCodeQuotaExceeded {
				writeProxyError(w, http.StatusPaymentRequired, "quota_error", ErrCodeQuotaExceeded, ge.Message)
				return
			}
			writeProxyError(w, http.StatusInternalServerError, "server_error", "budget_check_failed", "failed to verify budget limit")
			return
		}
		budgetRes = res
	} else if checker, ok := h.backend.(BudgetChecker); ok {
		if bErr := checker.CheckBudgetLimit(r.Context(), claims.OrgID, claims.SpaceID, claims.UserID, modelForBudget, primary.DailyBudgetMicros); bErr != nil {
			if ge, ok := AsGatewayError(bErr); ok && ge.Code == ErrCodeQuotaExceeded {
				writeProxyError(w, http.StatusPaymentRequired, "quota_error", ErrCodeQuotaExceeded, ge.Message)
				return
			}
			writeProxyError(w, http.StatusInternalServerError, "server_error", "budget_check_failed", "failed to verify budget limit")
			return
		}
	}

	// 7. L0 Pure-Go PII Guard (block / redact / route_local) operating on the single-pass parsed JSON AST.
	piiPolicy := h.resolvePIIPolicy(r.Context(), claims.SpaceID)
	var restoreMap map[string]string
	if piiPolicy != PIIPolicyOff && len(bytes.TrimSpace(body)) > 0 {
		_, rm, routeLocal, piiErr := parsedReq.applyPIIGuard(piiPolicy)
		if piiErr != nil {
			writeProxyError(w, http.StatusUnprocessableEntity, "policy_error", ErrCodePIIBlocked, piiErr.Error())
			return
		}
		restoreMap = rm
		if routeLocal {
			localOnly = true
			candidates = h.rerouteCandidatesLocal(r.Context(), claims.OrgID, candidates)
			if len(candidates) == 0 {
				writeProxyError(w, http.StatusForbidden, "permission_error", ErrCodeLocalOnlyViolation, "PII detected and no local model provider is available for route_local policy")
				return
			}
		}
	}

	// 8. L1/L2/L3 Pre-first-chunk failover loop.
	//    HARD INVARIANT: retries & fallback switching ONLY occur BEFORE the first chunk/header
	//    is flushed to the client. Once flushed, we NEVER switch models mid-stream.
	ordered := h.failover.OrderCandidates(candidates, primary.RoutingStrategy)
	multiCand := len(ordered) > 1

	var (
		lastStatus     int
		lastErrType    string
		lastErrCode    string
		lastErrMsg     string
		lastRawBody    []byte
		lastRawHeaders http.Header
	)

	for _, cand := range ordered {
		// Detect Reverse WS compute-node tunneled local inference upstreams (`compute-node://<slug>/<engine>`).
		nodeSlug, nodeEngine, nodeBasePath, isNodeTunnel := parseComputeNodeTarget(cand.Provider.BaseURL)

		// Re-enforce local_only on every hop so fallback_chain can never leak to cloud.
		if localOnly && !cand.Provider.IsLocal && !isNodeTunnel {
			continue
		}

		// Transform payload ONCE per candidate (reused across all keys in cand's key pool).
		prep, prepErr := parsedReq.prepareOutbound(cand, clientProtocol, suffix, r.URL.RawQuery, multiCand, isNodeTunnel)
		if prepErr != nil {
			lastStatus = http.StatusBadRequest
			lastErrType = "invalid_request_error"
			lastErrCode = "request_build_failed"
			lastErrMsg = prepErr.Error()
			continue
		}

		if isNodeTunnel {
			attemptStart := time.Now()
			resp, reqBodyLen, nodeErr := h.invokeLocalLLMNode(r, nodeSlug, nodeEngine, nodeBasePath, &prep)
			if nodeErr != nil {
				if r.Context().Err() != nil {
					return
				}
				h.failover.ReportProviderFailure(cand.Provider.ID, http.StatusBadGateway)
				lastStatus = http.StatusBadGateway
				lastErrType = "upstream_error"
				lastErrCode = "compute_node_unreachable"
				lastErrMsg = nodeErr.Error()
				lastRawBody = nil
				continue
			}
			if IsRetryableUpstreamStatus(resp.StatusCode) {
				errBody, _ := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
				_ = resp.Body.Close()
				h.failover.ReportProviderFailure(cand.Provider.ID, resp.StatusCode)
				lastStatus = resp.StatusCode
				lastErrType = "upstream_error"
				lastErrCode = "upstream_http_error"
				lastErrMsg = string(errBody)
				lastRawBody = errBody
				continue
			}
			if resp.StatusCode >= 200 && resp.StatusCode < 300 {
				h.failover.ReportProviderSuccess(cand.Provider.ID, float64(time.Since(attemptStart).Milliseconds()))
			}
			h.streamCommittedResponse(w, r, resp, claims, cand, reqBodyLen, prep.transMode, restoreMap, start, budgetRes)
			return
		}

		outboundBody, encErr := prep.bytes()
		if encErr != nil {
			lastStatus = http.StatusBadRequest
			lastErrType = "invalid_request_error"
			lastErrCode = "request_build_failed"
			lastErrMsg = encErr.Error()
			continue
		}

		targetURL := buildProviderEndpointURL(cand.Provider.BaseURL, prep.targetProtocol, prep.targetSuffix, prep.rawQuery)
		if ssrfErr := h.httpPool.validateTargetURL(targetURL, cand.Provider.IsLocal); ssrfErr != nil {
			ge, _ := AsGatewayError(ssrfErr)
			if ge != nil && ge.Code == ErrCodeSSRFBlocked {
				lastStatus = http.StatusForbidden
				lastErrType = "security_error"
				lastErrCode = ErrCodeSSRFBlocked
				lastErrMsg = ge.Message
			} else {
				lastStatus = http.StatusBadRequest
				lastErrType = "invalid_request_error"
				lastErrCode = "request_build_failed"
				lastErrMsg = ssrfErr.Error()
			}
			continue
		}

		keysToTry := h.failover.PickKeys(cand.Provider.ID, cand.APIKey)
		for _, activeKey := range keysToTry {
			if r.Context().Err() != nil {
				return
			}

			upReq, buildErr := buildProxyHTTPRequest(r, cand, activeKey, prep.targetProtocol, targetURL, outboundBody)
			if buildErr != nil {
				lastStatus = http.StatusBadRequest
				lastErrType = "invalid_request_error"
				lastErrCode = "request_build_failed"
				lastErrMsg = buildErr.Error()
				break
			}

			attemptStart := time.Now()
			resp, doErr := h.httpPool.clientFor(cand.Provider.IsLocal).Do(upReq)
			if doErr != nil {
				if r.Context().Err() != nil {
					return
				}
				status, errType, errCode, errMsg, fatal := classifyProxyTransportError(doErr)
				lastStatus, lastErrType, lastErrCode, lastErrMsg, lastRawBody = status, errType, errCode, errMsg, nil
				if fatal {
					break
				}
				h.failover.ReportKeyError(cand.Provider.ID, activeKey, http.StatusBadGateway, 0)
				h.failover.ReportProviderFailure(cand.Provider.ID, http.StatusBadGateway)
				continue
			}

			// Upstream returned a retryable error before any bytes were flushed to the client.
			if IsRetryableUpstreamStatus(resp.StatusCode) {
				errBody, _ := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
				retryAfter := ParseRetryAfter(resp.Header.Get("Retry-After"))
				errHeaders := resp.Header.Clone()
				_ = resp.Body.Close()

				h.failover.ReportKeyError(cand.Provider.ID, activeKey, resp.StatusCode, retryAfter)
				h.failover.ReportProviderFailure(cand.Provider.ID, resp.StatusCode)

				lastStatus = resp.StatusCode
				lastErrType = "upstream_error"
				lastErrCode = "upstream_http_error"
				lastErrMsg = string(errBody)
				lastRawBody = errBody
				lastRawHeaders = errHeaders
				continue
			}

			// Non-retryable upstream response (2xx or client 4xx): commit response to client.
			if resp.StatusCode >= 200 && resp.StatusCode < 300 {
				h.failover.ReportKeySuccess(cand.Provider.ID, activeKey)
				h.failover.ReportProviderSuccess(cand.Provider.ID, float64(time.Since(attemptStart).Milliseconds()))
			}

			h.streamCommittedResponse(w, r, resp, claims, cand, len(outboundBody), prep.transMode, restoreMap, start, budgetRes)
			return
		}
	}

	// All candidates / keys exhausted before first chunk.
	if len(lastRawBody) > 0 && lastStatus > 0 {
		if lastRawHeaders != nil {
			copySafeResponseHeaders(w.Header(), lastRawHeaders)
		}
		if w.Header().Get("Content-Type") == "" {
			w.Header().Set("Content-Type", "application/json")
		}
		w.WriteHeader(lastStatus)
		_, _ = w.Write(lastRawBody)
		return
	}
	if lastStatus == 0 {
		lastStatus = http.StatusBadGateway
		lastErrType = "upstream_error"
		lastErrCode = "upstream_unavailable"
		lastErrMsg = "no healthy upstream provider available"
	}
	writeProxyError(w, lastStatus, lastErrType, lastErrCode, lastErrMsg)
}

type translationMode int

const (
	translateNone translationMode = iota
	translateAnthropicToOpenAIChat
	translateOpenAIChatToAnthropic
	translateResponsesToOpenAIChat
	translateGeminiToOpenAIChat
)

func buildProxyHTTPRequest(
	r *http.Request,
	cand *ResolvedModel,
	activeKey, targetProtocol, targetURL string,
	outboundBody []byte,
) (*http.Request, error) {
	var bodyReader io.Reader
	if len(outboundBody) > 0 {
		bodyReader = bytes.NewReader(outboundBody)
	}
	upReq, err := http.NewRequestWithContext(r.Context(), r.Method, targetURL, bodyReader)
	if err != nil {
		return nil, err
	}
	copySafeRequestHeaders(upReq.Header, r.Header)
	if len(outboundBody) > 0 && upReq.Header.Get("Content-Type") == "" {
		upReq.Header.Set("Content-Type", "application/json")
	}
	upReq.Header.Set("Accept-Encoding", "identity")
	applyExtraHeaders(upReq.Header, cand.ExtraHeaders)
	applyUpstreamAuthHeaders(upReq.Header, targetProtocol, cand.Provider.AuthMode, activeKey)
	return upReq, nil
}

func (h *ProxyHandler) streamCommittedResponse(
	w http.ResponseWriter,
	r *http.Request,
	resp *http.Response,
	claims RunTokenClaims,
	cand *ResolvedModel,
	outboundBodyLen int,
	transMode translationMode,
	restoreMap map[string]string,
	start time.Time,
	budgetRes *BudgetReservation,
) {
	defer resp.Body.Close()

	targetProtocol := NormalizeProtocol(cand.Provider.Protocol)
	if targetProtocol == "" {
		targetProtocol = ProtocolOpenAI
	}
	contentType := strings.ToLower(resp.Header.Get("Content-Type"))
	isSSE := strings.Contains(contentType, "text/event-stream")

	// Cross-protocol translation path (for 2xx responses).
	if transMode != translateNone && resp.StatusCode >= 200 && resp.StatusCode < 300 {
		if isSSE {
			w.Header().Set("Content-Type", "text/event-stream")
			w.Header().Set("Cache-Control", "no-cache")
			w.Header().Set("X-Accel-Buffering", "no")
			w.WriteHeader(resp.StatusCode)
			flusher, _ := w.(http.Flusher)
			if flusher != nil {
				flusher.Flush()
			}
			var (
				metrics UsageMetrics
				sErr    error
			)
			switch transMode {
			case translateAnthropicToOpenAIChat:
				metrics, sErr = StreamAnthropicToOpenAIChat(resp.Body, w, flusher, cand.UpstreamModel, restoreMap, nil)
			case translateOpenAIChatToAnthropic:
				metrics, sErr = StreamOpenAIChatToAnthropic(resp.Body, w, flusher, cand.UpstreamModel, restoreMap, nil)
			case translateResponsesToOpenAIChat:
				metrics, sErr = StreamResponsesToOpenAIChat(resp.Body, w, flusher, cand.UpstreamModel, restoreMap, nil)
			case translateGeminiToOpenAIChat:
				metrics, sErr = StreamGeminiToOpenAIChat(resp.Body, w, flusher, cand.UpstreamModel, restoreMap, nil)
			default:
				// Fallback passthrough for unsupported streaming translation modes.
				tracker := newUsageTracker(targetProtocol, true)
				bufPtr := proxyStreamBufPool.Get().(*[]byte)
				buf := *bufPtr
				for {
					n, readErr := resp.Body.Read(buf)
					if n > 0 {
						tracker.Write(buf[:n])
						_, _ = w.Write(buf[:n])
						if flusher != nil {
							flusher.Flush()
						}
					}
					if readErr != nil {
						break
					}
				}
				proxyStreamBufPool.Put(bufPtr)
				tracker.Finish()
				metrics = tracker.Metrics()
			}
			aborted := r.Context().Err() != nil || (sErr != nil && !errors.Is(sErr, io.EOF))
			h.persistUsageMetrics(r.Context(), claims, cand, outboundBodyLen, metrics, aborted, start, false, budgetRes)
			return
		}

		// Non-streaming cross-protocol JSON translation.
		rawResp, err := io.ReadAll(io.LimitReader(resp.Body, maxJSONUsageCaptureBytes))
		if err != nil {
			writeProxyError(w, http.StatusBadGateway, "upstream_error", "upstream_read_failed", err.Error())
			return
		}
		var (
			translated []byte
			metrics    UsageMetrics
			tErr       error
		)
		switch transMode {
		case translateAnthropicToOpenAIChat:
			translated, metrics, tErr = TranslateAnthropicResponseToOpenAIChat(rawResp, cand.UpstreamModel)
		case translateOpenAIChatToAnthropic:
			translated, metrics, tErr = TranslateOpenAIChatResponseToAnthropic(rawResp, cand.UpstreamModel)
		case translateResponsesToOpenAIChat:
			translated, metrics, tErr = TranslateResponsesResponseToOpenAIChat(rawResp, cand.UpstreamModel)
		case translateGeminiToOpenAIChat:
			translated, metrics, tErr = TranslateGeminiResponseToOpenAIChat(rawResp, cand.UpstreamModel)
		}
		if tErr != nil {
			writeProxyError(w, http.StatusBadGateway, "upstream_error", "translation_failed", tErr.Error())
			return
		}
		if len(restoreMap) > 0 {
			translated = restoreRedactedJSON(translated, restoreMap)
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(resp.StatusCode)
		_, _ = w.Write(translated)
		h.persistUsageMetrics(r.Context(), claims, cand, outboundBodyLen, metrics, false, start, false, budgetRes)
		return
	}

	// Same-protocol native zero-buffer passthrough.
	copySafeResponseHeaders(w.Header(), resp.Header)
	if isSSE {
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("X-Accel-Buffering", "no")
	}

	// When L0 PII restore rewrites placeholders back to original values, the response byte length
	// can change relative to the upstream Content-Length header. Strip Content-Length before
	// writing headers so HTTP/1.1 clients never observe truncated or IncompleteRead responses.
	if len(restoreMap) > 0 {
		w.Header().Del("Content-Length")
		if !isSSE {
			rawResp, readErr := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
			tracker := newUsageTracker(targetProtocol, false)
			if len(rawResp) > 0 {
				tracker.Write(rawResp)
			}
			tracker.Finish()
			restored := restoreRedactedJSON(rawResp, restoreMap)
			w.Header().Set("Content-Length", strconv.Itoa(len(restored)))
			w.WriteHeader(resp.StatusCode)
			_, writeErr := w.Write(restored)
			aborted := readErr != nil || writeErr != nil || r.Context().Err() != nil
			if resp.StatusCode >= 200 && resp.StatusCode < 300 {
				h.persistUsageMetrics(r.Context(), claims, cand, outboundBodyLen, tracker.Metrics(), aborted, start, targetProtocol == ProtocolAnthropic, budgetRes)
			}
			return
		}
	}

	w.WriteHeader(resp.StatusCode)
	flusher, hasFlusher := w.(http.Flusher)
	if isSSE && hasFlusher {
		flusher.Flush()
	}

	tracker := newUsageTracker(targetProtocol, isSSE)
	var sseRestorer *ssePassthroughPIIRestorer
	var piiRestorer *streamingPIIRestorer
	if len(restoreMap) > 0 {
		if isSSE {
			sseRestorer = newSSEPassthroughPIIRestorer(targetProtocol, restoreMap)
		} else {
			piiRestorer = newStreamingPIIRestorer(restoreMap)
		}
	}
	bufPtr := proxyStreamBufPool.Get().(*[]byte)
	defer proxyStreamBufPool.Put(bufPtr)
	buf := *bufPtr
	aborted := false
	writeFailed := false

	for {
		n, readErr := resp.Body.Read(buf)
		if n > 0 {
			chunk := buf[:n]
			tracker.Write(chunk)
			outChunk := chunk
			if sseRestorer != nil {
				outChunk = sseRestorer.Write(chunk)
			} else if piiRestorer != nil {
				outChunk = piiRestorer.Write(chunk)
			}
			if len(outChunk) > 0 {
				if _, writeErr := w.Write(outChunk); writeErr != nil {
					aborted = true
					writeFailed = true
					break
				}
				if hasFlusher {
					flusher.Flush()
				}
			}
		}
		if readErr != nil {
			if !errors.Is(readErr, io.EOF) {
				aborted = true
			}
			break
		}
	}
	if !writeFailed {
		var tail []byte
		if sseRestorer != nil {
			tail = sseRestorer.Flush()
		} else if piiRestorer != nil {
			tail = piiRestorer.Flush()
		}
		if len(tail) > 0 {
			if _, writeErr := w.Write(tail); writeErr != nil {
				aborted = true
			} else if hasFlusher {
				flusher.Flush()
			}
		}
	}
	if r.Context().Err() != nil {
		aborted = true
	}
	tracker.Finish()

	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		h.persistUsageMetrics(r.Context(), claims, cand, outboundBodyLen, tracker.Metrics(), aborted, start, targetProtocol == ProtocolAnthropic, budgetRes)
	}
}

func (h *ProxyHandler) resolveCandidates(ctx context.Context, orgID, protocol, requestedModel string) ([]*ResolvedModel, error) {
	if cr, ok := h.backend.(CandidateResolver); ok {
		return cr.ResolveModelCandidates(ctx, orgID, protocol, requestedModel)
	}
	res, err := h.backend.ResolveModelForProtocol(ctx, orgID, protocol, requestedModel)
	if err != nil {
		return nil, err
	}
	return []*ResolvedModel{res}, nil
}

func (h *ProxyHandler) resolvePIIPolicy(ctx context.Context, spaceID string) string {
	if spaceID != "" {
		if sp, ok := h.backend.(SpacePIIPolicyProvider); ok {
			if policy, err := sp.SpacePIIPolicy(ctx, spaceID); err == nil && policy != PIIPolicyOff {
				return policy
			}
		}
	}
	return normalizePIIPolicy(h.cfg.DefaultPIIPolicy)
}

func (h *ProxyHandler) rerouteCandidatesLocal(ctx context.Context, orgID string, existing []*ResolvedModel) []*ResolvedModel {
	if locals := filterLocalCandidates(existing); len(locals) > 0 {
		return locals
	}
	lister, ok := h.backend.(LocalProviderLister)
	if !ok {
		return nil
	}
	localProvs, err := lister.ListLocalProviders(ctx, orgID)
	if err != nil || len(localProvs) == 0 {
		return nil
	}
	out := make([]*ResolvedModel, 0, len(localProvs))
	for _, sec := range localProvs {
		model := pickDefaultProbeModel(sec.Provider)
		out = append(out, &ResolvedModel{
			Alias:           "local_pii_reroute",
			UpstreamModel:   model,
			Provider:        sec.Provider,
			APIKey:          sec.APIKey,
			ExtraHeaders:    sec.ExtraHeaders,
			PricingCurrency: sec.Provider.PricingCurrency,
		})
	}
	return out
}

func filterLocalCandidates(in []*ResolvedModel) []*ResolvedModel {
	out := make([]*ResolvedModel, 0, len(in))
	for _, c := range in {
		if c != nil && c.Provider.IsLocal {
			out = append(out, c)
		}
	}
	return out
}

func (h *ProxyHandler) persistUsageMetrics(
	reqCtx context.Context,
	claims RunTokenClaims,
	resolved *ResolvedModel,
	requestBodyLen int,
	metrics UsageMetrics,
	aborted bool,
	start time.Time,
	promptIncludesCacheCompat bool,
	budgetRes *BudgetReservation,
) {
	var (
		preReserved int64
		reservedAt  time.Time
	)
	if budgetRes != nil {
		preReserved, reservedAt = budgetRes.Claim()
	}
	rec := buildUsageRecord(usageLedgerInput{
		OrgID:                     claims.OrgID,
		UserID:                    claims.UserID,
		SpaceID:                   claims.SpaceID,
		ConversationID:            claims.ConversationID,
		RunID:                     claims.RunID,
		Source:                    "gateway",
		Resolved:                  resolved,
		RequestBodyLen:            requestBodyLen,
		Metrics:                   metrics,
		Aborted:                   aborted,
		Latency:                   time.Since(start),
		PromptIncludesCacheCompat: promptIncludesCacheCompat,
		PreReservedMicros:         preReserved,
		ReservedAt:                reservedAt,
	})

	if h.syncUsage {
		recordUsageDetached(reqCtx, h.backend, h.logger, rec, "gateway failed to record llm usage")
		return
	}
	h.wg.Add(1)
	go func() {
		defer h.wg.Done()
		if ar, ok := h.backend.(AsyncUsageRecorder); ok {
			baseCtx := context.Background()
			if reqCtx != nil {
				baseCtx = context.WithoutCancel(reqCtx)
			}
			writeCtx, cancel := context.WithTimeout(baseCtx, detachedUsageWriteTimeout)
			defer cancel()
			if err := ar.RecordUsageAsync(writeCtx, rec); err != nil && h.logger != nil {
				h.logger.Error("gateway failed to record llm usage", "error", err)
			}
			return
		}
		recordUsageDetached(reqCtx, h.backend, h.logger, rec, "gateway failed to record llm usage")
	}()
}

func extractRunToken(r *http.Request) string {
	if auth := strings.TrimSpace(r.Header.Get("Authorization")); auth != "" {
		if len(auth) > 7 && strings.EqualFold(auth[:7], "Bearer ") {
			return strings.TrimSpace(auth[7:])
		}
	}
	if apiKey := strings.TrimSpace(r.Header.Get("x-api-key")); apiKey != "" {
		return apiKey
	}
	if googKey := strings.TrimSpace(r.Header.Get("x-goog-api-key")); googKey != "" {
		return googKey
	}
	return ""
}

var proxyStreamBufPool = sync.Pool{
	New: func() any {
		b := make([]byte, 4096)
		return &b
	},
}

func isHopByHopHeader(k string) bool {
	switch len(k) {
	case 2:
		return strings.EqualFold(k, "te")
	case 7:
		return strings.EqualFold(k, "trailer") || strings.EqualFold(k, "upgrade")
	case 10:
		return strings.EqualFold(k, "connection") || strings.EqualFold(k, "keep-alive")
	case 17:
		return strings.EqualFold(k, "transfer-encoding")
	case 18:
		return strings.EqualFold(k, "proxy-authenticate")
	case 19:
		return strings.EqualFold(k, "proxy-authorization")
	default:
		return false
	}
}

func isStrippedRequestHeader(k string) bool {
	switch len(k) {
	case 4:
		return strings.EqualFold(k, "host")
	case 6:
		return strings.EqualFold(k, "cookie")
	case 9:
		return strings.EqualFold(k, "x-api-key")
	case 13:
		return strings.EqualFold(k, "authorization")
	case 14:
		return strings.EqualFold(k, "content-length") || strings.EqualFold(k, "x-goog-api-key")
	case 15:
		return strings.EqualFold(k, "accept-encoding")
	default:
		return false
	}
}

func copySafeRequestHeaders(dst, src http.Header) {
	for k, vals := range src {
		if isHopByHopHeader(k) || isStrippedRequestHeader(k) {
			continue
		}
		for _, v := range vals {
			dst.Add(k, v)
		}
	}
}

func copySafeResponseHeaders(dst, src http.Header) {
	for k, vals := range src {
		if isHopByHopHeader(k) {
			continue
		}
		for _, v := range vals {
			dst.Add(k, v)
		}
	}
}

func writeProxyError(w http.ResponseWriter, status int, errType, code, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"ok":      false,
		"code":    code,
		"message": msg,
		"error": map[string]any{
			"type":    errType,
			"code":    code,
			"message": msg,
		},
	})
}

// parseComputeNodeTarget parses `compute-node://<slug>/<engine>[/optional-base-path]`
// (or `node://<slug>/<engine>[/optional-base-path]`) provider URLs.
func parseComputeNodeTarget(raw string) (nodeSlug, engine, basePath string, ok bool) {
	trimmed := strings.TrimSpace(raw)
	if len(trimmed) < 7 ||
		!((len(trimmed) >= 15 && strings.EqualFold(trimmed[:15], "compute-node://")) ||
			strings.EqualFold(trimmed[:7], "node://")) {
		return "", "", "", false
	}
	u, err := url.Parse(strings.TrimSuffix(trimmed, "#"))
	if err != nil {
		return "", "", "", false
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "compute-node" && scheme != "node" {
		return "", "", "", false
	}
	slug := strings.TrimSpace(u.Host)
	trimmedPath := strings.TrimPrefix(strings.TrimSpace(u.Path), "/")
	if slug == "" || trimmedPath == "" {
		return "", "", "", false
	}
	parts := strings.SplitN(trimmedPath, "/", 2)
	eng := strings.TrimSpace(parts[0])
	if eng == "" {
		return "", "", "", false
	}
	bp := ""
	if len(parts) > 1 && strings.TrimSpace(parts[1]) != "" {
		bp = "/" + strings.Trim(strings.TrimSpace(parts[1]), "/")
	}
	return slug, eng, bp, true
}

func (h *ProxyHandler) invokeLocalLLMNode(
	r *http.Request,
	nodeSlug, nodeEngine, nodeBasePath string,
	prep *preparedOutbound,
) (*http.Response, int, error) {
	if h.localLLMProxy == nil {
		return nil, 0, errors.New("compute-node local LLM tunnel bridge is not configured")
	}

	parsedBody, err := prep.bodyAny()
	if err != nil {
		return nil, 0, err
	}
	reqBodyLen := len(prep.rawBytes)
	if reqBodyLen == 0 && parsedBody != nil {
		if b, bErr := prep.bytes(); bErr == nil {
			reqBodyLen = len(b)
		}
	}

	reqPath := prep.targetSuffix
	if nodeBasePath != "" {
		reqPath = nodeBasePath + prep.targetSuffix
	}
	if !strings.HasPrefix(reqPath, "/") {
		reqPath = "/" + reqPath
	}

	tunnelResp, err := h.localLLMProxy.ProxyLocalLLM(r.Context(), nodeSlug, LocalLLMProxyRequest{
		Engine:    nodeEngine,
		Method:    r.Method,
		Path:      reqPath,
		Body:      parsedBody,
		TimeoutMs: 120_000,
	})
	if err != nil {
		return nil, 0, err
	}

	status := tunnelResp.Status
	if status <= 0 {
		status = http.StatusOK
	}
	ct := strings.TrimSpace(tunnelResp.ContentType)
	if ct == "" {
		ct = "application/json"
	}
	hdr := make(http.Header)
	hdr.Set("Content-Type", ct)
	rawBody := tunnelResp.Body
	if rawBody == nil {
		rawBody = json.RawMessage("{}")
	}
	return &http.Response{
		StatusCode: status,
		Status:     http.StatusText(status),
		Header:     hdr,
		Body:       io.NopCloser(bytes.NewReader(rawBody)),
	}, reqBodyLen, nil
}
