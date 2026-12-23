package ha

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"
	"time"
)

const (
	// HeaderProxiedFrom marks requests/responses proxied between fdbased cluster peers
	// and serves as the primary loop-prevention guard.
	HeaderProxiedFrom = "X-FDBase-Proxied-From"
	// HeaderProxiedTarget identifies the owner_node to which an SSE stream was forwarded.
	HeaderProxiedTarget = "X-FDBase-Proxied-Target"
	// HeaderProxyFallback explains why a request fell back to local serving / DB tailing.
	HeaderProxyFallback = "X-FDBase-Proxy-Fallback"

	// InternalRunCancelPath is the HMAC-authenticated internal endpoint for direct peer run cancellation.
	InternalRunCancelPath = "/api/v1/internal/cluster/runs/cancel"
	// InternalNodeDispatchPath streams remote compute-node run.dispatch events over HMAC-authenticated HTTP SSE.
	InternalNodeDispatchPath = "/api/v1/internal/cluster/compute-nodes/dispatch"
	// InternalNodeCancelPath forwards compute-node run.cancel directly to the control-plane peer holding the WS.
	InternalNodeCancelPath = "/api/v1/internal/cluster/compute-nodes/cancel"
	// InternalNodeLocalLLMPath tunnels local_llm.proxy directly to the control-plane peer holding the WS.
	InternalNodeLocalLLMPath = "/api/v1/internal/cluster/compute-nodes/local-llm"
)

// DetectProxyLoop reports whether r has already traversed an internal peer proxy hop
// (or already carries currentNodeID in X-FDBase-Proxied-From). Because every peer forwards
// directly to the resolved owner_node in at most 1 hop, any pre-existing proxy hop
// indicates a potential loop or stale owner_node routing and must fall back locally.
func DetectProxyLoop(r *http.Request, currentNodeID string) bool {
	if r == nil {
		return false
	}
	vals := r.Header.Values(HeaderProxiedFrom)
	if len(vals) == 0 {
		return false
	}
	for _, raw := range vals {
		for _, part := range strings.Split(raw, ",") {
			if strings.TrimSpace(part) != "" {
				return true
			}
		}
	}
	return false
}

// NewSSEPeerProxy constructs an unbuffered (FlushInterval = -1) ReverseProxy forwarding
// high-frequency SSE streams to the run's owner_node over the internal peer network.
// When onError is non-nil and the upstream peer is unreachable before headers are sent,
// onError is invoked so callers can seamlessly fall back to local DB cursor tailing.
func NewSSEPeerProxy(
	targetBaseURL string,
	currentNodeID string,
	targetNodeID string,
	clusterSecret string,
	transport http.RoundTripper,
	onError func(http.ResponseWriter, *http.Request, error),
) (*httputil.ReverseProxy, error) {
	norm := normalizePeerURL(targetBaseURL)
	if norm == "" {
		return nil, fmt.Errorf("ha: invalid peer target URL %q", targetBaseURL)
	}
	target, err := url.Parse(norm)
	if err != nil {
		return nil, fmt.Errorf("ha: parse peer target URL: %w", err)
	}

	proxy := &httputil.ReverseProxy{
		FlushInterval: -1, // Mandatory unbuffered streaming for zero-latency SSE token delivery.
		Transport:     transport,
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(target)
			pr.Out.Host = target.Host
			// Preserve original auth & SSE resumption headers across internal peer hop.
			if authz := pr.In.Header.Get("Authorization"); authz != "" {
				pr.Out.Header.Set("Authorization", authz)
			}
			if cookie := pr.In.Header.Get("Cookie"); cookie != "" {
				pr.Out.Header.Set("Cookie", cookie)
			}
			if lastID := pr.In.Header.Get("Last-Event-ID"); lastID != "" {
				pr.Out.Header.Set("Last-Event-ID", lastID)
			}
			pr.Out.Header.Set("Accept", "text/event-stream")
			// Prevent downstream compression or proxy buffering on the peer hop.
			// Use explicit "identity" rather than deleting Accept-Encoding so Go's
			// http.DefaultTransport (DisableCompression=false) does not re-inject gzip.
			pr.Out.Header.Set("Accept-Encoding", "identity")
			// Tag outbound request so the receiving node detects any routing loop immediately.
			if currentNodeID != "" {
				existing := strings.TrimSpace(pr.In.Header.Get(HeaderProxiedFrom))
				if existing != "" {
					pr.Out.Header.Set(HeaderProxiedFrom, existing+", "+currentNodeID)
				} else {
					pr.Out.Header.Set(HeaderProxiedFrom, currentNodeID)
				}
			}
			SignRequest(pr.Out, currentNodeID, clusterSecret, time.Now().UTC())
		},
		ModifyResponse: func(resp *http.Response) error {
			if currentNodeID != "" {
				resp.Header.Set(HeaderProxiedFrom, currentNodeID)
			}
			if targetNodeID != "" {
				resp.Header.Set(HeaderProxiedTarget, targetNodeID)
			}
			resp.Header.Set("X-Accel-Buffering", "no")
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, proxyErr error) {
			if onError != nil {
				onError(w, r, proxyErr)
				return
			}
			http.Error(w, fmt.Sprintf("peer SSE proxy error: %v", proxyErr), http.StatusBadGateway)
		},
	}

	return proxy, nil
}

