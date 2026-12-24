package channels

import (
	"bytes"
	"context"
	"crypto/sha1"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
)

const (
	defaultWeComAPIBase     = "https://qyapi.weixin.qq.com"
	wecomTokenRefreshMargin = 60 * time.Second
)

// ErrWeComSignatureInvalid is returned when WeCom callback `msg_signature` SHA1 verification fails.
var ErrWeComSignatureInvalid = errors.New("channels: invalid wecom msg_signature")

var _ WeComTransport = (*HTTPWeComTransport)(nil)

// HTTPWeComTransport is the production Enterprise WeChat (WeCom) HTTP API transport implementing
// WeComTransport with thread-safe `gettoken` caching, `/cgi-bin/message/send` app & template_card
// delivery, `/cgi-bin/message/update_template_card`, and `msg_signature` SHA1 callback verification.
type HTTPWeComTransport struct {
	cfg        WeComConfig
	httpClient *http.Client
	netPolicy  netsec.Policy
	nowFn      func() time.Time

	tokenMu        sync.Mutex
	cachedToken    string
	tokenExpiresAt time.Time
}

// NewHTTPWeComTransport constructs a production WeCom HTTP transport with access_token caching.
func NewHTTPWeComTransport(cfg WeComConfig, client *http.Client) *HTTPWeComTransport {
	if strings.TrimSpace(cfg.APIBaseURL) == "" {
		cfg.APIBaseURL = defaultWeComAPIBase
	}
	policy := netsec.Policy{DisableProxy: true}
	if client == nil {
		client = netsec.NewSafeHTTPClient(policy, 15*time.Second)
	} else {
		policy = netsec.Policy{AllowLoopback: true, AllowPrivateLAN: true, DisableProxy: true}
	}
	return &HTTPWeComTransport{
		cfg:        cfg,
		httpClient: client,
		netPolicy:  policy,
		nowFn:      func() time.Time { return time.Now().UTC() },
	}
}

func newHTTPWeComTransportWithPolicy(cfg WeComConfig, policy netsec.Policy) *HTTPWeComTransport {
	if strings.TrimSpace(cfg.APIBaseURL) == "" {
		cfg.APIBaseURL = defaultWeComAPIBase
	}
	policy.DisableProxy = true
	return &HTTPWeComTransport{
		cfg:        cfg,
		httpClient: netsec.NewSafeHTTPClient(policy, 15*time.Second),
		netPolicy:  policy,
		nowFn:      func() time.Time { return time.Now().UTC() },
	}
}

// SetClock overrides the clock used for access_token cache expiration (intended for deterministic tests).
func (t *HTTPWeComTransport) SetClock(nowFn func() time.Time) {
	if nowFn != nil {
		t.tokenMu.Lock()
		t.nowFn = nowFn
		t.tokenMu.Unlock()
	}
}

// InvalidateToken clears the cached WeCom access_token so the next call refreshes it.
func (t *HTTPWeComTransport) InvalidateToken() {
	t.tokenMu.Lock()
	t.cachedToken = ""
	t.tokenExpiresAt = time.Time{}
	t.tokenMu.Unlock()
}

func (t *HTTPWeComTransport) apiURL(subpath string) string {
	base := strings.TrimRight(strings.TrimSpace(t.cfg.APIBaseURL), "/")
	if base == "" {
		base = defaultWeComAPIBase
	}
	return base + "/" + strings.TrimPrefix(subpath, "/")
}

