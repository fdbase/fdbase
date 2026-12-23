package conversations

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"

	coreconv "github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/platform/ha"
)

func TestInternalClusterRunCancel_FailClosedWhenSecretEmpty(t *testing.T) {
	emptySecretBus := &ha.ControlBus{}
	h := &Handler{
		HA:            emptySecretBus,
		Conversations: &coreconv.Service{},
	}
	r := chi.NewRouter()
	h.RegisterRaw(r, func(string, string, http.HandlerFunc) {})

	req := httptest.NewRequest(http.MethodPost, ha.InternalRunCancelPath, strings.NewReader(`{"conversation_id":"conv-1"}`))
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)

	if rec.Code != http.StatusUnauthorized && rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("POST %s with empty ClusterSecret MUST fail closed (401 or 503), got %d: %s",
			ha.InternalRunCancelPath, rec.Code, rec.Body.String())
	}
}
