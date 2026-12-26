package ops

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/config"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/core/gateway"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/platform/ha"
	platformjobs "github.com/fdbase/fdbase/server/internal/platform/jobs"
)

// ASRStatusProbe abstracts optional meetings ASR status lookup so api/ops stays decoupled from modules/meetings.
type ASRStatusProbe func(ctx context.Context, orgID string) (configured bool, source, model string)

// ChannelDiagSummary is a secret-free channel diagnostic entry supplied by optional mod-channels.
type ChannelDiagSummary struct {
	Slug           string `json:"slug"`
	Driver         string `json:"driver"`
	Transport      string `json:"transport"`
	Enabled        bool   `json:"enabled"`
	HasCredentials bool   `json:"has_credentials"`
	Connected      bool   `json:"connected"`
	LastCheck      any    `json:"last_check,omitempty"`
}

// ChannelStatusProbe abstracts optional mod-channels status & diagnostics lookup.
type ChannelStatusProbe func(ctx context.Context, orgID string) ([]ChannelDiagSummary, error)

// DashboardProvider abstracts cross-domain executive dashboard aggregation (implemented by compose.DashboardService)
// so Layer 1/2 api/ops never imports internal/compose directly.
type DashboardProvider interface {
	GetOverview(ctx context.Context, orgID string, days int, spaceSlug string) (coreops.DashboardOverview, error)
	GetGovernanceHealth(ctx context.Context, orgID string, days int, spaceSlug string) (coreops.GovernanceHealthSummary, error)
	GetBrief(ctx context.Context, orgID string, days int, spaceSlug string) (coreops.ExecutiveBrief, error)
	ListAuditEvents(ctx context.Context, orgID, spaceSlug, category string, days, limit, offset int) ([]coreops.AuditEventRecord, int64, error)
}

