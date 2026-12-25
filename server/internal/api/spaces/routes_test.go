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

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/platform/db"
	"github.com/fdbase/fdbase/server/internal/storage"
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

func TestDefaultSpaceResolver_AndModeOPCConvergence(t *testing.T) {
	resolver := NewDefaultSpaceResolver()
	allSpaces := []storage.Space{
		{ID: "sp-org", Slug: "org-all", Name: "Workspace", Kind: "enterprise"},
		{ID: "sp-alice", Slug: "personal-alice", Name: "Alice Personal Space", Kind: "personal"},
		{ID: "sp-notes", Slug: "notes", Name: "Notes", Kind: "personal"},
	}

	// ModeOPC: prefers personal-alice and omits redundant enterprise org-all unless include_all=true.
	opcDefault, ok := resolver.ResolveDefault(auth.ModeOPC, "alice", allSpaces)
	if !ok || opcDefault.Slug != "personal-alice" {
		t.Fatalf("ModeOPC ResolveDefault = (%+v, %v), want personal-alice", opcDefault, ok)
	}
	opcList := resolver.ConvergeList(auth.ModeOPC, "alice", allSpaces, false)
	if len(opcList) != 2 || opcList[0].Slug != "personal-alice" {
		t.Fatalf("ModeOPC ConvergeList = %+v, want [personal-alice, notes]", opcList)
	}
	for _, sp := range opcList {
		if sp.Slug == "org-all" {
			t.Fatalf("ModeOPC default list must not expose redundant enterprise org-all: %+v", opcList)
		}
	}
	opcIncludeAll := resolver.ConvergeList(auth.ModeOPC, "alice", allSpaces, true)
	if len(opcIncludeAll) != 3 {
		t.Fatalf("ModeOPC ConvergeList(includeAll=true) = %d, want 3", len(opcIncludeAll))
	}

	// ModeOPC fallback when no personal space exists: keeps org-all intact.
	onlyOrgAll := []storage.Space{allSpaces[0]}
	if fb := resolver.ConvergeList(auth.ModeOPC, "alice", onlyOrgAll, false); len(fb) != 1 || fb[0].Slug != "org-all" {
		t.Fatalf("ModeOPC fallback without personal space = %+v, want [org-all]", fb)
	}

	// ModeEnterprise: preserves org-all as default and lists all spaces.
	entDefault, ok := resolver.ResolveDefault(auth.ModeEnterprise, "alice", allSpaces)
	if !ok || entDefault.Slug != "org-all" {
		t.Fatalf("ModeEnterprise ResolveDefault = (%+v, %v), want org-all", entDefault, ok)
	}
	entList := resolver.ConvergeList(auth.ModeEnterprise, "alice", allSpaces, false)
	if len(entList) != 3 {
		t.Fatalf("ModeEnterprise ConvergeList = %d, want 3", len(entList))
	}

	// HTTP handler verification: ModeOPC hides redundant org-all from GET /api/v1/spaces while
	// preserving GET /api/v1/spaces?include_all=true and direct GET /api/v1/spaces/org-all!
	store := newFakeBasicSpaceStore()
	store.spaces["personal-alice"] = storage.Space{
		ID:        "sp-personal-alice",
		OrgID:     httpx.DefaultOrgID,
		Slug:      "personal-alice",
		Name:      "Alice Personal Space",
		Kind:      "personal",
		MountPath: "spaces/personal-alice",
		CreatedAt: time.Now().UTC(),
	}
	opcPrincipal := auth.Principal{
		Org:        auth.Organization{ID: httpx.DefaultOrgID, Mode: auth.ModeOPC},
		User:       auth.User{ID: "u-alice", Username: "alice", Role: auth.RoleOwner, Status: auth.StatusActive},
		AuthMethod: auth.AuthMethodCookie,
	}
	entPrincipal := opcPrincipal
	entPrincipal.Org.Mode = auth.ModeEnterprise

	opcRouter := mountSpacesRouter(&Handler{Store: store}, &opcPrincipal)
	entRouter := mountSpacesRouter(&Handler{Store: store}, &entPrincipal)

	rec := httptest.NewRecorder()
	opcRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/spaces", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("OPC GET /spaces status=%d body=%s", rec.Code, rec.Body.String())
	}
	var opcResp struct {
		Items            []storage.Space `json:"items"`
		DefaultSpaceSlug string          `json:"default_space_slug"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &opcResp); err != nil {
		t.Fatalf("decode OPC list: %v", err)
	}
	if len(opcResp.Items) != 1 || opcResp.Items[0].Slug != "personal-alice" || opcResp.DefaultSpaceSlug != "personal-alice" {
		t.Fatalf("expected converged single personal space in ModeOPC, got %+v", opcResp)
	}

	// ?include_all=true returns org-all as well.
	rec = httptest.NewRecorder()
	opcRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/spaces?include_all=true", nil))
	var opcAllResp struct {
		Items            []storage.Space `json:"items"`
		DefaultSpaceSlug string          `json:"default_space_slug"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &opcAllResp)
	if len(opcAllResp.Items) != 2 || opcAllResp.DefaultSpaceSlug != "personal-alice" {
		t.Fatalf("expected 2 spaces with include_all=true, got %+v", opcAllResp)
	}

	// Direct /api/v1/spaces/org-all remains 100% accessible in ModeOPC.
	rec = httptest.NewRecorder()
	opcRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/spaces/org-all", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 on direct GET /spaces/org-all in ModeOPC, got %d body=%s", rec.Code, rec.Body.String())
	}

	// Enterprise mode returns both spaces and default_space_slug == "org-all".
	rec = httptest.NewRecorder()
	entRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/spaces", nil))
	var entResp struct {
		Items            []storage.Space `json:"items"`
		DefaultSpaceSlug string          `json:"default_space_slug"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &entResp)
	if len(entResp.Items) != 2 || entResp.DefaultSpaceSlug != "org-all" {
		t.Fatalf("expected 2 spaces with default org-all in ModeEnterprise, got %+v", entResp)
	}
}

func TestSpacesHandler_PG17_ModeOPCDefaultLocalizationAndUpgrade(t *testing.T) {
	authSvc, pgStore, auditSvc := openIsolatedSpacesPG(t)
	ctx := context.Background()

	// 1. Bootstrap in personal mode (ModeOPC) with zh-CN locale.
	boot, err := authSvc.Bootstrap(ctx, auth.BootstrapInput{
		OrgName:       "Solo Studio",
		Mode:          auth.ModeOPC,
		DefaultLocale: "zh-CN",
		Username:      "solo",
		DisplayName:   "Solo",
		Password:      "StrongPass!1234",
	})
	if err != nil {
		t.Fatalf("Bootstrap(ModeOPC): %v", err)
	}
	orgAllOPC, err := pgStore.GetSpaceBySlug(ctx, boot.Org.ID, "org-all")
	if err != nil {
		t.Fatalf("GetSpaceBySlug(org-all): %v", err)
	}
	if orgAllOPC.Name != "默认空间" {
		t.Fatalf("expected ModeOPC zh-CN org-all localized to '默认空间', got %q", orgAllOPC.Name)
	}

	h := &Handler{Auth: authSvc, Store: pgStore, Audit: auditSvc}
	opcPrincipal := auth.Principal{Org: boot.Org, User: boot.User, AuthMethod: auth.AuthMethodCookie}
	opcRouter := mountSpacesRouter(h, &opcPrincipal)

	// Default list converges to personal-solo (and placeholder personal if not reconciled yet), omitting redundant org-all.
	rec := httptest.NewRecorder()
	opcRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/spaces", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /spaces (ModeOPC) = %d %s", rec.Code, rec.Body.String())
	}
	var opcList struct {
		Items            []storage.Space `json:"items"`
		DefaultSpaceSlug string          `json:"default_space_slug"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &opcList)
	if opcList.DefaultSpaceSlug != "personal-solo" {
		t.Fatalf("ModeOPC default_space_slug = %q, want personal-solo", opcList.DefaultSpaceSlug)
	}
	for _, sp := range opcList.Items {
		if sp.Slug == "org-all" {
			t.Fatalf("ModeOPC GET /spaces must omit redundant org-all, got %+v", opcList.Items)
		}
	}

	// Direct /api/v1/spaces/org-all still succeeds in ModeOPC.
	rec = httptest.NewRecorder()
	opcRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/spaces/org-all", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("direct GET /spaces/org-all in ModeOPC = %d", rec.Code)
	}

	// 2. Upgrade org to ModeEnterprise -> org-all re-localizes to "全员空间" and appears in default list.
	modeEnt := auth.ModeEnterprise
	upgradedOrg, err := authSvc.UpdateOrganization(ctx, auth.UpdateOrganizationInput{
		OrgID: boot.Org.ID,
		Mode:  &modeEnt,
	})
	if err != nil {
		t.Fatalf("UpdateOrganization(enterprise): %v", err)
	}
	orgAllEnt, err := pgStore.GetSpaceBySlug(ctx, boot.Org.ID, "org-all")
	if err != nil {
		t.Fatalf("GetSpaceBySlug(org-all after upgrade): %v", err)
	}
	if orgAllEnt.Name != "全员空间" {
		t.Fatalf("expected upgraded ModeEnterprise zh-CN org-all name '全员空间', got %q", orgAllEnt.Name)
	}

	entPrincipal := auth.Principal{Org: upgradedOrg, User: boot.User, AuthMethod: auth.AuthMethodCookie}
	entRouter := mountSpacesRouter(h, &entPrincipal)
	rec = httptest.NewRecorder()
	entRouter.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/v1/spaces", nil))
	var entList struct {
		Items            []storage.Space `json:"items"`
		DefaultSpaceSlug string          `json:"default_space_slug"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &entList)
	if entList.DefaultSpaceSlug != "org-all" {
		t.Fatalf("ModeEnterprise default_space_slug = %q, want org-all", entList.DefaultSpaceSlug)
	}
	sawOrgAll := false
	for _, sp := range entList.Items {
		if sp.Slug == "org-all" {
			sawOrgAll = true
		}
	}
	if !sawOrgAll {
		t.Fatalf("ModeEnterprise GET /spaces must include org-all, got %+v", entList.Items)
	}
}
