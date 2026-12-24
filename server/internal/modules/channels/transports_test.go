package channels

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/smtp"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestFeishuAPITransport_TokenCache_Retry_SendCard_AndSignatureVerify(t *testing.T) {
	var (
		tokenFetches atomic.Int32
		sendCalls    atomic.Int32
		lastRecvType string
		lastAuth     string
		mu           sync.Mutex
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/open-apis/auth/v3/tenant_access_token/internal":
			n := tokenFetches.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code":                0,
				"msg":                 "ok",
				"tenant_access_token": fmt.Sprintf("t-feishu-%d", n),
				"expire":              7200,
			})
		case "/open-apis/im/v1/messages":
			call := sendCalls.Add(1)
			mu.Lock()
			lastRecvType = r.URL.Query().Get("receive_id_type")
			lastAuth = r.Header.Get("Authorization")
			mu.Unlock()
			// Simulate expired token on the 2nd send call to verify automatic cache invalidation + retry.
			if call == 2 && r.Header.Get("Authorization") == "Bearer t-feishu-1" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"code": 99991663,
					"msg":  "tenant access token invalid",
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"code": 0,
				"msg":  "success",
				"data": map[string]any{"message_id": fmt.Sprintf("om_card_%d", call)},
			})
		case "/open-apis/im/v1/messages/om_card_1":
			if r.Method != http.MethodPatch {
				http.Error(w, "expected PATCH", http.StatusMethodNotAllowed)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"code": 0, "msg": "ok"})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	cfg := FeishuConfig{
		AppID:      "cli_a123",
		AppSecret:  "sec_b456",
		EncryptKey: "feishu-encrypt-key-secret",
		APIBaseURL: srv.URL + "/open-apis",
	}
	tr := NewFeishuAPITransport(cfg, srv.Client())

	ctx := context.Background()
	// 1. TestConnection + cached token reuse.
	if err := tr.TestConnection(ctx); err != nil {
		t.Fatalf("Feishu TestConnection failed: %v", err)
	}
	msgID, err := tr.SendInteractiveCard(ctx, "oc_chat_100", json.RawMessage(`{"header":{"title":{"content":"Approval"}}}`))
	if err != nil || msgID != "om_card_1" {
		t.Fatalf("SendInteractiveCard failed: msgID=%q err=%v", msgID, err)
	}
	if got := tokenFetches.Load(); got != 1 {
		t.Fatalf("expected 1 cached token fetch, got %d", got)
	}
	mu.Lock()
	if lastRecvType != "chat_id" || lastAuth != "Bearer t-feishu-1" {
		mu.Unlock()
		t.Fatalf("unexpected receive_id_type=%q auth=%q", lastRecvType, lastAuth)
	}
	mu.Unlock()

	// 2. PatchInteractiveCard still reuses cached token.
	if err := tr.PatchInteractiveCard(ctx, "om_card_1", json.RawMessage(`{"header":{"title":{"content":"Approved"}}}`)); err != nil {
		t.Fatalf("PatchInteractiveCard failed: %v", err)
	}
	if got := tokenFetches.Load(); got != 1 {
		t.Fatalf("expected still 1 cached token fetch after patch, got %d", got)
	}

	// 3. Second send triggers 99991663 -> automatic token refresh + retry succeeds with t-feishu-2 & open_id!
	msgID2, err := tr.SendInteractiveCard(ctx, "ou_user_42", json.RawMessage(`{"header":{"title":{"content":"Retry"}}}`))
	if err != nil || msgID2 == "" {
		t.Fatalf("SendInteractiveCard retry failed: msgID=%q err=%v", msgID2, err)
	}
	if got := tokenFetches.Load(); got != 2 {
		t.Fatalf("expected 2 token fetches after expired retry, got %d", got)
	}
	mu.Lock()
	if lastRecvType != "open_id" || lastAuth != "Bearer t-feishu-2" {
		mu.Unlock()
		t.Fatalf("expected open_id + t-feishu-2 after retry, got recv=%q auth=%q", lastRecvType, lastAuth)
	}
	mu.Unlock()

	// 4. Verify X-Lark-Signature SHA256 verification.
	ts := "1765958400"
	nonce := "nonce-xyz-9"
	body := []byte(`{"header":{"event_id":"ev-1","event_type":"im.message.receive_v1"}}`)
	validSig := ComputeFeishuSignature(ts, nonce, cfg.EncryptKey, body)

	req := httptest.NewRequest(http.MethodPost, "/webhooks/feishu", nil)
	req.Header.Set("X-Lark-Request-Timestamp", ts)
	req.Header.Set("X-Lark-Request-Nonce", nonce)
	req.Header.Set("X-Lark-Signature", validSig)

	if err := VerifyFeishuCallbackRequest(req, cfg.EncryptKey, body); err != nil {
		t.Fatalf("expected valid Feishu signature, got %v", err)
	}
	if err := tr.VerifyCallbackSignature(ts, nonce, body, validSig); err != nil {
		t.Fatalf("expected transport VerifyCallbackSignature OK, got %v", err)
	}
	if err := VerifyFeishuSignature(ts, nonce, cfg.EncryptKey, []byte(`{"tampered":true}`), validSig); !errors.Is(err, ErrFeishuSignatureInvalid) {
		t.Fatalf("expected ErrFeishuSignatureInvalid on tampered body, got %v", err)
	}
}