// Handler exposes Ops, Backups, Audit Logs, GDPR DSAR, Support Bundle, and Dashboard v2 endpoints.
type Handler struct {
	DataDir       string
	Auth          *auth.Service
	Audit         *coreops.AuditService
	DualLedger    *coreops.DualLedgerService
	Dashboard     DashboardProvider
	GDPR          *coreops.GDPRService
	Backups       *coreops.BackupManager
	Updates       *coreops.UpdateService
	SupportBundle *coreops.SupportBundleService
	Diagnostics   *coreops.DiagnosticsService
	Jobs          *platformjobs.WorkerPool
	HA            *ha.ControlBus
	Gateway       *gateway.Store
	RunTokens     *gateway.RunTokenManager
	OnAuthRevoked func(userID string)
	ProbeChannels       ChannelStatusProbe
	ProbeASR            ASRStatusProbe
	UpgradeSSEHeartbeat time.Duration
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

type DualLedgerInput struct {
	Days int `query:"days" default:"7"`
}

type DualLedgerOutput struct {
	Body coreops.DualLedgerReport
}

type DSARSubjectInput struct {
	Body struct {
		UserID string `json:"user_id,omitempty"`
	}
}

type DSARExportOutput struct {
	Body coreops.DSARExport
}

type DSAREraseOutput struct {
	Body coreops.DSAREraseCertificate
}

type OpsJobsInput struct {
	Queue string `query:"queue" doc:"Optional queue name filter (e.g. refinery, table_recalc, hitl_resume, workflow_async)"`
	State string `query:"state" doc:"Optional job state filter (pending, running, retryable, completed, discarded)"`
	Limit int    `query:"limit" default:"50" minimum:"1" maximum:"500"`
}

type OpsJobsOutput struct {
	Body struct {
		WorkerID    string                             `json:"worker_id"`
		Channel     string                             `json:"channel"`
		Connected   bool                               `json:"connected"`
		Queues      map[string]platformjobs.QueueStats `json:"queues"`
		Total       platformjobs.QueueStats            `json:"total"`
		CollectedAt time.Time                          `json:"collected_at"`
		Jobs        []platformjobs.Job                 `json:"jobs"`
	}
}

type RetryOpsJobInput struct {
	ID string `path:"id"`
}

type RetryOpsJobOutput struct {
	Body struct {
		Job platformjobs.Job `json:"job"`
	}
}

type ListBackupsOutput struct {
	Body struct {
		Items []coreops.BackupRecord `json:"items"`
	}
}

type CreateBackupBodyInput struct {
	Body struct {
		Label           string `json:"label,omitempty"`
		KeepLastN       int    `json:"keep_last_n,omitempty"`
		RequireFullDump bool   `json:"require_full_dump,omitempty"`
	}
}

type RestoreBackupBodyInput struct {
	ID   string `path:"id"`
	Body *struct {
		PauseOutboundOnRestore bool  `json:"pause_outbound_on_restore,omitempty"`
		ReconcileAppSchemas    bool  `json:"reconcile_app_schemas,omitempty"`
		RestoreDataDirState    *bool `json:"restore_datadir_state,omitempty"`
	}
}

type BackupRestoreOutput struct {
	Body coreops.BackupRestoreResult
}

type RestoreFenceOutput struct {
	Body coreops.RestoreOutboundFenceState
}

type BackupDrillOutput struct {
	Body coreops.BackupDrillResult
}

type VerifyAuditChainOutput struct {
	Body struct {
		Chain        coreops.AuditChainVerification       `json:"chain"`
		MerkleEpochs coreops.AuditMerkleEpochVerification `json:"merkle_epochs"`
		Valid        bool                                 `json:"valid"`
	}
}

type BackupRecordOutput struct {
	Body coreops.BackupRecord
}

type BackupVerifyOutput struct {
	Body coreops.BackupVerifyResult
}

type BackupDryRunView struct {
	ID              string    `json:"id"`
	Valid           bool      `json:"valid"`
	Compatible      bool      `json:"compatible"`
	Format          string    `json:"format"`
	Mode            string    `json:"mode"`
	PGVersion       string    `json:"pg_version,omitempty"`
	BackupPGMajor   int       `json:"backup_pg_major"`
	TargetPGMajor   int       `json:"target_pg_major"`
	TableCount      int       `json:"table_count"`
	Tables          []string  `json:"tables"`
	TablesToRestore []string  `json:"tables_to_restore"`
	ExistingTables  []string  `json:"existing_tables"`
	MissingInTarget []string  `json:"missing_in_target"`
	Warnings        []string  `json:"warnings"`
	MasterKeyNotice string    `json:"master_key_notice"`
	Summary         string    `json:"summary,omitempty"`
	CheckedAt       time.Time `json:"checked_at"`
	Error           string    `json:"error,omitempty"`
}

type BackupDryRunOutput struct {
	Body BackupDryRunView
}

type ListAuditLogsInput struct {
	From       string `query:"from" doc:"ISO-8601 UTC start timestamp"`
	To         string `query:"to" doc:"ISO-8601 UTC end timestamp"`
	ActorID    string `query:"actor_id"`
	ActorType  string `query:"actor_type"`
	Action     string `query:"action"`
	TargetType string `query:"target_type"`
	Q          string `query:"q"`
	Limit      int    `query:"limit" default:"50" minimum:"1" maximum:"200"`
	Cursor     string `query:"cursor"`
}

type ListAuditLogsOutput struct {
	Body coreops.AuditListResult
}

type ExportAuditLogsInput struct {
	Format     string `query:"format" default:"csv" enum:"csv,json"`
	From       string `query:"from"`
	To         string `query:"to"`
	ActorID    string `query:"actor_id"`
	ActorType  string `query:"actor_type"`
	Action     string `query:"action"`
	TargetType string `query:"target_type"`
	Q          string `query:"q"`
	Limit      int    `query:"limit" default:"2000" minimum:"1" maximum:"10000"`
}

type HealthSubsystemsSummary struct {
	GatewayProvidersTotal   int    `json:"gateway_providers_total"`
	GatewayProvidersHealthy int    `json:"gateway_providers_healthy"`
	GatewayProvidersEnabled int    `json:"gateway_providers_enabled"`
	ChannelsTotal           int    `json:"channels_total"`
	ChannelsEnabled         int    `json:"channels_enabled"`
	ChannelsConnected       int    `json:"channels_connected"`
	ASRConfigured           bool   `json:"asr_configured"`
	ASRSource               string `json:"asr_source"`
	ASRModel                string `json:"asr_model,omitempty"`
	JobsConnected           bool   `json:"jobs_connected"`
	JobsPending             int64  `json:"jobs_pending"`
	JobsRunning             int64  `json:"jobs_running"`
	JobsDiscarded           int64  `json:"jobs_discarded"`
	HAEnabled               bool   `json:"ha_enabled"`
	HANodesOnline           int    `json:"ha_nodes_online"`
}

type HealthOverviewResponse struct {
	coreops.HealthOverview
	Subsystems HealthSubsystemsSummary `json:"subsystems"`
}

type HealthOverviewOutput struct {
	Body HealthOverviewResponse
}

type DiagnosticsSnapshotOutput struct {
	Body map[string]any
}

type DashboardOverviewInput struct {
	Days      int    `query:"days" default:"7"`
	SpaceSlug string `query:"space_slug"`
}

type DashboardOverviewOutput struct {
	Body coreops.DashboardOverview
}

type DashboardAuditEventsInput struct {
	Days      int    `query:"days" default:"7"`
	Category  string `query:"category" default:"all"`
	SpaceSlug string `query:"space_slug"`
	Limit     int    `query:"limit" default:"30"`
	Offset    int    `query:"offset" default:"0"`
}

type DashboardAuditEventsOutput struct {
	Body struct {
		Items []coreops.AuditEventRecord `json:"items"`
		Total int64                      `json:"total"`
	}
}

type DashboardGovernanceOutput struct {
	Body coreops.GovernanceHealthSummary
}

type DashboardBriefOutput struct {
	Body coreops.ExecutiveBrief
}

func (h *Handler) RegisterRaw(r chi.Router, mountStreaming httpx.StreamingMounter) {
	mountStreaming(http.MethodGet, "/api/v1/ops/support-bundle", h.handleSupportBundleDownload)
	h.registerUpdateRawRoutes(r, mountStreaming)
	h.registerDiagnosticsRawRoutes(r, mountStreaming)
}

func (h *Handler) handleSupportBundleDownload(w http.ResponseWriter, r *http.Request) {
	if h.SupportBundle == nil {
		httpx.WriteJSONStatusError(w, http.StatusServiceUnavailable, "support bundle service unavailable")
		return
	}
	if _, err := httpx.RequireAdminOrOwner(r.Context(), h.Auth); err != nil {
		httpx.WriteHumaOrPlainErr(w, err)
		return
	}
	stamp := time.Now().UTC().Format("2006-01-02")
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="fdbase-support-bundle-%s.zip"`, stamp))
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "no-store")
	if err := h.SupportBundle.Generate(r.Context(), w, httpx.CurrentOrgID(r.Context())); err != nil {
		httpx.WriteRawErr(w, err)
	}
}

func (h *Handler) RegisterHuma(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "get-dual-ledger-dashboard",
		Method:      http.MethodGet,
		Path:        "/api/v1/dashboard/dual-ledger",
		Summary:     "Boss dual-ledger report aggregating multi-currency Cost/Security and Impact ROI metrics",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *DualLedgerInput) (*DualLedgerOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		days := httpx.DefaultDays(in.Days, 7)
		if h.DualLedger == nil {
			return &DualLedgerOutput{Body: coreops.DualLedgerReport{
				OrgID:        httpx.CurrentOrgID(ctx),
				BaseCurrency: "USD",
				Days:         days,
				CostLedger: coreops.CostLedger{
					BySpace: []coreops.SpaceCostItem{},
					ByModel: []coreops.ModelCostItem{},
				},
			}}, nil
		}
		rep, err := h.DualLedger.GetDualLedger(ctx, httpx.CurrentOrgID(ctx), days)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &DualLedgerOutput{Body: rep}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-dashboard-overview",
		Method:      http.MethodGet,
		Path:        "/api/v1/dashboard/overview",
		Summary:     "Executive dashboard overview with dual ledger, period deltas, daily sparklines, governance health, and zero-token brief",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *DashboardOverviewInput) (*DashboardOverviewOutput, error) {
		if err := h.requireOrgAdminIfUnscopedSpace(ctx, in.SpaceSlug); err != nil {
			return nil, err
		}
		ov, err := h.dashboard().GetOverview(ctx, httpx.CurrentOrgID(ctx), in.Days, in.SpaceSlug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &DashboardOverviewOutput{Body: ov}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-dashboard-governance-health",
		Method:      http.MethodGet,
		Path:        "/api/v1/dashboard/governance-health",
		Summary:     "Aggregate operational governance health signals (approvals SLA, dead-letter jobs, workflow failures, backup freshness)",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *DashboardOverviewInput) (*DashboardGovernanceOutput, error) {
		if err := h.requireOrgAdminIfUnscopedSpace(ctx, in.SpaceSlug); err != nil {
			return nil, err
		}
		gov, err := h.dashboard().GetGovernanceHealth(ctx, httpx.CurrentOrgID(ctx), in.Days, in.SpaceSlug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &DashboardGovernanceOutput{Body: gov}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-dashboard-brief",
		Method:      http.MethodGet,
		Path:        "/api/v1/dashboard/brief",
		Summary:     "Generate zero-token executive briefing and anomaly radar with AI follow-up prompt",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *DashboardOverviewInput) (*DashboardBriefOutput, error) {
		if err := h.requireOrgAdminIfUnscopedSpace(ctx, in.SpaceSlug); err != nil {
			return nil, err
		}
		brief, err := h.dashboard().GetBrief(ctx, httpx.CurrentOrgID(ctx), in.Days, in.SpaceSlug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &DashboardBriefOutput{Body: brief}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-dashboard-audit-events",
		Method:      http.MethodGet,
		Path:        "/api/v1/dashboard/audit-events",
		Summary:     "Drill-down audit events feed for security, approval, and business impact ledger cards",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *DashboardAuditEventsInput) (*DashboardAuditEventsOutput, error) {
		if err := h.requireOrgAdminIfUnscopedSpace(ctx, in.SpaceSlug); err != nil {
			return nil, err
		}
		items, total, err := h.dashboard().ListAuditEvents(ctx, httpx.CurrentOrgID(ctx), in.SpaceSlug, in.Category, in.Days, in.Limit, in.Offset)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &DashboardAuditEventsOutput{}
		out.Body.Items = items
		out.Body.Total = total
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "gdpr-dsar-export",
		Method:      http.MethodPost,
		Path:        "/api/v1/gdpr/dsar/export",
		Summary:     "Export portable GDPR/CCPA Subject Access Request JSON package (password_hash stripped)",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *DSARSubjectInput) (*DSARExportOutput, error) {
		if h.GDPR == nil {
			return nil, httpx.ErrDatabaseRequired("gdpr service")
		}
		targetUserID := strings.TrimSpace(in.Body.UserID)
		callerID := httpx.CurrentUserID(ctx)
		if targetUserID == "" {
			targetUserID = callerID
		}
		if h.Auth != nil && targetUserID != callerID {
			if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
				return nil, err
			}
		}
		exp, err := h.GDPR.ExportSubject(ctx, httpx.CurrentOrgID(ctx), targetUserID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      httpx.CurrentOrgID(ctx),
			ActorType:  "user",
			ActorID:    callerID,
			Action:     "gdpr.dsar.export",
			TargetType: "user",
			TargetID:   targetUserID,
			Detail: map[string]any{
				"subject_id":          targetUserID,
				"self_request":        targetUserID == callerID,
				"conversations_count": len(exp.Conversations),
				"messages_count":      len(exp.Messages),
				"approvals_count":     len(exp.Approvals),
				"audit_logs_count":    len(exp.AuditLogs),
			},
			IPAddr: httpx.MetaFromContext(ctx).ClientIP,
		})
		return &DSARExportOutput{Body: *exp}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "gdpr-dsar-erase",
		Method:      http.MethodPost,
		Path:        "/api/v1/gdpr/dsar/erase",
		Summary:     "Execute GDPR/CCPA Right to Erasure atomically and emit immutable compliance certificate",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *DSARSubjectInput) (*DSAREraseOutput, error) {
		if h.GDPR == nil {
			return nil, httpx.ErrDatabaseRequired("gdpr service")
		}
		if h.Auth != nil {
			if _, err := httpx.RequireSessionCookie(ctx, h.Auth); err != nil {
				return nil, err
			}
		}
		targetUserID := strings.TrimSpace(in.Body.UserID)
		callerID := httpx.CurrentUserID(ctx)
		if targetUserID == "" {
			targetUserID = callerID
		}
		if h.Auth != nil && targetUserID != callerID {
			if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
				return nil, err
			}
		}
		cert, err := h.GDPR.EraseSubject(ctx, httpx.CurrentOrgID(ctx), callerID, targetUserID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if h.RunTokens != nil {
			h.RunTokens.RevokeUser(targetUserID)
		}
		if h.OnAuthRevoked != nil {
			h.OnAuthRevoked(targetUserID)
		}
		if h.HA != nil && targetUserID != "" {
			if pubErr := h.HA.Publish(ctx, ha.ControlSignal{
				Type:   ha.EventAuthRevoked,
				OrgID:  httpx.CurrentOrgID(ctx),
				UserID: targetUserID,
				Reason: "gdpr_erased",
			}); pubErr != nil {
				slog.Warn("failed to broadcast auth_revoked after GDPR erasure", "user_id", targetUserID, "error", pubErr)
			}
		}
		return &DSAREraseOutput{Body: *cert}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-ops-jobs",
		Method:      http.MethodGet,
		Path:        "/api/v1/ops/jobs",
		Summary:     "Inspect PG17 transactional job queue depths, running/dead-letter counters, and recent jobs (owner/admin only)",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *OpsJobsInput) (*OpsJobsOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if h.Jobs == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "background jobs queue requires PostgreSQL backend")
		}
		snap, err := h.Jobs.Stats(ctx)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		limit := in.Limit
		if limit <= 0 {
			limit = platformjobs.DefaultListLimit
		}
		recent, err := h.Jobs.ListJobs(ctx, platformjobs.ListFilter{
			Queue: in.Queue,
			State: in.State,
			Limit: limit,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if recent == nil {
			recent = []platformjobs.Job{}
		}
		queues := snap.Queues
		if queues == nil {
			queues = map[string]platformjobs.QueueStats{}
		}
		out := &OpsJobsOutput{}
		out.Body.WorkerID = h.Jobs.WorkerID()
		out.Body.Channel = h.Jobs.Channel()
		out.Body.Connected = h.Jobs.Connected()
		out.Body.Queues = queues
		out.Body.Total = snap.Total
		out.Body.CollectedAt = snap.CollectedAt
		out.Body.Jobs = recent
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "retry-ops-job",
		Method:      http.MethodPost,
		Path:        "/api/v1/ops/jobs/{id}/retry",
		Summary:     "Retry a discarded dead-letter job and wake workers immediately (owner/admin only)",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *RetryOpsJobInput) (*RetryOpsJobOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if h.Jobs == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "background jobs queue requires PostgreSQL backend")
		}
		retried, err := h.Jobs.RetryDiscarded(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &RetryOpsJobOutput{}
		out.Body.Job = *retried
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-ops-backups",
		Method:      http.MethodGet,
		Path:        "/api/v1/ops/backups",
		Summary:     "List PG17 backup archives and SHA-256 manifest metadata (owner/admin only)",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, _ *struct{}) (*ListBackupsOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		out := &ListBackupsOutput{}
		out.Body.Items = []coreops.BackupRecord{}
		if h.Backups == nil {
			return out, nil
		}
		items, err := h.Backups.ListBackups(ctx)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items != nil {
			out.Body.Items = items
		}
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-ops-backup",
		Method:        http.MethodPost,
		Path:          "/api/v1/ops/backups",
		Summary:       "Create a PG17 backup archive with SHA-256 checksum (never exports .master.key; owner/admin cookie-only)",
		Tags:          []string{"Ops"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateBackupBodyInput) (*BackupRecordOutput, error) {
		if h.Auth != nil {
			if _, err := httpx.RequireSessionCookie(ctx, h.Auth); err != nil {
				return nil, err
			}
		}
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if h.Backups == nil {
			return nil, httpx.ErrDatabaseRequired("backup manager")
		}
		rec, err := h.Backups.CreateBackup(ctx, coreops.BackupOptions{
			Label:           in.Body.Label,
			KeepLastN:       in.Body.KeepLastN,
			RequireFullDump: in.Body.RequireFullDump,
		})
		if err != nil {
			if errors.Is(err, coreops.ErrFullDumpRequired) {
				return nil, httpx.NewCodedError(http.StatusUnprocessableEntity, "INVALID_INPUT", err.Error())
			}
			return nil, httpx.MapErr(err)
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      httpx.CurrentOrgID(ctx),
			ActorType:  "user",
			ActorID:    httpx.CurrentUserID(ctx),
			Action:     "ops.backup_created",
			TargetType: "backup",
			TargetID:   rec.ID,
			IPAddr:     httpx.MetaFromContext(ctx).ClientIP,
			Detail: map[string]any{
				"label":      rec.Label,
				"size_bytes": rec.SizeBytes,
				"mode":       rec.Mode,
			},
		})
		return &BackupRecordOutput{Body: rec}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-ops-backup",
		Method:      http.MethodDelete,
		Path:        "/api/v1/ops/backups/{id}",
		Summary:     "Delete a PG17 backup archive and its manifest entry (owner/admin cookie-only)",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*httpx.DeletedOutput, error) {
		if h.Auth != nil {
			if _, err := httpx.RequireSessionCookie(ctx, h.Auth); err != nil {
				return nil, err
			}
		}
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if h.Backups == nil {
			return nil, httpx.ErrDatabaseRequired("backup manager")
		}
		if err := h.Backups.DeleteBackup(ctx, in.ID); err != nil {
			return nil, httpx.MapErr(err)
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      httpx.CurrentOrgID(ctx),
			ActorType:  "user",
			ActorID:    httpx.CurrentUserID(ctx),
			Action:     "ops.backup_deleted",
			TargetType: "backup",
			TargetID:   in.ID,
			IPAddr:     httpx.MetaFromContext(ctx).ClientIP,
		})
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "verify-ops-backup",
		Method:      http.MethodPost,
		Path:        "/api/v1/ops/backups/{id}/verify",
		Summary:     "Re-compute SHA-256 and archive integrity checks for a PG17 backup (owner/admin only)",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*BackupVerifyOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if h.Backups == nil {
			return nil, httpx.ErrDatabaseRequired("backup manager")
		}
		res, err := h.Backups.VerifyBackup(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &BackupVerifyOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "dry-run-restore-ops-backup",
		Method:      http.MethodPost,
		Path:        "/api/v1/ops/backups/{id}/dry-run-restore",
		Summary:     "Run a non-destructive PG17 restore preflight check for a backup archive (owner/admin only)",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*BackupDryRunOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if h.Backups == nil {
			return nil, httpx.ErrDatabaseRequired("backup manager")
		}
		rep, err := h.Backups.DryRunRestore(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &BackupDryRunOutput{Body: toBackupDryRunView(rep)}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "drill-ops-backup",
		Method:      http.MethodPost,
		Path:        "/api/v1/ops/backups/{id}/drill",
		Summary:     "Run a non-destructive end-to-end disaster-recovery verification drill over a backup archive (owner/admin only)",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*BackupDrillOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if h.Backups == nil {
			return nil, httpx.ErrDatabaseRequired("backup manager")
		}
		res, err := h.Backups.DrillBackup(ctx, in.ID)
		if err != nil {
			if errors.Is(err, coreops.ErrMasterKeyMismatch) {
				return nil, httpx.NewCodedError(http.StatusUnprocessableEntity, "INVALID_INPUT", err.Error())
			}
			return nil, httpx.MapErr(err)
		}
		return &BackupDrillOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "restore-ops-backup",
		Method:      http.MethodPost,
		Path:        "/api/v1/ops/backups/{id}/restore",
		Summary:     "Verify SHA-256 and master_key_kid, replay full-schema pg_dump backup, and optionally engage outbound safety fence & app_% schema reconciliation (owner/admin only)",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *RestoreBackupBodyInput) (*BackupRestoreOutput, error) {
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		if h.Backups == nil {
			return nil, httpx.ErrDatabaseRequired("backup manager")
		}
		var opts coreops.RestoreOptions
		opts.Actor = p.User.ID
		opts.RestoreDataDirState = true
		if in.Body != nil {
			opts.PauseOutboundOnRestore = in.Body.PauseOutboundOnRestore
			opts.ReconcileAppSchemas = in.Body.ReconcileAppSchemas
			if in.Body.RestoreDataDirState != nil {
				opts.RestoreDataDirState = *in.Body.RestoreDataDirState
			}
		}
		res, err := h.Backups.RestoreBackup(ctx, in.ID, opts)
		if err != nil {
			if errors.Is(err, coreops.ErrMasterKeyMismatch) || errors.Is(err, coreops.ErrFullDumpRequired) {
				return nil, httpx.NewCodedError(http.StatusUnprocessableEntity, "INVALID_INPUT", err.Error())
			}
			return nil, httpx.MapErr(err)
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      httpx.CurrentOrgID(ctx),
			ActorType:  "user",
			ActorID:    p.User.ID,
			Action:     "ops.backup_restored",
			TargetType: "backup",
			TargetID:   in.ID,
			IPAddr:     httpx.MetaFromContext(ctx).ClientIP,
			Detail: map[string]any{
				"mode":                   res.Mode,
				"outbound_paused":        res.OutboundPaused,
				"app_schemas_reconciled": res.AppSchemasReconciled,
				"datadir_files_restored": res.DataDirFilesRestored,
			},
		})
		return &BackupRestoreOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-ops-restore-fence",
		Method:      http.MethodGet,
		Path:        "/api/v1/ops/restore-fence",
		Summary:     "Inspect the current post-restore outbound safety fence status (owner/admin only)",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, _ *struct{}) (*RestoreFenceOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if h.Backups != nil {
			return &RestoreFenceOutput{Body: h.Backups.RestoreOutboundFenceStatus(ctx)}, nil
		}
		paused, st := coreops.IsOutboundPausedOnRestore(ctx, nil, h.DataDir)
		if !paused {
			st = coreops.RestoreOutboundFenceState{OutboundPaused: false}
		}
		return &RestoreFenceOutput{Body: st}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "resume-ops-restore-fence",
		Method:      http.MethodPost,
		Path:        "/api/v1/ops/restore-fence/resume",
		Summary:     "Clear the persistent post-restore outbound safety fence and resume external deliveries (owner/admin only)",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, _ *struct{}) (*RestoreFenceOutput, error) {
		p, err := httpx.RequireAdminOrOwner(ctx, h.Auth)
		if err != nil {
			return nil, err
		}
		actor := p.User.ID
		if strings.TrimSpace(actor) == "" {
			actor = "admin"
		}
		var st coreops.RestoreOutboundFenceState
		if h.Backups != nil {
			st, err = h.Backups.ResumeOutboundAfterRestore(ctx, actor)
			if err != nil {
				return nil, httpx.MapErr(err)
			}
		} else {
			if err := coreops.SetRestoreOutboundFence(ctx, nil, h.DataDir, false, "", actor); err != nil {
				return nil, httpx.MapErr(err)
			}
			st = coreops.RestoreOutboundFenceState{OutboundPaused: false, UpdatedBy: actor, UpdatedAt: time.Now().UTC()}
		}
		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      httpx.CurrentOrgID(ctx),
			ActorType:  "user",
			ActorID:    actor,
			Action:     "ops.restore_fence_resumed",
			TargetType: "restore_fence",
			TargetID:   "singleton",
			IPAddr:     httpx.MetaFromContext(ctx).ClientIP,
		})
		return &RestoreFenceOutput{Body: st}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "verify-ops-audit-logs",
		Method:      http.MethodGet,
		Path:        "/api/v1/ops/audit-logs/verify",
		Summary:     "Verify all 16 deterministic audit hash-chain shards and persisted cross-shard Merkle epochs for the current organization (owner/admin only)",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, _ *struct{}) (*VerifyAuditChainOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if h.Audit == nil {
			return nil, httpx.ErrDatabaseRequired("audit service")
		}
		orgID := httpx.CurrentOrgID(ctx)
		chainRes, err := h.Audit.VerifyChain(ctx, orgID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		merkleRes, err := h.Audit.VerifyMerkleEpochs(ctx, orgID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &VerifyAuditChainOutput{}
		out.Body.Chain = chainRes
		out.Body.MerkleEpochs = merkleRes
		out.Body.Valid = chainRes.Valid && merkleRes.Valid
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-ops-audit-logs",
		Method:      http.MethodGet,
		Path:        "/api/v1/ops/audit-logs",
		Summary:     "Query organization-scoped security and operations audit logs with keyset pagination and redaction (owner/admin only)",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *ListAuditLogsInput) (*ListAuditLogsOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		res, err := h.Audit.List(ctx, coreops.AuditListFilter{
			OrgID:      httpx.CurrentOrgID(ctx),
			From:       parseOptionalRFC3339(in.From),
			To:         parseOptionalRFC3339(in.To),
			ActorID:    in.ActorID,
			ActorType:  in.ActorType,
			Action:     in.Action,
			TargetType: in.TargetType,
			Query:      in.Q,
			Limit:      in.Limit,
			Cursor:     in.Cursor,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ListAuditLogsOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "export-ops-audit-logs",
		Method:      http.MethodGet,
		Path:        "/api/v1/ops/audit-logs/export",
		Summary:     "Export redacted organization audit logs as CSV or JSON (owner/admin cookie-only)",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *ExportAuditLogsInput) (*huma.StreamResponse, error) {
		if h.Auth != nil {
			if _, err := httpx.RequireSessionCookie(ctx, h.Auth); err != nil {
				return nil, err
			}
		}
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		format := strings.ToLower(strings.TrimSpace(in.Format))
		if format != "json" {
			format = "csv"
		}
		limit := in.Limit
		if limit <= 0 || limit > 10000 {
			limit = 2000
		}

		allItems := make([]coreops.AuditLogEntry, 0, min(limit, 500))
		cursor := ""
		orgID := httpx.CurrentOrgID(ctx)
		for len(allItems) < limit {
			batchSize := min(200, limit-len(allItems))
			page, err := h.Audit.List(ctx, coreops.AuditListFilter{
				OrgID:      orgID,
				From:       parseOptionalRFC3339(in.From),
				To:         parseOptionalRFC3339(in.To),
				ActorID:    in.ActorID,
				ActorType:  in.ActorType,
				Action:     in.Action,
				TargetType: in.TargetType,
				Query:      in.Q,
				Limit:      batchSize,
				Cursor:     cursor,
			})
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			allItems = append(allItems, page.Items...)
			if !page.HasMore || page.NextCursor == "" || len(page.Items) == 0 {
				break
			}
			cursor = page.NextCursor
		}

		h.Audit.Record(ctx, coreops.AuditWriteInput{
			OrgID:      orgID,
			ActorType:  "user",
			ActorID:    httpx.CurrentUserID(ctx),
			Action:     "audit.exported",
			TargetType: "audit_logs",
			IPAddr:     httpx.MetaFromContext(ctx).ClientIP,
			Detail: map[string]any{
				"format": format,
				"rows":   len(allItems),
			},
		})

		stamp := time.Now().UTC().Format("2006-01-02")
		return &huma.StreamResponse{
			Body: func(hctx huma.Context) {
				hctx.SetHeader("Cache-Control", "no-store")
				hctx.SetHeader("X-Content-Type-Options", "nosniff")
				if format == "json" {
					hctx.SetHeader("Content-Type", "application/json; charset=utf-8")
					hctx.SetHeader("Content-Disposition", fmt.Sprintf(`attachment; filename="fdbase-audit-logs-%s.json"`, stamp))
					enc := json.NewEncoder(hctx.BodyWriter())
					enc.SetIndent("", "  ")
					_ = enc.Encode(map[string]any{
						"exported_at": time.Now().UTC().Format(time.RFC3339),
						"count":       len(allItems),
						"items":       allItems,
					})
					return
				}
				hctx.SetHeader("Content-Type", "text/csv; charset=utf-8")
				hctx.SetHeader("Content-Disposition", fmt.Sprintf(`attachment; filename="fdbase-audit-logs-%s.csv"`, stamp))
				_ = coreops.WriteAuditLogsCSV(hctx.BodyWriter(), allItems)
			},
		}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-ops-health-overview",
		Method:      http.MethodGet,
		Path:        "/api/v1/ops/health-overview",
		Summary:     "Inspect real-time database, disk storage watermark, memory runtime, security posture, and subsystem health (owner/admin only)",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, _ *struct{}) (*HealthOverviewOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		return &HealthOverviewOutput{Body: h.buildHealthOverview(ctx)}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-ops-diagnostics-snapshot",
		Method:      http.MethodGet,
		Path:        "/api/v1/ops/diagnostics-snapshot",
		Summary:     "Generate a lightweight, strictly redacted JSON diagnostics snapshot for copy/share troubleshooting (owner/admin cookie-only)",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, _ *struct{}) (*DiagnosticsSnapshotOutput, error) {
		if h.Auth != nil {
			if _, err := httpx.RequireSessionCookie(ctx, h.Auth); err != nil {
				return nil, err
			}
		}
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		overview := h.buildHealthOverview(ctx)
		orgID := httpx.CurrentOrgID(ctx)

		providerSummaries := make([]map[string]any, 0)
		if h.Gateway != nil {
			if provs, err := h.Gateway.ListProviders(ctx, orgID); err == nil {
				for _, p := range provs {
					providerSummaries = append(providerSummaries, map[string]any{
						"slug":                  p.Slug,
						"protocol":              p.Protocol,
						"enabled":               p.Enabled,
						"is_local":              p.IsLocal,
						"health_status":         p.HealthStatus,
						"last_probe_latency_ms": p.LastProbeLatencyMS,
						"last_probe_error":      coreops.RedactSensitiveText(p.LastProbeError),
						"has_api_key":           p.HasAPIKey,
					})
				}
			}
		}

		channelSummaries := make([]map[string]any, 0)
		if h.ProbeChannels != nil {
			if chs, err := h.ProbeChannels(ctx, orgID); err == nil {
				for _, ch := range chs {
					channelSummaries = append(channelSummaries, map[string]any{
						"slug":            ch.Slug,
						"driver":          ch.Driver,
						"transport":       ch.Transport,
						"enabled":         ch.Enabled,
						"has_credentials": ch.HasCredentials,
						"last_check":      ch.LastCheck,
					})
				}
			}
		}

		failedJobs := make([]map[string]any, 0)
		if h.Jobs != nil {
			if jobs, err := h.Jobs.ListJobs(ctx, platformjobs.ListFilter{State: "discarded", Limit: 20}); err == nil {
				for _, j := range jobs {
					failedJobs = append(failedJobs, map[string]any{
						"id":         j.ID,
						"queue":      j.Queue,
						"kind":       j.Kind,
						"state":      j.State,
						"attempt":    j.Attempt,
						"last_error": coreops.RedactSensitiveText(j.LastError),
					})
				}
			}
		}

		return &DiagnosticsSnapshotOutput{
			Body: map[string]any{
				"snapshot_version": "fdbase-diagnostics/v1",
				"generated_at":     time.Now().UTC().Format(time.RFC3339),
				"health":           overview,
				"providers":        providerSummaries,
				"channels":         channelSummaries,
				"discarded_jobs":   failedJobs,
			},
		}, nil
	})

	h.registerUpdateHumaRoutes(api)
	h.registerDiagnosticsHumaRoutes(api)
	h.registerAdoptExternalHumaRoutes(api)
}

func (h *Handler) requireOrgAdminIfUnscopedSpace(ctx context.Context, spaceSlug string) error {
	trimmed := strings.TrimSpace(spaceSlug)
	if trimmed == "" || strings.EqualFold(trimmed, "all") || h.Dashboard == nil {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return err
		}
	}
	return nil
}

func (h *Handler) dashboard() DashboardProvider {
	if h.Dashboard != nil {
		return h.Dashboard
	}
	return &coreFallbackDashboard{
		dualLedger: h.DualLedger,
		jobs:       h.Jobs,
		backups:    h.Backups,
	}
}

type coreFallbackDashboard struct {
	dualLedger *coreops.DualLedgerService
	jobs       *platformjobs.WorkerPool
	backups    *coreops.BackupManager
}

func (f *coreFallbackDashboard) loadLedger(ctx context.Context, orgID string, days int) (coreops.DualLedgerReport, error) {
	if days <= 0 {
		days = 7
	}
	if f.dualLedger == nil {
		now := time.Now().UTC()
		return coreops.DualLedgerReport{
			OrgID:        orgID,
			BaseCurrency: "USD",
			Days:         days,
			Since:        now.AddDate(0, 0, -days),
			GeneratedAt:  now,
			CostLedger: coreops.CostLedger{
				BySpace: []coreops.SpaceCostItem{},
				ByModel: []coreops.ModelCostItem{},
			},
			DailySeries: []coreops.DailyMetricPoint{},
		}, nil
	}
	return f.dualLedger.GetDualLedgerFiltered(ctx, orgID, days, "")
}

func (f *coreFallbackDashboard) collectGov(ctx context.Context, orgID string, rep coreops.DualLedgerReport) coreops.GovernanceHealthSummary {
	gov := coreops.GovernanceHealthSummary{
		Status:                "healthy",
		PendingApprovals:      rep.ImpactLedger.PendingApprovals,
		ExpiringSoonApprovals: rep.ImpactLedger.ExpiringSoonApprovals,
		OverdueApprovals:      rep.ImpactLedger.OverdueApprovals,
		SecurityEvents7d:      rep.CostLedger.SecurityEvents,
		BackupStatus:          "unavailable",
	}
	if f.jobs != nil {
		if snap, err := f.jobs.Stats(ctx); err == nil {
			gov.DeadLetterJobs = snap.Total.Discarded
		}
	}
	if f.dualLedger != nil {
		gov.FailedWorkflowRuns24h = f.dualLedger.CountFailedWorkflowRuns24h(ctx, orgID)
	}
	if f.backups != nil {
		if items, err := f.backups.ListBackups(ctx); err == nil {
			if len(items) == 0 {
				gov.BackupStatus = "none"
			} else {
				latest := items[0].CreatedAt
				for _, b := range items[1:] {
					if b.CreatedAt.After(latest) {
						latest = b.CreatedAt
					}
				}
				age := time.Since(latest).Hours()
				if age < 0 {
					age = 0
				}
				gov.LatestBackupAt = &latest
				gov.BackupAgeHours = &age
				if age <= 24 {
					gov.BackupStatus = "fresh"
				} else {
					gov.BackupStatus = "stale"
				}
			}
		}
	}
	switch {
	case gov.OverdueApprovals > 0 || gov.DeadLetterJobs > 0 || gov.FailedWorkflowRuns24h > 0:
		gov.Status = "critical"
	case gov.ExpiringSoonApprovals > 0 || gov.BackupStatus == "stale" || gov.BackupStatus == "none":
		gov.Status = "attention"
	default:
		gov.Status = "healthy"
	}
	return gov
}

func (f *coreFallbackDashboard) GetOverview(ctx context.Context, orgID string, days int, _ string) (coreops.DashboardOverview, error) {
	rep, err := f.loadLedger(ctx, orgID, days)
	if err != nil {
		return coreops.DashboardOverview{}, err
	}
	gov := f.collectGov(ctx, orgID, rep)
	return coreops.DashboardOverview{
		Ledger:           rep,
		GovernanceHealth: gov,
		Brief:            coreops.BuildExecutiveBrief(rep, gov),
	}, nil
}

func (f *coreFallbackDashboard) GetGovernanceHealth(ctx context.Context, orgID string, days int, _ string) (coreops.GovernanceHealthSummary, error) {
	rep, err := f.loadLedger(ctx, orgID, days)
	if err != nil {
		return coreops.GovernanceHealthSummary{}, err
	}
	return f.collectGov(ctx, orgID, rep), nil
}

func (f *coreFallbackDashboard) GetBrief(ctx context.Context, orgID string, days int, _ string) (coreops.ExecutiveBrief, error) {
	rep, err := f.loadLedger(ctx, orgID, days)
	if err != nil {
		return coreops.ExecutiveBrief{}, err
	}
	gov := f.collectGov(ctx, orgID, rep)
	return coreops.BuildExecutiveBrief(rep, gov), nil
}

func (f *coreFallbackDashboard) ListAuditEvents(ctx context.Context, orgID, _, category string, days, limit, offset int) ([]coreops.AuditEventRecord, int64, error) {
	if f.dualLedger == nil {
		return []coreops.AuditEventRecord{}, 0, nil
	}
	return f.dualLedger.ListAuditEvents(ctx, coreops.AuditEventsFilter{
		OrgID:    orgID,
		Category: category,
		Days:     days,
		Limit:    limit,
		Offset:   offset,
	})
}

func (h *Handler) buildHealthOverview(ctx context.Context) HealthOverviewResponse {
	base := h.Audit.BuildHealthOverview(ctx, coreops.HealthOverviewInput{
		DataDir:     h.DataDir,
		Version:     config.Version,
		AuthEnabled: h.Auth != nil,
		Backups:     h.Backups,
	})
	sub := HealthSubsystemsSummary{ASRSource: "unconfigured"}
	orgID := httpx.CurrentOrgID(ctx)
	if h.Gateway != nil {
		if provs, err := h.Gateway.ListProviders(ctx, orgID); err == nil {
			sub.GatewayProvidersTotal = len(provs)
			for _, p := range provs {
				if p.Enabled {
					sub.GatewayProvidersEnabled++
				}
				if p.Enabled && p.HealthStatus == "healthy" {
					sub.GatewayProvidersHealthy++
				}
			}
		}
	}
	if h.ProbeChannels != nil {
		if chs, err := h.ProbeChannels(ctx, orgID); err == nil {
			sub.ChannelsTotal = len(chs)
			for _, ch := range chs {
				if ch.Enabled {
					sub.ChannelsEnabled++
					if ch.Connected || ch.Transport != "reverse_ws" {
						sub.ChannelsConnected++
					}
				}
			}
		}
	}
	if h.ProbeASR != nil {
		configured, source, model := h.ProbeASR(ctx, orgID)
		sub.ASRConfigured = configured
		sub.ASRSource = source
		sub.ASRModel = model
	}
	if h.Jobs != nil {
		sub.JobsConnected = h.Jobs.Connected()
		if snap, err := h.Jobs.Stats(ctx); err == nil {
			sub.JobsPending = snap.Total.Pending + snap.Total.Retryable
			sub.JobsRunning = snap.Total.Running
			sub.JobsDiscarded = snap.Total.Discarded
		}
	}
	if h.HA != nil {
		sub.HAEnabled = h.HA.Connected()
		sub.HANodesOnline = 1
		if reg := h.HA.Peers(); reg != nil {
			peers := reg.Snapshot()
			if len(peers) > 0 {
				online := 0
				for _, peer := range peers {
					if peer.Status != "offline" {
						online++
					}
				}
				if online > 0 {
					sub.HANodesOnline = online
				}
			}
		}
	} else {
		sub.HANodesOnline = 1
	}
	return HealthOverviewResponse{HealthOverview: base, Subsystems: sub}
}

func toBackupDryRunView(rep coreops.BackupDryRunReport) BackupDryRunView {
	tables := rep.TablesToRestore
	if tables == nil {
		tables = []string{}
	}
	existing := rep.ExistingTables
	if existing == nil {
		existing = []string{}
	}
	missing := rep.MissingInTarget
	if missing == nil {
		missing = []string{}
	}
	warnings := rep.Warnings
	if warnings == nil {
		warnings = []string{}
	}
	pgVer := ""
	if rep.BackupPGMajor > 0 {
		pgVer = fmt.Sprintf("PostgreSQL %d", rep.BackupPGMajor)
	}
	return BackupDryRunView{
		ID:              rep.ID,
		Valid:           rep.Compatible && rep.Error == "",
		Compatible:      rep.Compatible,
		Format:          rep.Format,
		Mode:            rep.Mode,
		PGVersion:       pgVer,
		BackupPGMajor:   rep.BackupPGMajor,
		TargetPGMajor:   rep.TargetPGMajor,
		TableCount:      rep.TableCount,
		Tables:          tables,
		TablesToRestore: tables,
		ExistingTables:  existing,
		MissingInTarget: missing,
		Warnings:        warnings,
		MasterKeyNotice: rep.MasterKeyNotice,
		Summary:         rep.MasterKeyNotice,
		CheckedAt:       rep.CheckedAt,
		Error:           rep.Error,
	}
}

func parseOptionalRFC3339(raw string) *time.Time {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil
	}
	if t, err := time.Parse(time.RFC3339, raw); err == nil {
		u := t.UTC()
		return &u
	}
	if t, err := time.Parse("2006-01-02", raw); err == nil {
		u := t.UTC()
		return &u
	}
	return nil
}
