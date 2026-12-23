package main

import (
	"bytes"
	"context"
	"encoding/json"
	"go/parser"
	"go/token"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type mockHostOptions struct {
	authEnabled         bool
	validToken          string
	validCookie         string
	healthzStatus       int
	readyzStatus        int
	readyzReady         bool
	metricsStatus       int
	metricsBody         string
	metricsContentType  string
	openAPIVersion      string
	omitOpenAPIPath     string
	brandLocales        map[string]map[string]string
	rootHTML            string
	setupBody           map[string]any
	leakAuthMe          bool
	rejectValidAuthMe   bool
	extensionsStatus    int
	extensionsPayload   any
	uiManifestStatus    int
	uiManifestETag      string
	uiManifestNo304     bool
}

func defaultMockHostOptions() mockHostOptions {
	validManifest := sampleGoldManifest()
	return mockHostOptions{
		authEnabled:        true,
		validToken:         "fdb_test_token_123",
		validCookie:        "fdbase_session=sess_abc123",
		healthzStatus:      http.StatusOK,
		readyzStatus:       http.StatusOK,
		readyzReady:        true,
		metricsStatus:      http.StatusOK,
		metricsContentType: "text/plain; version=0.0.4; charset=utf-8",
		metricsBody: strings.Join([]string{
			"# HELP fdbase_uptime_seconds Elapsed uptime.",
			"# TYPE fdbase_uptime_seconds gauge",
			"fdbase_uptime_seconds 42.5",
			"# HELP fdbase_http_requests_total Total HTTP requests.",
			"# TYPE fdbase_http_requests_total counter",
			`fdbase_http_requests_total{method="GET",path="/api/v1/healthz",status="200"} 3`,
		}, "\n") + "\n",
		openAPIVersion: "3.1.0",
		brandLocales: map[string]map[string]string{
			"en":    {"brandName": "FDBase", "tagline": "Open-Source AI Workspace"},
			"zh-CN": {"brandName": "FDBase", "tagline": "免费开源企业级私有 AI 工作台"},
		},
		rootHTML: `<!doctype html><html><head><title>FDBase</title><script>window.__FDBASE_BRAND__={"brandName":"FDBase"};</script></head><body><div id="root"></div></body></html>`,
		setupBody: map[string]any{
			"initialized":      true,
			"mode":             "opc",
			"base_currency":    "USD",
			"default_locale":   "en",
			"default_timezone": "UTC",
			"brand": map[string]any{
				"brandName": "FDBase",
			},
		},
		extensionsStatus: http.StatusOK,
		uiManifestStatus: http.StatusOK,
		uiManifestETag:   `"sha256:flagshipui0001"`,
		extensionsPayload: map[string]any{
			"items": []map[string]any{
				{
					"slug":     validManifest.Slug,
					"id":       validManifest.ID,
					"version":  validManifest.Version,
					"tier":     validManifest.Runtime.Tier,
					"slots":    validManifest.ContributedSlots(),
					"manifest": validManifest,
					"health": map[string]any{
						"healthy": true,
						"state":   "ready",
					},
				},
			},
		},
	}
}

func startMockHost(t *testing.T, opts mockHostOptions) *httptest.Server {
	t.Helper()

	isAuthed := func(r *http.Request) bool {
		if !opts.authEnabled {
			return true
		}
		if opts.validToken != "" && r.Header.Get("Authorization") == "Bearer "+opts.validToken {
			return true
		}
		if opts.validCookie != "" && strings.Contains(r.Header.Get("Cookie"), opts.validCookie) {
			return true
		}
		return false
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/healthz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(opts.healthzStatus)
		_ = json.NewEncoder(w).Encode(map[string]any{"status": "ok"})
	})
	mux.HandleFunc("/api/v1/readyz", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(opts.readyzStatus)
		_ = json.NewEncoder(w).Encode(map[string]any{"status": "ok", "ready": opts.readyzReady})
	})
	mux.HandleFunc("/metrics", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", opts.metricsContentType)
		w.WriteHeader(opts.metricsStatus)
		_, _ = w.Write([]byte(opts.metricsBody))
	})
	mux.HandleFunc("/openapi.json", func(w http.ResponseWriter, r *http.Request) {
		paths := map[string]any{}
		for _, p := range requiredOpenAPIPaths {
			if p == opts.omitOpenAPIPath {
				continue
			}
			paths[p] = map[string]any{
				"get": map[string]any{
					"summary":   "ok",
					"responses": map[string]any{"200": map[string]any{"description": "ok"}},
				},
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"openapi": opts.openAPIVersion,
			"info":    map[string]any{"title": "FDBase Control Plane API", "version": "1.0.0"},
			"components": map[string]any{
				"securitySchemes": map[string]any{
					"bearerAuth": map[string]any{"type": "http", "scheme": "bearer"},
					"cookieAuth": map[string]any{"type": "apiKey", "in": "cookie", "name": "fdbase_session"},
				},
			},
			"paths": paths,
		})
	})
	mux.HandleFunc("/api/v1/brand", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"schemaVersion": "1.0",
			"brandName":     "FDBase",
			"defaultLocale": "en",
			"tagline":       "Open-Source AI Workspace",
			"locales":       opts.brandLocales,
			"designSystem":  map[string]any{"id": "TN-BRAND-111", "name": "Tone UI"},
			"palette":       map[string]any{"accentColor": "#1a1a17"},
		})
	})
	mux.HandleFunc("/api/v1/setup/status", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(opts.setupBody)
	})
	mux.HandleFunc("/api/v1/system/info", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"name":         "FDBase",
			"version":      "1.0.0",
			"auth_enabled": opts.authEnabled,
		})
	})
	mux.HandleFunc("/api/v1/auth/me", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if opts.leakAuthMe {
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(map[string]any{"user": map[string]any{"username": "leaked"}})
			return
		}
		if opts.rejectValidAuthMe || !isAuthed(r) {
			w.WriteHeader(http.StatusUnauthorized)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": "unauthorized"})
			return
		}
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]any{"user": map[string]any{"username": "owner"}})
	})
	mux.HandleFunc("/api/v1/extensions", func(w http.ResponseWriter, r *http.Request) {
		if !isAuthed(r) {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(opts.extensionsStatus)
		_ = json.NewEncoder(w).Encode(opts.extensionsPayload)
	})
	mux.HandleFunc("/api/v1/extensions/ui-manifest", func(w http.ResponseWriter, r *http.Request) {
		if opts.uiManifestStatus != http.StatusOK {
			w.WriteHeader(opts.uiManifestStatus)
			return
		}
		if opts.uiManifestETag != "" {
			w.Header().Set("ETag", opts.uiManifestETag)
			if !opts.uiManifestNo304 && r.Header.Get("If-None-Match") == opts.uiManifestETag {
				w.WriteHeader(http.StatusNotModified)
				return
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"profile":      "enterprise",
			"etag":         opts.uiManifestETag,
			"capabilities": map[string]bool{"fts": true, "pgvector": true, "wire_v2": true},
			"extensions":   []any{},
			"slots":        []any{},
		})
	})
	mux.HandleFunc("/api/v1/shell/bootstrap", func(w http.ResponseWriter, r *http.Request) {
		bootETag := `"sha256:flagshipboot0001"`
		w.Header().Set("ETag", bootETag)
		if r.Header.Get("If-None-Match") == bootETag {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"profile":     "enterprise",
			"ui_manifest": map[string]any{"profile": "enterprise", "etag": opts.uiManifestETag, "slots": []any{}, "extensions": []any{}},
		})
	})
	mux.HandleFunc("/api/v1/ext/wire/ws", func(w http.ResponseWriter, r *http.Request) {
		if !isAuthed(r) {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.WriteHeader(http.StatusUpgradeRequired)
	})
	mux.HandleFunc("/api/v1/ext/wire/stream", func(w http.ResponseWriter, r *http.Request) {
		if !isAuthed(r) {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.WriteHeader(http.StatusOK)
	})
	mux.HandleFunc("/api/v1/mcp", func(w http.ResponseWriter, r *http.Request) {
		if !isAuthed(r) {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-03-26"}}`))
	})
	mux.HandleFunc("/api/v1/resources/resolve", func(w http.ResponseWriter, r *http.Request) {
		if !isAuthed(r) {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"uri":"fdb://demo/vfs/file/readme.md"}`))
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(opts.rootHTML))
	})

	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv
}

func sampleGoldManifest() *extsdk.Manifest {
	return &extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            "fdbase.git-kb",
		Slug:          "git-kb",
		Version:       "1.0.0",
		Name: map[string]string{
			"en":    "Git Knowledge Base",
			"zh-CN": "Git 代码与 Issue 知识源",
		},
		Description: map[string]string{
			"en":    "Read-only Git repository knowledge source and code viewer.",
			"zh-CN": "只读 Git 仓库知识源与代码预览插件。",
		},
		License: "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:      extsdk.TierInProcess,
			Transport: extsdk.TransportBuiltin,
		},
		ConfigSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"quota_mb": map[string]any{
					"type":    "integer",
					"default": 512,
				},
				"webhook_secret": map[string]any{
					"type":     "string",
					"x-secret": true,
				},
			},
		},
		Storage: &extsdk.StorageSpec{
			PGIsolation:   extsdk.IsolationModuleNamespace,
			MigrationsDir: "./migrations",
		},
		Contributes: extsdk.Contributes{
			Sources: []extsdk.SourceContribution{
				{Provider: "ext:git-kb", Kinds: []string{"code", "issue"}, SupportsIncremental: true},
			},
			Channels: []extsdk.ChannelContribution{
				{Driver: "git-notify", SupportsCards: true, SupportsButtons: true, MaxCallbackTokenBytes: 32},
			},
			Tools: []extsdk.ToolContribution{
				{Protocol: "mcp_streamable_http", Path: "/mcp", DefaultRiskLevel: extsdk.RiskL0},
			},
			UI: &extsdk.UIContributions{
				Panels: []extsdk.UIPanelContribution{
					{ID: "code-viewer", URIPattern: "fdb://*/ext:git-kb/code/*", Entry: "./dist/panel.js"},
				},
				Actions: []extsdk.UIActionContribution{
					{
						ID:     "assign-issue",
						Target: "fdb://*/ext:git-kb/issue/*",
						Label:  map[string]string{"en": "Assign to AI", "zh-CN": "交给 AI 处理"},
					},
				},
			},
		},
		Events: &extsdk.EventHooks{
			Subscribes: []string{"space.deleted", "approval.decided"},
			Emits:      []string{"ext.git-kb.repo.synced"},
		},
		Permissions: extsdk.Permissions{
			RequiredRole:  extsdk.RoleMember,
			Scopes:        []string{"space:read", "kb:write_own_provider"},
			EgressDomains: []string{"github.com"},
		},
	}
}

func TestHostConformancePass(t *testing.T) {
	opts := defaultMockHostOptions()
	srv := startMockHost(t, opts)

	// 1. JSON output with --token
	var stdout, stderr bytes.Buffer
	code := run(context.Background(), []string{
		"host", "--url", srv.URL, "--token", opts.validToken, "--json",
	}, cliEnv{stdout: &stdout, stderr: &stderr, httpClient: srv.Client()})
	if code != exitPass {
		t.Fatalf("expected exit 0, got %d; stdout=%s stderr=%s", code, stdout.String(), stderr.String())
	}

	var rep Report
	if err := json.Unmarshal(stdout.Bytes(), &rep); err != nil {
		t.Fatalf("decode json report: %v (raw=%s)", err, stdout.String())
	}
	if !rep.Passed || rep.Certification != TierPass || rep.Badge != "FDBase Compatible" {
		t.Fatalf("unexpected report verdict: passed=%v cert=%q badge=%q", rep.Passed, rep.Certification, rep.Badge)
	}
	if rep.Summary.Failed != 0 || rep.Summary.Total < 14 {
		t.Fatalf("unexpected summary: %+v", rep.Summary)
	}
	foundUIManifest := false
	for _, c := range rep.Checks {
		if c.ID == "extensions.ui_manifest" && c.Status == StatusPass {
			foundUIManifest = true
			break
		}
	}
	if !foundUIManifest {
		t.Fatalf("expected flagship profile to run and pass extensions.ui_manifest check, got checks: %+v", rep.Checks)
	}

	// 2. Human-readable table output with --cookie (bare value without prefix)
	stdout.Reset()
	stderr.Reset()
	code = run(context.Background(), []string{
		"host", "--url", srv.URL, "--cookie", "sess_abc123",
	}, cliEnv{stdout: &stdout, stderr: &stderr, httpClient: srv.Client()})
	if code != exitPass {
		t.Fatalf("expected exit 0 with --cookie, got %d; stdout=%s stderr=%s", code, stdout.String(), stderr.String())
	}
	tableOut := stdout.String()
	if !strings.Contains(tableOut, "FDBase Compatible") || !strings.Contains(tableOut, "[PASS]") {
		t.Fatalf("expected human table summary with FDBase Compatible badge, got:\n%s", tableOut)
	}
}

func TestHostConformanceAuthDisabled(t *testing.T) {
	opts := defaultMockHostOptions()
	opts.authEnabled = false
	srv := startMockHost(t, opts)

	var stdout, stderr bytes.Buffer
	code := run(context.Background(), []string{
		"host", "--url", srv.URL, "--json",
	}, cliEnv{stdout: &stdout, stderr: &stderr, httpClient: srv.Client()})
	if code != exitPass {
		t.Fatalf("expected exit 0 when auth_enabled=false, got %d; stdout=%s", code, stdout.String())
	}
}

func TestHostConformanceEmptyExtensionsDefaultPass(t *testing.T) {
	opts := defaultMockHostOptions()
	opts.extensionsPayload = map[string]any{"items": []any{}}
	srv := startMockHost(t, opts)

	var stdout, stderr bytes.Buffer
	code := run(context.Background(), []string{
		"host", "--url", srv.URL, "--token", opts.validToken, "--json",
	}, cliEnv{stdout: &stdout, stderr: &stderr, httpClient: srv.Client()})
	if code != exitPass {
		t.Fatalf("expected exit 0 with default --min-extensions 0 and empty registry, got %d; stdout=%s stderr=%s", code, stdout.String(), stderr.String())
	}

	var rep Report
	if err := json.Unmarshal(stdout.Bytes(), &rep); err != nil {
		t.Fatalf("decode report: %v", err)
	}
	if !rep.Passed {
		t.Fatalf("expected passed report for empty registry under default --min-extensions 0, got %+v", rep)
	}
}

func TestHostConformanceNegativeCases(t *testing.T) {
	cases := []struct {
		name       string
		mutate     func(*mockHostOptions)
		wantFailID string
		passToken  bool
		extraArgs  []string
	}{
		{
			name:       "healthz returns 503",
			mutate:     func(o *mockHostOptions) { o.healthzStatus = http.StatusServiceUnavailable },
			wantFailID: "probes.healthz",
			passToken:  true,
		},
		{
			name:       "readyz reports ready=false",
			mutate:     func(o *mockHostOptions) { o.readyzReady = false },
			wantFailID: "probes.readyz",
			passToken:  true,
		},
		{
			name: "metrics returns invalid non-prometheus payload",
			mutate: func(o *mockHostOptions) {
				o.metricsContentType = "application/json"
				o.metricsBody = `{"not":"prometheus"}`
			},
			wantFailID: "probes.metrics",
			passToken:  true,
		},
		{
			name:       "openapi version is 3.0.3 instead of 3.1.x",
			mutate:     func(o *mockHostOptions) { o.openAPIVersion = "3.0.3" },
			wantFailID: "openapi.spec",
			passToken:  true,
		},
		{
			name:       "openapi missing required core path",
			mutate:     func(o *mockHostOptions) { o.omitOpenAPIPath = "/api/v1/spaces" },
			wantFailID: "openapi.spec",
			passToken:  true,
		},
		{
			name: "brand missing zh-CN bilingual locale",
			mutate: func(o *mockHostOptions) {
				o.brandLocales = map[string]map[string]string{
					"en": {"brandName": "FDBase", "tagline": "English only"},
				}
			},
			wantFailID: "brand.config",
			passToken:  true,
		},
		{
			name: "zero-fouc HTML still has unreplaced placeholder",
			mutate: func(o *mockHostOptions) {
				o.rootHTML = `<html><head><!--FDBASE_BRAND--><script>window.__FDBASE_BRAND__={};</script></head></html>`
			},
			wantFailID: "brand.zero_fouc",
			passToken:  true,
		},
		{
			name: "zero-fouc HTML missing window.__FDBASE_BRAND__",
			mutate: func(o *mockHostOptions) {
				o.rootHTML = `<html><head><title>Plain</title></head><body></body></html>`
			},
			wantFailID: "brand.zero_fouc",
			passToken:  true,
		},
		{
			name: "setup status missing initialized boolean",
			mutate: func(o *mockHostOptions) {
				o.setupBody = map[string]any{"mode": "opc", "base_currency": "USD", "default_locale": "en", "default_timezone": "UTC"}
			},
			wantFailID: "auth.setup_status",
			passToken:  true,
		},
		{
			name:       "unauthenticated /api/v1/auth/me leaks 200",
			mutate:     func(o *mockHostOptions) { o.leakAuthMe = true },
			wantFailID: "auth.boundary",
			passToken:  true,
		},
		{
			name:       "authenticated /api/v1/auth/me rejects valid token",
			mutate:     func(o *mockHostOptions) { o.rejectValidAuthMe = true },
			wantFailID: "auth.boundary",
			passToken:  true,
		},
		{
			name: "extensions registry below --min-extensions threshold",
			mutate: func(o *mockHostOptions) {
				o.extensionsPayload = map[string]any{"items": []any{}}
			},
			wantFailID: "extensions.registry",
			passToken:  true,
			extraArgs:  []string{"--min-extensions", "1"},
		},
		{
			name: "extensions registry contains invalid manifest",
			mutate: func(o *mockHostOptions) {
				bad := sampleGoldManifest()
				bad.SchemaVersion = "fdbase.ext/v999"
				o.extensionsPayload = map[string]any{
					"items": []map[string]any{
						{"slug": bad.Slug, "id": bad.ID, "version": bad.Version, "manifest": bad},
					},
				}
			},
			wantFailID: "extensions.registry",
			passToken:  true,
		},
		{
			name: "extensions registry reports unhealthy module",
			mutate: func(o *mockHostOptions) {
				m := sampleGoldManifest()
				o.extensionsPayload = map[string]any{
					"items": []map[string]any{
						{
							"slug":     m.Slug,
							"id":       m.ID,
							"version":  m.Version,
							"manifest": m,
							"health":   map[string]any{"healthy": false, "state": "unhealthy", "message": "db down"},
						},
					},
				}
			},
			wantFailID: "extensions.registry",
			passToken:  true,
		},
		{
			name:       "extensions endpoint returns 404",
			mutate:     func(o *mockHostOptions) { o.extensionsStatus = http.StatusNotFound },
			wantFailID: "extensions.registry",
			passToken:  true,
		},
		{
			name:       "ui-manifest endpoint returns 404 under flagship profile",
			mutate:     func(o *mockHostOptions) { o.uiManifestStatus = http.StatusNotFound },
			wantFailID: "extensions.ui_manifest",
			passToken:  true,
		},
		{
			name:       "ui-manifest missing ETag header/field under flagship profile",
			mutate:     func(o *mockHostOptions) { o.uiManifestETag = "" },
			wantFailID: "extensions.ui_manifest",
			passToken:  true,
		},
		{
			name:       "ui-manifest fails conditional 304 check under flagship profile",
			mutate:     func(o *mockHostOptions) { o.uiManifestNo304 = true },
			wantFailID: "extensions.ui_manifest",
			passToken:  true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			opts := defaultMockHostOptions()
			tc.mutate(&opts)
			srv := startMockHost(t, opts)

			args := []string{"host", "--url", srv.URL, "--json"}
			if tc.passToken {
				args = append(args, "--token", opts.validToken)
			}
			args = append(args, tc.extraArgs...)

			var stdout, stderr bytes.Buffer
			code := run(context.Background(), args, cliEnv{
				stdout:     &stdout,
				stderr:     &stderr,
				httpClient: srv.Client(),
			})
			if code != exitFail {
				t.Fatalf("expected exit 1 for %q, got %d; stdout=%s", tc.name, code, stdout.String())
			}

			var rep Report
			if err := json.Unmarshal(stdout.Bytes(), &rep); err != nil {
				t.Fatalf("decode report: %v", err)
			}
			if rep.Passed || rep.Certification != TierFail {
				t.Fatalf("expected failed report, got passed=%v cert=%q", rep.Passed, rep.Certification)
			}

			found := false
			for _, c := range rep.Checks {
				if c.ID == tc.wantFailID && c.Status == StatusFail {
					found = true
					break
				}
			}
			if !found {
				t.Fatalf("expected check %q to fail, got checks: %+v", tc.wantFailID, rep.Checks)
			}
		})
	}
}

func writeTempManifest(t *testing.T, v any) string {
	t.Helper()
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		t.Fatalf("marshal temp manifest: %v", err)
	}
	p := filepath.Join(t.TempDir(), "fdbase-extension.json")
	if err := os.WriteFile(p, b, 0o600); err != nil {
		t.Fatalf("write temp manifest: %v", err)
	}
	return p
}

func TestManifestConformanceGoldAndSilver(t *testing.T) {
	// 1. Gold certification
	goldPath := writeTempManifest(t, sampleGoldManifest())

	var stdout, stderr bytes.Buffer
	// Verify `--json` works AFTER positional path as well.
	code := run(context.Background(), []string{"manifest", goldPath, "--json"}, cliEnv{stdout: &stdout, stderr: &stderr})
	if code != exitPass {
		t.Fatalf("expected exit 0 for Gold manifest, got %d; stdout=%s stderr=%s", code, stdout.String(), stderr.String())
	}
	var goldRep Report
	if err := json.Unmarshal(stdout.Bytes(), &goldRep); err != nil {
		t.Fatalf("decode gold report: %v", err)
	}
	if !goldRep.Passed || goldRep.Certification != TierGold || goldRep.Badge != "Works with FDBase (Gold)" {
		t.Fatalf("expected Gold verdict, got %+v", goldRep)
	}

	// 2. Silver certification (valid manifest, single-locale name, missing x-secret annotation on api_token)
	silver := &extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            "community.crm-sync",
		Slug:          "crm-sync",
		Version:       "0.5.0",
		Name:          map[string]string{"en": "CRM Sync"},
		License:       "Proprietary",
		Runtime: extsdk.RuntimeSpec{
			Tier:      extsdk.TierSidecar,
			Transport: extsdk.TransportReverseWS,
		},
		ConfigSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"api_token": map[string]any{"type": "string"},
			},
		},
		Contributes: extsdk.Contributes{
			Tools: []extsdk.ToolContribution{
				{Protocol: "mcp_streamable_http", Path: "/mcp", DefaultRiskLevel: extsdk.RiskL1},
			},
		},
	}
	silverPath := writeTempManifest(t, silver)

	stdout.Reset()
	stderr.Reset()
	code = run(context.Background(), []string{"--json", "manifest", silverPath}, cliEnv{stdout: &stdout, stderr: &stderr})
	if code != exitPass {
		t.Fatalf("expected exit 0 for Silver manifest, got %d; stdout=%s stderr=%s", code, stdout.String(), stderr.String())
	}
	var silverRep Report
	if err := json.Unmarshal(stdout.Bytes(), &silverRep); err != nil {
		t.Fatalf("decode silver report: %v", err)
	}
	if !silverRep.Passed || silverRep.Certification != TierSilver || silverRep.Badge != "Works with FDBase (Silver)" {
		t.Fatalf("expected Silver verdict, got %+v", silverRep)
	}
	if silverRep.Summary.Warned < 2 {
		t.Fatalf("expected >=2 warnings for Silver manifest, got %+v", silverRep.Summary)
	}

	// Verify human table rendering on manifest command.
	stdout.Reset()
	code = run(context.Background(), []string{"manifest", goldPath}, cliEnv{stdout: &stdout, stderr: &stderr})
	if code != exitPass || !strings.Contains(stdout.String(), "Works with FDBase (Gold)") {
		t.Fatalf("unexpected human table output (code=%d):\n%s", code, stdout.String())
	}

	// 3. Reverse WS channel plugin manifest with unified /api/v1/ext/channels/{slug}/ws endpoint -> Gold.
	wsChannel := &extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            "fdbase.channel-telegram",
		Slug:          "channel-telegram",
		Version:       "0.3.0",
		Name:          map[string]string{"en": "Telegram Channel Plugin", "zh-CN": "Telegram 通道插件"},
		Description:   map[string]string{"en": "JSON-RPC 2.0 Reverse WS channel plugin.", "zh-CN": "JSON-RPC 2.0 Reverse WS 通道插件。"},
		License:       "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:        extsdk.TierSidecar,
			Transport:   extsdk.TransportReverseWS,
			Endpoint:    "ws://127.0.0.1:8080/api/v1/ext/channels/channel-telegram/ws",
			Healthcheck: "/healthz",
		},
		ConfigSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"bot_token": map[string]any{"type": "string", "x-secret": true},
			},
		},
		Contributes: extsdk.Contributes{
			Channels: []extsdk.ChannelContribution{
				{Driver: "telegram", SupportsButtons: true, MaxCallbackTokenBytes: 32},
			},
		},
		Permissions: extsdk.Permissions{
			RequiredRole: extsdk.RoleMember,
			Scopes:       []string{"channel:send", "channel:receive"},
		},
	}
	wsGoldPath := writeTempManifest(t, wsChannel)
	stdout.Reset()
	stderr.Reset()
	if code := run(context.Background(), []string{"manifest", wsGoldPath, "--json"}, cliEnv{stdout: &stdout, stderr: &stderr}); code != exitPass {
		t.Fatalf("expected exit 0 for Reverse WS channel Gold manifest, got %d; stdout=%s", code, stdout.String())
	}
	var wsGoldRep Report
	if err := json.Unmarshal(stdout.Bytes(), &wsGoldRep); err != nil || wsGoldRep.Certification != TierGold {
		t.Fatalf("expected Gold verdict for unified Reverse WS channel manifest, got %+v err=%v", wsGoldRep, err)
	}

	// Legacy /api/v1/channels/plugins/{slug}/ws endpoint should warn and cap at Silver.
	wsChannel.Runtime.Endpoint = "ws://127.0.0.1:8080/api/v1/channels/plugins/channel-telegram/ws"
	wsLegacyPath := writeTempManifest(t, wsChannel)
	stdout.Reset()
	stderr.Reset()
	if code := run(context.Background(), []string{"manifest", wsLegacyPath, "--json"}, cliEnv{stdout: &stdout, stderr: &stderr}); code != exitPass {
		t.Fatalf("expected exit 0 (Silver) for legacy endpoint manifest, got %d; stdout=%s", code, stdout.String())
	}
	var wsLegacyRep Report
	if err := json.Unmarshal(stdout.Bytes(), &wsLegacyRep); err != nil || wsLegacyRep.Certification != TierSilver {
		t.Fatalf("expected Silver verdict for legacy Reverse WS path, got %+v err=%v", wsLegacyRep, err)
	}
}

func TestManifestConformanceNegativeCases(t *testing.T) {
	cases := []struct {
		name       string
		build      func() *extsdk.Manifest
		wantFailID string
	}{
		{
			name: "wrong schemaVersion",
			build: func() *extsdk.Manifest {
				m := sampleGoldManifest()
				m.SchemaVersion = "fdbase.ext/v99"
				return m
			},
			wantFailID: "manifest.schema_version",
		},
		{
			name: "GPL license on in_process tier",
			build: func() *extsdk.Manifest {
				m := sampleGoldManifest()
				m.License = "GPL-3.0"
				return m
			},
			wantFailID: "manifest.license_boundary",
		},
		{
			name: "unofficial channel on in_process tier",
			build: func() *extsdk.Manifest {
				m := sampleGoldManifest()
				m.Contributes.Channels = []extsdk.ChannelContribution{
					{Driver: "wechat-unofficial", Unofficial: true, MaxCallbackTokenBytes: 32},
				}
				return m
			},
			wantFailID: "manifest.license_boundary",
		},
		{
			name: "channel callback token exceeds 32 bytes",
			build: func() *extsdk.Manifest {
				m := sampleGoldManifest()
				m.Contributes.Channels = []extsdk.ChannelContribution{
					{Driver: "slack-ext", SupportsButtons: true, MaxCallbackTokenBytes: 64},
				}
				return m
			},
			wantFailID: "manifest.channel_token_limit",
		},
		{
			name: "URI pattern path traversal",
			build: func() *extsdk.Manifest {
				m := sampleGoldManifest()
				m.Contributes.UI.Panels[0].URIPattern = "fdb://*/vfs/file/../secret"
				return m
			},
			wantFailID: "manifest.uri_patterns",
		},
		{
			name: "empty contributes (0 slots)",
			build: func() *extsdk.Manifest {
				m := sampleGoldManifest()
				m.Contributes = extsdk.Contributes{}
				return m
			},
			wantFailID: "manifest.slots_contract",
		},
		{
			name: "duplicate ui panel ID",
			build: func() *extsdk.Manifest {
				m := sampleGoldManifest()
				m.Contributes.UI.Panels = append(m.Contributes.UI.Panels, m.Contributes.UI.Panels[0])
				return m
			},
			wantFailID: "manifest.slots_contract",
		},
		{
			name: "unsafe javascript entry in ui panel",
			build: func() *extsdk.Manifest {
				m := sampleGoldManifest()
				m.Contributes.UI.Panels[0].Entry = "javascript:alert(1)"
				return m
			},
			wantFailID: "manifest.slots_contract",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			p := writeTempManifest(t, tc.build())
			var stdout, stderr bytes.Buffer
			code := run(context.Background(), []string{"manifest", "--json", p}, cliEnv{stdout: &stdout, stderr: &stderr})
			if code != exitFail {
				t.Fatalf("expected exit 1 for %q, got %d; stdout=%s", tc.name, code, stdout.String())
			}
			var rep Report
			if err := json.Unmarshal(stdout.Bytes(), &rep); err != nil {
				t.Fatalf("decode report: %v", err)
			}
			if rep.Passed || rep.Certification != TierFail {
				t.Fatalf("expected Fail tier, got passed=%v cert=%q", rep.Passed, rep.Certification)
			}
			found := false
			for _, c := range rep.Checks {
				if c.ID == tc.wantFailID && c.Status == StatusFail {
					found = true
					break
				}
			}
			if !found {
				t.Fatalf("expected check %q to fail, got: %+v", tc.wantFailID, rep.Checks)
			}
		})
	}

	// Non-existent file and malformed JSON should also exit 1 with Fail report.
	t.Run("missing file", func(t *testing.T) {
		var stdout, stderr bytes.Buffer
		code := run(context.Background(), []string{"manifest", "--json", filepath.Join(t.TempDir(), "nope.json")}, cliEnv{stdout: &stdout, stderr: &stderr})
		if code != exitFail {
			t.Fatalf("expected exit 1 for missing file, got %d", code)
		}
	})

	t.Run("malformed json", func(t *testing.T) {
		p := filepath.Join(t.TempDir(), "broken.json")
		_ = os.WriteFile(p, []byte("{not json"), 0o600)
		var stdout, stderr bytes.Buffer
		code := run(context.Background(), []string{"manifest", "--json", p}, cliEnv{stdout: &stdout, stderr: &stderr})
		if code != exitFail {
			t.Fatalf("expected exit 1 for malformed json, got %d", code)
		}
	})
}

func TestCLIUsageAndVersion(t *testing.T) {
	var stdout, stderr bytes.Buffer
	if code := run(context.Background(), []string{"version"}, cliEnv{stdout: &stdout, stderr: &stderr}); code != exitPass || !strings.Contains(stdout.String(), config.Version) {
		t.Fatalf("unexpected version output: code=%d out=%q", code, stdout.String())
	}
	stdout.Reset()
	if code := run(context.Background(), []string{"--help"}, cliEnv{stdout: &stdout, stderr: &stderr}); code != exitPass || !strings.Contains(stdout.String(), "fdbase-conformance") {
		t.Fatalf("unexpected help output: code=%d out=%q", code, stdout.String())
	}
	if code := run(context.Background(), []string{"unknown"}, cliEnv{stdout: &stdout, stderr: &stderr}); code != exitFail {
		t.Fatalf("expected exit 1 for unknown subcommand, got %d", code)
	}
	if code := run(context.Background(), []string{"host"}, cliEnv{stdout: &stdout, stderr: &stderr}); code != exitFail {
		t.Fatalf("expected exit 1 for host without --url, got %d", code)
	}
	if code := run(context.Background(), []string{"host", "--url", "http://127.0.0.1:8080", "--profile", "invalid"}, cliEnv{stdout: &stdout, stderr: &stderr}); code != exitFail {
		t.Fatalf("expected exit 1 for invalid --profile, got %d", code)
	}
}

func TestHostConformance_CoreProfileMinimalPG17(t *testing.T) {
	const etag = `"sha256:coreminimal0001"`
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	})
	mux.HandleFunc("/api/v1/readyz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"ok","ready":true}`))
	})
	mux.HandleFunc("/metrics", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; version=0.0.4")
		_, _ = w.Write([]byte("# HELP fdbase_up Up\n# TYPE fdbase_up gauge\nfdbase_up 1\n"))
	})
	mux.HandleFunc("/openapi.json", func(w http.ResponseWriter, _ *http.Request) {
		// Intentionally omit /api/v1/spaces and /api/v1/conversations to verify core profile passes minimal hosts.
		paths := map[string]any{}
		for _, p := range requiredCoreOpenAPIPaths {
			paths[p] = map[string]any{"get": map[string]any{"responses": map[string]any{"200": map[string]any{"description": "ok"}}}}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"openapi": "3.1.0",
			"info":    map[string]any{"title": "FDBase Minimal Core", "version": "0.3.0"},
			"components": map[string]any{
				"securitySchemes": map[string]any{
					"bearerAuth": map[string]any{"type": "http", "scheme": "bearer"},
					"cookieAuth": map[string]any{"type": "apiKey", "in": "cookie", "name": "fdbase_session"},
				},
			},
			"paths": paths,
		})
	})
	mux.HandleFunc("/api/v1/brand", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"schemaVersion":"1","brandName":"FDBase","defaultLocale":"en","tagline":"Minimal Kernel","locales":{"en":{"brandName":"FDBase","tagline":"Minimal Kernel"},"zh-CN":{"brandName":"FDBase","tagline":"微核"}},"designSystem":{"id":"tone","name":"Tone UI"},"palette":{"accentColor":"#000000"}}`))
	})
	// Headless microkernel without WebDistDir: GET / returns 404 (core profile MUST pass!).
	mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		http.NotFound(w, nil)
	})
	mux.HandleFunc("/api/v1/setup/status", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"initialized":true,"mode":"opc","base_currency":"USD","default_locale":"en","default_timezone":"UTC","brand":{"brandName":"FDBase"}}`))
	})
	mux.HandleFunc("/api/v1/system/info", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"auth_enabled":true}`))
	})
	mux.HandleFunc("/api/v1/auth/me", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") == "" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"user":{"id":"u1"}}`))
	})
	mux.HandleFunc("/api/v1/extensions", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"items":[]}`))
	})
	mux.HandleFunc("/api/v1/extensions/ui-manifest", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("ETag", etag)
		if r.Header.Get("If-None-Match") == etag {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"profile":"minimal","etag":` + strconv.Quote(etag) + `,"capabilities":{"fts":true,"pgvector":false},"extensions":[],"slots":[]}`))
	})
	mux.HandleFunc("/api/v1/shell/bootstrap", func(w http.ResponseWriter, r *http.Request) {
		bootETag := `"sha256:coreboot0001"`
		w.Header().Set("ETag", bootETag)
		if r.Header.Get("If-None-Match") == bootETag {
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"profile":"minimal","ui_manifest":{"profile":"minimal","etag":` + strconv.Quote(etag) + `,"slots":[],"extensions":[]}}`))
	})
	mux.HandleFunc("/api/v1/ext/wire/ws", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	})
	mux.HandleFunc("/api/v1/ext/wire/stream", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	})
	mux.HandleFunc("/api/v1/mcp", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	})
	mux.HandleFunc("/api/v1/resources/resolve", func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	})

	ts := httptest.NewServer(mux)
	defer ts.Close()

	// --profile core MUST PASS against minimal host (0 extensions, no /spaces or /conversations, valid ui-manifest + 304)
	var stdout, stderr bytes.Buffer
	code := run(context.Background(), []string{"host", "--url", ts.URL, "--profile", "core", "--token", "fdb_test", "--json"}, cliEnv{
		stdout:     &stdout,
		stderr:     &stderr,
		httpClient: ts.Client(),
	})
	if code != exitPass {
		t.Fatalf("expected --profile core PASS on minimal host, got %d; stdout=%s stderr=%s", code, stdout.String(), stderr.String())
	}
	var coreRep Report
	if err := json.Unmarshal(stdout.Bytes(), &coreRep); err != nil {
		t.Fatalf("decode core report: %v", err)
	}
	if coreRep.Standard != "FDBase Core Compatible" || coreRep.Metadata["profile"] != HostProfileCore {
		t.Fatalf("unexpected core report metadata: standard=%q meta=%+v", coreRep.Standard, coreRep.Metadata)
	}

	// --profile flagship MUST FAIL on the same minimal host (missing /api/v1/spaces & /api/v1/conversations)
	stdout.Reset()
	stderr.Reset()
	code = run(context.Background(), []string{"host", "--url", ts.URL, "--profile", "flagship", "--token", "fdb_test", "--json"}, cliEnv{
		stdout:     &stdout,
		stderr:     &stderr,
		httpClient: ts.Client(),
	})
	if code != exitFail {
		t.Fatalf("expected --profile flagship FAIL on minimal host lacking /spaces, got %d; stdout=%s", code, stdout.String())
	}
}

// TestZeroInternalImports guarantees fdbase-conformance depends ONLY on Go stdlib, pkg/extsdk, and pure-stdlib internal/config (for config.Version).
func TestZeroInternalImports(t *testing.T) {
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatalf("read dir: %v", err)
	}
	fset := token.NewFileSet()
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".go") {
			continue
		}
		f, err := parser.ParseFile(fset, e.Name(), nil, parser.ImportsOnly)
		if err != nil {
			t.Fatalf("parse %s: %v", e.Name(), err)
		}
		for _, imp := range f.Imports {
			p, err := strconv.Unquote(imp.Path.Value)
			if err != nil {
				t.Fatalf("unquote import in %s: %v", e.Name(), err)
			}
			if p == "github.com/realchendahuang/fdbase/server/internal/config" {
				continue
			}
			if strings.Contains(p, "/internal/") || strings.HasSuffix(p, "/internal") {
				t.Errorf("%s imports forbidden internal package %q", e.Name(), p)
			}
			if strings.Contains(p, ".") && p != "github.com/realchendahuang/fdbase/server/pkg/extsdk" {
				t.Errorf("%s imports unexpected external dependency %q (only stdlib, pkg/extsdk, and internal/config allowed)", e.Name(), p)
			}
		}
	}
}