func TestHTTPWeComTransport_TokenCache_Retry_SendCard_AndSignatureVerify(t *testing.T) {
	var (
		tokenFetches atomic.Int32
		sendCalls    atomic.Int32
		lastBody     map[string]any
		mu           sync.Mutex
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cgi-bin/gettoken":
			if r.URL.Query().Get("corpid") != "ww_corp_01" || r.URL.Query().Get("corpsecret") != "wecom_sec_01" {
				_ = json.NewEncoder(w).Encode(map[string]any{"errcode": 40001, "errmsg": "invalid secret"})
				return
			}
			n := tokenFetches.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"errcode":      0,
				"errmsg":       "ok",
				"access_token": fmt.Sprintf("wc-tok-%d", n),
				"expires_in":   7200,
			})
		case "/cgi-bin/message/send":
			call := sendCalls.Add(1)
			tok := r.URL.Query().Get("access_token")
			var payload map[string]any
			_ = json.NewDecoder(r.Body).Decode(&payload)
			mu.Lock()
			lastBody = payload
			mu.Unlock()
			if call == 2 && tok == "wc-tok-1" {
				_ = json.NewEncoder(w).Encode(map[string]any{"errcode": 42001, "errmsg": "access_token expired"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"errcode":       0,
				"errmsg":        "ok",
				"msgid":         fmt.Sprintf("wc_msg_%d", call),
				"response_code": "resp_code_1",
			})
		case "/cgi-bin/message/update_template_card":
			_ = json.NewEncoder(w).Encode(map[string]any{"errcode": 0, "errmsg": "ok"})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	cfg := WeComConfig{
		CorpID:     "ww_corp_01",
		AgentID:    "1000002",
		Secret:     "wecom_sec_01",
		Token:      "wecom-cb-token-777",
		APIBaseURL: srv.URL,
	}
	tr := NewHTTPWeComTransport(cfg, srv.Client())

	ctx := context.Background()
	if err := tr.TestConnection(ctx); err != nil {
		t.Fatalf("WeCom TestConnection failed: %v", err)
	}

	// Send template_card via WeComOpenWSDriver to verify full BuiltinDriver integration.
	drv, err := NewWeComOpenWSDriver(cfg, nil, tr)
	if err != nil {
		t.Fatalf("NewWeComOpenWSDriver failed: %v", err)
	}
	card := &extsdk.AbstractCardIR{
		CardID:       "card-wc-1",
		Title:        "Approve Budget",
		Summary:      "Q4 Cloud Compute",
		FallbackText: "Approve Budget: Q4 Cloud Compute. Reply /批准 AB12CD or /驳回 AB12CD",
		Actions: []extsdk.CardAction{
			{ID: "approve", Label: "Approve", Style: "primary", CallbackToken: "appr:AB12CD"},
		},
	}
	msgID, err := drv.SendCard(ctx, "zhangsan", card)
	if err != nil || msgID != "wc_msg_1" {
		t.Fatalf("WeCom SendCard failed: msgID=%q err=%v", msgID, err)
	}
	if got := tokenFetches.Load(); got != 1 {
		t.Fatalf("expected 1 cached WeCom gettoken call, got %d", got)
	}
	mu.Lock()
	if lastBody["touser"] != "zhangsan" || lastBody["msgtype"] != "template_card" {
		mu.Unlock()
		t.Fatalf("unexpected WeCom send payload: %+v", lastBody)
	}
	mu.Unlock()

	// Trigger expired token retry on 2nd send.
	msgID2, err := tr.SendAppMessage(ctx, "party:3", "text", map[string]any{
		"text": map[string]any{"content": "hello team"},
	})
	if err != nil || msgID2 == "" {
		t.Fatalf("WeCom retry SendAppMessage failed: msgID=%q err=%v", msgID2, err)
	}
	if got := tokenFetches.Load(); got != 2 {
		t.Fatalf("expected 2 gettoken calls after 42001 retry, got %d", got)
	}
	if err := tr.UpdateTemplateCard(ctx, "resp_code_1", json.RawMessage(`{"card_type":"button_interaction"}`)); err != nil {
		t.Fatalf("UpdateTemplateCard failed: %v", err)
	}

	// Verify WeCom msg_signature SHA1 verification.
	ts := "1765958400"
	nonce := "123456"
	enc := "BASE64_ENCRYPTED_XML_BODY"
	sig := ComputeWeComSignature(cfg.Token, ts, nonce, enc)
	if err := tr.VerifyCallbackSignature(ts, nonce, enc, sig); err != nil {
		t.Fatalf("expected valid WeCom msg_signature, got %v", err)
	}
	if err := VerifyWeComSignature(cfg.Token, ts, "tampered-nonce", enc, sig); !errors.Is(err, ErrWeComSignatureInvalid) {
		t.Fatalf("expected ErrWeComSignatureInvalid for tampered nonce, got %v", err)
	}
}