// InternalCancelRequest is the JSON payload sent to a peer's InternalRunCancelPath.
type InternalCancelRequest struct {
	ConversationID string `json:"conversation_id"`
	RunID          string `json:"run_id,omitempty"`
	Reason         string `json:"reason,omitempty"`
}

// SendInternalCancel sends an HMAC-SHA256 authenticated cancellation request directly
// to an owner_node peer (used as optional direct fallback alongside PG LISTEN/NOTIFY).
func SendInternalCancel(
	ctx context.Context,
	targetBaseURL string,
	payload InternalCancelRequest,
	currentNodeID string,
	clusterSecret string,
	client *http.Client,
) error {
	norm := normalizePeerURL(targetBaseURL)
	if norm == "" {
		return fmt.Errorf("ha: invalid peer target URL %q", targetBaseURL)
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, norm+InternalRunCancelPath, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	SignRequest(req, currentNodeID, clusterSecret, time.Now().UTC())

	httpClient := client
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 3 * time.Second}
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("ha: peer cancel returned HTTP %d", resp.StatusCode)
	}
	return nil
}

// InternalNodeCancelRequest is sent to InternalNodeCancelPath on the peer holding the node's Reverse WS.
type InternalNodeCancelRequest struct {
	NodeSlug string `json:"node_slug"`
	RunID    string `json:"run_id"`
	Reason   string `json:"reason,omitempty"`
}

// SendInternalNodeCancel forwards a compute-node run.cancel to targetBaseURL with HMAC auth.
func SendInternalNodeCancel(
	ctx context.Context,
	targetBaseURL string,
	payload InternalNodeCancelRequest,
	currentNodeID string,
	clusterSecret string,
	client *http.Client,
) error {
	norm := normalizePeerURL(targetBaseURL)
	if norm == "" {
		return fmt.Errorf("ha: invalid peer target URL %q", targetBaseURL)
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, norm+InternalNodeCancelPath, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(HeaderProxiedFrom, currentNodeID)
	SignRequest(req, currentNodeID, clusterSecret, time.Now().UTC())
	httpClient := client
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 5 * time.Second}
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("ha: peer node cancel returned HTTP %d", resp.StatusCode)
	}
	return nil
}

// DoSignedPeerJSON performs an HMAC-signed JSON POST to an internal peer endpoint (e.g. local_llm.proxy
// or streaming compute-node dispatch). Caller is responsible for closing resp.Body.
func DoSignedPeerJSON(
	ctx context.Context,
	targetBaseURL string,
	path string,
	payload any,
	currentNodeID string,
	clusterSecret string,
	client *http.Client,
) (*http.Response, error) {
	norm := normalizePeerURL(targetBaseURL)
	if norm == "" {
		return nil, fmt.Errorf("ha: invalid peer target URL %q", targetBaseURL)
	}
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	body, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, norm+path, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	if currentNodeID != "" {
		req.Header.Set(HeaderProxiedFrom, currentNodeID)
	}
	SignRequest(req, currentNodeID, clusterSecret, time.Now().UTC())
	httpClient := client
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 0}
	}
	return httpClient.Do(req)
}
