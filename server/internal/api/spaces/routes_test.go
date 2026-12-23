package spaces

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	"github.com/realchendahuang/fdbase/server/internal/platform/db"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

type fakeBasicSpaceStore struct {
	spaces    map[string]storage.Space
	createErr error
	listErr   error
}

func newFakeBasicSpaceStore() *fakeBasicSpaceStore {
	return &fakeBasicSpaceStore{
		spaces: map[string]storage.Space{
			"org-all": {
				ID:          "00000000-0000-0000-0000-000000000001",
				OrgID:       httpx.DefaultOrgID,
				Slug:        "org-all",
				Name:        "Org All",
				Kind:        "enterprise",
				Description: "Default org space",
				MountPath:   "spaces/org-all",
				CreatedAt:   time.Now().UTC(),
			},
		},
	}
}

func (s *fakeBasicSpaceStore) ListSpaces(context.Context) ([]storage.Space, error) {
	if s.listErr != nil {
		return nil, s.listErr
	}
	if len(s.spaces) == 0 {
		return nil, nil
	}
	out := make([]storage.Space, 0, len(s.spaces))
	for _, sp := range s.spaces {
		out = append(out, sp)
	}
	return out, nil
}

func (s *fakeBasicSpaceStore) GetSpaceBySlug(_ context.Context, _ string, slug string) (storage.Space, error) {
	sp, ok := s.spaces[slug]
	if !ok {
		return storage.Space{}, storage.ErrNotFound
	}
	return sp, nil
}

func (s *fakeBasicSpaceStore) CreateSpace(_ context.Context, in storage.CreateSpaceInput) (storage.Space, error) {
	if s.createErr != nil {
		return storage.Space{}, s.createErr
	}
	if _, exists := s.spaces[in.Slug]; exists {
		return storage.Space{}, storage.ErrConflict
	}
	sp := storage.Space{
		ID:          "sp-" + in.Slug,
		OrgID:       in.OrgID,
		Slug:        in.Slug,
		Name:        in.Name,
		Kind:        in.Kind,
		Description: in.Description,
		MountPath:   "spaces/" + in.Slug,
		CreatedAt:   time.Now().UTC(),
	}
	s.spaces[in.Slug] = sp
	return sp, nil
}

func (s *fakeBasicSpaceStore) BackendName() string { return "fake-basic" }

func mountSpacesRouter(h *Handler, principal *auth.Principal) chi.Router {
	r := chi.NewRouter()
	r.Use(httpx.CaptureRequestMeta(nil, ""))
	if principal != nil {
		p := *principal
		r.Use(func(next http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				next.ServeHTTP(w, req.WithContext(auth.WithPrincipal(req.Context(), p)))
			})
		})
	}
	api := humachi.New(r, huma.DefaultConfig("Spaces Test", "1.0.0"))
	h.RegisterHuma(api)
	h.RegisterRaw(r, nil)
	return r
}

