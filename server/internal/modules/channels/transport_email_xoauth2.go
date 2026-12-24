package channels

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"net/smtp"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
)

const (
	defaultGmailOAuthTokenURL     = "https://oauth2.googleapis.com/token"
	defaultM365OAuthTokenURLTmpl  = "https://login.microsoftonline.com/%s/oauth2/v2.0/token"
	emailOAuthTokenRefreshMargin  = 60 * time.Second
)

// ErrXOAUTH2AuthFailed is returned when RFC 7628 / XOAUTH2 SASL authentication or token refresh fails.
var ErrXOAUTH2AuthFailed = errors.New("channels: email XOAUTH2 authentication failed")

// ============================================================================
// 1. RFC 7628 / Gmail / Microsoft 365 SASL XOAUTH2 Encoder & net/smtp.Auth
// ============================================================================

// EncodeXOAUTH2InitialResponse builds the RFC 7628 / Gmail / Microsoft 365 SASL XOAUTH2
// Base64 payload: base64("user=<email>\x01auth=Bearer <token>\x01\x01").
func EncodeXOAUTH2InitialResponse(email, accessToken string) string {
	return BuildXOAUTH2String(email, accessToken)
}

// DecodeXOAUTH2InitialResponse decodes and validates a Base64-encoded SASL XOAUTH2 initial response.
func DecodeXOAUTH2InitialResponse(encoded string) (email, accessToken string, err error) {
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(encoded))
	if err != nil {
		return "", "", fmt.Errorf("%w: invalid base64 payload: %v", ErrXOAUTH2AuthFailed, err)
	}
	s := string(raw)
	if !strings.HasSuffix(s, "\x01\x01") {
		return "", "", fmt.Errorf("%w: missing trailing SOH SOH terminator", ErrXOAUTH2AuthFailed)
	}
	trimmed := strings.TrimSuffix(s, "\x01\x01")
	parts := strings.Split(trimmed, "\x01")
	for _, p := range parts {
		if strings.HasPrefix(p, "user=") {
			email = strings.TrimPrefix(p, "user=")
		} else if strings.HasPrefix(p, "auth=Bearer ") {
			accessToken = strings.TrimPrefix(p, "auth=Bearer ")
		}
	}
	if email == "" || accessToken == "" {
		return "", "", fmt.Errorf("%w: missing user or Bearer token in XOAUTH2 payload", ErrXOAUTH2AuthFailed)
	}
	return email, accessToken, nil
}

type xoauth2SMTPAuth struct {
	email          string
	accessToken    string
	allowUnsecured bool
}

// NewXOAUTH2SMTPAuth returns a standard library `net/smtp.Auth` implementing SASL `AUTH XOAUTH2`
// (`user=<email>\x01auth=Bearer <token>\x01\x01`). By default it enforces TLS unless allowInsecure is true.
func NewXOAUTH2SMTPAuth(email, accessToken string, allowInsecure bool) smtp.Auth {
	return &xoauth2SMTPAuth{
		email:          strings.TrimSpace(email),
		accessToken:    strings.TrimSpace(accessToken),
		allowUnsecured: allowInsecure,
	}
}

func (a *xoauth2SMTPAuth) Start(server *smtp.ServerInfo) (string, []byte, error) {
	if server == nil {
		return "", nil, fmt.Errorf("%w: nil SMTP server info", ErrXOAUTH2AuthFailed)
	}
	if !server.TLS && !a.allowUnsecured {
		return "", nil, fmt.Errorf("%w: refusing XOAUTH2 over unencrypted SMTP connection", ErrXOAUTH2AuthFailed)
	}
	if a.email == "" || a.accessToken == "" {
		return "", nil, fmt.Errorf("%w: email and access_token are required", ErrXOAUTH2AuthFailed)
	}
	// net/smtp automatically Base64-encodes the returned byte slice as `AUTH XOAUTH2 <base64>`.
	initial := []byte(fmt.Sprintf("user=%s\x01auth=Bearer %s\x01\x01", a.email, a.accessToken))
	return "XOAUTH2", initial, nil
}

func (a *xoauth2SMTPAuth) Next(fromServer []byte, more bool) ([]byte, error) {
	if more {
		return nil, fmt.Errorf("%w: server challenge/error: %s", ErrXOAUTH2AuthFailed, strings.TrimSpace(string(fromServer)))
	}
	return nil, nil
}

