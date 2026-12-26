package extensions

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/go-chi/chi/v5"

	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const (
	maxEdgeWebhookBodyBytes = 2 << 20 // 2 MiB
	edgeWebhookDedupTTL     = 10 * time.Minute
	edgeWebhookDedupMax     = 8192
)

// EdgeWebhookBinding describes optional host-side metadata and HMAC secret for a webhook binding.
type EdgeWebhookBinding struct {
	OrgID           string
	SpaceSlug       string
	SourceTable     string
	HMACSecret      string
	RequireHostHMAC bool
	Config          map[string]any
	Secrets         map[string]string
}

// EdgeWebhookBindingResolver looks up host-side binding metadata for (plugin, bindingID).
type EdgeWebhookBindingResolver func(ctx context.Context, pluginSlug, bindingID string) (*EdgeWebhookBinding, error)

// EdgeWebhookOfflineEnqueuer durably queues a verified webhook payload when the target plugin is offline.
type EdgeWebhookOfflineEnqueuer func(ctx context.Context, pluginSlug, bindingID string, req extsdk.IngestWebhookRequest) error

type edgeWebhookDedupCache struct {
	mu      sync.Mutex
	entries map[string]time.Time
}

func newEdgeWebhookDedupCache() *edgeWebhookDedupCache {
	return &edgeWebhookDedupCache{entries: make(map[string]time.Time)}
}

