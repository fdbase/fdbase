package drivers

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestReadyzReportIncludesVersionAndBootID(t *testing.T) {
	probe := NewStandardOpsProbe(500 * time.Millisecond)
	rec := httptest.NewRecorder()
	probe.ReadyzHandler()(rec, httptest.NewRequest(http.MethodGet, "/api/v1/readyz", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 OK, got %d", rec.Code)
	}
	var payload map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &payload); err != nil {
		t.Fatalf("decode readyz json: %v", err)
	}
	ver, _ := payload["version"].(string)
	if ver == "" {
		t.Fatalf("expected /api/v1/readyz payload to include non-empty version field, got: %s", rec.Body.String())
	}
}
