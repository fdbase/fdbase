package workflows

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestPreviewSchedule_ValidInvalidAndClamping(t *testing.T) {
	fx := openTestPG(t)
	svc := NewService(fx.pool, nil, nil)
	ctx := context.Background()

	t.Run("valid workday schedule returns 3 upcoming occurrences", func(t *testing.T) {
		res, err := svc.PreviewSchedule(ctx, "", SchedulePreviewInput{
			CronExpr:       "0 9 * * 1-5",
			Timezone:       "Asia/Shanghai",
			HolidayCountry: "CN",
			WorkdaysOnly:   true,
			Count:          3,
		})
		if err != nil {
			t.Fatalf("unexpected err: %v", err)
		}
		if !res.Valid {
			t.Fatalf("expected valid schedule preview, got error: %s", res.Error)
		}
		if len(res.NextRuns) != 3 || len(res.Occurrences) != 3 {
			t.Fatalf("expected 3 runs & 3 occurrences, got next_runs=%d occurrences=%d", len(res.NextRuns), len(res.Occurrences))
		}
		var prev time.Time
		for i, occ := range res.Occurrences {
			if occ.RunAt.IsZero() || occ.LocalTime == "" || occ.Weekday == "" {
				t.Fatalf("occurrence[%d] missing required metadata: %+v", i, occ)
			}
			if !prev.IsZero() && !occ.RunAt.After(prev) {
				t.Fatalf("occurrences not strictly increasing: prev=%s cur=%s", prev, occ.RunAt)
			}
			prev = occ.RunAt
		}
	})

	t.Run("count defaults to 3 and clamps at 10", func(t *testing.T) {
		def, err := svc.PreviewSchedule(ctx, "", SchedulePreviewInput{
			CronExpr: "0 10 * * *",
			Timezone: "UTC",
			Count:    0,
		})
		if err != nil || !def.Valid || len(def.NextRuns) != 3 {
			t.Fatalf("expected default 3 runs, got valid=%v len=%d err=%v/%s", def.Valid, len(def.NextRuns), err, def.Error)
		}
		clamped, err := svc.PreviewSchedule(ctx, "", SchedulePreviewInput{
			CronExpr: "0 10 * * *",
			Timezone: "UTC",
			Count:    50,
		})
		if err != nil || !clamped.Valid || len(clamped.NextRuns) != 10 {
			t.Fatalf("expected clamped 10 runs, got valid=%v len=%d err=%v/%s", clamped.Valid, len(clamped.NextRuns), err, clamped.Error)
		}
	})

	t.Run("invalid cron returns error", func(t *testing.T) {
		_, err := svc.PreviewSchedule(ctx, "", SchedulePreviewInput{
			CronExpr: "not-a-cron",
			Timezone: "Asia/Shanghai",
		})
		if err == nil {
			t.Fatalf("expected invalid cron error")
		}
	})

	t.Run("invalid timezone returns error", func(t *testing.T) {
		_, err := svc.PreviewSchedule(ctx, "", SchedulePreviewInput{
			CronExpr: "0 9 * * *",
			Timezone: "Mars/Olympus_Mons",
		})
		if err == nil {
			t.Fatalf("expected invalid timezone error")
		}
	})
}

func TestStepOutputKey_UsesIDThenNameThenIndex(t *testing.T) {
	if got := stepOutputKey(WorkflowStep{ID: "explicit_id", Name: "step_name"}, 0); got != "explicit_id" {
		t.Fatalf("expected explicit_id, got %q", got)
	}
	if got := stepOutputKey(WorkflowStep{Name: "ai_inspect"}, 0); got != "ai_inspect" {
		t.Fatalf("expected ai_inspect, got %q", got)
	}
	if got := stepOutputKey(WorkflowStep{}, 2); got != "step_2" {
		t.Fatalf("expected step_2, got %q", got)
	}
}

func TestWebhookSecretRequiresVault(t *testing.T) {
	svc := &Service{}
	if _, err := svc.encryptWebhookSecret("wf-1", "whsec_secret"); !errors.Is(err, ErrVaultRequired) {
		t.Fatalf("expected ErrVaultRequired on encrypt without vault, got %v", err)
	}
	if _, err := svc.decryptWebhookSecret("wf-1", "enc:v1:abc"); !errors.Is(err, ErrVaultRequired) {
		t.Fatalf("expected ErrVaultRequired on decrypt without vault, got %v", err)
	}
}
