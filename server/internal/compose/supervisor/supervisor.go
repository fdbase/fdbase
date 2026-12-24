package supervisor

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/modules/meetings"
	"github.com/realchendahuang/fdbase/server/internal/modules/workflows"
	"github.com/realchendahuang/fdbase/server/internal/platform/compute"
)

// Deps configures all periodic sweeps managed by StartBackgroundSupervisor.
type Deps struct {
	Workflows *workflows.Service
	Approvals *approvals.Service
	Meetings  *meetings.Service
	Compute   *compute.Service
	DevStudio *devstudio.Service

	WorkflowScheduleInterval time.Duration // default 15s
	WorkflowDigestInterval   time.Duration // default 30s
	ApprovalExpireInterval   time.Duration // default 30s
	MeetingPurgeInterval     time.Duration // default 5m
	ComputeReapInterval      time.Duration // default 30s

	Logger *slog.Logger
}

// StartBackgroundSupervisor launches graceful, cancellable, panic-recovered periodic tickers
// backed by Cordis runtime.SchedulerRegistry (guaranteed zero goroutine leak on stop).
func StartBackgroundSupervisor(ctx context.Context, deps Deps) func() {
	logger := deps.Logger
	if logger == nil {
		logger = slog.Default()
	}

	schedInterval := deps.WorkflowScheduleInterval
	if schedInterval <= 0 {
		schedInterval = 15 * time.Second
	}
	digestInterval := deps.WorkflowDigestInterval
	if digestInterval <= 0 {
		digestInterval = 30 * time.Second
	}
	approvalInterval := deps.ApprovalExpireInterval
	if approvalInterval <= 0 {
		approvalInterval = 30 * time.Second
	}
	meetingInterval := deps.MeetingPurgeInterval
	if meetingInterval <= 0 {
		meetingInterval = 5 * time.Minute
	}
	reapInterval := deps.ComputeReapInterval
	if reapInterval <= 0 {
		reapInterval = 30 * time.Second
	}

	reg := extruntime.NewSchedulerRegistry()

	if deps.Workflows != nil {
		wfSvc := deps.Workflows
		_, _ = reg.Register(ctx, "mod-workflows", extruntime.ScheduledJobSpec{
			Name: "workflows.schedules", Interval: schedInterval, TickTimeout: 45 * time.Second, Logger: logger,
		}, func(tCtx context.Context) {
			if n, err := wfSvc.ProcessDueSchedules(tCtx, time.Now().UTC(), 20); err != nil {
				logger.Warn("workflows schedule sweep failed", "error", err)
			} else if n > 0 {
				logger.Info("workflows schedule sweep triggered runs", "count", n)
			}
		})
		_, _ = reg.Register(ctx, "mod-workflows", extruntime.ScheduledJobSpec{
			Name: "workflows.digests", Interval: digestInterval, TickTimeout: 20 * time.Second, Logger: logger,
		}, func(tCtx context.Context) {
			if cards, err := wfSvc.FlushDigests(tCtx, true); err != nil {
				logger.Warn("workflows digest flush failed", "error", err)
			} else if len(cards) > 0 {
				logger.Info("workflows digest buffer flushed", "cards", len(cards))
			}
		})
	}

	if deps.Approvals != nil {
		approvalSvc := deps.Approvals
		_, _ = reg.Register(ctx, "core-approvals", extruntime.ScheduledJobSpec{
			Name: "approvals.expire", Interval: approvalInterval, TickTimeout: 20 * time.Second, Logger: logger,
		}, func(tCtx context.Context) {
			if n, err := approvalSvc.ExpirePending(tCtx); err != nil {
				logger.Warn("approvals expire sweep failed", "error", err)
			} else if n > 0 {
				logger.Info("expired pending approvals", "count", n)
			}
		})
	}

	if deps.Meetings != nil {
		meetingsSvc := deps.Meetings
		_, _ = reg.Register(ctx, "mod-meetings", extruntime.ScheduledJobSpec{
			Name: "meetings.purge_raw", Interval: meetingInterval, TickTimeout: 60 * time.Second, Logger: logger,
		}, func(tCtx context.Context) {
			if res, err := meetingsSvc.PurgeExpiredRaw(tCtx, time.Now().UTC()); err != nil {
				logger.Warn("meetings raw retention purge failed", "error", err)
			} else if res != nil && res.PurgedCount > 0 {
				logger.Info("purged expired raw meetings", "purged", res.PurgedCount, "audio_deleted", res.AudioFilesDeleted)
			}
		})
	}

	computeSvc := deps.Compute
	if computeSvc == nil && deps.DevStudio != nil {
		computeSvc = deps.DevStudio.Compute()
	}
	if computeSvc != nil {
		_, _ = reg.Register(ctx, "platform-compute", extruntime.ScheduledJobSpec{
			Name: "compute.reap_nodes", Interval: reapInterval, TickTimeout: 20 * time.Second, Logger: logger,
		}, func(tCtx context.Context) {
			if n, err := computeSvc.ReapExpiredNodes(tCtx); err != nil {
				logger.Warn("compute node reap failed", "error", err)
			} else if n > 0 {
				logger.Info("reaped expired compute nodes", "count", n)
			}
		})
	}

	var stopOnce sync.Once
	return func() {
		stopOnce.Do(func() {
			reg.StopAll()
		})
	}
}