func TestEmailXOAUTH2_Encoding_Refresh_AndRealTLSSMTPHandshake(t *testing.T) {
	// 1. Verify RFC 7628 SASL XOAUTH2 exact encoding & decoding.
	email := "agent@company.com"
	tok := "ya29.a0AfH6SMB_test_token"
	encoded := EncodeXOAUTH2InitialResponse(email, tok)
	decEmail, decTok, err := DecodeXOAUTH2InitialResponse(encoded)
	if err != nil || decEmail != email || decTok != tok {
		t.Fatalf("DecodeXOAUTH2InitialResponse mismatch: email=%q tok=%q err=%v", decEmail, decTok, err)
	}
	if encoded != BuildXOAUTH2String(email, tok) {
		t.Fatalf("EncodeXOAUTH2InitialResponse should match BuildXOAUTH2String")
	}

	// 2. Mock OAuth2 token refresh endpoint (Gmail/M365 refresh_token grant).
	var refreshCalls atomic.Int32
	oauthSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		if r.FormValue("grant_type") != "refresh_token" || r.FormValue("refresh_token") != "rt_email_001" {
			http.Error(w, `{"error":"invalid_grant"}`, http.StatusBadRequest)
			return
		}
		n := refreshCalls.Add(1)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"access_token": fmt.Sprintf("oauth2-mail-token-%d", n),
			"expires_in":   3600,
			"token_type":   "Bearer",
		})
	}))
	defer oauthSrv.Close()

	// 3. Spin up a real in-process TLS SMTP server supporting EHLO + STARTTLS + AUTH XOAUTH2 + DATA.
	serverCert, certPool := generateTestSelfSignedTLS(t, "127.0.0.1")
	smtpServer := startMockSTARTTLSSMTPServer(t, serverCert)
	defer smtpServer.Close()

	host, portStr, err := net.SplitHostPort(smtpServer.Addr())
	if err != nil {
		t.Fatalf("split smtp addr: %v", err)
	}
	var smtpPort int
	_, _ = fmt.Sscanf(portStr, "%d", &smtpPort)

	cfg := EmailConfig{
		Driver:            DriverEmailOAuth2,
		ProviderPreset:    "gmail",
		IMAPHost:          "imap.gmail.com",
		IMAPPort:          993,
		SMTPHost:          host,
		SMTPPort:          smtpPort,
		Username:          email,
		OAuthClientID:     "client-mail-1",
		OAuthClientSecret: "secret-mail-1",
		OAuthRefreshToken: "rt_email_001",
		FromAddress:       email,
		DefaultRecipient:  "approver@company.com",
	}

	transport, err := NewXOAUTH2EmailTransport(cfg, XOAUTH2EmailOptions{
		TokenURL:   oauthSrv.URL,
		HTTPClient: oauthSrv.Client(),
		TLSConfig: &tls.Config{
			RootCAs:    certPool,
			ServerName: "127.0.0.1",
			MinVersion: tls.VersionTLS12,
		},
	})
	if err != nil {
		t.Fatalf("NewXOAUTH2EmailTransport failed: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// 4. TestConnection runs full EHLO -> STARTTLS -> AUTH XOAUTH2 -> NOOP -> QUIT.
	if err := transport.TestConnection(ctx); err != nil {
		t.Fatalf("SMTP XOAUTH2 TestConnection failed: %v", err)
	}

	// 5. SendMail delivers multipart/alternative email through TLS + AUTH XOAUTH2.
	msgID, err := transport.SendMail(ctx, "approver@company.com", "FDBase Approval #42", "Reply /批准 42", "<p>Approve #42</p>")
	if err != nil || !strings.HasPrefix(msgID, "<") {
		t.Fatalf("SMTP XOAUTH2 SendMail failed: msgID=%q err=%v", msgID, err)
	}

	if got := refreshCalls.Load(); got != 1 {
		t.Fatalf("expected 1 cached OAuth2 refresh call across TestConnection + SendMail, got %d", got)
	}

	smtpServer.mu.Lock()
	gotUser := smtpServer.lastAuthEmail
	gotToken := smtpServer.lastAuthToken
	gotTLS := smtpServer.sawStartTLS
	gotData := smtpServer.lastMessage
	smtpServer.mu.Unlock()

	if !gotTLS {
		t.Fatalf("expected STARTTLS upgrade before AUTH XOAUTH2")
	}
	if gotUser != email || gotToken != "oauth2-mail-token-1" {
		t.Fatalf("unexpected XOAUTH2 credentials received by SMTP server: user=%q token=%q", gotUser, gotToken)
	}
	if !strings.Contains(gotData, "multipart/alternative") || !strings.Contains(gotData, "Reply /批准 42") {
		t.Fatalf("unexpected SMTP DATA payload:\n%s", gotData)
	}

	// 6. Verify XOAUTH2SMTPAuth refuses unencrypted connections by default.
	auth := NewXOAUTH2SMTPAuth(email, "tok", false)
	if _, _, err := auth.Start(&smtp.ServerInfo{Name: "smtp.gmail.com", TLS: false}); !errors.Is(err, ErrXOAUTH2AuthFailed) {
		t.Fatalf("expected ErrXOAUTH2AuthFailed when TLS=false, got %v", err)
	}
}

type mockSTARTTLSSMTPServer struct {
	ln       net.Listener
	tlsCfg   *tls.Config
	done     chan struct{}
	mu       sync.Mutex
	sawStartTLS   bool
	lastAuthEmail string
	lastAuthToken string
	lastMessage   string
}

func startMockSTARTTLSSMTPServer(t *testing.T, cert tls.Certificate) *mockSTARTTLSSMTPServer {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen mock smtp: %v", err)
	}
	s := &mockSTARTTLSSMTPServer{
		ln:     ln,
		tlsCfg: &tls.Config{Certificates: []tls.Certificate{cert}, MinVersion: tls.VersionTLS12},
		done:   make(chan struct{}),
	}
	go func() {
		defer close(s.done)
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go s.handleConn(conn)
		}
	}()
	return s
}

