package server_test

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	apiext "github.com/realchendahuang/fdbase/server/internal/api/extensions"
)

func TestExtensionsValidateManifestAndCatalogEndpoints(t *testing.T) {
	handler, cleanup := newTestRouter(t)
	defer cleanup()

	t.Run("POST /api/v1/extensions/validate-manifest validates fdbase.ext/v1 and extracts x-secret", func(t *testing.T) {
		validManifest := `{
			"schemaVersion": "fdbase.ext/v1",
			"id": "acme.channel-demo",
			"slug": "channel-demo",
			"version": "1.0.0",
			"name": { "en": "Demo Channel Plugin", "zh-CN": "演示通道插件" },
			"description": { "en": "Demo reverse WS channel plugin" },
			"license": "Apache-2.0",
			"runtime": {
				"tier": "sidecar",
				"transport": "reverse_ws",
				"endpoint": "ws://127.0.0.1:8080/api/v1/channels/plugins/channel-demo/ws",
				"healthcheck": "/healthz"
			},
			"contributes": {
				"channels": [{ "driver": "demo", "supportsCards": true, "supportsButtons": true, "maxCallbackTokenBytes": 32 }]
			},
			"permissions": {
				"requiredRole": "member",
				"scopes": ["channel:send"]
			},
			"configSchema": {
				"type": "object",
				"required": ["bot_token"],
				"properties": {
					"bot_token": { "type": "string", "title": "Bot Token", "x-secret": true },
					"dry_run": { "type": "boolean", "default": false }
				}
			}
		}`
		body, _ := json.Marshal(map[string]string{"manifest_json": validManifest})
		req := httptest.NewRequest(http.MethodPost, "/api/v1/extensions/validate-manifest", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 OK, got %d: %s", rec.Code, rec.Body.String())
		}
		var out apiext.ValidateExtensionManifestResult
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatalf("decode response: %v", err)
		}
		if !out.Valid {
			t.Fatalf("expected valid=true, got errors=%v", out.Errors)
		}
		if out.Slug != "channel-demo" || out.ID != "acme.channel-demo" {
			t.Fatalf("unexpected manifest identity: id=%q slug=%q", out.ID, out.Slug)
		}
		if len(out.SecretFields) != 1 || out.SecretFields[0] != "bot_token" {
			t.Fatalf("expected secret_fields=[bot_token], got %v", out.SecretFields)
		}
	})

	t.Run("POST /api/v1/extensions/validate-manifest reports invalid schema cleanly", func(t *testing.T) {
		body, _ := json.Marshal(map[string]string{"manifest_json": `{"schemaVersion":"invalid/v0"}`})
		req := httptest.NewRequest(http.MethodPost, "/api/v1/extensions/validate-manifest", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 OK with valid=false, got %d: %s", rec.Code, rec.Body.String())
		}
		var out apiext.ValidateExtensionManifestResult
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatalf("decode response: %v", err)
		}
		if out.Valid || len(out.Errors) == 0 {
			t.Fatalf("expected valid=false with errors, got %+v", out)
		}
	})

	t.Run("GET /api/v1/extensions/catalog returns 7 official channel plugins and 3 packs", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/extensions/catalog", nil)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 OK, got %d: %s", rec.Code, rec.Body.String())
		}
		var out struct {
			Items    []apiext.ExtensionCatalogItem  `json:"items"`
			Channels []apiext.ExtensionCatalogItem  `json:"channels"`
			Packs    []apiext.ExtensionCatalogItem  `json:"packs"`
			Summary  apiext.ExtensionCatalogSummary `json:"summary"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			t.Fatalf("decode catalog: %v", err)
		}
		if len(out.Channels) != 7 {
			t.Fatalf("expected 7 official channel plugins, got %d", len(out.Channels))
		}
		if len(out.Packs) != 3 {
			t.Fatalf("expected 3 official industry starter packs, got %d", len(out.Packs))
		}
		if out.Summary.ChannelsCount != 7 || out.Summary.PacksCount != 3 {
			t.Fatalf("unexpected catalog summary: %+v", out.Summary)
		}
		for _, ch := range out.Channels {
			if ch.ConfigSchema == nil {
				t.Fatalf("official channel %q missing config_schema", ch.Slug)
			}
			if len(ch.SecretFields) == 0 {
				t.Fatalf("official channel %q missing extracted secret_fields", ch.Slug)
			}
		}
	})
}
