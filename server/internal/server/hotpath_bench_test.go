package server

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	"github.com/realchendahuang/fdbase/server/internal/config"
)

func TestRouterHotPathHelpers_IndexedParity(t *testing.T) {
	pluginRoutes := []httpx.PublicRoute{
		{Method: http.MethodPost, Path: "/api/v1/channels/webhook/feishu"},
		{Method: http.MethodPost, Path: "/api/v1/nodes/custom/heartbeat", RequireNodeToken: true},
	}
	pubMap := map[apiRouteKey]struct{}{
		{method: http.MethodPost, path: "/api/v1/channels/webhook/feishu"}: {},
	}
	nodeMap := map[apiRouteKey]struct{}{
		{method: http.MethodPost, path: "/api/v1/nodes/custom/heartbeat"}: {},
	}

	reqPub := httptest.NewRequest(http.MethodPost, "/api/v1/channels/webhook/feishu", nil)
	if !isPublicAPIRequest(reqPub, pluginRoutes) || !isPublicAPIRequestIndexed(reqPub, pubMap) {
		t.Fatal("expected plugin public route to match")
	}

	reqOIDCAll := httptest.NewRequest(http.MethodGet, "/api/v1/auth/oidc/providers?all=true", nil)
	if isPublicAPIRequest(reqOIDCAll, pluginRoutes) || isPublicAPIRequestIndexed(reqOIDCAll, pubMap) {
		t.Fatal("expected ?all=true OIDC providers to require auth")
	}

	reqNode := httptest.NewRequest(http.MethodPost, "/api/v1/nodes/custom/heartbeat", nil)
	reqNode.Header.Set("Authorization", "Bearer "+nodeTokenPrefix+"abc123")
	if !isComputeNodeTokenHeartbeatRequest(reqNode, pluginRoutes) || !isComputeNodeTokenHeartbeatRequestIndexed(reqNode, nodeMap) {
		t.Fatal("expected plugin node-token heartbeat route to match")
	}
	reqNonNode := httptest.NewRequest(http.MethodPost, "/api/v1/spaces", nil)
	reqNonNode.Header.Set("Authorization", "Bearer "+nodeTokenPrefix+"abc123")
	if isComputeNodeTokenHeartbeatRequest(reqNonNode, pluginRoutes) || isComputeNodeTokenHeartbeatRequestIndexed(reqNonNode, nodeMap) {
		t.Fatal("expected non-heartbeat route to not match")
	}
}

func BenchmarkRouterHotPaths(b *testing.B) {
	pluginRoutes := []httpx.PublicRoute{
		{Method: http.MethodPost, Path: "/api/v1/channels/webhook/feishu"},
		{Method: http.MethodPost, Path: "/api/v1/channels/webhook/wecom"},
		{Method: http.MethodPost, Path: "/api/v1/channels/webhook/dingtalk"},
		{Method: http.MethodGet, Path: "/api/v1/channels/public/status"},
		{Method: http.MethodPost, Path: "/api/v1/nodes/custom/heartbeat", RequireNodeToken: true},
	}

	b.Run("IsPublicAPIRequest_ProtectedMiss", func(b *testing.B) {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/spaces/123/files", nil)
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			if isPublicAPIRequest(req, pluginRoutes) {
				b.Fatal("expected protected")
			}
		}
	})

	b.Run("IsPublicAPIRequest_OIDCProviders", func(b *testing.B) {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/auth/oidc/providers", nil)
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			if !isPublicAPIRequest(req, pluginRoutes) {
				b.Fatal("expected public")
			}
		}
	})

	b.Run("IsComputeNodeHeartbeat_NormalPost", func(b *testing.B) {
		req := httptest.NewRequest(http.MethodPost, "/api/v1/spaces/123/files", nil)
		req.Header.Set("Authorization", "Bearer fdb_user_token_12345")
		b.ReportAllocs()
		for i := 0; i < b.N; i++ {
			if isComputeNodeTokenHeartbeatRequest(req, pluginRoutes) {
				b.Fatal("expected false")
			}
		}
	})

	b.Run("SPAIndexWithNonce", func(b *testing.B) {
		distDir := b.TempDir()
		indexHTML := `<!doctype html><html><head><title>FDBase</title><!--FDBASE_BRAND--></head><body><div id="root"></div></body></html>`
		if err := os.WriteFile(filepath.Join(distDir, "index.html"), []byte(indexHTML), 0o644); err != nil {
			b.Fatal(err)
		}
		router, _ := NewTestRouter(TestDeps{Config: config.Config{WebDistDir: distDir}})
		req := httptest.NewRequest(http.MethodGet, "/", nil)
		req.Header.Set("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8")
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			rec := httptest.NewRecorder()
			router.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK {
				b.Fatalf("status=%d", rec.Code)
			}
		}
	})
}