// ============================================================================
// 2. OAuth2 Refresh Token Exchanger (Gmail & Microsoft 365)
// ============================================================================

// XOAUTH2TokenConfig configures OAuth2 refresh_token exchange for Gmail / Microsoft 365 / custom IdP.
type XOAUTH2TokenConfig struct {
	ProviderPreset    string
	TenantID          string
	TokenURL          string
	ClientID          string
	ClientSecret      string
	RefreshToken      string
	StaticAccessToken string
	Scopes            []string
	HTTPClient        *http.Client
	NetPolicy         *netsec.Policy
	Now               func() time.Time
}

// OAuth2TokenSource exchanges and caches OAuth2 Bearer access tokens using refresh_token grants.
type OAuth2TokenSource struct {
	cfg        XOAUTH2TokenConfig
	tokenURL   string
	httpClient *http.Client
	netPolicy  netsec.Policy
	nowFn      func() time.Time

	mu        sync.Mutex
	cached    string
	expiresAt time.Time
}

// NewOAuth2TokenSource constructs a thread-safe OAuth2 refresh_token source for email XOAUTH2.
func NewOAuth2TokenSource(cfg XOAUTH2TokenConfig) (*OAuth2TokenSource, error) {
	tokenURL := strings.TrimSpace(cfg.TokenURL)
	if tokenURL == "" {
		switch strings.ToLower(strings.TrimSpace(cfg.ProviderPreset)) {
		case "microsoft365", "m365", "outlook":
			tenant := strings.TrimSpace(cfg.TenantID)
			if tenant == "" {
				tenant = "common"
			}
			tokenURL = fmt.Sprintf(defaultM365OAuthTokenURLTmpl, url.PathEscape(tenant))
		default:
			tokenURL = defaultGmailOAuthTokenURL
		}
	}

	hasRefresh := strings.TrimSpace(cfg.ClientID) != "" && strings.TrimSpace(cfg.RefreshToken) != ""
	hasStatic := strings.TrimSpace(cfg.StaticAccessToken) != ""
	if !hasRefresh && !hasStatic {
		return nil, fmt.Errorf("%w: requires (client_id + refresh_token) or static access_token", ErrXOAUTH2AuthFailed)
	}

	policy := netsec.Policy{DisableProxy: true}
	if cfg.NetPolicy != nil {
		policy = *cfg.NetPolicy
		policy.DisableProxy = true
	} else if cfg.HTTPClient != nil {
		policy = netsec.Policy{AllowLoopback: true, AllowPrivateLAN: true, DisableProxy: true}
	}
	if _, err := policy.ValidateURL(tokenURL); err != nil {
		return nil, fmt.Errorf("%w: unsafe token_url: %w", ErrXOAUTH2AuthFailed, err)
	}

	client := cfg.HTTPClient
	if client == nil {
		client = netsec.NewSafeHTTPClient(policy, 15*time.Second)
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}

	ts := &OAuth2TokenSource{
		cfg:        cfg,
		tokenURL:   tokenURL,
		httpClient: client,
		netPolicy:  policy,
		nowFn:      nowFn,
	}
	if hasStatic && !hasRefresh {
		ts.cached = strings.TrimSpace(cfg.StaticAccessToken)
		ts.expiresAt = nowFn().Add(365 * 24 * time.Hour)
	}
	return ts, nil
}

