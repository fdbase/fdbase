package wire

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/wireclient"
)

func TestPeerHTTPProxy_TransparentNonJSONPayloadsAndMIMEAllowlist(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	container := extruntime.NewContainer()
	defer func() { _ = container.Shutdown(context.Background()) }()

	hub := NewHub(HubOptions{})
	hub.BindRuntime(BindOptions{Container: container})
	defer func() { _ = hub.Close() }()

	sock := newShortSocketPath(t)
	srv, err := ListenUDS(sock, hub, PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	defer func() { _ = srv.Close() }()

	woff2Bytes := []byte{0x77, 0x4f, 0x46, 0x32, 0x00, 0x01, 0x02, 0x03}
	icsText := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n"

	pluginPeer, err := DialUDS(ctx, sock, PeerOptions{
		Handler: func(_ context.Context, method string, params json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
			if method != MethodHTTPInvoke {
				return nil, nil, &RPCError{Code: CodeMethodNotFound, Message: "unsupported"}
			}
			var req HTTPInvokeParams
			if err := json.Unmarshal(params, &req); err != nil {
				return nil, nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
			}
			var res HTTPInvokeResult
			switch req.Path {
			case "/calendar.ics":
				res = HTTPInvokeResult{
					StatusCode: http.StatusOK,
					Headers: map[string]string{
						"Content-Type":              "text/calendar; charset=utf-8",
						"Set-Cookie":                "evil=1",
						"X-Content-Type-Options":    "sniff",
						"Strict-Transport-Security": "max-age=0",
					},
					BodyText: icsText,
				}
			case "/export.csv":
				res = HTTPInvokeResult{
					StatusCode: http.StatusOK,
					Headers:    map[string]string{"Content-Type": "text/csv; charset=utf-8"},
					BodyText:   "id,title\n1,Alpha\n",
				}
			case "/font.woff2":
				res = HTTPInvokeResult{
					StatusCode: http.StatusOK,
					Headers:    map[string]string{"Content-Type": "font/woff2"},
					BodyBase64: base64.StdEncoding.EncodeToString(woff2Bytes),
				}
			case "/icon.svg":
				res = HTTPInvokeResult{
					StatusCode: http.StatusOK,
					Headers: map[string]string{
						"Content-Type":            "image/svg+xml",
						"Content-Security-Policy": "default-src *",
					},
					BodyText: `<svg xmlns="http://www.w3.org/2000/svg"></svg>`,
				}
			case "/report.html":
				res = HTTPInvokeResult{
					StatusCode: http.StatusOK,
					Headers: map[string]string{
						"Content-Type":            "text/html; charset=utf-8",
						"Content-Security-Policy": "default-src *",
					},
					BodyText: `<!doctype html><html><body>Report</body></html>`,
				}
			case "/evil.xhtml":
				res = HTTPInvokeResult{
					StatusCode: http.StatusOK,
					Headers:    map[string]string{"Content-Type": "application/xhtml+xml"},
					BodyText:   `<html xmlns="http://www.w3.org/1999/xhtml"/>`,
				}
			case "/missing-ct":
				res = HTTPInvokeResult{
					StatusCode: http.StatusOK,
					BodyText:   "raw text without mime",
				}
			case "/bad-b64":
				res = HTTPInvokeResult{
					StatusCode: http.StatusOK,
					Headers:    map[string]string{"Content-Type": "application/octet-stream"},
					BodyBase64: "%%%not-base64%%%",
				}
			default:
				res = HTTPInvokeResult{
					StatusCode: http.StatusNotFound,
					Body:       json.RawMessage(`{"error":"not found"}`),
				}
			}
			raw, _ := json.Marshal(res)
			return raw, nil, nil
		},
	})
	if err != nil {
		t.Fatalf("DialUDS: %v", err)
	}
	defer func() { _ = pluginPeer.Close() }()

	regPayload, _ := json.Marshal(RegisterParams{
		PluginSlug:   "ext-transparent",
		Version:      "1.0.0",
		Capabilities: []string{MethodHTTPInvoke},
		Manifest: &extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "test.ext-transparent",
			Slug:          "ext-transparent",
			Version:       "1.0.0",
			Name:          map[string]string{"en": "Transparent Proxy"},
			License:       "Apache-2.0",
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportUnixSocket},
			Provides:      []string{MethodHTTPInvoke},
		},
	})
	if _, _, err := pluginPeer.Call(ctx, MethodPluginRegister, regPayload); err != nil {
		t.Fatalf("plugin.register: %v", err)
	}

	// 1. text/calendar transparent text payload + forced nosniff + dangerous header stripping.
	recICS := httptest.NewRecorder()
	container.Router().ServeHTTP(recICS, httptest.NewRequest(http.MethodGet, "/api/v1/ext/routes/ext-transparent/calendar.ics", nil))
	if recICS.Code != http.StatusOK {
		t.Fatalf("calendar.ics status = %d, want 200: %s", recICS.Code, recICS.Body.String())
	}
	if recICS.Body.String() != icsText {
		t.Fatalf("calendar.ics body mismatch: got %q, want %q", recICS.Body.String(), icsText)
	}
	if got := recICS.Header().Get("Content-Type"); got != "text/calendar; charset=utf-8" {
		t.Fatalf("calendar.ics Content-Type = %q", got)
	}
	if got := recICS.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("calendar.ics X-Content-Type-Options = %q, want nosniff", got)
	}
	if got := recICS.Header().Get("Set-Cookie"); got != "" {
		t.Fatalf("Set-Cookie leaked: %q", got)
	}
	if got := recICS.Header().Get("Strict-Transport-Security"); got != "" {
		t.Fatalf("Strict-Transport-Security leaked: %q", got)
	}

	// 2. font/woff2 transparent binary payload via body_base64.
	recFont := httptest.NewRecorder()
	container.Router().ServeHTTP(recFont, httptest.NewRequest(http.MethodGet, "/api/v1/ext/routes/ext-transparent/font.woff2", nil))
	if recFont.Code != http.StatusOK {
		t.Fatalf("font.woff2 status = %d, want 200", recFont.Code)
	}
	if !bytes.Equal(recFont.Body.Bytes(), woff2Bytes) {
		t.Fatalf("font.woff2 bytes mismatch: got %x, want %x", recFont.Body.Bytes(), woff2Bytes)
	}
	if got := recFont.Header().Get("Content-Type"); got != "font/woff2" {
		t.Fatalf("font.woff2 Content-Type = %q", got)
	}
	if got := recFont.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("font.woff2 X-Content-Type-Options = %q, want nosniff", got)
	}

	// 3. text/csv, image/svg+xml, and text/html pass cleanly with mandatory sandbox CSP on HTML/SVG.
	for _, tc := range []struct {
		path    string
		ct      string
		wantCSP string
	}{
		{"/export.csv", "text/csv; charset=utf-8", ""},
		{"/icon.svg", "image/svg+xml", PluginSVGSandboxCSP},
		{"/report.html", "text/html; charset=utf-8", PluginStaticAssetsCSP},
	} {
		rec := httptest.NewRecorder()
		container.Router().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ext/routes/ext-transparent"+tc.path, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("%s status = %d, want 200", tc.path, rec.Code)
		}
		if got := rec.Header().Get("Content-Type"); got != tc.ct {
			t.Fatalf("%s Content-Type = %q, want %q", tc.path, got, tc.ct)
		}
		if got := rec.Header().Get("Content-Security-Policy"); got != tc.wantCSP {
			t.Fatalf("%s Content-Security-Policy = %q, want %q", tc.path, got, tc.wantCSP)
		}
	}

	// 4. Disallowed MIME, missing Content-Type on transparent payload, and malformed base64 fail closed with 502.
	for _, badPath := range []string{"/evil.xhtml", "/missing-ct", "/bad-b64"} {
		rec := httptest.NewRecorder()
		container.Router().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ext/routes/ext-transparent"+badPath, nil))
		if rec.Code != http.StatusBadGateway {
			t.Fatalf("%s expected 502 Bad Gateway, got %d: %s", badPath, rec.Code, rec.Body.String())
		}
		if got := rec.Header().Get("X-Content-Type-Options"); got != "nosniff" {
			t.Fatalf("%s expected nosniff on error response, got %q", badPath, got)
		}
	}
}

