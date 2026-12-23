package server_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/server"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func TestDesktopBearerTokenAndWebSessionTicket_PG17(t *testing.T) {
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 desktop bearer token test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect base PG17: %v", err)
	}
	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_desktok_" + hex.EncodeToString(rnd[:])
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, tempDB)); err != nil {
		adminPool.Close()
		t.Fatalf("create temp db: %v", err)
	}
	t.Cleanup(func() {
		defer adminPool.Close()
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanCancel()
		_, _ = adminPool.Exec(cleanCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, tempDB))
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse DATABASE_URL: %v", err)
	}
	u.Path = "/" + tempDB
	pool, err := pgxpool.New(ctx, u.String())
	if err != nil {
		t.Fatalf("connect temp db: %v", err)
	}
	t.Cleanup(pool.Close)

	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("storage.Migrate: %v", err)
	}

	bus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = bus.Close() })
	authSvc := auth.NewService(pool, bus)
	router, _ := server.NewTestRouter(server.TestDeps{
		Config:   config.Config{DataDir: t.TempDir(), PublicURL: "http://example.com"},
		DBPool:   pool,
		Store:    storage.NewPostgresStore(pool),
		Auth:     authSvc,
		EventBus: bus,
	})

	doReq := func(method, path string, cookie *http.Cookie, bearer string, body any) *httptest.ResponseRecorder {
		t.Helper()
		var rdr *bytes.Reader
		if body != nil {
			raw, _ := json.Marshal(body)
			rdr = bytes.NewReader(raw)
		} else {
			rdr = bytes.NewReader(nil)
		}
		req := httptest.NewRequest(method, "http://example.com"+path, rdr)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		if cookie != nil {
			req.AddCookie(cookie)
			req.Header.Set("Origin", "http://example.com")
		}
		if bearer != "" {
			req.Header.Set("Authorization", "Bearer "+bearer)
		}
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		return rec
	}

	// Bootstrap owner account.
	bootRec := doReq(http.MethodPost, "/api/v1/setup/bootstrap", nil, "", map[string]any{
		"org_name": "Desktop Auth Corp",
		"mode":     "enterprise",
		"username": "deskowner",
		"password": "DesktopPassword123!",
	})
	if bootRec.Code != http.StatusCreated {
		t.Fatalf("bootstrap failed: %d %s", bootRec.Code, bootRec.Body.String())
	}
	var ownerCookie *http.Cookie
	for _, c := range bootRec.Result().Cookies() {
		if c.Name == auth.SessionCookieName {
			ownerCookie = c
		}
	}

	// 1. Desktop login issues scoped fdb_dt_ Bearer token alongside session.
	loginRec := doReq(http.MethodPost, "/api/v1/auth/login", nil, "", map[string]any{
		"username":    "deskowner",
		"password":    "DesktopPassword123!",
		"client_type": "desktop",
		"device_name": "MacBook Pro M4",
	})
	if loginRec.Code != http.StatusOK {
		t.Fatalf("desktop login failed: %d %s", loginRec.Code, loginRec.Body.String())
	}
	var loginOut struct {
		DesktopToken          string     `json:"desktop_token"`
		DesktopTokenID        string     `json:"desktop_token_id"`
		DesktopTokenExpiresAt *time.Time `json:"desktop_token_expires_at"`
		DesktopTokenScopes    []string   `json:"desktop_token_scopes"`
	}
	if err := json.Unmarshal(loginRec.Body.Bytes(), &loginOut); err != nil {
		t.Fatalf("decode login output: %v", err)
	}
	if !strings.HasPrefix(loginOut.DesktopToken, auth.DesktopTokenPrefix) || loginOut.DesktopTokenID == "" || loginOut.DesktopTokenExpiresAt == nil {
		t.Fatalf("expected fdb_dt_ desktop token with id and expiry, got %+v", loginOut)
	}

	// 2. Bearer fdb_dt_ authenticates /api/v1/auth/me without any cookie!
	meRec := doReq(http.MethodGet, "/api/v1/auth/me", nil, loginOut.DesktopToken, nil)
	if meRec.Code != http.StatusOK {
		t.Fatalf("GET /auth/me with desktop bearer failed: %d %s", meRec.Code, meRec.Body.String())
	}
	var meOut struct {
		AuthMethod string   `json:"auth_method"`
		Scopes     []string `json:"scopes"`
	}
	_ = json.Unmarshal(meRec.Body.Bytes(), &meOut)
	if meOut.AuthMethod != auth.AuthMethodBearer || len(meOut.Scopes) == 0 {
		t.Fatalf("expected bearer auth_method and scopes, got %+v", meOut)
	}

	// 3. Mint a single-use Web Session Ticket using ONLY the Desktop Bearer Token.
	ticketRec := doReq(http.MethodPost, "/api/v1/auth/web-ticket", nil, loginOut.DesktopToken, nil)
	if ticketRec.Code != http.StatusCreated {
		t.Fatalf("POST /auth/web-ticket failed: %d %s", ticketRec.Code, ticketRec.Body.String())
	}
	var ticketOut auth.WebSessionTicketResult
	if err := json.Unmarshal(ticketRec.Body.Bytes(), &ticketOut); err != nil || ticketOut.Ticket == "" {
		t.Fatalf("invalid web-ticket response: %s", ticketRec.Body.String())
	}

	// 4. Unauthenticated WebView exchanges the one-time ticket for an HttpOnly fdbase_session cookie.
	exRec := doReq(http.MethodPost, "/api/v1/auth/web-ticket/exchange", nil, "", map[string]any{
		"ticket": ticketOut.Ticket,
	})
	if exRec.Code != http.StatusOK {
		t.Fatalf("POST /auth/web-ticket/exchange failed: %d %s", exRec.Code, exRec.Body.String())
	}
	var webViewCookie *http.Cookie
	for _, c := range exRec.Result().Cookies() {
		if c.Name == auth.SessionCookieName && c.HttpOnly && c.Value != "" {
			webViewCookie = c
		}
	}
	if webViewCookie == nil {
		t.Fatalf("expected HttpOnly fdbase_session cookie from web-ticket/exchange")
	}

	// Verify the WebView session cookie authenticates /api/v1/auth/me.
	webMeRec := doReq(http.MethodGet, "/api/v1/auth/me", webViewCookie, "", nil)
	if webMeRec.Code != http.StatusOK {
		t.Fatalf("GET /auth/me with web-ticket cookie failed: %d %s", webMeRec.Code, webMeRec.Body.String())
	}

	// 5. Replaying the exact same ticket MUST be rejected with 401!
	replayRec := doReq(http.MethodPost, "/api/v1/auth/web-ticket/exchange", nil, "", map[string]any{
		"ticket": ticketOut.Ticket,
	})
	if replayRec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 on replayed web-ticket, got %d: %s", replayRec.Code, replayRec.Body.String())
	}

	// 6. Pair code redeem also issues a scoped fdb_dt_ Desktop Bearer Token.
	pairRec := doReq(http.MethodPost, "/api/v1/auth/pair-codes", ownerCookie, "", nil)
	if pairRec.Code != http.StatusCreated {
		t.Fatalf("create pair-code failed: %d %s", pairRec.Code, pairRec.Body.String())
	}
	var pairOut struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal(pairRec.Body.Bytes(), &pairOut)
	redeemRec := doReq(http.MethodPost, "/api/v1/auth/pair-codes/redeem", nil, "", map[string]any{
		"code":        pairOut.Code,
		"device_name": "Workstation Linux",
	})
	if redeemRec.Code != http.StatusOK {
		t.Fatalf("redeem pair-code failed: %d %s", redeemRec.Code, redeemRec.Body.String())
	}
	var redeemOut struct {
		DesktopToken string `json:"desktop_token"`
	}
	_ = json.Unmarshal(redeemRec.Body.Bytes(), &redeemOut)
	if !strings.HasPrefix(redeemOut.DesktopToken, auth.DesktopTokenPrefix) {
		t.Fatalf("expected fdb_dt_ desktop_token from pair-codes/redeem, got %q", redeemOut.DesktopToken)
	}

	// 7. Revoking the desktop token immediately rejects subsequent Bearer calls with 401.
	revRec := doReq(http.MethodDelete, "/api/v1/auth/api-tokens/"+loginOut.DesktopTokenID, ownerCookie, "", nil)
	if revRec.Code != http.StatusOK {
		t.Fatalf("revoke desktop token failed: %d %s", revRec.Code, revRec.Body.String())
	}
	revMeRec := doReq(http.MethodGet, "/api/v1/auth/me", nil, loginOut.DesktopToken, nil)
	if revMeRec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for revoked desktop token, got %d", revMeRec.Code)
	}
}
