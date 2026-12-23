package spaces

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	"github.com/realchendahuang/fdbase/server/internal/storage"
)

type minimalSpacesStore struct {
	spaces  []storage.Space
	listErr error
}

func (m minimalSpacesStore) ListSpaces(context.Context) ([]storage.Space, error) {
	return m.spaces, m.listErr
}
func (m minimalSpacesStore) GetSpaceBySlug(_ context.Context, _, slug string) (storage.Space, error) {
	for _, sp := range m.spaces {
		if sp.Slug == slug {
			return sp, nil
		}
	}
	return storage.Space{}, storage.ErrNotFound
}
func (m minimalSpacesStore) CreateSpace(_ context.Context, in storage.CreateSpaceInput) (storage.Space, error) {
	return storage.Space{ID: "sp-new", OrgID: in.OrgID, Slug: in.Slug, Name: in.Name, Kind: in.Kind}, nil
}
func (m minimalSpacesStore) BackendName() string { return "minimal" }

func TestOptimizedSpacesEdgeCases(t *testing.T) {
	h := &Handler{
		Store: minimalSpacesStore{spaces: []storage.Space{{ID: "sp-1", Slug: "demo", Name: "Demo", Kind: "department"}}},
	}
	h.RegisterRaw(nil, nil)

	r := chi.NewRouter()
	api := humachi.New(r, huma.DefaultConfig("spaces-opt-test", "1.0.0"))
	h.RegisterHuma(api)

	// PATCH on non-ExtendedStore returns 503 DATABASE_REQUIRED.
	req := httptest.NewRequest(http.MethodPatch, "/api/v1/spaces/demo", strings.NewReader(`{"name":"Updated"}`))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 on non-ExtendedStore update, got %d: %s", rec.Code, rec.Body.String())
	}

	// DELETE on non-ExtendedStore returns 503 DATABASE_REQUIRED.
	delReq := httptest.NewRequest(http.MethodDelete, "/api/v1/spaces/demo", nil)
	delRec := httptest.NewRecorder()
	r.ServeHTTP(delRec, delReq)
	if delRec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 on non-ExtendedStore delete, got %d: %s", delRec.Code, delRec.Body.String())
	}

	// GET /api/v1/spaces when store returns nil slice normalizes to empty array.
	hNil := &Handler{Store: minimalSpacesStore{}}
	rNil := chi.NewRouter()
	hNil.RegisterHuma(humachi.New(rNil, huma.DefaultConfig("spaces-nil-test", "1.0.0")))
	listRec := httptest.NewRecorder()
	rNil.ServeHTTP(listRec, httptest.NewRequest(http.MethodGet, "/api/v1/spaces", nil))
	if listRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on nil list, got %d", listRec.Code)
	}

	// POST /api/v1/spaces with omitted kind defaults to "department".
	createReq := httptest.NewRequest(http.MethodPost, "/api/v1/spaces", strings.NewReader(`{"slug":"eng-opt","name":"Eng"}`))
	createReq.Header.Set("Content-Type", "application/json")
	createRec := httptest.NewRecorder()
	rNil.ServeHTTP(createRec, createReq)
	if createRec.Code != http.StatusCreated {
		t.Fatalf("expected 201 on create space, got %d: %s", createRec.Code, createRec.Body.String())
	}

	// ExtendedStore DeleteSpace returning ErrNotFound maps to 404.
	hExt := &Handler{Store: stubExtSpacesStore{minimalSpacesStore: minimalSpacesStore{spaces: []storage.Space{{ID: "sp-1", Slug: "demo", Name: "Demo"}}}}}
	rExt := chi.NewRouter()
	hExt.RegisterHuma(humachi.New(rExt, huma.DefaultConfig("spaces-ext-test", "1.0.0")))
	delNF := httptest.NewRecorder()
	rExt.ServeHTTP(delNF, httptest.NewRequest(http.MethodDelete, "/api/v1/spaces/demo", nil))
	if delNF.Code != http.StatusNotFound {
		t.Fatalf("expected 404 when DeleteSpace returns ErrNotFound, got %d", delNF.Code)
	}
}

type stubExtSpacesStore struct {
	minimalSpacesStore
}

func (stubExtSpacesStore) GetSpaceDetail(context.Context, string) (storage.SpaceDetail, error) {
	return storage.SpaceDetail{}, storage.ErrNotFound
}
func (stubExtSpacesStore) UpdateSpace(context.Context, string, storage.UpdateSpaceInput) (storage.SpaceDetail, error) {
	return storage.SpaceDetail{}, storage.ErrInvalid
}
func (stubExtSpacesStore) DeleteSpace(context.Context, string, string) error {
	return storage.ErrNotFound
}
func (stubExtSpacesStore) GetSpaceModelPolicy(context.Context, string) (string, error) {
	return "any", nil
}
func (stubExtSpacesStore) ListAccessibleSpaces(context.Context, string, string, *string, bool, int) ([]storage.Space, error) {
	return nil, nil
}
func (stubExtSpacesStore) ReconcilePlaceholderPersonalSpace(context.Context, string) {}