// MarkIfNew returns true if key has not been seen within edgeWebhookDedupTTL.
func (c *edgeWebhookDedupCache) MarkIfNew(key string, now time.Time) bool {
	if c == nil || key == "" {
		return true
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if exp, ok := c.entries[key]; ok && now.Before(exp) {
		return false
	}
	if len(c.entries) >= edgeWebhookDedupMax {
		for k, exp := range c.entries {
			if !now.Before(exp) {
				delete(c.entries, k)
			}
		}
		if len(c.entries) >= edgeWebhookDedupMax {
			// Evict oldest arbitrary entry to stay strictly bounded.
			for k := range c.entries {
				delete(c.entries, k)
				break
			}
		}
	}
	c.entries[key] = now.Add(edgeWebhookDedupTTL)
	return true
}

func (h *Handler) ensureEdgeWebhookDedup() *edgeWebhookDedupCache {
	h.casMu.Lock()
	defer h.casMu.Unlock()
	if h.edgeWebhookDedup == nil {
		h.edgeWebhookDedup = newEdgeWebhookDedupCache()
	}
	return h.edgeWebhookDedup
}

func (h *Handler) registerEdgeWebhookRawRoutes(r chi.Router) {
	r.Post("/api/v1/webhooks/{plugin}/{binding_id}", h.handleEdgeWebhook)
	r.Get("/api/v1/webhooks/{plugin}/{binding_id}", h.handleEdgeWebhook)
}

func isSafeEdgeSegment(s string, maxLen int) bool {
	if len(s) == 0 || len(s) > maxLen {
		return false
	}
	if strings.Contains(s, "..") {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		ok := (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.'
		if !ok {
			return false
		}
	}
	return true
}

func verifyEdgeWebhookHMAC(secret string, body []byte, r *http.Request) bool {
	sigHeader := strings.TrimSpace(r.Header.Get("X-FDBase-Webhook-Signature"))
	if sigHeader == "" {
		sigHeader = strings.TrimSpace(r.Header.Get("X-Hub-Signature-256"))
	}
	if sigHeader == "" {
		return false
	}
	sigHex := strings.TrimPrefix(strings.ToLower(sigHeader), "sha256=")
	got, err := hex.DecodeString(sigHex)
	if err != nil || len(got) != sha256.Size {
		return false
	}
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write(body)
	return hmac.Equal(got, mac.Sum(nil))
}

func extractEdgeWebhookDeliveryID(r *http.Request, pluginSlug, bindingID string, body []byte) string {
	for _, hdr := range []string{"X-Webhook-Id", "X-GitHub-Delivery", "X-FDBase-Delivery-Id", "X-Request-Id"} {
		if v := strings.TrimSpace(r.Header.Get(hdr)); v != "" && len(v) <= 160 {
			return v
		}
	}
	// Deterministic content+timestamp hash fallback so retries of the exact same delivery deduplicate cleanly.
	sum := sha256.New()
	sum.Write([]byte(pluginSlug))
	sum.Write([]byte{0})
	sum.Write([]byte(bindingID))
	sum.Write([]byte{0})
	sum.Write([]byte(r.Header.Get("X-Slack-Request-Timestamp")))
	sum.Write([]byte{0})
	sum.Write(body)
	return "sha256:" + hex.EncodeToString(sum.Sum(nil))[:32]
}

func (h *Handler) handleEdgeWebhook(w http.ResponseWriter, r *http.Request) {
	pluginSlug := strings.TrimSpace(chi.URLParam(r, "plugin"))
	bindingID := strings.TrimSpace(chi.URLParam(r, "binding_id"))
	if !isSafeEdgeSegment(pluginSlug, 64) || !isSafeEdgeSegment(bindingID, 128) {
		writeEdgeWebhookJSON(w, http.StatusBadRequest, map[string]any{"error": "invalid plugin or binding_id"})
		return
	}
	if h.WireHub == nil {
		writeEdgeWebhookJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "wire hub unavailable"})
		return
	}

	var body []byte
	if r.Body != nil {
		limited := http.MaxBytesReader(w, r.Body, maxEdgeWebhookBodyBytes+1)
		raw, err := io.ReadAll(limited)
		if err != nil {
			writeEdgeWebhookJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"error": "webhook payload exceeds 2 MiB limit"})
			return
		}
		if len(raw) > maxEdgeWebhookBodyBytes {
			writeEdgeWebhookJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"error": "webhook payload exceeds 2 MiB limit"})
			return
		}
		body = raw
	}

	binding := &EdgeWebhookBinding{
		SpaceSlug:   "default",
		SourceTable: bindingID,
	}
	if h.EdgeWebhookResolver != nil {
		resolved, err := h.EdgeWebhookResolver(r.Context(), pluginSlug, bindingID)
		if err != nil {
			writeEdgeWebhookJSON(w, http.StatusNotFound, map[string]any{"error": "webhook binding not found"})
			return
		}
		if resolved != nil {
			binding = resolved
			if strings.TrimSpace(binding.SpaceSlug) == "" {
				binding.SpaceSlug = "default"
			}
			if strings.TrimSpace(binding.SourceTable) == "" {
				binding.SourceTable = bindingID
			}
		}
	}

	if secret := strings.TrimSpace(binding.HMACSecret); secret != "" {
		hasSig := strings.TrimSpace(r.Header.Get("X-FDBase-Webhook-Signature")) != "" ||
			strings.TrimSpace(r.Header.Get("X-Hub-Signature-256")) != ""
		if binding.RequireHostHMAC || (r.Method == http.MethodPost && hasSig) {
			if !verifyEdgeWebhookHMAC(secret, body, r) {
				writeEdgeWebhookJSON(w, http.StatusUnauthorized, map[string]any{"error": "invalid webhook signature"})
				return
			}
		}
	}

	deliveryID := extractEdgeWebhookDeliveryID(r, pluginSlug, bindingID, body)
	if r.Method == http.MethodPost {
		dedupKey := pluginSlug + ":" + bindingID + ":" + deliveryID
		if !h.ensureEdgeWebhookDedup().MarkIfNew(dedupKey, time.Now().UTC()) {
			writeEdgeWebhookJSON(w, http.StatusOK, map[string]any{
				"accepted":     true,
				"deduplicated": true,
				"delivery_id":  deliveryID,
			})
			return
		}
	}

	headers := make(map[string]string, len(r.Header))
	for k, vals := range r.Header {
		if len(vals) == 0 {
			continue
		}
		lk := strings.ToLower(k)
		// Strip host session credentials at the edge before forwarding to plugin.
		if lk == "cookie" || lk == "authorization" || lk == "x-fdbase-plugin-token" {
			continue
		}
		headers[k] = vals[0]
	}
	query := make(map[string]string, len(r.URL.Query()))
	for k, vals := range r.URL.Query() {
		if len(vals) > 0 {
			query[k] = vals[0]
		}
	}

	req := extsdk.IngestWebhookRequest{
		ConnectorID: bindingID,
		SpaceSlug:   binding.SpaceSlug,
		SourceTable: binding.SourceTable,
		Method:      r.Method,
		Query:       query,
		DeliveryID:  deliveryID,
		Timestamp:   time.Now().UTC().Format(time.RFC3339),
		Headers:     headers,
		RawBody:     body,
		Config:      binding.Config,
		Secrets:     binding.Secrets,
	}
	principal := extsdk.Principal{
		OrgID:  binding.OrgID,
		UserID: "system:edge-webhook",
		Role:   "system",
	}

	resp, err := h.WireHub.IngestConnectorWebhook(r.Context(), pluginSlug, principal, req)
	if err != nil {
		if errors.Is(err, extwire.ErrPluginOffline) {
			if h.EdgeWebhookEnqueueOffline != nil {
				if qErr := h.EdgeWebhookEnqueueOffline(r.Context(), pluginSlug, bindingID, req.Sanitized()); qErr == nil {
					writeEdgeWebhookJSON(w, http.StatusAccepted, map[string]any{
						"accepted":    true,
						"queued":      true,
						"delivery_id": deliveryID,
					})
					return
				}
			}
			writeEdgeWebhookJSON(w, http.StatusServiceUnavailable, map[string]any{"error": "target plugin offline"})
			return
		}
		writeEdgeWebhookJSON(w, http.StatusBadGateway, map[string]any{"error": err.Error()})
		return
	}
	if resp == nil {
		writeEdgeWebhookJSON(w, http.StatusOK, map[string]any{"accepted": true, "delivery_id": deliveryID})
		return
	}
	if resp.Rejected {
		writeEdgeWebhookJSON(w, http.StatusUnauthorized, map[string]any{
			"accepted": false,
			"rejected": true,
			"reason":   resp.Reason,
		})
		return
	}
	if resp.ChallengePlaintext != "" {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, resp.ChallengePlaintext)
		return
	}
	if resp.ResponseBody != "" {
		ct := strings.TrimSpace(resp.ResponseContentType)
		if ct == "" {
			ct = "application/json; charset=utf-8"
		}
		w.Header().Set("Content-Type", ct)
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, resp.ResponseBody)
		return
	}
	writeEdgeWebhookJSON(w, http.StatusOK, map[string]any{
		"accepted":    true,
		"verified":    resp.Verified,
		"ignored":     resp.Ignored,
		"delivery_id": deliveryID,
		"event_type":  resp.EventType,
		"records":     len(resp.Records),
	})
}

func writeEdgeWebhookJSON(w http.ResponseWriter, status int, payload map[string]any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