func (s *mockSTARTTLSSMTPServer) Addr() string { return s.ln.Addr().String() }
func (s *mockSTARTTLSSMTPServer) Close()       { _ = s.ln.Close(); <-s.done }

func (s *mockSTARTTLSSMTPServer) handleConn(conn net.Conn) {
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(5 * time.Second))

	rw := bufio.NewReadWriter(bufio.NewReader(conn), bufio.NewWriter(conn))
	writeLine := func(line string) {
		_, _ = rw.WriteString(line + "\r\n")
		_ = rw.Flush()
	}

	writeLine("220 mock.fdbase.smtp ESMTP Ready")
	isTLS := false

	for {
		line, err := rw.ReadString('\n')
		if err != nil {
			return
		}
		line = strings.TrimRight(line, "\r\n")
		upper := strings.ToUpper(line)

		switch {
		case strings.HasPrefix(upper, "EHLO "):
			writeLine("250-mock.fdbase.smtp")
			if !isTLS {
				writeLine("250-STARTTLS")
			}
			writeLine("250 AUTH XOAUTH2 PLAIN")

		case upper == "STARTTLS":
			writeLine("220 2.0.0 Ready to start TLS")
			tlsConn := tls.Server(conn, s.tlsCfg)
			if err := tlsConn.Handshake(); err != nil {
				return
			}
			conn = tlsConn
			rw = bufio.NewReadWriter(bufio.NewReader(conn), bufio.NewWriter(conn))
			isTLS = true
			s.mu.Lock()
			s.sawStartTLS = true
			s.mu.Unlock()

		case strings.HasPrefix(upper, "AUTH XOAUTH2 "):
			payload := strings.TrimSpace(line[len("AUTH XOAUTH2 "):])
			em, tok, decErr := DecodeXOAUTH2InitialResponse(payload)
			if decErr != nil {
				writeLine("535 5.7.8 Authentication credentials invalid")
				continue
			}
			s.mu.Lock()
			s.lastAuthEmail = em
			s.lastAuthToken = tok
			s.mu.Unlock()
			writeLine("235 2.7.0 Authentication successful")

		case upper == "NOOP":
			writeLine("250 2.0.0 OK")

		case strings.HasPrefix(upper, "MAIL FROM:"):
			writeLine("250 2.1.0 OK")

		case strings.HasPrefix(upper, "RCPT TO:"):
			writeLine("250 2.1.5 OK")

		case upper == "DATA":
			writeLine("354 End data with <CR><LF>.<CR><LF>")
			var msgBuf strings.Builder
			for {
				dl, derr := rw.ReadString('\n')
				if derr != nil {
					return
				}
				if dl == ".\r\n" || dl == ".\n" {
					break
				}
				msgBuf.WriteString(dl)
			}
			s.mu.Lock()
			s.lastMessage = msgBuf.String()
			s.mu.Unlock()
			writeLine("250 2.0.0 OK queued")

		case upper == "QUIT":
			writeLine("221 2.0.0 Bye")
			return

		default:
			writeLine("502 Command not implemented")
		}
	}
}