// AccessToken fetches and caches a WeCom corp access_token via `GET /cgi-bin/gettoken`.
func (t *HTTPWeComTransport) AccessToken(ctx context.Context) (string, error) {
	t.tokenMu.Lock()
	defer t.tokenMu.Unlock()

	now := t.nowFn()
	if t.cachedToken != "" && now.Add(wecomTokenRefreshMargin).Before(t.tokenExpiresAt) {
		return t.cachedToken, nil
	}
	if err := t.cfg.Validate(); err != nil {
		return "", err
	}

	q := url.Values{}
	q.Set("corpid", t.cfg.CorpID)
	q.Set("corpsecret", t.cfg.Secret)
	endpoint := t.apiURL("cgi-bin/gettoken") + "?" + q.Encode()
	if _, err := t.netPolicy.ValidateURL(endpoint); err != nil {
		return "", fmt.Errorf("wecom: unsafe api_base_url: %w", err)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return "", err
	}

	resp, err := t.httpClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("wecom: gettoken request: %w", err)
	}
	defer resp.Body.Close()

	var out struct {
		ErrCode     int    `json:"errcode"`
		ErrMsg      string `json:"errmsg"`
		AccessToken string `json:"access_token"`
		ExpiresIn   int64  `json:"expires_in"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&out); err != nil {
		return "", fmt.Errorf("wecom: decode gettoken response: %w", err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 || out.ErrCode != 0 || out.AccessToken == "" {
		return "", fmt.Errorf("wecom: gettoken failed (http=%d errcode=%d errmsg=%s)", resp.StatusCode, out.ErrCode, out.ErrMsg)
	}

	ttl := time.Duration(out.ExpiresIn) * time.Second
	if ttl <= 0 {
		ttl = 7200 * time.Second
	}
	t.cachedToken = out.AccessToken
	t.tokenExpiresAt = now.Add(ttl)
	return t.cachedToken, nil
}

// TestConnection verifies WeCom corp credentials via `/cgi-bin/gettoken`.
func (t *HTTPWeComTransport) TestConnection(ctx context.Context) error {
	_, err := t.AccessToken(ctx)
	return err
}

// SendTemplateCard sends an interactive template_card message via `POST /cgi-bin/message/send`.
func (t *HTTPWeComTransport) SendTemplateCard(ctx context.Context, target string, cardJSON json.RawMessage) (string, error) {
	var cardObj any
	if err := json.Unmarshal(cardJSON, &cardObj); err != nil {
		return "", fmt.Errorf("%w: invalid wecom template_card JSON: %v", ErrInvalidInput, err)
	}
	return t.SendAppMessage(ctx, target, "template_card", map[string]any{
		"template_card": cardObj,
	})
}

// SendAppMessage sends an application message (`text`, `markdown`, `textcard`, `template_card`, etc.)
// via `POST /cgi-bin/message/send?access_token=...`.
func (t *HTTPWeComTransport) SendAppMessage(ctx context.Context, target, msgType string, extraFields map[string]any) (string, error) {
	target = strings.TrimSpace(target)
	if target == "" {
		target = strings.TrimSpace(t.cfg.DefaultTarget)
	}
	if target == "" {
		target = "@all"
	}

	bodyMap := map[string]any{
		"msgtype": msgType,
	}
	if agentID, err := strconv.Atoi(strings.TrimSpace(t.cfg.AgentID)); err == nil && agentID > 0 {
		bodyMap["agentid"] = agentID
	}
	switch {
	case strings.HasPrefix(target, "party:"):
		bodyMap["toparty"] = strings.TrimPrefix(target, "party:")
	case strings.HasPrefix(target, "tag:"):
		bodyMap["totag"] = strings.TrimPrefix(target, "tag:")
	default:
		bodyMap["touser"] = target
	}
	for k, v := range extraFields {
		bodyMap[k] = v
	}

	rawBody, err := json.Marshal(bodyMap)
	if err != nil {
		return "", err
	}

	for attempt := 0; attempt < 2; attempt++ {
		token, err := t.AccessToken(ctx)
		if err != nil {
			return "", err
		}
		endpoint := t.apiURL("cgi-bin/message/send") + "?access_token=" + url.QueryEscape(token)
		if _, err := t.netPolicy.ValidateURL(endpoint); err != nil {
			return "", fmt.Errorf("wecom: unsafe api_base_url: %w", err)
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(rawBody))
		if err != nil {
			return "", err
		}
		req.Header.Set("Content-Type", "application/json; charset=utf-8")

		resp, err := t.httpClient.Do(req)
		if err != nil {
			return "", fmt.Errorf("wecom: message/send: %w", err)
		}
		var out struct {
			ErrCode      int    `json:"errcode"`
			ErrMsg       string `json:"errmsg"`
			MsgID        string `json:"msgid"`
			ResponseCode string `json:"response_code"`
		}
		decErr := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&out)
		_ = resp.Body.Close()

		if decErr != nil {
			return "", fmt.Errorf("wecom: decode message/send response (http=%d): %w", resp.StatusCode, decErr)
		}
		if isWeComTokenExpiredCode(out.ErrCode) && attempt == 0 {
			t.InvalidateToken()
			continue
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 || out.ErrCode != 0 {
			return "", fmt.Errorf("wecom: message/send failed (http=%d errcode=%d errmsg=%s)", resp.StatusCode, out.ErrCode, out.ErrMsg)
		}
		return firstNonEmpty(out.MsgID, out.ResponseCode), nil
	}
	return "", errors.New("wecom: message/send failed after token refresh retry")
}

// UpdateTemplateCard updates an existing template card via `POST /cgi-bin/message/update_template_card`.
func (t *HTTPWeComTransport) UpdateTemplateCard(ctx context.Context, responseCode string, cardJSON json.RawMessage) error {
	responseCode = strings.TrimSpace(responseCode)
	if responseCode == "" {
		return fmt.Errorf("%w: wecom response_code/msgID is required", ErrInvalidInput)
	}
	var cardObj any
	if err := json.Unmarshal(cardJSON, &cardObj); err != nil {
		return fmt.Errorf("%w: invalid wecom template_card JSON: %v", ErrInvalidInput, err)
	}

	bodyMap := map[string]any{
		"response_code": responseCode,
		"template_card": cardObj,
	}
	if agentID, err := strconv.Atoi(strings.TrimSpace(t.cfg.AgentID)); err == nil && agentID > 0 {
		bodyMap["agentid"] = agentID
	}
	rawBody, err := json.Marshal(bodyMap)
	if err != nil {
		return err
	}

	for attempt := 0; attempt < 2; attempt++ {
		token, err := t.AccessToken(ctx)
		if err != nil {
			return err
		}
		endpoint := t.apiURL("cgi-bin/message/update_template_card") + "?access_token=" + url.QueryEscape(token)
		if _, err := t.netPolicy.ValidateURL(endpoint); err != nil {
			return fmt.Errorf("wecom: unsafe api_base_url: %w", err)
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(rawBody))
		if err != nil {
			return err
		}
		req.Header.Set("Content-Type", "application/json; charset=utf-8")

		resp, err := t.httpClient.Do(req)
		if err != nil {
			return fmt.Errorf("wecom: update_template_card: %w", err)
		}
		var out struct {
			ErrCode int    `json:"errcode"`
			ErrMsg  string `json:"errmsg"`
		}
		decErr := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&out)
		_ = resp.Body.Close()

		if decErr != nil {
			return fmt.Errorf("wecom: decode update_template_card response: %w", decErr)
		}
		if isWeComTokenExpiredCode(out.ErrCode) && attempt == 0 {
			t.InvalidateToken()
			continue
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 || out.ErrCode != 0 {
			return fmt.Errorf("wecom: update_template_card failed (http=%d errcode=%d errmsg=%s)", resp.StatusCode, out.ErrCode, out.ErrMsg)
		}
		return nil
	}
	return errors.New("wecom: update_template_card failed after token refresh retry")
}

// VerifyCallbackSignature verifies a WeCom callback `msg_signature` using this transport's Token.
func (t *HTTPWeComTransport) VerifyCallbackSignature(timestamp, nonce, encrypt, msgSignature string) error {
	return VerifyWeComSignature(t.cfg.Token, timestamp, nonce, encrypt, msgSignature)
}

// ComputeWeComSignature computes the official Enterprise WeChat callback `msg_signature`:
//
//	hex(SHA1(strings.Join(sorted([token, timestamp, nonce, encrypt]), "")))
//
// When encrypt is empty (e.g. URL verification without body), it sorts [token, timestamp, nonce].
func ComputeWeComSignature(token, timestamp, nonce, encrypt string) string {
	parts := []string{token, timestamp, nonce}
	if encrypt != "" {
		parts = append(parts, encrypt)
	}
	sort.Strings(parts)
	sum := sha1.Sum([]byte(strings.Join(parts, "")))
	return hex.EncodeToString(sum[:])
}

// VerifyWeComSignature validates the Enterprise WeChat `msg_signature` SHA1 digest in constant time.
func VerifyWeComSignature(token, timestamp, nonce, encrypt, msgSignature string) error {
	if strings.TrimSpace(token) == "" {
		return fmt.Errorf("%w: callback token is required", ErrWeComSignatureInvalid)
	}
	sig := strings.ToLower(strings.TrimSpace(msgSignature))
	if sig == "" || strings.TrimSpace(timestamp) == "" || strings.TrimSpace(nonce) == "" {
		return fmt.Errorf("%w: missing timestamp, nonce, or msg_signature", ErrWeComSignatureInvalid)
	}
	expected := ComputeWeComSignature(token, timestamp, nonce, encrypt)
	if subtle.ConstantTimeCompare([]byte(sig), []byte(expected)) != 1 {
		return fmt.Errorf("%w: msg_signature mismatch", ErrWeComSignatureInvalid)
	}
	return nil
}

func isWeComTokenExpiredCode(errCode int) bool {
	return errCode == 40014 || errCode == 42001 || errCode == 40001
}
