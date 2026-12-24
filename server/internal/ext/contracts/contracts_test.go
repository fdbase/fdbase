package contracts

import (
	"context"
	"errors"
	"testing"
)

func TestDashboardMetricCollectorFunc(t *testing.T) {
	ctx := context.Background()

	nilCol := DashboardMetricCollectorFunc{Name: "empty"}
	if nilCol.CollectorName() != "empty" {
		t.Fatalf("unexpected CollectorName: %q", nilCol.CollectorName())
	}
	if snap, err := nilCol.CollectDashboardMetrics(ctx, MetricScope{OrgID: "o1"}); err != nil || snap.DocumentsProcessed != 0 {
		t.Fatalf("nil Fn CollectDashboardMetrics = (%+v, %v)", snap, err)
	}

	liveCol := DashboardMetricCollectorFunc{
		Name: "docs",
		Fn: func(context.Context, MetricScope) (ModuleMetricSnapshot, error) {
			return ModuleMetricSnapshot{DocumentsProcessed: 42, ExtraHoursSaved: 3.5}, nil
		},
	}
	if snap, err := liveCol.CollectDashboardMetrics(ctx, MetricScope{OrgID: "o1"}); err != nil || snap.DocumentsProcessed != 42 || snap.ExtraHoursSaved != 3.5 {
		t.Fatalf("live Fn CollectDashboardMetrics = (%+v, %v)", snap, err)
	}
}

func TestSentinelErrorsDistinct(t *testing.T) {
	errs := []error{
		ErrCloudFileNotFound,
		ErrRoomConversationNotFound,
		ErrRoomConversationInvalid,
		ErrRoomConversationConflict,
	}
	for i, a := range errs {
		if a == nil || a.Error() == "" {
			t.Fatalf("sentinel error[%d] must be non-empty", i)
		}
		for j, b := range errs {
			if i != j && errors.Is(a, b) {
				t.Fatalf("sentinel errors %d and %d must be distinct", i, j)
			}
		}
	}
}
