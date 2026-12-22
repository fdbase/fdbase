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
	"strings"
	"sync"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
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
	SpaceModelPolicy(ctx context.Context, spaceID string) (string, error)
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
			h.customClient = c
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
	tokens       *RunTokenManager
	backend      ProxyBackend
	cfg          ProxyConfig
	customClient *http.Client
	remoteClient  *http.Client
	localClient   *http.Client
	localLLMProxy LocalLLMNodeProxy
	failover      *FailoverManager
	syncUsage    bool
	logger       *slog.Logger
	wg           sync.WaitGroup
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
	build := func(isLocal bool) *http.Client {
		policy := netsec.PolicyForProvider(isLocal, h.cfg.AllowPrivateLAN, h.cfg.BlockedPorts...)
		tr := netsec.NewSafeTransport(policy)
		tr.ResponseHeaderTimeout = 120 * time.Second
		// Disable automatic gzip so SSE chunks stream immediately without decompression buffering.
		tr.DisableCompression = true
		return &http.Client{
			Transport:     tr,
			Timeout:       0, // Never impose an overall 60s timeout on streaming reasoning models.
			CheckRedirect: netsec.SameOriginCheckRedirect(netsec.DefaultMaxRedirects),
		}
	}
	h.remoteClient = build(false)
	h.localClient = build(true)
}

func (h *ProxyHandler) clientFor(isLocal bool) *http.Client {
	if h.customClient != nil {
		return h.customClient
	}
	if isLocal {
		return h.localClient
	}
	return h.remoteClient
}

// Wait blocks until all asynchronous usage ledger writes have completed.
func (h *ProxyHandler) Wait() {
	h.wg.Wait()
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
	path := r.URL.Path
	switch {
	case path == OpenAIGatewayPrefix || strings.HasPrefix(path, OpenAIGatewayPrefix+"/"):
		suffix := strings.TrimPrefix(path, OpenAIGatewayPrefix)
		proto := ProtocolOpenAI
		if suffix == "/responses" || strings.HasPrefix(suffix, "/responses/") {
			proto = ProtocolOpenAIResponses
		}
		h.serveProtocol(w, r, proto, suffix)
	case path == AnthropicGatewayPrefix || strings.HasPrefix(path, AnthropicGatewayPrefix+"/"):
		h.serveProtocol(w, r, ProtocolAnthropic, strings.TrimPrefix(path, AnthropicGatewayPrefix))
	case path == GeminiGatewayPrefix || strings.HasPrefix(path, GeminiGatewayPrefix+"/"):
		h.serveProtocol(w, r, ProtocolGemini, strings.TrimPrefix(path, GeminiGatewayPrefix))
	default:
		writeProxyError(w, http.StatusNotFound, "not_found_error", "unknown_gateway_route", "unknown gateway route")
	}
}