func TestSpacesHandler_UnitEdgeCasesAndNonExtendedStore(t *testing.T) {
	store := newFakeBasicSpaceStore()
	var policyCalls []string
	var createdSlugs []string
	var policyErr error
	var onCreatedErr error

	h := &Handler{
		Store: store,
		SetSpaceModelPolicy: func(_ context.Context, spaceID, policy string) error {
			policyCalls = append(policyCalls, spaceID+":"+policy)
			return policyErr
		},
		OnSpaceCreated: func(_ context.Context, sp storage.Space) error {
			createdSlugs = append(createdSlugs, sp.Slug)
			return onCreatedErr
		},
	}
	router := mountSpacesRouter(h, nil)

	// 1. GET /api/v1/spaces lists existing space
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/spaces", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /spaces status=%d body=%s", rec.Code, rec.Body.String())
	}
	var listResp struct {
		Items []storage.Space `json:"items"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &listResp); err != nil || len(listResp.Items) != 1 {
		t.Fatalf("unexpected list response: err=%v items=%+v", err, listResp.Items)
	}

	// Empty list normalizes nil slice to []
	emptyStore := &fakeBasicSpaceStore{spaces: map[string]storage.Space{}}
	emptyRouter := mountSpacesRouter(&Handler{Store: emptyStore}, nil)
	rec = httptest.NewRecorder()
	emptyRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/spaces", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), `"items":[]`) {
		t.Fatalf("expected empty items array, got %d %s", rec.Code, rec.Body.String())
	}

	// 2. POST /api/v1/spaces with local_only triggers SetSpaceModelPolicy & OnSpaceCreated
	req := httptest.NewRequest(http.MethodPost, "/api/v1/spaces", strings.NewReader(`{"slug":"finance","name":"Finance","model_policy":"local_only"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("POST /spaces status=%d body=%s", rec.Code, rec.Body.String())
	}
	if len(policyCalls) != 1 || policyCalls[0] != "sp-finance:local_only" {
		t.Fatalf("expected SetSpaceModelPolicy call, got %v", policyCalls)
	}
	if len(createdSlugs) != 1 || createdSlugs[0] != "finance" {
		t.Fatalf("expected OnSpaceCreated call, got %v", createdSlugs)
	}

	// Duplicate slug -> 409 Conflict
	req = httptest.NewRequest(http.MethodPost, "/api/v1/spaces", strings.NewReader(`{"slug":"finance","name":"Finance Dup"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusConflict {
		t.Fatalf("expected 409 Conflict for dup slug, got %d body=%s", rec.Code, rec.Body.String())
	}

	// SetSpaceModelPolicy error propagates via MapErr
	policyErr = storage.ErrInvalid
	req = httptest.NewRequest(http.MethodPost, "/api/v1/spaces", strings.NewReader(`{"slug":"legal","name":"Legal","model_policy":"local_only"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 from SetSpaceModelPolicy error, got %d body=%s", rec.Code, rec.Body.String())
	}
	policyErr = nil

	// OnSpaceCreated error returns 500
	onCreatedErr = errors.New("mkdir failed")
	req = httptest.NewRequest(http.MethodPost, "/api/v1/spaces", strings.NewReader(`{"slug":"ops-team","name":"Ops Team"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("expected 500 from OnSpaceCreated error, got %d body=%s", rec.Code, rec.Body.String())
	}
	onCreatedErr = nil

	// 3. GET /api/v1/spaces/{slug} happy path & 404
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/spaces/finance", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /spaces/finance status=%d body=%s", rec.Code, rec.Body.String())
	}
	var detail SpaceDetailView
	_ = json.Unmarshal(rec.Body.Bytes(), &detail)
	if detail.Slug != "finance" || detail.ModelPolicy != "any" {
		t.Fatalf("unexpected space detail: %+v", detail)
	}
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/spaces/missing-slug", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for missing space, got %d", rec.Code)
	}

	// 4. PATCH /api/v1/spaces/{slug} on non-ExtendedStore returns 503 DATABASE_REQUIRED
	req = httptest.NewRequest(http.MethodPatch, "/api/v1/spaces/finance", strings.NewReader(`{"name":"Updated"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 on non-ExtendedStore PATCH, got %d body=%s", rec.Code, rec.Body.String())
	}

	// PATCH missing space -> 404
	req = httptest.NewRequest(http.MethodPatch, "/api/v1/spaces/missing", strings.NewReader(`{"name":"X"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 on PATCH missing space, got %d", rec.Code)
	}

	// 5. DELETE /api/v1/spaces/org-all -> 400; DELETE on non-ExtendedStore -> 503; DELETE missing -> 404
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/spaces/org-all", nil))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 deleting org-all, got %d body=%s", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/spaces/missing", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 deleting missing space, got %d", rec.Code)
	}
	rec = httptest.NewRecorder()
	router.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/spaces/finance", nil))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 deleting on non-ExtendedStore, got %d", rec.Code)
	}
}

func openIsolatedSpacesPG(t *testing.T) (*auth.Service, *storage.PostgresStore, *coreops.AuditService) {
	t.Helper()
	var candidates []string
	for _, key := range []string{"TEST_DATABASE_URL", "FDBASE_DATABASE_URL", "DATABASE_URL"} {
		if v := strings.TrimSpace(os.Getenv(key)); v != "" {
			candidates = append(candidates, v)
		}
	}
	if len(candidates) == 0 {
		candidates = []string{"postgres://fdbase:fdbase_change_me@127.0.0.1:5435/fdbase?sslmode=disable"}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	var adminMgr *db.Manager
	var baseDSN string
	for _, cand := range candidates {
		m, err := db.NewManager(ctx, db.Config{PooledURL: cand, MinMaxConns: 4})
		if err != nil {
			continue
		}
		if err := m.Ping(ctx); err != nil {
			m.Close()
			continue
		}
		adminMgr = m
		baseDSN = cand
		break
	}
	if adminMgr == nil {
		t.Skip("PG17 unreachable; skipping PG-backed spaces test")
	}

	var rnd [6]byte
	_, _ = rand.Read(rnd[:])
	dbName := "fdbase_spaces_" + hex.EncodeToString(rnd[:])
	if _, err := adminMgr.Pooled().Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, dbName)); err != nil {
		adminMgr.Close()
		t.Fatalf("create db %s: %v", dbName, err)
	}
	t.Cleanup(func() {
		defer adminMgr.Close()
		cCtx, cCancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cCancel()
		_, _ = adminMgr.Pooled().Exec(cCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, dbName))
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse DSN: %v", err)
	}
	u.Path = "/" + dbName
	testMgr, err := db.NewManager(ctx, db.Config{PooledURL: u.String(), MinMaxConns: 6})
	if err != nil {
		t.Fatalf("connect test db: %v", err)
	}
	t.Cleanup(testMgr.Close)
	if err := storage.Migrate(ctx, testMgr.Pooled()); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	return auth.NewService(testMgr.Pooled(), nil), storage.NewPostgresStore(testMgr.Pooled()), coreops.NewAuditService(testMgr.Pooled())
}

func TestSpacesHandler_PG17_CRUDAndRBAC(t *testing.T) {
	authSvc, pgStore, auditSvc := openIsolatedSpacesPG(t)
	ctx := context.Background()

	boot, err := authSvc.Bootstrap(ctx, auth.BootstrapInput{
		OrgName:     "Spaces Org",
		Username:    "owner1",
		DisplayName: "Owner",
		Password:    "StrongPass!1234",
	})
	if err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}
	member, err := authSvc.CreateUser(ctx, boot.User, auth.CreateUserInput{
		Username:    "member1",
		DisplayName: "Member",
		Password:    "StrongPass!1234",
		Role:        auth.RoleMember,
	})
	if err != nil {
		t.Fatalf("CreateUser: %v", err)
	}

	h := &Handler{
		Auth:  authSvc,
		Store: pgStore,
		Audit: auditSvc,
	}

	ownerCookieP := auth.Principal{Org: boot.Org, User: boot.User, AuthMethod: auth.AuthMethodCookie}
	ownerTokenP := auth.Principal{Org: boot.Org, User: boot.User, AuthMethod: auth.AuthMethodBearer}
	memberCookieP := auth.Principal{Org: boot.Org, User: member, AuthMethod: auth.AuthMethodCookie}

	ownerRouter := mountSpacesRouter(h, &ownerCookieP)
	ownerTokenRouter := mountSpacesRouter(h, &ownerTokenP)
	memberRouter := mountSpacesRouter(h, &memberCookieP)
	anonRouter := mountSpacesRouter(h, nil)

	// Unauthenticated list -> 401
	rec := httptest.NewRecorder()
	anonRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/spaces", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unauthenticated list, got %d", rec.Code)
	}

	// Member cannot create space -> 403
	req := httptest.NewRequest(http.MethodPost, "/api/v1/spaces", strings.NewReader(`{"slug":"eng","name":"Engineering"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for member create, got %d body=%s", rec.Code, rec.Body.String())
	}

	// Owner creates space -> 201
	req = httptest.NewRequest(http.MethodPost, "/api/v1/spaces", strings.NewReader(`{"slug":"eng","name":"Engineering","description":"Core eng"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("expected 201 for owner create, got %d body=%s", rec.Code, rec.Body.String())
	}

	// Member without grant cannot GET eng -> 403
	rec = httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/spaces/eng", nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for member get without grant, got %d", rec.Code)
	}

	// Owner PATCH updates name, model_policy=local_only, allow_cross_ref=true
	req = httptest.NewRequest(http.MethodPatch, "/api/v1/spaces/eng", strings.NewReader(`{"name":"Engineering V2","model_policy":"local_only","allow_cross_ref":true}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 on owner PATCH, got %d body=%s", rec.Code, rec.Body.String())
	}
	var updated SpaceDetailView
	_ = json.Unmarshal(rec.Body.Bytes(), &updated)
	if updated.Name != "Engineering V2" || updated.ModelPolicy != "local_only" || !updated.AllowCrossRef {
		t.Fatalf("unexpected updated detail: %+v", updated)
	}

	// Owner GET reflects updated ExtendedStore fields
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/spaces/eng", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /spaces/eng status=%d", rec.Code)
	}
	var fetched SpaceDetailView
	_ = json.Unmarshal(rec.Body.Bytes(), &fetched)
	if fetched.ModelPolicy != "local_only" || !fetched.AllowCrossRef {
		t.Fatalf("GET did not reflect ExtendedStore fields: %+v", fetched)
	}

	// Member cannot PATCH -> 403
	req = httptest.NewRequest(http.MethodPatch, "/api/v1/spaces/eng", strings.NewReader(`{"name":"Hijack"}`))
	req.Header.Set("Content-Type", "application/json")
	rec = httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, req)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for member PATCH, got %d", rec.Code)
	}

	// DELETE requires interactive session cookie (API token rejected with 403)
	rec = httptest.NewRecorder()
	ownerTokenRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/spaces/eng", nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for API token DELETE, got %d body=%s", rec.Code, rec.Body.String())
	}

	// Member with cookie cannot DELETE -> 403
	rec = httptest.NewRecorder()
	memberRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/spaces/eng", nil))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403 for member DELETE, got %d", rec.Code)
	}

	// Owner with cookie deletes eng -> 200
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodDelete, "/api/v1/spaces/eng", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 for owner DELETE, got %d body=%s", rec.Code, rec.Body.String())
	}
	var delResp struct {
		Deleted string `json:"deleted"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &delResp)
	if delResp.Deleted != "eng" {
		t.Fatalf("unexpected delete response: %+v", delResp)
	}

	// Subsequent GET returns 404
	rec = httptest.NewRecorder()
	ownerRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/spaces/eng", nil))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 after delete, got %d", rec.Code)
	}
}
