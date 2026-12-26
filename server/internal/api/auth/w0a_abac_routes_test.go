package auth

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
)

func TestABACRoutes_BothPATCHAndPUTRegistered(t *testing.T) {
	router := mountAuthRouter(&Handler{}, nil)
	for _, method := range []string{http.MethodPatch, http.MethodPut} {
		req := httptest.NewRequest(method, "/api/v1/users/u-1/abac", strings.NewReader(`{"abac_attrs":{"department":"sales"}}`))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		router.ServeHTTP(rec, req)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("%s /api/v1/users/{id}/abac with nil auth expected 503 (route registered), got %d body=%s", method, rec.Code, rec.Body.String())
		}
	}
}

func TestABACRoutes_PG17_PUTAndPATCHUpdateUserABAC(t *testing.T) {
	mgr := openIsolatedAuthPG(t)
	ctx := context.Background()
	authSvc := coreauth.NewService(mgr.Pooled(), nil)

	boot, err := authSvc.Bootstrap(ctx, coreauth.BootstrapInput{
		OrgName:     "ABAC Route Org",
		Mode:        coreauth.ModeEnterprise,
		Username:    "abac_owner",
		DisplayName: "ABAC Owner",
		Password:    "StrongPass!1234",
	})
	if err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}
	member, err := authSvc.CreateUser(ctx, boot.User, coreauth.CreateUserInput{
		OrgID:       boot.Org.ID,
		Username:    "abac_member",
		DisplayName: "ABAC Member",
		Role:        coreauth.RoleMember,
		Password:    "StrongPass!1234",
	})
	if err != nil {
		t.Fatalf("CreateUser: %v", err)
	}
	if _, err := authSvc.UpsertBusinessRole(ctx, boot.User, coreauth.UpsertBusinessRoleInput{
		Slug: "ops_reviewer",
		Name: "Ops Reviewer",
	}); err != nil {
		t.Fatalf("UpsertBusinessRole: %v", err)
	}

	h := &Handler{Auth: authSvc}
	ownerP := coreauth.Principal{
		Org:        boot.Org,
		User:       boot.User,
		AuthMethod: coreauth.AuthMethodCookie,
	}
	ownerRouter := mountAuthRouter(h, &ownerP)

	// PUT /api/v1/users/{id}/abac
	req := httptest.NewRequest(http.MethodPut, "/api/v1/users/"+member.ID+"/abac", strings.NewReader(`{"abac_attrs":{"department":"finance"},"business_roles":["ops_reviewer"]}`))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"finance"`) || !strings.Contains(rec.Body.String(), `"ops_reviewer"`) {
		t.Fatalf("PUT /api/v1/users/{id}/abac expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}

	// PATCH /api/v1/users/{id}/abac
	req = httptest.NewRequest(http.MethodPatch, "/api/v1/users/"+member.ID+"/abac", strings.NewReader(`{"abac_attrs":{"department":"legal"}}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"legal"`) {
		t.Fatalf("PATCH /api/v1/users/{id}/abac expected 200, got %d body=%s", rec.Code, rec.Body.String())
	}
}