func (h *ProxyHandler) serveProtocol(w http.ResponseWriter, r *http.Request, clientProtocol, suffix string) {
	start := time.Now()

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

	// 2. Read request body (bounded) and determine requested model/alias.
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

	requestedModel := extractModelFromRequest(body, r, clientProtocol, suffix)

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

	// 4. Hard local_only gate (checks both signed token policy and live space policy).
	localOnly := claims.ModelPolicy == ModelPolicyLocalOnly
	if !localOnly && claims.SpaceID != "" {
		spacePolicy, policyErr := h.backend.SpaceModelPolicy(r.Context(), claims.SpaceID)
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

	// 6. Space / user monthly & alias daily budget enforcement.
	if checker, ok := h.backend.(BudgetChecker); ok {
		modelForBudget := primary.UpstreamModel
		if modelForBudget == "" {
			modelForBudget = primary.Alias
		}
		if bErr := checker.CheckBudgetLimit(r.Context(), claims.OrgID, claims.SpaceID, claims.UserID, modelForBudget, primary.DailyBudgetMicros); bErr != nil {
			writeProxyError(w, http.StatusPaymentRequired, "quota_error", ErrCodeQuotaExceeded, bErr.Error())
			return
		}
	}

	// 7. L0 Pure-Go PII Guard (block / redact / route_local).
	piiPolicy := h.resolvePIIPolicy(r.Context(), claims.SpaceID)
	workingBody := body
	var restoreMap map[string]string
	if piiPolicy != PIIPolicyOff && len(bytes.TrimSpace(workingBody)) > 0 {
		scannedBody, _, rm, routeLocal, piiErr := ApplyPIIGuard(workingBody, piiPolicy)
		if piiErr != nil {
			writeProxyError(w, http.StatusUnprocessableEntity, "policy_error", ErrCodePIIBlocked, piiErr.Error())
			return
		}
		workingBody = scannedBody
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

		if isNodeTunnel {
			attemptStart := time.Now()
			resp, outboundBody, transMode, nodeErr := h.invokeLocalLLMNode(r, cand, nodeSlug, nodeEngine, nodeBasePath, clientProtocol, suffix, workingBody)
			if nodeErr != nil {
				if r.Context().Err() != nil {
					h.persistUsageMetrics(r.Context(), claims, cand, len(workingBody), UsageMetrics{}, true, start, false)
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
			h.streamCommittedResponse(w, r, resp, claims, cand, outboundBody, transMode, restoreMap, start)
			return
		}

		keysToTry := h.failover.PickKeys(cand.Provider.ID, cand.APIKey)
		for _, activeKey := range keysToTry {
			if r.Context().Err() != nil {
				h.persistUsageMetrics(r.Context(), claims, cand, len(workingBody), UsageMetrics{}, true, start, false)
				return
			}

			upReq, outboundBody, transMode, buildErr := h.buildOutboundRequest(r, cand, activeKey, clientProtocol, suffix, workingBody)
			if buildErr != nil {
				ge, _ := AsGatewayError(buildErr)
				if ge != nil && ge.Code == ErrCodeSSRFBlocked {
					lastStatus = http.StatusForbidden
					lastErrType = "security_error"
					lastErrCode = ErrCodeSSRFBlocked
					lastErrMsg = ge.Message
					break // SSRF on provider URL won't be fixed by rotating keys
				}
				lastStatus = http.StatusBadRequest
				lastErrType = "invalid_request_error"
				lastErrCode = "request_build_failed"
				lastErrMsg = buildErr.Error()
				break
			}

			attemptStart := time.Now()
			resp, doErr := h.clientFor(cand.Provider.IsLocal).Do(upReq)
			if doErr != nil {
				if r.Context().Err() != nil {
					h.persistUsageMetrics(r.Context(), claims, cand, len(outboundBody), UsageMetrics{}, true, start, false)
					return
				}
				if netsec.IsSSRFBlocked(doErr) {
					lastStatus = http.StatusForbidden
					lastErrType = "security_error"
					lastErrCode = ErrCodeSSRFBlocked
					lastErrMsg = "upstream target blocked by SSRF policy"
					lastRawBody = nil
					break
				}
				if errors.Is(doErr, netsec.ErrCrossOriginRedirect) || errors.Is(doErr, netsec.ErrTooManyRedirects) {
					lastStatus = http.StatusBadGateway
					lastErrType = "security_error"
					lastErrCode = ErrCodeProbeRedirect
					lastErrMsg = doErr.Error()
					lastRawBody = nil
					break
				}
				h.failover.ReportKeyError(cand.Provider.ID, activeKey, http.StatusBadGateway, 0)
				h.failover.ReportProviderFailure(cand.Provider.ID, http.StatusBadGateway)
				lastStatus = http.StatusBadGateway
				lastErrType = "upstream_error"
				lastErrCode = "upstream_unreachable"
				lastErrMsg = doErr.Error()
				lastRawBody = nil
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

			h.streamCommittedResponse(w, r, resp, claims, cand, outboundBody, transMode, restoreMap, start)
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

func (h *ProxyHandler) buildOutboundRequest(
	r *http.Request,
	cand *ResolvedModel,
	activeKey string,
	clientProtocol, suffix string,
	body []byte,
) (*http.Request, []byte, translationMode, error) {
	targetProtocol := NormalizeProtocol(cand.Provider.Protocol)
	if targetProtocol == "" {
		targetProtocol = clientProtocol
	}

	outboundBody := body
	targetSuffix := suffix
	rawQuery := r.URL.RawQuery
	transMode := translateNone

	// Determine whether cross-protocol translation is required.
	isChatCompletions := clientProtocol == ProtocolOpenAI &&
		(suffix == "/chat/completions" || strings.HasSuffix(suffix, "/chat/completions"))
	isAnthropicMessages := clientProtocol == ProtocolAnthropic &&
		(suffix == "/messages" || strings.HasSuffix(suffix, "/messages"))

	switch {
	case isChatCompletions && targetProtocol == ProtocolAnthropic:
		// OpenAI Chat Completions -> Anthropic Messages (Fixes P0-3!)
		translated, _, err := TranslateOpenAIChatToAnthropic(outboundBody, cand.UpstreamModel)
		if err != nil {
			return nil, nil, translateNone, err
		}
		outboundBody = translated
		targetSuffix = "/messages"
		transMode = translateAnthropicToOpenAIChat

	case isAnthropicMessages && targetProtocol == ProtocolOpenAI:
		// Anthropic Messages -> OpenAI Chat Completions
		translated, _, err := TranslateAnthropicToOpenAIChat(outboundBody, cand.UpstreamModel)
		if err != nil {
			return nil, nil, translateNone, err
		}
		outboundBody = translated
		targetSuffix = "/chat/completions"
		transMode = translateOpenAIChatToAnthropic

	case isChatCompletions && targetProtocol == ProtocolOpenAIResponses:
		// OpenAI Chat Completions -> OpenAI Responses
		translated, _, err := TranslateOpenAIChatToResponses(outboundBody, cand.UpstreamModel)
		if err != nil {
			return nil, nil, translateNone, err
		}
		outboundBody = translated
		targetSuffix = "/responses"
		transMode = translateResponsesToOpenAIChat

	case isChatCompletions && targetProtocol == ProtocolGemini:
		// OpenAI Chat Completions -> Native Gemini
		translated, stream, err := TranslateOpenAIChatToGemini(outboundBody, cand.UpstreamModel)
		if err != nil {
			return nil, nil, translateNone, err
		}
		outboundBody = translated
		cleanModel := strings.TrimPrefix(cand.UpstreamModel, "models/")
		if stream {
			targetSuffix = "/models/" + cleanModel + ":streamGenerateContent"
			if rawQuery == "" {
				rawQuery = "alt=sse"
			} else if !strings.Contains(rawQuery, "alt=") {
				rawQuery += "&alt=sse"
			}
		} else {
			targetSuffix = "/models/" + cleanModel + ":generateContent"
		}
		transMode = translateGeminiToOpenAIChat

	default:
		// Same-protocol native passthrough (preserves anthropic-beta, thinking signatures, cache_control, etc.)
		if len(bytes.TrimSpace(outboundBody)) > 0 {
			if cand.UpstreamModel != "" && targetProtocol != ProtocolGemini {
				if replaced, rerr := replaceModelInBody(outboundBody, cand.UpstreamModel); rerr == nil {
					outboundBody = replaced
				}
			}
			if cand.Provider.GatewayRewriteProfile != "" {
				rewritten, rerr := RewriteRequest(cand.Provider.GatewayRewriteProfile, outboundBody)
				if rerr != nil {
					return nil, nil, translateNone, rerr
				}
				outboundBody = rewritten
			}
			if len(cand.Provider.CompatFlags) > 0 {
				if rewritten, rerr := ApplyCompatFlags(targetProtocol, cand.Provider.CompatFlags, outboundBody); rerr == nil {
					outboundBody = rewritten
				}
			}
		}
	}

	targetURL := buildProviderEndpointURL(cand.Provider.BaseURL, targetProtocol, targetSuffix, rawQuery)

	// Pre-flight SSRF validation when using default safe clients (skip only when test injected customClient).
	if h.customClient == nil {
		policy := netsec.PolicyForProvider(cand.Provider.IsLocal, h.cfg.AllowPrivateLAN, h.cfg.BlockedPorts...)
		if _, err := policy.ValidateURL(targetURL); err != nil {
			return nil, nil, translateNone, mapNetsecError(err, false)
		}
	}

	var bodyReader io.Reader
	if len(outboundBody) > 0 {
		bodyReader = bytes.NewReader(outboundBody)
	}
	upReq, err := http.NewRequestWithContext(r.Context(), r.Method, targetURL, bodyReader)
	if err != nil {
		return nil, nil, translateNone, err
	}
	copySafeRequestHeaders(upReq.Header, r.Header)
	if len(outboundBody) > 0 && upReq.Header.Get("Content-Type") == "" {
		upReq.Header.Set("Content-Type", "application/json")
	}
	upReq.Header.Set("Accept-Encoding", "identity")
	applyExtraHeaders(upReq.Header, cand.ExtraHeaders)
	applyUpstreamAuthHeaders(upReq.Header, targetProtocol, cand.Provider.AuthMode, activeKey)

	return upReq, outboundBody, transMode, nil
}

func (h *ProxyHandler) streamCommittedResponse(
	w http.ResponseWriter,
	r *http.Request,
	resp *http.Response,
	claims RunTokenClaims,
	cand *ResolvedModel,
	outboundBody []byte,
	transMode translationMode,
	restoreMap map[string]string,
	start time.Time,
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
				buf := make([]byte, 4096)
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
				tracker.Finish()
				metrics = tracker.Metrics()
			}
			aborted := r.Context().Err() != nil || (sErr != nil && !errors.Is(sErr, io.EOF))
			h.persistUsageMetrics(r.Context(), claims, cand, len(outboundBody), metrics, aborted, start, false)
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
			translated = []byte(RestoreRedactedText(string(translated), restoreMap))
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(resp.StatusCode)
		_, _ = w.Write(translated)
		h.persistUsageMetrics(r.Context(), claims, cand, len(outboundBody), metrics, false, start, false)
		return
	}

	// Same-protocol native zero-buffer passthrough.
	copySafeResponseHeaders(w.Header(), resp.Header)
	if isSSE {
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("X-Accel-Buffering", "no")
	}

	w.WriteHeader(resp.StatusCode)
	flusher, hasFlusher := w.(http.Flusher)
	if isSSE && hasFlusher {
		flusher.Flush()
	}

	tracker := newUsageTracker(targetProtocol, isSSE)
	buf := make([]byte, 4096)
	aborted := false

	for {
		n, readErr := resp.Body.Read(buf)
		if n > 0 {
			chunk := buf[:n]
			tracker.Write(chunk)
			outChunk := chunk
			if len(restoreMap) > 0 {
				outChunk = []byte(RestoreRedactedText(string(chunk), restoreMap))
			}
			if _, writeErr := w.Write(outChunk); writeErr != nil {
				aborted = true
				break
			}
			if hasFlusher {
				flusher.Flush()
			}
		}
		if readErr != nil {
			if !errors.Is(readErr, io.EOF) && r.Context().Err() != nil {
				aborted = true
			}
			break
		}
	}
	if r.Context().Err() != nil {
		aborted = true
	}
	tracker.Finish()

	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		h.persistUsageMetrics(r.Context(), claims, cand, len(outboundBody), tracker.Metrics(), aborted, start, targetProtocol == ProtocolAnthropic)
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
) {
	promptTokens := metrics.PromptTokens
	completionTokens := metrics.CompletionTokens
	cachedTokens := metrics.CachedTokens
	isEstimated := aborted || !metrics.Exact
	if isEstimated {
		if promptTokens == 0 && requestBodyLen > 0 {
			promptTokens = max(1, (requestBodyLen+3)/4)
		}
		estOut := metrics.EstimatedOutputTokens()
		if completionTokens < estOut {
			completionTokens = estOut
		}
	}

	modelName := resolved.UpstreamModel
	if modelName == "" {
		modelName = resolved.Alias
	}
	currency := resolved.PricingCurrency
	if currency == "" {
		currency = resolved.Provider.PricingCurrency
	}

	rec := UsageRecord{
		OrgID:                      claims.OrgID,
		UserID:                     claims.UserID,
		SpaceID:                    claims.SpaceID,
		ConversationID:             claims.ConversationID,
		RunID:                      claims.RunID,
		ProviderID:                 resolved.Provider.ID,
		Model:                      modelName,
		Source:                     "gateway",
		Protocol:                   resolved.Provider.Protocol,
		PromptTokens:               promptTokens,
		CompletionTokens:           completionTokens,
		CachedTokens:               cachedTokens,
		ReasoningTokens:            metrics.ReasoningTokens,
		CacheWrite5mTokens:         metrics.CacheWrite5mTokens,
		CacheWrite1hTokens:         metrics.CacheWrite1hTokens,
		PromptExcludesCache:        metrics.PromptExcludesCache && !promptIncludesCacheCompat,
		PromptIncludesCache:        promptIncludesCacheCompat,
		OriginalCurrency:           currency,
		InputPricePer1MCents:       resolved.InputPricePer1MCents,
		OutputPricePer1MCents:      resolved.OutputPricePer1MCents,
		CachedInputPricePer1MCents: resolved.CachedInputPricePer1MCents,
		PricingOverrides:           resolved.PricingOverrides,
		IsEstimated:                isEstimated,
		LatencyMS:                  int(time.Since(start).Milliseconds()),
		CreatedAt:                  time.Now().UTC(),
	}

	writeFn := func() {
		ctx, cancel := context.WithTimeout(context.WithoutCancel(reqCtx), detachedUsageWriteTimeout)
		defer cancel()
		if err := h.backend.RecordUsage(ctx, rec); err != nil && h.logger != nil {
			h.logger.Warn("gateway failed to record llm usage",
				"org_id", rec.OrgID,
				"model", rec.Model,
				"is_estimated", rec.IsEstimated,
				"error", err,
			)
		}
	}

	if h.syncUsage {
		writeFn()
		return
	}
	h.wg.Add(1)
	go func() {
		defer h.wg.Done()
		writeFn()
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

func extractModelFromRequest(body []byte, r *http.Request, protocol, suffix string) string {
	if len(bytes.TrimSpace(body)) > 0 {
		var envelope struct {
			Model string `json:"model"`
		}
		if err := json.Unmarshal(body, &envelope); err == nil && strings.TrimSpace(envelope.Model) != "" {
			return strings.TrimSpace(envelope.Model)
		}
	}
	if protocol == ProtocolGemini {
		// Extract model from /models/<model>:generateContent
		if idx := strings.Index(suffix, "/models/"); idx >= 0 {
			rest := suffix[idx+len("/models/"):]
			if colon := strings.IndexByte(rest, ':'); colon > 0 {
				return strings.TrimSpace(rest[:colon])
			}
		}
	}
	return strings.TrimSpace(r.Header.Get("X-FDBase-Model"))
}

func buildUpstreamURL(baseURL, protocol, suffix, rawQuery string) string {
	return buildProviderEndpointURL(baseURL, protocol, suffix, rawQuery)
}

var hopByHopHeaders = map[string]struct{}{
	"connection":          {},
	"keep-alive":          {},
	"proxy-authenticate":  {},
	"proxy-authorization": {},
	"te":                  {},
	"trailer":             {},
	"transfer-encoding":   {},
	"upgrade":             {},
}

func copySafeRequestHeaders(dst, src http.Header) {
	for k, vals := range src {
		lk := strings.ToLower(k)
		if _, hop := hopByHopHeaders[lk]; hop {
			continue
		}
		switch lk {
		case "host", "content-length", "accept-encoding", "authorization", "x-api-key", "x-goog-api-key", "cookie":
			continue
		}
		for _, v := range vals {
			dst.Add(k, v)
		}
	}
}

func copySafeResponseHeaders(dst, src http.Header) {
	for k, vals := range src {
		lk := strings.ToLower(k)
		if _, hop := hopByHopHeaders[lk]; hop {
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

// usageTracker side-channel parses OpenAI, Responses, Anthropic, and Gemini SSE or JSON payloads
// for 6-dimensional token usage without buffering or delaying response chunks.
type usageTracker struct {
	protocol string
	isSSE    bool

	lineBuf      bytes.Buffer
	jsonBuf      bytes.Buffer
	currentEvent string

	// OpenAI / Responses / Gemini extracted counters
	openaiPrompt     int
	openaiCompletion int
	openaiCached     int
	openaiReasoning  int
	openaiSawUsage   bool

	// Anthropic extracted counters
	anthroInput        int
	anthroCacheWrite5m int
	anthroCacheWrite1h int
	anthroCacheRead    int
	anthroOutput       int
	anthroSawStart     bool
	anthroSawDelta     bool

	outputBytes int
}

func newUsageTracker(protocol string, isSSE bool) *usageTracker {
	return &usageTracker{
		protocol: NormalizeProtocol(protocol),
		isSSE:    isSSE,
	}
}

func (u *usageTracker) Write(p []byte) {
	if !u.isSSE {
		if u.jsonBuf.Len() < maxJSONUsageCaptureBytes {
			remain := maxJSONUsageCaptureBytes - u.jsonBuf.Len()
			if len(p) > remain {
				u.jsonBuf.Write(p[:remain])
			} else {
				u.jsonBuf.Write(p)
			}
		}
		return
	}

	u.lineBuf.Write(p)
	for {
		data := u.lineBuf.Bytes()
		idx := bytes.IndexByte(data, '\n')
		if idx < 0 {
			break
		}
		line := string(bytes.TrimRight(data[:idx], "\r"))
		u.lineBuf.Next(idx + 1)
		u.processSSELine(line)
	}
}

func (u *usageTracker) Finish() {
	if u.isSSE {
		if u.lineBuf.Len() > 0 {
			line := string(bytes.TrimRight(u.lineBuf.Bytes(), "\r\n"))
			u.lineBuf.Reset()
			u.processSSELine(line)
		}
		return
	}
	if u.jsonBuf.Len() > 0 {
		u.parseJSONPayload(u.jsonBuf.Bytes())
	}
}

func (u *usageTracker) processSSELine(line string) {
	if line == "" {
		u.currentEvent = ""
		return
	}
	if strings.HasPrefix(line, ":") {
		return
	}
	if strings.HasPrefix(line, "event:") {
		u.currentEvent = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
		return
	}
	if !strings.HasPrefix(line, "data:") {
		return
	}
	raw := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
	if raw == "" || raw == "[DONE]" {
		return
	}
	u.parseJSONPayload([]byte(raw))
}

func (u *usageTracker) parseJSONPayload(raw []byte) {
	var msg struct {
		Type string `json:"type"`

		Usage *struct {
			PromptTokens             int `json:"prompt_tokens"`
			CompletionTokens         int `json:"completion_tokens"`
			PromptCacheHitTokens     int `json:"prompt_cache_hit_tokens"`
			InputTokens              int `json:"input_tokens"`
			OutputTokens             int `json:"output_tokens"`
			CacheCreationInputTokens int `json:"cache_creation_input_tokens"`
			CacheReadInputTokens     int `json:"cache_read_input_tokens"`
			CacheCreation            *struct {
				Ephemeral5mInputTokens int `json:"ephemeral_5m_input_tokens"`
				Ephemeral1hInputTokens int `json:"ephemeral_1h_input_tokens"`
			} `json:"cache_creation"`
			PromptTokensDetails *struct {
				CachedTokens int `json:"cached_tokens"`
			} `json:"prompt_tokens_details"`
			CompletionTokensDetails *struct {
				ReasoningTokens int `json:"reasoning_tokens"`
			} `json:"completion_tokens_details"`
			InputTokensDetails *struct {
				CachedTokens int `json:"cached_tokens"`
			} `json:"input_tokens_details"`
			OutputTokensDetails *struct {
				ReasoningTokens int `json:"reasoning_tokens"`
			} `json:"output_tokens_details"`
		} `json:"usage"`

		UsageMetadata *struct {
			PromptTokenCount        int `json:"promptTokenCount"`
			CandidatesTokenCount    int `json:"candidatesTokenCount"`
			CachedContentTokenCount int `json:"cachedContentTokenCount"`
			ThoughtsTokenCount      int `json:"thoughtsTokenCount"`
		} `json:"usageMetadata"`

		Response *struct {
			Usage *struct {
				InputTokens         int `json:"input_tokens"`
				OutputTokens        int `json:"output_tokens"`
				InputTokensDetails  *struct{ CachedTokens int `json:"cached_tokens"` } `json:"input_tokens_details"`
				OutputTokensDetails *struct{ ReasoningTokens int `json:"reasoning_tokens"` } `json:"output_tokens_details"`
			} `json:"usage"`
		} `json:"response"`

		Choices []struct {
			Delta struct {
				Content          string `json:"content"`
				ReasoningContent string `json:"reasoning_content"`
				Reasoning        string `json:"reasoning"`
				ToolCalls        []struct {
					Function struct {
						Arguments string `json:"arguments"`
					} `json:"function"`
				} `json:"tool_calls"`
			} `json:"delta"`
		} `json:"choices"`

		Message *struct {
			Usage *struct {
				InputTokens              int `json:"input_tokens"`
				OutputTokens             int `json:"output_tokens"`
				CacheCreationInputTokens int `json:"cache_creation_input_tokens"`
				CacheReadInputTokens     int `json:"cache_read_input_tokens"`
				CacheCreation            *struct {
					Ephemeral5mInputTokens int `json:"ephemeral_5m_input_tokens"`
					Ephemeral1hInputTokens int `json:"ephemeral_1h_input_tokens"`
				} `json:"cache_creation"`
			} `json:"usage"`
		} `json:"message"`

		Delta json.RawMessage `json:"delta"`
	}

	if err := json.Unmarshal(raw, &msg); err != nil {
		return
	}

	for _, ch := range msg.Choices {
		u.outputBytes += len(ch.Delta.Content) + len(ch.Delta.ReasoningContent) + len(ch.Delta.Reasoning)
		for _, tc := range ch.Delta.ToolCalls {
			u.outputBytes += len(tc.Function.Arguments)
		}
	}
	if len(msg.Delta) > 0 {
		var strDelta string
		if err := json.Unmarshal(msg.Delta, &strDelta); err == nil {
			u.outputBytes += len(strDelta)
		} else {
			var objDelta struct {
				Text        string `json:"text"`
				Thinking    string `json:"thinking"`
				PartialJSON string `json:"partial_json"`
			}
			if err := json.Unmarshal(msg.Delta, &objDelta); err == nil {
				u.outputBytes += len(objDelta.Text) + len(objDelta.Thinking) + len(objDelta.PartialJSON)
			}
		}
	}

	// Gemini usageMetadata
	if msg.UsageMetadata != nil {
		u.openaiPrompt = msg.UsageMetadata.PromptTokenCount
		u.openaiCompletion = msg.UsageMetadata.CandidatesTokenCount
		u.openaiCached = msg.UsageMetadata.CachedContentTokenCount
		u.openaiReasoning = msg.UsageMetadata.ThoughtsTokenCount
		u.openaiSawUsage = true
		return
	}

	evType := msg.Type
	if evType == "" {
		evType = u.currentEvent
	}

	if evType == "message_start" && msg.Message != nil && msg.Message.Usage != nil {
		mu := msg.Message.Usage
		u.anthroInput = mu.InputTokens
		var e5, e1 int
		if mu.CacheCreation != nil {
			e5 = mu.CacheCreation.Ephemeral5mInputTokens
			e1 = mu.CacheCreation.Ephemeral1hInputTokens
		}
		u.anthroCacheWrite5m, u.anthroCacheWrite1h = splitAnthropicCacheWrite(mu.CacheCreationInputTokens, mu.CacheCreation != nil, e5, e1)
		u.anthroCacheRead = mu.CacheReadInputTokens
		if mu.OutputTokens > u.anthroOutput {
			u.anthroOutput = mu.OutputTokens
		}
		u.anthroSawStart = true
		return
	}
	if evType == "message_delta" && msg.Usage != nil {
		if msg.Usage.OutputTokens > 0 {
			u.anthroOutput = msg.Usage.OutputTokens
		}
		if msg.Usage.InputTokens > 0 {
			u.anthroInput = msg.Usage.InputTokens
		}
		if msg.Usage.CacheCreationInputTokens > 0 && u.anthroCacheWrite5m == 0 && u.anthroCacheWrite1h == 0 {
			u.anthroCacheWrite5m = msg.Usage.CacheCreationInputTokens
		}
		if msg.Usage.CacheReadInputTokens > 0 {
			u.anthroCacheRead = msg.Usage.CacheReadInputTokens
		}
		u.anthroSawDelta = true
		return
	}

	if msg.Response != nil && msg.Response.Usage != nil {
		ru := msg.Response.Usage
		u.openaiPrompt = ru.InputTokens
		u.openaiCompletion = ru.OutputTokens
		if ru.InputTokensDetails != nil && ru.InputTokensDetails.CachedTokens > u.openaiCached {
			u.openaiCached = ru.InputTokensDetails.CachedTokens
		}
		if ru.OutputTokensDetails != nil && ru.OutputTokensDetails.ReasoningTokens > u.openaiReasoning {
			u.openaiReasoning = ru.OutputTokensDetails.ReasoningTokens
		}
		u.openaiSawUsage = true
		return
	}

	if msg.Usage != nil {
		if u.protocol == ProtocolAnthropic && !u.isSSE {
			u.anthroInput = msg.Usage.InputTokens
			var e5, e1 int
			if msg.Usage.CacheCreation != nil {
				e5 = msg.Usage.CacheCreation.Ephemeral5mInputTokens
				e1 = msg.Usage.CacheCreation.Ephemeral1hInputTokens
			}
			u.anthroCacheWrite5m, u.anthroCacheWrite1h = splitAnthropicCacheWrite(msg.Usage.CacheCreationInputTokens, msg.Usage.CacheCreation != nil, e5, e1)
			u.anthroCacheRead = msg.Usage.CacheReadInputTokens
			u.anthroOutput = msg.Usage.OutputTokens
			u.anthroSawStart = true
			u.anthroSawDelta = true
			return
		}
		if msg.Usage.PromptTokens > 0 || msg.Usage.CompletionTokens > 0 {
			u.openaiPrompt = msg.Usage.PromptTokens
			u.openaiCompletion = msg.Usage.CompletionTokens
			cached := msg.Usage.PromptCacheHitTokens
			if msg.Usage.PromptTokensDetails != nil && msg.Usage.PromptTokensDetails.CachedTokens > cached {
				cached = msg.Usage.PromptTokensDetails.CachedTokens
			}
			u.openaiCached = cached
			if msg.Usage.CompletionTokensDetails != nil {
				u.openaiReasoning = msg.Usage.CompletionTokensDetails.ReasoningTokens
			}
			u.openaiSawUsage = true
		} else if msg.Usage.InputTokens > 0 || msg.Usage.OutputTokens > 0 {
			u.openaiPrompt = msg.Usage.InputTokens
			u.openaiCompletion = msg.Usage.OutputTokens
			if msg.Usage.InputTokensDetails != nil {
				u.openaiCached = msg.Usage.InputTokensDetails.CachedTokens
			}
			if msg.Usage.OutputTokensDetails != nil {
				u.openaiReasoning = msg.Usage.OutputTokensDetails.ReasoningTokens
			}
			u.openaiSawUsage = true
		}
	}
}

// Metrics returns unified 6-dimensional usage counters.
func (u *usageTracker) Metrics() UsageMetrics {
	if u.protocol == ProtocolAnthropic {
		totalPrompt := u.anthroInput + u.anthroCacheWrite5m + u.anthroCacheWrite1h + u.anthroCacheRead
		return UsageMetrics{
			PromptTokens:       totalPrompt,
			CompletionTokens:   u.anthroOutput,
			CachedTokens:       u.anthroCacheRead,
			CacheWrite5mTokens: u.anthroCacheWrite5m,
			CacheWrite1hTokens: u.anthroCacheWrite1h,
			Exact:              u.anthroSawStart && u.anthroSawDelta,
			OutputBytes:        u.outputBytes,
		}
	}
	return UsageMetrics{
		PromptTokens:     u.openaiPrompt,
		CompletionTokens: u.openaiCompletion,
		CachedTokens:     u.openaiCached,
		ReasoningTokens:  u.openaiReasoning,
		Exact:            u.openaiSawUsage,
		OutputBytes:      u.outputBytes,
	}
}

// Usage returns parsed token counts and whether exact terminal usage was observed from upstream.
func (u *usageTracker) Usage() (promptTokens, completionTokens, cachedTokens int, exact bool) {
	m := u.Metrics()
	return m.PromptTokens, m.CompletionTokens, m.CachedTokens, m.Exact
}

// EstimatedOutputTokens returns a conservative token estimate derived from streamed output bytes.
func (u *usageTracker) EstimatedOutputTokens() int {
	if u.outputBytes <= 0 {
		return 0
	}
	return max(1, (u.outputBytes+3)/4)
}

// parseComputeNodeTarget parses `compute-node://<slug>/<engine>[/optional-base-path]`
// (or `node://<slug>/<engine>[/optional-base-path]`) provider URLs.
func parseComputeNodeTarget(raw string) (nodeSlug, engine, basePath string, ok bool) {
	u, err := url.Parse(strings.TrimSuffix(strings.TrimSpace(raw), "#"))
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
	cand *ResolvedModel,
	nodeSlug, nodeEngine, nodeBasePath string,
	clientProtocol, suffix string,
	workingBody []byte,
) (*http.Response, []byte, translationMode, error) {
	if h.localLLMProxy == nil {
		return nil, nil, translateNone, errors.New("compute-node local LLM tunnel bridge is not configured")
	}

	targetProtocol := NormalizeProtocol(cand.Provider.Protocol)
	if targetProtocol == "" {
		targetProtocol = clientProtocol
	}
	outboundBody := workingBody
	targetSuffix := suffix
	transMode := translateNone

	isChatCompletions := clientProtocol == ProtocolOpenAI &&
		(suffix == "/chat/completions" || strings.HasSuffix(suffix, "/chat/completions"))
	isAnthropicMessages := clientProtocol == ProtocolAnthropic &&
		(suffix == "/messages" || strings.HasSuffix(suffix, "/messages"))

	switch {
	case isChatCompletions && targetProtocol == ProtocolAnthropic:
		translated, _, err := TranslateOpenAIChatToAnthropic(outboundBody, cand.UpstreamModel)
		if err != nil {
			return nil, nil, translateNone, err
		}
		outboundBody = translated
		targetSuffix = "/messages"
		transMode = translateAnthropicToOpenAIChat
	case isAnthropicMessages && targetProtocol == ProtocolOpenAI:
		translated, _, err := TranslateAnthropicToOpenAIChat(outboundBody, cand.UpstreamModel)
		if err != nil {
			return nil, nil, translateNone, err
		}
		outboundBody = translated
		targetSuffix = "/chat/completions"
		transMode = translateOpenAIChatToAnthropic
	default:
		if len(bytes.TrimSpace(outboundBody)) > 0 && cand.UpstreamModel != "" && targetProtocol != ProtocolGemini {
			if replaced, rerr := replaceModelInBody(outboundBody, cand.UpstreamModel); rerr == nil {
				outboundBody = replaced
			}
		}
	}

	var parsedBody any
	if len(bytes.TrimSpace(outboundBody)) > 0 {
		if err := json.Unmarshal(outboundBody, &parsedBody); err != nil {
			return nil, nil, translateNone, err
		}
	}

	reqPath := targetSuffix
	if nodeBasePath != "" {
		reqPath = nodeBasePath + targetSuffix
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
		return nil, nil, translateNone, err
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
	}, outboundBody, transMode, nil
}
