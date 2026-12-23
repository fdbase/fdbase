package auth_test

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
)

func TestOIDC_Issue11_SSRFAndRedirectProtection(t *testing.T) {
	svc := auth.NewOIDCService(nil, nil, nil)

	t.Run("blocks_imds_issuer_url", func(t *testing.T) {
		_, err := svc.Discover(context.Background(), "http://169.254.169.254")
		if err == nil {
			t.Fatalf("expected SSRF error for IMDS issuer_url")
		}
		if !errors.Is(err, netsec.ErrSSRFBlocked) && !strings.Contains(strings.ToLower(err.Error()), "ssrf") {
			t.Fatalf("expected netsec SSRF block error for IMDS, got: %v", err)
		}
	})

	t.Run("blocks_nat64_issuer_url", func(t *testing.T) {
		_, err := svc.Discover(context.Background(), "http://[64:ff9b::a9fe:a9fe]")
		if err == nil {
			t.Fatalf("expected SSRF error for NAT64 issuer_url")
		}
		if !errors.Is(err, netsec.ErrSSRFBlocked) && !strings.Contains(strings.ToLower(err.Error()), "ssrf") {
			t.Fatalf("expected netsec SSRF block error for NAT64, got: %v", err)
		}
	})

	t.Run("blocks_loopback_issuer_by_default", func(t *testing.T) {
		redirectSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, "http://169.254.169.254/latest/meta-data/", http.StatusFound)
		}))
		defer redirectSrv.Close()

		_, err := svc.Discover(context.Background(), redirectSrv.URL)
		if err == nil {
			t.Fatalf("expected default OIDC client to block loopback/redirect target")
		}
		if !errors.Is(err, netsec.ErrSSRFBlocked) && !errors.Is(err, netsec.ErrCrossOriginRedirect) {
			t.Fatalf("expected netsec ErrSSRFBlocked or ErrCrossOriginRedirect, got: %v", err)
		}
	})

	t.Run("blocks_302_redirect_to_imds_even_when_loopback_allowed", func(t *testing.T) {
		redirectSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, "http://169.254.169.254/latest/meta-data/", http.StatusFound)
		}))
		defer redirectSrv.Close()

		loopbackSvc := auth.NewOIDCService(nil, nil, nil, auth.WithOIDCNetsecPolicy(netsec.Policy{
			AllowLoopback: true,
		}))
		_, err := loopbackSvc.Discover(context.Background(), redirectSrv.URL)
		if !errors.Is(err, netsec.ErrCrossOriginRedirect) {
			t.Fatalf("expected ErrCrossOriginRedirect on 302 -> IMDS, got: %v", err)
		}

		res := svc.TestDiscovery(context.Background(), redirectSrv.URL)
		if res.OK {
			t.Fatalf("expected TestDiscovery to fail on redirect to IMDS, got OK")
		}
		if !strings.Contains(strings.ToLower(res.Error), "ssrf") && !strings.Contains(strings.ToLower(res.Error), "redirect") {
			t.Fatalf("expected ssrf/redirect error in TestDiscovery, got: %q", res.Error)
		}
	})

	t.Run("blocks_discovery_doc_pointing_token_or_jwks_to_imds", func(t *testing.T) {
		var srvURL string
		evilIdP := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{
				"issuer": "` + srvURL + `",
				"authorization_endpoint": "` + srvURL + `/auth",
				"token_endpoint": "http://169.254.169.254/latest/meta-data/",
				"jwks_uri": "http://[64:ff9b::a9fe:a9fe]/jwks.json"
			}`))
		}))
		defer evilIdP.Close()
		srvURL = evilIdP.URL

		loopbackSvc := auth.NewOIDCService(nil, nil, nil, auth.WithOIDCNetsecPolicy(netsec.Policy{
			AllowLoopback: true,
		}))
		_, err := loopbackSvc.Discover(context.Background(), evilIdP.URL)
		if !errors.Is(err, netsec.ErrSSRFBlocked) {
			t.Fatalf("expected ErrSSRFBlocked for IMDS token_endpoint/jwks_uri in discovery doc, got: %v", err)
		}
	})
}