// Token returns a valid OAuth2 access_token, refreshing via refresh_token when near expiry.
func (s *OAuth2TokenSource) Token(ctx context.Context) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	now := s.nowFn()
	if s.cached != "" && now.Add(emailOAuthTokenRefreshMargin).Before(s.expiresAt) {
		return s.cached, nil
	}
	if strings.TrimSpace(s.cfg.RefreshToken) == "" {
		if s.cached != "" {
			return s.cached, nil
		}
		return "", fmt.Errorf("%w: refresh_token is empty", ErrXOAUTH2AuthFailed)
	}

	form := url.Values{}
	form.Set("grant_type", "refresh_token")
	form.Set("client_id", s.cfg.ClientID)
	if strings.TrimSpace(s.cfg.ClientSecret) != "" {
		form.Set("client_secret", s.cfg.ClientSecret)
	}
	form.Set("refresh_token", s.cfg.RefreshToken)
	if len(s.cfg.Scopes) > 0 {
		form.Set("scope", strings.Join(s.cfg.Scopes, " "))
	}

	if _, err := s.netPolicy.ValidateURL(s.tokenURL); err != nil {
		return "", fmt.Errorf("%w: unsafe token_url: %w", ErrXOAUTH2AuthFailed, err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, s.tokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")

	resp, err := s.httpClient.Do(req)
	if err != nil {
		return "", fmt.Errorf("%w: refresh token request: %v", ErrXOAUTH2AuthFailed, err)
	}
	defer resp.Body.Close()

	var out struct {
		AccessToken      string `json:"access_token"`
		ExpiresIn        int64  `json:"expires_in"`
		TokenType        string `json:"token_type"`
		Error            string `json:"error"`
		ErrorDescription string `json:"error_description"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&out); err != nil {
		return "", fmt.Errorf("%w: decode token response: %v", ErrXOAUTH2AuthFailed, err)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 || out.AccessToken == "" {
		return "", fmt.Errorf("%w: token endpoint HTTP %d (error=%s)", ErrXOAUTH2AuthFailed, resp.StatusCode, out.Error)
	}

	ttl := time.Duration(out.ExpiresIn) * time.Second
	if ttl <= 0 {
		ttl = 3600 * time.Second
	}
	s.cached = out.AccessToken
	s.expiresAt = now.Add(ttl)
	return s.cached, nil
}

// Invalidate clears the cached OAuth2 access token.
func (s *OAuth2TokenSource) Invalidate() {
	s.mu.Lock()
	s.cached = ""
	s.expiresAt = time.Time{}
	s.mu.Unlock()
}

// ============================================================================
// 3. Real TLS SMTP + AUTH XOAUTH2 EmailTransport
// ============================================================================

// XOAUTH2EmailOptions configures optional transport hooks (custom token URL, TLS config, dialer, etc.).
type XOAUTH2EmailOptions struct {
	TokenURL           string
	TenantID           string
	Scopes             []string
	HTTPClient         *http.Client
	TLSConfig          *tls.Config
	DialContext        func(ctx context.Context, network, addr string) (net.Conn, error)
	ImplicitTLS        bool
	AllowInsecureAuth  bool
	LocalEHLO         string
	Now               func() time.Time
}

var _ EmailTransport = (*XOAUTH2EmailTransport)(nil)

// XOAUTH2EmailTransport implements EmailTransport with real TLS SMTP (`EHLO` / `STARTTLS` / `AUTH XOAUTH2`)
// and automatic OAuth2 `refresh_token` token exchange for Gmail and Microsoft 365.
type XOAUTH2EmailTransport struct {
	cfg         EmailConfig
	opts        XOAUTH2EmailOptions
	tokenSource *OAuth2TokenSource
	nowFn       func() time.Time
}

// NewXOAUTH2EmailTransport validates cfg and constructs a production SMTP XOAUTH2/PLAIN transport.
func NewXOAUTH2EmailTransport(cfg EmailConfig, opts XOAUTH2EmailOptions) (*XOAUTH2EmailTransport, error) {
	cfg.ApplyPresets()
	if err := cfg.Validate(); err != nil {
		return nil, err
	}
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}

	var ts *OAuth2TokenSource
	if cfg.Driver == DriverEmailOAuth2 {
		var err error
		ts, err = NewOAuth2TokenSource(XOAUTH2TokenConfig{
			ProviderPreset:    cfg.ProviderPreset,
			TenantID:          opts.TenantID,
			TokenURL:          opts.TokenURL,
			ClientID:          cfg.OAuthClientID,
			ClientSecret:      cfg.OAuthClientSecret,
			RefreshToken:      cfg.OAuthRefreshToken,
			StaticAccessToken: cfg.OAuthAccessToken,
			Scopes:            opts.Scopes,
			HTTPClient:        opts.HTTPClient,
			Now:               nowFn,
		})
		if err != nil {
			return nil, err
		}
	}

	return &XOAUTH2EmailTransport{
		cfg:         cfg,
		opts:        opts,
		tokenSource: ts,
		nowFn:       nowFn,
	}, nil
}

// TokenSource exposes the underlying OAuth2TokenSource (nil for password-based SMTP).
func (t *XOAUTH2EmailTransport) TokenSource() *OAuth2TokenSource {
	return t.tokenSource
}

// TestConnection performs a real SMTP `EHLO` -> `STARTTLS` -> `AUTH XOAUTH2` (or `PLAIN`) -> `NOOP` -> `QUIT` handshake.
func (t *XOAUTH2EmailTransport) TestConnection(ctx context.Context) error {
	client, err := t.dialAndAuthenticateSMTP(ctx)
	if err != nil {
		return err
	}
	defer client.Close()

	if err := client.Noop(); err != nil {
		return fmt.Errorf("smtp noop failed: %w", err)
	}
	return client.Quit()
}

// SendMail connects to the SMTP server via TLS (`STARTTLS` or implicit TLS), authenticates using
// `AUTH XOAUTH2` (or `PLAIN`), and delivers an RFC 5322 `multipart/alternative` email.
func (t *XOAUTH2EmailTransport) SendMail(ctx context.Context, to, subject, plainBody, htmlBody string) (string, error) {
	to = strings.TrimSpace(to)
	if to == "" {
		to = strings.TrimSpace(t.cfg.DefaultRecipient)
	}
	if to == "" {
		return "", fmt.Errorf("%w: recipient email is required", ErrInvalidInput)
	}
	from := strings.TrimSpace(t.cfg.FromAddress)
	if from == "" {
		from = strings.TrimSpace(t.cfg.Username)
	}

	msgID := generateEmailMessageID(from)
	rawMsg := buildMultipartEmailMessage(from, to, subject, msgID, plainBody, htmlBody, t.nowFn())

	client, err := t.dialAndAuthenticateSMTP(ctx)
	if err != nil {
		return "", err
	}
	defer client.Close()

	if err := client.Mail(from); err != nil {
		return "", fmt.Errorf("smtp MAIL FROM failed: %w", err)
	}
	if err := client.Rcpt(to); err != nil {
		return "", fmt.Errorf("smtp RCPT TO failed: %w", err)
	}
	w, err := client.Data()
	if err != nil {
		return "", fmt.Errorf("smtp DATA failed: %w", err)
	}
	if _, err := w.Write(rawMsg); err != nil {
		_ = w.Close()
		return "", fmt.Errorf("smtp write message failed: %w", err)
	}
	if err := w.Close(); err != nil {
		return "", fmt.Errorf("smtp finalize DATA failed: %w", err)
	}
	_ = client.Quit()
	return msgID, nil
}

func (t *XOAUTH2EmailTransport) dialAndAuthenticateSMTP(ctx context.Context) (*smtp.Client, error) {
	addr := net.JoinHostPort(t.cfg.SMTPHost, strconv.Itoa(t.cfg.SMTPPort))

	dialFn := t.opts.DialContext
	if dialFn == nil {
		d := &net.Dialer{Timeout: 15 * time.Second}
		dialFn = d.DialContext
	}

	tlsCfg := t.effectiveTLSConfig()
	useImplicitTLS := t.opts.ImplicitTLS || t.cfg.SMTPPort == 465

	var conn net.Conn
	var err error
	if useImplicitTLS {
		rawConn, dialErr := dialFn(ctx, "tcp", addr)
		if dialErr != nil {
			return nil, fmt.Errorf("smtp dial %s: %w", addr, dialErr)
		}
		tlsConn := tls.Client(rawConn, tlsCfg)
		if hsErr := tlsConn.HandshakeContext(ctx); hsErr != nil {
			_ = rawConn.Close()
			return nil, fmt.Errorf("smtp implicit TLS handshake: %w", hsErr)
		}
		conn = tlsConn
	} else {
		conn, err = dialFn(ctx, "tcp", addr)
		if err != nil {
			return nil, fmt.Errorf("smtp dial %s: %w", addr, err)
		}
	}

	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}

	client, err := smtp.NewClient(conn, t.cfg.SMTPHost)
	if err != nil {
		_ = conn.Close()
		return nil, fmt.Errorf("smtp new client: %w", err)
	}

	ehloName := strings.TrimSpace(t.opts.LocalEHLO)
	if ehloName == "" {
		ehloName = "fdbase.local"
	}
	if err := client.Hello(ehloName); err != nil {
		_ = client.Close()
		return nil, fmt.Errorf("smtp EHLO failed: %w", err)
	}

	if !useImplicitTLS {
		if ok, _ := client.Extension("STARTTLS"); ok {
			if err := client.StartTLS(tlsCfg); err != nil {
				_ = client.Close()
				return nil, fmt.Errorf("smtp STARTTLS failed: %w", err)
			}
		} else if !t.opts.AllowInsecureAuth {
			_ = client.Close()
			return nil, fmt.Errorf("%w: SMTP server %s does not advertise STARTTLS", ErrXOAUTH2AuthFailed, addr)
		}
	}

	var auth smtp.Auth
	if t.cfg.Driver == DriverEmailOAuth2 {
		token, tokErr := t.tokenSource.Token(ctx)
		if tokErr != nil {
			_ = client.Close()
			return nil, tokErr
		}
		auth = NewXOAUTH2SMTPAuth(t.cfg.Username, token, t.opts.AllowInsecureAuth)
	} else {
		auth = smtp.PlainAuth("", t.cfg.Username, t.cfg.Password, t.cfg.SMTPHost)
	}

	if err := client.Auth(auth); err != nil {
		_ = client.Close()
		return nil, fmt.Errorf("%w: %v", ErrXOAUTH2AuthFailed, err)
	}

	return client, nil
}

func (t *XOAUTH2EmailTransport) effectiveTLSConfig() *tls.Config {
	if t.opts.TLSConfig != nil {
		cloned := t.opts.TLSConfig.Clone()
		if cloned.ServerName == "" {
			cloned.ServerName = t.cfg.SMTPHost
		}
		return cloned
	}
	return &tls.Config{
		ServerName: t.cfg.SMTPHost,
		MinVersion: tls.VersionTLS12,
	}
}

func generateEmailMessageID(from string) string {
	var rnd [12]byte
	_, _ = rand.Read(rnd[:])
	domain := "fdbase.local"
	if _, after, ok := strings.Cut(from, "@"); ok && strings.TrimSpace(after) != "" {
		domain = strings.TrimSpace(after)
	}
	return fmt.Sprintf("<%s.%d@%s>", hex.EncodeToString(rnd[:]), time.Now().UTC().UnixNano(), domain)
}

func buildMultipartEmailMessage(from, to, subject, messageID, plainBody, htmlBody string, now time.Time) []byte {
	var rnd [8]byte
	_, _ = rand.Read(rnd[:])
	boundary := "fdbase-" + hex.EncodeToString(rnd[:])

	var b bytes.Buffer
	fmt.Fprintf(&b, "From: %s\r\n", from)
	fmt.Fprintf(&b, "To: %s\r\n", to)
	fmt.Fprintf(&b, "Subject: %s\r\n", mime.QEncoding.Encode("utf-8", subject))
	fmt.Fprintf(&b, "Date: %s\r\n", now.UTC().Format(time.RFC1123Z))
	fmt.Fprintf(&b, "Message-ID: %s\r\n", messageID)
	fmt.Fprintf(&b, "MIME-Version: 1.0\r\n")

	if strings.TrimSpace(htmlBody) == "" {
		fmt.Fprintf(&b, "Content-Type: text/plain; charset=utf-8\r\n\r\n")
		b.WriteString(plainBody)
		b.WriteString("\r\n")
		return b.Bytes()
	}

	fmt.Fprintf(&b, "Content-Type: multipart/alternative; boundary=%q\r\n\r\n", boundary)
	fmt.Fprintf(&b, "--%s\r\n", boundary)
	fmt.Fprintf(&b, "Content-Type: text/plain; charset=utf-8\r\n\r\n")
	b.WriteString(plainBody)
	b.WriteString("\r\n")
	fmt.Fprintf(&b, "--%s\r\n", boundary)
	fmt.Fprintf(&b, "Content-Type: text/html; charset=utf-8\r\n\r\n")
	b.WriteString(htmlBody)
	b.WriteString("\r\n")
	fmt.Fprintf(&b, "--%s--\r\n", boundary)
	return b.Bytes()
}
