package channels

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
)

const (
	defaultFeishuOpenAPIBase = "https://open.feishu.cn/open-apis"
	feishuTokenRefreshMargin = 60 * time.Second
)

// ErrFeishuSignatureInvalid is returned when X-Lark-Signature verification fails.
var ErrFeishuSignatureInvalid = errors.New("channels: invalid feishu callback signature")

var _ FeishuTransport = (*FeishuAPITransport)(nil)

// FeishuAPITransport is the production Feishu/Lark OpenAPI transport implementing FeishuTransport
// with thread-safe tenant_access_token caching, automatic token-expiry retry, Interactive Card
// messaging (`/open-apis/im/v1/messages`), and `X-Lark-Signature` SHA256 callback verification.
type FeishuAPITransport struct {
	cfg        FeishuConfig
	httpClient *http.Client
	netPolicy  netsec.Policy
	nowFn      func() time.Time

	tokenMu        sync.Mutex
	cachedToken    string
	tokenExpiresAt time.Time
}

// NewFeishuAPITransport constructs a production Feishu OpenAPI transport with token caching.
func NewFeishuAPITransport(cfg FeishuConfig, client *http.Client) *FeishuAPITransport {
	if strings.TrimSpace(cfg.APIBaseURL) == "" {
		cfg.APIBaseURL = defaultFeishuOpenAPIBase
	}
	policy := netsec.Policy{DisableProxy: true}
	if client == nil {
		client = netsec.NewSafeHTTPClient(policy, 15*time.Second)
	} else {
		// Custom HTTP client supplied (e.g., httptest.Server in tests): still block cloud metadata & invalid schemes.
		policy = netsec.Policy{AllowLoopback: true, AllowPrivateLAN: true, DisableProxy: true}
	}
	return &FeishuAPITransport{
		cfg:        cfg,
		httpClient: client,
		netPolicy:  policy,
		nowFn:      func() time.Time { return time.Now().UTC() },
	}
}

func newFeishuAPITransportWithPolicy(cfg FeishuConfig, policy netsec.Policy) *FeishuAPITransport {
	if strings.TrimSpace(cfg.APIBaseURL) == "" {
		cfg.APIBaseURL = defaultFeishuOpenAPIBase
	}
	policy.DisableProxy = true
	return &FeishuAPITransport{
		cfg:        cfg,
		httpClient: netsec.NewSafeHTTPClient(policy, 15*time.Second),
		netPolicy:  policy,
		nowFn:      func() time.Time { return time.Now().UTC() },
	}
}

// SetClock overrides the clock used for token cache expiration (intended for deterministic tests).
func (t *FeishuAPITransport) SetClock(nowFn func() time.Time) {
	if nowFn != nil {
		t.tokenMu.Lock()
		t.nowFn = nowFn
		t.tokenMu.Unlock()
	}
}

// InvalidateToken clears the cached tenant_access_token so the next call fetches a fresh token.
func (t *FeishuAPITransport) InvalidateToken() {
	t.tokenMu.Lock()
	t.cachedToken = ""
	t.tokenExpiresAt = time.Time{}
	t.tokenMu.Unlock()
}

func (t *FeishuAPITransport) apiURL(subpath string) string {
	base := strings.TrimRight(strings.TrimSpace(t.cfg.APIBaseURL), "/")
	if base == "" {
		base = defaultFeishuOpenAPIBase
	}
	if !strings.HasSuffix(base, "/open-apis") {
		base += "/open-apis"
	}
	return base + "/" + strings.TrimPrefix(subpath, "/")
}