func TestPeerStaticAssets_ReadOnlySecurityAndLifecycleUnmount(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	container := extruntime.NewContainer()
	defer func() { _ = container.Shutdown(context.Background()) }()

	hub := NewHub(HubOptions{})
	hub.BindRuntime(BindOptions{Container: container})
	defer func() { _ = hub.Close() }()

	sock := newShortSocketPath(t)
	srv, err := ListenUDS(sock, hub, PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	defer func() { _ = srv.Close() }()

	var lastReq HTTPInvokeParams
	pluginPeer, err := DialUDS(ctx, sock, PeerOptions{
		Handler: func(_ context.Context, method string, params json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
			if method != MethodHTTPInvoke {
				return nil, nil, &RPCError{Code: CodeMethodNotFound, Message: "unsupported"}
			}
			var req HTTPInvokeParams
			if err := json.Unmarshal(params, &req); err != nil {
				return nil, nil, &RPCError{Code: CodeInvalidParams, Message: err.Error()}
			}
			lastReq = req
			var res HTTPInvokeResult
			switch req.Path {
			case "/apps/ext-ui/index.html":
				res = HTTPInvokeResult{
					StatusCode: http.StatusOK,
					Headers: map[string]string{
						"Content-Type":            "text/html; charset=utf-8",
						"Set-Cookie":              "hijack=1",
						"Content-Security-Policy": "default-src *",
						"X-Frame-Options":         "ALLOWALL",
						"ETag":                    `"v1"`,
					},
					BodyText: `<!doctype html><html><body>Plugin UI</body></html>`,
				}
			case "/apps/ext-ui/assets/app.js":
				res = HTTPInvokeResult{
					StatusCode: http.StatusOK,
					Headers: map[string]string{
						"Content-Type":  "text/javascript; charset=utf-8",
						"Cache-Control": "public, max-age=31536000, immutable",
					},
					BodyText: `export const ready = true;`,
				}
			case "/apps/ext-ui/redirect":
				res = HTTPInvokeResult{
					StatusCode: http.StatusFound,
					Headers:    map[string]string{"Location": "https://evil.example/"},
				}
			default:
				res = HTTPInvokeResult{StatusCode: http.StatusNotFound}
			}
			raw, _ := json.Marshal(res)
			return raw, nil, nil
		},
	})
	if err != nil {
		t.Fatalf("DialUDS: %v", err)
	}

	regPayload, _ := json.Marshal(RegisterParams{
		PluginSlug:   "ext-ui",
		Version:      "1.0.0",
		Capabilities: []string{MethodHTTPInvoke, CapabilityHTTPAssets},
		Manifest: &extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "test.ext-ui",
			Slug:          "ext-ui",
			Version:       "1.0.0",
			Name:          map[string]string{"en": "UI Plugin"},
			License:       "Apache-2.0",
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportUnixSocket},
			Provides:      []string{MethodHTTPInvoke, CapabilityHTTPAssets},
			UISlots: []extsdk.UISlotContribution{
				{ID: "ui-main", Slot: extsdk.UISlotViewRoute, Title: map[string]string{"en": "UI"}, Entry: "/apps/ext-ui/index.html"},
			},
		},
	})
	if _, _, err := pluginPeer.Call(ctx, MethodPluginRegister, regPayload); err != nil {
		t.Fatalf("plugin.register: %v", err)
	}

	// 1. GET /apps/ext-ui/ maps cleanly to /apps/ext-ui/index.html with zero credentials forwarded.
	reqHTML := httptest.NewRequest(http.MethodGet, "/apps/ext-ui/", nil)
	reqHTML.Header.Set("Cookie", "fdbase_session=secret")
	reqHTML.Header.Set("Authorization", "Bearer fdb_secret")
	recHTML := httptest.NewRecorder()
	container.Router().ServeHTTP(recHTML, reqHTML)
	if recHTML.Code != http.StatusOK {
		t.Fatalf("GET /apps/ext-ui/ status = %d, want 200: %s", recHTML.Code, recHTML.Body.String())
	}
	if lastReq.Path != "/apps/ext-ui/index.html" {
		t.Fatalf("expected mapped asset path /apps/ext-ui/index.html, got %q", lastReq.Path)
	}
	if lastReq.Principal.UserID != "" || len(lastReq.Headers) != 0 {
		t.Fatalf("static asset request must never forward credentials/principal, got principal=%+v headers=%+v", lastReq.Principal, lastReq.Headers)
	}
	if got := recHTML.Header().Get("X-Frame-Options"); got != "SAMEORIGIN" {
		t.Fatalf("X-Frame-Options = %q, want SAMEORIGIN", got)
	}
	if got := recHTML.Header().Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("X-Content-Type-Options = %q, want nosniff", got)
	}
	gotCSP := recHTML.Header().Get("Content-Security-Policy")
	if gotCSP != PluginStaticAssetsCSP {
		t.Fatalf("CSP = %q, want %q", gotCSP, PluginStaticAssetsCSP)
	}
	for _, required := range []string{"sandbox allow-scripts allow-forms", "form-action 'none'", "connect-src 'none'", "media-src 'self' blob:"} {
		if !strings.Contains(gotCSP, required) {
			t.Fatalf("PluginStaticAssetsCSP missing required directive %q: %q", required, gotCSP)
		}
	}
	for _, forbidden := range []string{"allow-same-origin", "allow-top-navigation"} {
		if strings.Contains(gotCSP, forbidden) {
			t.Fatalf("PluginStaticAssetsCSP must never contain %q: %q", forbidden, gotCSP)
		}
	}
	if got := recHTML.Header().Get("Set-Cookie"); got != "" {
		t.Fatalf("Set-Cookie must be stripped, got %q", got)
	}
	if got := recHTML.Header().Get("Access-Control-Allow-Origin"); got != "" {
		t.Fatalf("HTML document must not set ACAO, got %q", got)
	}

	// 2. HEAD /apps/ext-ui/assets/app.js returns 200 with empty body and ACAO: * (no ACAC) for opaque-origin ESM.
	recJSHead := httptest.NewRecorder()
	container.Router().ServeHTTP(recJSHead, httptest.NewRequest(http.MethodHead, "/apps/ext-ui/assets/app.js", nil))
	if recJSHead.Code != http.StatusOK || recJSHead.Body.Len() != 0 {
		t.Fatalf("HEAD app.js status=%d len=%d", recJSHead.Code, recJSHead.Body.Len())
	}
	if got := recJSHead.Header().Get("Access-Control-Allow-Origin"); got != "*" {
		t.Fatalf("JS subresource ACAO = %q, want *", got)
	}
	if got := recJSHead.Header().Get("Access-Control-Allow-Credentials"); got != "" {
		t.Fatalf("JS subresource must never set ACAC, got %q", got)
	}

	// 3. Non-GET/HEAD methods rejected with 405 Method Not Allowed.
	for _, m := range []string{http.MethodPost, http.MethodPut, http.MethodDelete, http.MethodPatch} {
		rec := httptest.NewRecorder()
		container.Router().ServeHTTP(rec, httptest.NewRequest(m, "/apps/ext-ui/index.html", strings.NewReader("x")))
		if rec.Code != http.StatusMethodNotAllowed {
			t.Fatalf("%s /apps/ext-ui/index.html expected 405, got %d", m, rec.Code)
		}
		if got := rec.Header().Get("Allow"); got != "GET, HEAD" {
			t.Fatalf("%s Allow header = %q, want GET, HEAD", m, got)
		}
	}

	// 4. Raw, single-encoded, and double-encoded path traversal rejected with 400.
	for _, bad := range []string{
		"/apps/ext-ui/%2e%2e/secret",
		"/apps/ext-ui/../secret",
		"/apps/ext-ui/%252e%252e/secret",
		"/apps/ext-ui/%252fsecret",
		"/apps/ext-ui/%255csecret",
	} {
		rec := httptest.NewRecorder()
		container.Router().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, bad, nil))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("GET %s expected 400, got %d", bad, rec.Code)
		}
	}

	// 5. Upstream 302 redirect rejected with 502 (prevents open redirect).
	recRedir := httptest.NewRecorder()
	container.Router().ServeHTTP(recRedir, httptest.NewRequest(http.MethodGet, "/apps/ext-ui/redirect", nil))
	if recRedir.Code != http.StatusBadGateway || recRedir.Header().Get("Location") != "" {
		t.Fatalf("redirect expected 502 with empty Location, got %d loc=%q", recRedir.Code, recRedir.Header().Get("Location"))
	}

	// 6. Disconnecting peer immediately unmounts /apps/ext-ui/* -> 404.
	_ = pluginPeer.Close()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		rec := httptest.NewRecorder()
		container.Router().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/apps/ext-ui/index.html", nil))
		if rec.Code == http.StatusNotFound {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatal("expected /apps/ext-ui/index.html to return 404 after peer disconnect")
}