func generateTestSelfSignedTLS(t *testing.T, ipStr string) (tls.Certificate, *x509.CertPool) {
	t.Helper()
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate ecdsa key: %v", err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: ipStr},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageKeyEncipherment | x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IPAddresses:  []net.IP{net.ParseIP(ipStr)},
		DNSNames:     []string{"localhost"},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		t.Fatalf("create self-signed cert: %v", err)
	}
	parsed, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatalf("parse cert: %v", err)
	}
	pool := x509.NewCertPool()
	pool.AddCert(parsed)
	return tls.Certificate{
		Certificate: [][]byte{der},
		PrivateKey:  priv,
		Leaf:        parsed,
	}, pool
}

func TestChannelsOutbound_SSRFGuards(t *testing.T) {
	ctx := context.Background()
	var hits atomic.Int32
	loopbackSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer loopbackSrv.Close()

	blockedTargets := []string{
		"http://169.254.169.254/latest/meta-data/",
		"http://10.0.0.10/internal",
		loopbackSrv.URL,
		"http://[2002:a9fe:a9fe::1]/meta",
		"http://[2001:0:4136:e378::1]/meta",
	}

	// 1. Default FeishuAPITransport blocks metadata, private LAN, loopback, 6to4, Teredo.
	for _, target := range blockedTargets {
		tr := NewFeishuAPITransport(FeishuConfig{
			AppID:      "cli_ssrf",
			AppSecret:  "sec_ssrf",
			APIBaseURL: target,
		}, nil)
		if _, err := tr.TenantAccessToken(ctx); !errors.Is(err, netsec.ErrSSRFBlocked) {
			t.Errorf("FeishuAPITransport(%s) expected netsec.ErrSSRFBlocked, got %v", target, err)
		}
	}

	// 2. Default HTTPWeComTransport blocks metadata, private LAN, loopback, 6to4, Teredo.
	for _, target := range blockedTargets {
		tr := NewHTTPWeComTransport(WeComConfig{
			CorpID:     "ww_ssrf",
			Secret:     "sec_ssrf",
			APIBaseURL: target,
		}, nil)
		if _, err := tr.AccessToken(ctx); !errors.Is(err, netsec.ErrSSRFBlocked) {
			t.Errorf("HTTPWeComTransport(%s) expected netsec.ErrSSRFBlocked, got %v", target, err)
		}
	}

	// 3. Default OAuth2TokenSource blocks metadata, private LAN, loopback, 6to4, Teredo.
	for _, target := range blockedTargets {
		_, err := NewOAuth2TokenSource(XOAUTH2TokenConfig{
			TokenURL:     target,
			ClientID:     "cid",
			RefreshToken: "rt",
		})
		if !errors.Is(err, netsec.ErrSSRFBlocked) {
			t.Errorf("NewOAuth2TokenSource(%s) expected netsec.ErrSSRFBlocked, got %v", target, err)
		}
	}

	// 4. Default channels.Service (TestChannel + SendCardToChannel) blocks webhook SSRF targets.
	tk := testkernel.NewTestKernel(t)
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("channels.Migrate: %v", err)
	}
	store := NewStore(tk.Pool, tk.Vault)
	strictSvc := NewService(ServiceConfig{Store: store, EventBus: tk.EventBus})

	card := &extsdk.AbstractCardIR{
		CardID:       "card-ssrf-1",
		Title:        "SSRF Guard Test",
		Summary:      "Must not reach private targets",
		FallbackText: "Must not reach private targets",
	}
	for i, target := range blockedTargets {
		slug := fmt.Sprintf("wh-ssrf-%d", i)
		ch, err := store.Create(ctx, CreateChannelInput{
			OrgID:             tk.Org.ID,
			Kind:              KindExternalPlugin,
			Driver:            DriverPlugin,
			Transport:         TransportWebhook,
			Slug:              slug,
			Name:              "SSRF Webhook",
			PluginEndpointURL: target,
			WebhookSecret:     "whsec-test",
			Enabled:           true,
		})
		if err != nil {
			t.Fatalf("store.Create(%s): %v", target, err)
		}
		testRes, err := strictSvc.TestChannel(ctx, tk.Org.ID, ch.ID)
		if err != nil || testRes.OK || testRes.Status != "invalid_config" {
			t.Errorf("TestChannel(%s) expected invalid_config SSRF rejection, got %+v err=%v", target, testRes, err)
		}
		sendRes, err := strictSvc.SendCardToChannel(ctx, tk.Org.ID, slug, "t1", card)
		if err != nil || sendRes.OK || !strings.Contains(sendRes.Error, "ssrf") {
			t.Errorf("SendCardToChannel(%s) expected SSRF rejection, got %+v err=%v", target, sendRes, err)
		}
	}

	if got := hits.Load(); got != 0 {
		t.Fatalf("SSRF bypass: loopback server received %d hits", got)
	}
}
