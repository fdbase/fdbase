package fabric

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/danielgtaylor/huma/v2"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	"github.com/realchendahuang/fdbase/server/internal/platform/compute"
)

func TestComputeErrorMapperParity(t *testing.T) {
	cases := []struct {
		name   string
		err    error
		status int
	}{
		{"invalid node token", fmt.Errorf("wrap: %w", compute.ErrInvalidNodeToken), http.StatusUnauthorized},
		{"permission denied", fmt.Errorf("wrap: %w", compute.ErrPermissionDenied), http.StatusForbidden},
		{"quota exceeded", fmt.Errorf("wrap: %w", compute.ErrQuotaExceeded), http.StatusTooManyRequests},
		{"not found", fmt.Errorf("wrap: %w", compute.ErrNotFound), http.StatusNotFound},
		{"conflict", fmt.Errorf("wrap: %w", compute.ErrConflict), http.StatusConflict},
		{"invalid input", fmt.Errorf("wrap: %w", compute.ErrInvalidInput), http.StatusBadRequest},
		{"database required", fmt.Errorf("wrap: %w", compute.ErrDatabaseRequired), http.StatusServiceUnavailable},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			mapped := httpx.MapErr(tc.err)
			se, ok := mapped.(huma.StatusError)
			if !ok {
				t.Fatalf("expected huma.StatusError, got %T (%v)", mapped, mapped)
			}
			if se.GetStatus() != tc.status {
				t.Fatalf("httpx.MapErr(%v) status = %d, want %d", tc.err, se.GetStatus(), tc.status)
			}
		})
	}
}