// TenantAccessToken fetches and caches a Feishu tenant_access_token via
// `POST /open-apis/auth/v3/tenant_access_token/internal`.
func (t *FeishuAPITransport) TenantAccessToken(ctx context.Context) (string, error) {
	t.tokenMu.Lock()
	defer t.tokenMu.Unlock()

	now := t.nowFn()
	if t.cachedToken != "" && now.Add(feishuTokenRefreshMargin).Before(t.tokenExpiresAt) {
		return t.cachedToken, nil
	}

	if err := t.cfg.Validate(); err != nil {
		return "", err
	}

	body, _ := json.Marshal(map[string]string{
		"app_id":     t.cfg.AppID,
		"app_secret": t.cfg.AppSecret,
	})
	endpoint := t.apiURL("auth/v3/tenant_access_token/internal")
	if _, err := t.netPolicy.ValidateURL(endpoint); err != nil {
		return "", fmt.Errorf("feishu: unsafe api_base_url: %w", err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json; charset=utf-8")

	resp, err := t.httpClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("feishu: request tenant_access_token: %w", err)
	}
	defer resp.Body.Close()

	var out struct {
		Code              int    `json:"code"`
		Msg               string `json:"msg"`
		TenantAccessToken string `json:"tenant_access_token"`
		Expire            int64  `json:"expire"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&out); err != nil {
		return "", fmt.Errorf("feishu: decode tenant_access_token response: %w", err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 || out.Code != 0 || out.TenantAccessToken == "" {
		return "", fmt.Errorf("feishu: auth failed (http=%d code=%d msg=%s)", resp.StatusCode, out.Code, out.Msg)
	}

	ttl := time.Duration(out.Expire) * time.Second
	if ttl <= 0 {
		ttl = 7200 * time.Second
	}
	t.cachedToken = out.TenantAccessToken
	t.tokenExpiresAt = now.Add(ttl)
	return t.cachedToken, nil
}

// TestConnection verifies Feishu app credentials by requesting a live tenant_access_token.
func (t *FeishuAPITransport) TestConnection(ctx context.Context) error {
	_, err := t.TenantAccessToken(ctx)
	return err
}

// SendInteractiveCard sends a Feishu Interactive Card message via `POST /open-apis/im/v1/messages`.
func (t *FeishuAPITransport) SendInteractiveCard(ctx context.Context, receiveID string, cardJSON json.RawMessage) (string, error) {
	return t.sendMessage(ctx, receiveID, "interactive", string(cardJSON))
}

// SendTextMessage sends a plain-text message via `POST /open-apis/im/v1/messages`.
func (t *FeishuAPITransport) SendTextMessage(ctx context.Context, receiveID, text string) (string, error) {
	content, _ := json.Marshal(map[string]string{"text": text})
	return t.sendMessage(ctx, receiveID, "text", string(content))
}

func (t *FeishuAPITransport) sendMessage(ctx context.Context, receiveID, msgType, content string) (string, error) {
	receiveID = strings.TrimSpace(receiveID)
	if receiveID == "" {
		receiveID = strings.TrimSpace(t.cfg.DefaultReceiveID)
	}
	if receiveID == "" {
		return "", fmt.Errorf("%w: feishu receive_id is required", ErrInvalidInput)
	}
	receiveIDType := inferFeishuReceiveIDType(receiveID)
	payload, _ := json.Marshal(map[string]any{
		"receive_id": receiveID,
		"msg_type":   msgType,
		"content":    content,
	})
	endpoint := t.apiURL("im/v1/messages") + "?receive_id_type=" + url.QueryEscape(receiveIDType)
	if _, err := t.netPolicy.ValidateURL(endpoint); err != nil {
		return "", fmt.Errorf("feishu: unsafe api_base_url: %w", err)
	}

	for attempt := 0; attempt < 2; attempt++ {
		token, err := t.TenantAccessToken(ctx)
		if err != nil {
			return "", err
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
		if err != nil {
			return "", err
		}
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Content-Type", "application/json; charset=utf-8")

		resp, err := t.httpClient.Do(req)
		if err != nil {
			return "", fmt.Errorf("feishu: send message: %w", err)
		}
		var out struct {
			Code int    `json:"code"`
			Msg  string `json:"msg"`
			Data struct {
				MessageID string `json:"message_id"`
			} `json:"data"`
		}
		decErr := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&out)
		_ = resp.Body.Close()

		if decErr != nil {
			return "", fmt.Errorf("feishu: decode send response (http=%d): %w", resp.StatusCode, decErr)
		}
		if isFeishuTokenExpiredCode(out.Code) && attempt == 0 {
			t.InvalidateToken()
			continue
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 || out.Code != 0 {
			return "", fmt.Errorf("feishu: send message failed (http=%d code=%d msg=%s)", resp.StatusCode, out.Code, out.Msg)
		}
		return out.Data.MessageID, nil
	}
	return "", errors.New("feishu: send message failed after token refresh retry")
}

// PatchInteractiveCard updates an existing Interactive Card via `PATCH /open-apis/im/v1/messages/<messageID>`.
func (t *FeishuAPITransport) PatchInteractiveCard(ctx context.Context, messageID string, cardJSON json.RawMessage) error {
	messageID = strings.TrimSpace(messageID)
	if messageID == "" {
		return fmt.Errorf("%w: feishu message_id is required", ErrInvalidInput)
	}
	payload, _ := json.Marshal(map[string]any{
		"content": string(cardJSON),
	})
	endpoint := t.apiURL("im/v1/messages/" + url.PathEscape(messageID))
	if _, err := t.netPolicy.ValidateURL(endpoint); err != nil {
		return fmt.Errorf("feishu: unsafe api_base_url: %w", err)
	}

	for attempt := 0; attempt < 2; attempt++ {
		token, err := t.TenantAccessToken(ctx)
		if err != nil {
			return err
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPatch, endpoint, bytes.NewReader(payload))
		if err != nil {
			return err
		}
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("Content-Type", "application/json; charset=utf-8")

		resp, err := t.httpClient.Do(req)
		if err != nil {
			return fmt.Errorf("feishu: patch card: %w", err)
		}
		var out struct {
			Code int    `json:"code"`
			Msg  string `json:"msg"`
		}
		_ = json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&out)
		_ = resp.Body.Close()

		if isFeishuTokenExpiredCode(out.Code) && attempt == 0 {
			t.InvalidateToken()
			continue
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 || out.Code != 0 {
			return fmt.Errorf("feishu: patch card failed (http=%d code=%d msg=%s)", resp.StatusCode, out.Code, out.Msg)
		}
		return nil
	}
	return errors.New("feishu: patch card failed after token refresh retry")
}

// VerifyCallbackSignature verifies a Feishu webhook callback using this transport's EncryptKey.
func (t *FeishuAPITransport) VerifyCallbackSignature(timestamp, nonce string, body []byte, signature string) error {
	return VerifyFeishuSignature(timestamp, nonce, t.cfg.EncryptKey, body, signature)
}

// ComputeFeishuSignature computes the official Feishu/Lark callback `X-Lark-Signature`:
//
//	hex(SHA256(timestamp + nonce + encryptKey + body))
func ComputeFeishuSignature(timestamp, nonce, encryptKey string, body []byte) string {
	h := sha256.New()
	h.Write([]byte(timestamp))
	h.Write([]byte(nonce))
	h.Write([]byte(encryptKey))
	h.Write(body)
	return hex.EncodeToString(h.Sum(nil))
}

// VerifyFeishuSignature validates the Feishu/Lark callback `X-Lark-Signature` header in constant time.
func VerifyFeishuSignature(timestamp, nonce, encryptKey string, body []byte, signature string) error {
	if strings.TrimSpace(encryptKey) == "" {
		return fmt.Errorf("%w: encrypt_key is required", ErrFeishuSignatureInvalid)
	}
	sig := strings.ToLower(strings.TrimSpace(signature))
	if sig == "" || strings.TrimSpace(timestamp) == "" || strings.TrimSpace(nonce) == "" {
		return fmt.Errorf("%w: missing timestamp, nonce, or signature", ErrFeishuSignatureInvalid)
	}
	expected := ComputeFeishuSignature(timestamp, nonce, encryptKey, body)
	if subtle.ConstantTimeCompare([]byte(sig), []byte(expected)) != 1 {
		return fmt.Errorf("%w: signature mismatch", ErrFeishuSignatureInvalid)
	}
	return nil
}

// VerifyFeishuCallbackRequest extracts `X-Lark-Request-Timestamp`, `X-Lark-Request-Nonce`, and
// `X-Lark-Signature` headers from r and verifies the SHA256 signature against body.
func VerifyFeishuCallbackRequest(r *http.Request, encryptKey string, body []byte) error {
	if r == nil {
		return fmt.Errorf("%w: nil request", ErrFeishuSignatureInvalid)
	}
	return VerifyFeishuSignature(
		r.Header.Get("X-Lark-Request-Timestamp"),
		r.Header.Get("X-Lark-Request-Nonce"),
		encryptKey,
		body,
		r.Header.Get("X-Lark-Signature"),
	)
}

func inferFeishuReceiveIDType(receiveID string) string {
	switch {
	case strings.HasPrefix(receiveID, "ou_"):
		return "open_id"
	case strings.HasPrefix(receiveID, "on_"):
		return "union_id"
	case strings.HasPrefix(receiveID, "oc_"):
		return "chat_id"
	case strings.Contains(receiveID, "@"):
		return "email"
	default:
		return "chat_id"
	}
}

func isFeishuTokenExpiredCode(code int) bool {
	return code == 99991663 || code == 99991661 || code == 99991668
}