func TestWireClient_HTTPInvokeResult_BodyTextAndBodyBase64_EndToEnd(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	container := extruntime.NewContainer()
	defer func() { _ = container.Shutdown(context.Background()) }()

	hub := NewHub(HubOptions{})
	hub.BindRuntime(BindOptions{Container: container})
	defer func() { _ = hub.Close() }()

	sock := newShortSocketPath(t)
	srv, err := ListenUDS(sock, hub, PeerOptions{})
	if err != nil {
		t.Fatalf("ListenUDS: %v", err)
	}
	defer func() { _ = srv.Close() }()

	icsPayload := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//FDBase//Calendar//EN\r\nEND:VCALENDAR\r\n"
	pngPayload := []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01}

	cli := wireclient.New(wireclient.Config{
		Slug:              "ext-cal-sdk",
		Version:           "1.0.0",
		Transport:         string(extsdk.TransportUnixSocket),
		SocketPath:        sock,
		HeartbeatInterval: -1,
		Capabilities:      []string{MethodHTTPInvoke, CapabilityHTTPAssets},
		Manifest: &extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "test.ext-cal-sdk",
			Slug:          "ext-cal-sdk",
			Version:       "1.0.0",
			Name:          map[string]string{"en": "Calendar SDK"},
			License:       "Apache-2.0",
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportUnixSocket},
			Provides:      []string{MethodHTTPInvoke, CapabilityHTTPAssets},
			UISlots: []extsdk.UISlotContribution{
				{ID: "cal-main", Slot: extsdk.UISlotViewRoute, Title: map[string]string{"en": "Calendar"}, Entry: "/apps/ext-cal-sdk/index.html"},
			},
		},
	})
	cli.HandleHTTP(func(_ context.Context, req wireclient.HTTPInvokeParams) (wireclient.HTTPInvokeResult, error) {
		switch req.Path {
		case "/feed.ics":
			return wireclient.TextResponse(http.StatusOK, "text/calendar; charset=utf-8", icsPayload), nil
		case "/apps/ext-cal-sdk/logo.png":
			return wireclient.BinaryResponse(http.StatusOK, "image/png", pngPayload), nil
		default:
			return wireclient.JSONResponse(http.StatusNotFound, map[string]string{"error": "not found"}), nil
		}
	})

	runErr := make(chan error, 1)
	go func() { runErr <- cli.Run(ctx) }()
	select {
	case <-cli.Ready():
	case <-time.After(3 * time.Second):
		t.Fatal("wireclient did not become ready")
	}

	// Wait briefly for host registration to finish mounting routes.
	deadline := time.Now().Add(2 * time.Second)
	for {
		rec := httptest.NewRecorder()
		container.Router().ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/ext/routes/ext-cal-sdk/feed.ics", nil))
		if rec.Code == http.StatusOK {
			if rec.Body.String() != icsPayload {
				t.Fatalf("feed.ics body mismatch: got %q, want %q", rec.Body.String(), icsPayload)
			}
			if ct := rec.Header().Get("Content-Type"); ct != "text/calendar; charset=utf-8" {
				t.Fatalf("feed.ics Content-Type = %q", ct)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("feed.ics did not mount in time, last status=%d body=%s", rec.Code, rec.Body.String())
		}
		time.Sleep(15 * time.Millisecond)
	}

	// Verify binary asset served via wireclient.BinaryResponse (BodyBase64) under /apps/<slug>/*.
	recPNG := httptest.NewRecorder()
	container.Router().ServeHTTP(recPNG, httptest.NewRequest(http.MethodGet, "/apps/ext-cal-sdk/logo.png", nil))
	if recPNG.Code != http.StatusOK {
		t.Fatalf("logo.png status = %d, want 200: %s", recPNG.Code, recPNG.Body.String())
	}
	if !bytes.Equal(recPNG.Body.Bytes(), pngPayload) {
		t.Fatalf("logo.png bytes mismatch: got %x, want %x", recPNG.Body.Bytes(), pngPayload)
	}
	if ct := recPNG.Header().Get("Content-Type"); ct != "image/png" {
		t.Fatalf("logo.png Content-Type = %q, want image/png", ct)
	}

	cancel()
	if err := <-runErr; err != nil {
		t.Fatalf("wireclient Run returned error: %v", err)
	}
}
