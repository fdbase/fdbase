package drivers

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestStandardOpsProbeHealthzReadyzAndMigrationState(t *testing.T) {
	probe := NewStandardOpsProbe(500 * time.Millisecond)

	probe.RegisterLiveness("process", func(_ context.Context) CheckResult {
		return CheckResult{Status: StatusOK, Message: "alive"}
	})
	probe.RegisterReadiness("postgres", func(_ context.Context) CheckResult {
		return CheckResult{Status: StatusOK, Message: "connected"}
	})
	probe.RegisterReadiness("storage", func(_ context.Context) CheckResult {
		return CheckResult{Status: StatusOK, Message: "os.Root ready"}
	})

	// Healthy baseline
	h := probe.Healthz(context.Background())
	if h.Status != StatusOK || !h.Ready || len(h.Checks) != 1 {
		t.Fatalf("unexpected Healthz report: %+v", h)
	}
	r := probe.Readyz(context.Background())
	if r.Status != StatusOK || !r.Ready || len(r.Checks) != 2 {
		t.Fatalf("unexpected Readyz report: %+v", r)
	}

	// During DB migration: /healthz stays 200 OK while /readyz returns 503 with migrating=true
	probe.SetMigrating(true)
	recH := httptest.NewRecorder()
	probe.HealthzHandler()(recH, httptest.NewRequest(http.MethodGet, "/api/v1/healthz", nil))
	if recH.Code != http.StatusOK {
		t.Fatalf("expected /healthz 200 during migration, got %d", recH.Code)
	}

	recR := httptest.NewRecorder()
	probe.ReadyzHandler()(recR, httptest.NewRequest(http.MethodGet, "/api/v1/readyz", nil))
	if recR.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected /readyz 503 during migration, got %d", recR.Code)
	}
	var migReport ProbeReport
	if err := json.Unmarshal(recR.Body.Bytes(), &migReport); err != nil {
		t.Fatalf("decode readyz body: %v", err)
	}
	if migReport.Ready || !migReport.Migrating {
		t.Fatalf("expected Ready=false, Migrating=true, got %+v", migReport)
	}

	// Clear migrating; add degraded and panicking checks
	probe.SetMigrating(false)
	probe.RegisterReadiness("disk_watermark", func(_ context.Context) CheckResult {
		return CheckResult{Status: StatusDegraded, Message: "86% disk used"}
	})
	rDeg := probe.Readyz(context.Background())
	if rDeg.Status != StatusDegraded || !rDeg.Ready {
		t.Fatalf("expected degraded-but-ready status, got %+v", rDeg)
	}

	// Panicking readiness probe must be recovered and reported as StatusDown -> 503
	probe.RegisterReadiness("broken_dep", func(_ context.Context) CheckResult {
		panic("unexpected nil deref")
	})
	recDown := httptest.NewRecorder()
	probe.ReadyzHandler()(recDown, httptest.NewRequest(http.MethodGet, "/api/v1/readyz", nil))
	if recDown.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected /readyz 503 when a check panics, got %d", recDown.Code)
	}
}
