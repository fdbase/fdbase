package server

import (
	"context"
	"fmt"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	"github.com/realchendahuang/fdbase/server/internal/platform/ha"
	platformjobs "github.com/realchendahuang/fdbase/server/internal/platform/jobs"
	platformnetmesh "github.com/realchendahuang/fdbase/server/internal/platform/netmesh"
	"github.com/danielgtaylor/huma/v2"
	"log/slog"
	"net/http"
	"strings"
	"time"
)

// --- M4: Boss Dual Ledger, Support Bundle & GDPR DSAR Schemas & Routes ---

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

func registerOpsAndGDPRRoutes(api huma.API, deps Dependencies) {
	huma.Register(api, huma.Operation{
		OperationID: "get-dual-ledger-dashboard",
		Method:      http.MethodGet,
		Path:        "/api/v1/dashboard/dual-ledger",
		Summary:     "Boss dual-ledger report aggregating multi-currency Cost/Security and Impact ROI metrics",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *DualLedgerInput) (*DualLedgerOutput, error) {
		days := in.Days
		if days <= 0 {
			days = 7
		}
		if deps.DualLedger == nil {
			return &DualLedgerOutput{Body: coreops.DualLedgerReport{
				OrgID:        currentOrgID(ctx),
				BaseCurrency: "USD",
				Days:         days,
				CostLedger: coreops.CostLedger{
					BySpace: []coreops.SpaceCostItem{},
					ByModel: []coreops.ModelCostItem{},
				},
			}}, nil
		}
		rep, err := deps.DualLedger.GetDualLedger(ctx, currentOrgID(ctx), days)
		if err != nil {
			return nil, mapErr(err)
		}
		return &DualLedgerOutput{Body: rep}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "gdpr-dsar-export",
		Method:      http.MethodPost,
		Path:        "/api/v1/gdpr/dsar/export",
		Summary:     "Export portable GDPR/CCPA Subject Access Request JSON package (password_hash stripped)",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *DSARSubjectInput) (*DSARExportOutput, error) {
		if deps.GDPR == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "gdpr service requires PostgreSQL backend")
		}
		targetUserID := strings.TrimSpace(in.Body.UserID)
		callerID := currentUserID(ctx)
		if targetUserID == "" {
			targetUserID = callerID
		}
		if deps.Auth != nil && targetUserID != callerID {
			if _, err := requireAdminOrOwner(ctx, deps); err != nil {
				return nil, err
			}
		}
		exp, err := deps.GDPR.ExportSubject(ctx, currentOrgID(ctx), targetUserID)
		if err != nil {
			return nil, mapErr(err)
		}
		return &DSARExportOutput{Body: *exp}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "gdpr-dsar-erase",
		Method:      http.MethodPost,
		Path:        "/api/v1/gdpr/dsar/erase",
		Summary:     "Execute GDPR/CCPA Right to Erasure atomically and emit immutable compliance certificate",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *DSARSubjectInput) (*DSAREraseOutput, error) {
		if deps.GDPR == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "gdpr service requires PostgreSQL backend")
		}
		targetUserID := strings.TrimSpace(in.Body.UserID)
		callerID := currentUserID(ctx)
		if targetUserID == "" {
			targetUserID = callerID
		}
		if deps.Auth != nil && targetUserID != callerID {
			if _, err := requireAdminOrOwner(ctx, deps); err != nil {
				return nil, err
			}
		}
		cert, err := deps.GDPR.EraseSubject(ctx, currentOrgID(ctx), callerID, targetUserID)
		if err != nil {
			return nil, mapErr(err)
		}
		if deps.RunTokens != nil {
			deps.RunTokens.RevokeUser(targetUserID)
		}
		if deps.Conversations != nil {
			deps.Conversations.BroadcastAuthRevoked(targetUserID)
		}
		if deps.HA != nil && targetUserID != "" {
			if pubErr := deps.HA.Publish(ctx, ha.ControlSignal{
				Type:   ha.EventAuthRevoked,
				OrgID:  currentOrgID(ctx),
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
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		if deps.Jobs == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "background jobs queue requires PostgreSQL backend")
		}
		snap, err := deps.Jobs.Stats(ctx)
		if err != nil {
			return nil, mapErr(err)
		}
		limit := in.Limit
		if limit <= 0 {
			limit = platformjobs.DefaultListLimit
		}
		recent, err := deps.Jobs.ListJobs(ctx, platformjobs.ListFilter{
			Queue: in.Queue,
			State: in.State,
			Limit: limit,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		if recent == nil {
			recent = []platformjobs.Job{}
		}
		queues := snap.Queues
		if queues == nil {
			queues = map[string]platformjobs.QueueStats{}
		}
		out := &OpsJobsOutput{}
		out.Body.WorkerID = deps.Jobs.WorkerID()
		out.Body.Channel = deps.Jobs.Channel()
		out.Body.Connected = deps.Jobs.Connected()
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
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		if deps.Jobs == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "background jobs queue requires PostgreSQL backend")
		}
		retried, err := deps.Jobs.RetryDiscarded(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		out := &RetryOpsJobOutput{}
		out.Body.Job = *retried
		return out, nil
	})

	registerP2OpsRoutes(api, deps)
}

func handleSupportBundleDownload(deps Dependencies) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if deps.SupportBundle == nil {
			http.Error(w, "support bundle service unavailable", http.StatusServiceUnavailable)
			return
		}
		if _, err := requireAdminOrOwner(r.Context(), deps); err != nil {
			writeHumaOrPlainErr(w, err)
			return
		}
		stamp := time.Now().UTC().Format("2006-01-02")
		w.Header().Set("Content-Type", "application/zip")
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="fdbase-support-bundle-%s.zip"`, stamp))
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Cache-Control", "no-store")
		if err := deps.SupportBundle.Generate(r.Context(), w, currentOrgID(r.Context())); err != nil {
			writeRawErr(w, err)
		}
	}
}

// --- P2: PG17 Backups & Lazy NetMesh Ops Routes ---

type ListBackupsOutput struct {
	Body struct {
		Items []coreops.BackupRecord `json:"items"`
	}
}

type CreateBackupBodyInput struct {
	Body struct {
		Label     string `json:"label,omitempty"`
		KeepLastN int    `json:"keep_last_n,omitempty"`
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

type BackupDryRunOutput struct {
	Body BackupDryRunView
}

type NetMeshStatusView struct {
	Enabled          bool       `json:"enabled"`
	Status           string     `json:"status"`
	State            string     `json:"state"`
	Backend          string     `json:"backend"`
	ControlURL       string     `json:"control_url,omitempty"`
	Hostname         string     `json:"hostname,omitempty"`
	MagicDNS         string     `json:"magic_dns,omitempty"`
	TailscaleIP      string     `json:"tailscale_ip,omitempty"`
	TailnetIPs       []string   `json:"tailnet_ips"`
	AdvertisePort    int        `json:"advertise_port,omitempty"`
	HasAuthKey       bool       `json:"has_auth_key"`
	PeerCount        int        `json:"peer_count"`
	GoroutinesActive int        `json:"goroutines_active"`
	ZeroOverhead     bool       `json:"zero_overhead"`
	LastError        string     `json:"last_error,omitempty"`
	ConnectedAt      *time.Time `json:"connected_at,omitempty"`
	UpdatedAt        time.Time  `json:"updated_at"`
}

func toNetMeshStatusView(st platformnetmesh.MeshStatus) NetMeshStatusView {
	ips := st.TailnetIPs
	if ips == nil {
		ips = []string{}
	}
	primaryIP := ""
	if len(ips) > 0 {
		primaryIP = ips[0]
	}
	stateStr := string(st.State)
	if stateStr == "" {
		stateStr = string(platformnetmesh.StateDisabled)
	}
	return NetMeshStatusView{
		Enabled:          st.Enabled,
		Status:           stateStr,
		State:            stateStr,
		Backend:          st.Backend,
		ControlURL:       st.ControlURL,
		Hostname:         st.Hostname,
		MagicDNS:         st.MagicDNS,
		TailscaleIP:      primaryIP,
		TailnetIPs:       ips,
		AdvertisePort:    st.AdvertisePort,
		HasAuthKey:       st.HasAuthKey,
		PeerCount:        st.PeerCount,
		GoroutinesActive: 0,
		ZeroOverhead:     !st.Enabled,
		LastError:        st.LastError,
		ConnectedAt:      st.ConnectedAt,
		UpdatedAt:        st.UpdatedAt,
	}
}

type NetMeshStatusOutput struct {
	Body NetMeshStatusView
}

type ConfigureNetMeshBodyInput struct {
	Body struct {
		Enabled       bool   `json:"enabled"`
		ControlURL    string `json:"control_url,omitempty"`
		Hostname      string `json:"hostname,omitempty"`
		AuthKey       string `json:"auth_key,omitempty"`
		AdvertisePort int    `json:"advertise_port,omitempty"`
	}
}

func registerP2OpsRoutes(api huma.API, deps Dependencies) {
	huma.Register(api, huma.Operation{
		OperationID: "list-ops-backups",
		Method:      http.MethodGet,
		Path:        "/api/v1/ops/backups",
		Summary:     "List PG17 backup archives and SHA-256 manifest metadata (owner/admin only)",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, _ *struct{}) (*ListBackupsOutput, error) {
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		out := &ListBackupsOutput{}
		out.Body.Items = []coreops.BackupRecord{}
		if deps.Backups == nil {
			return out, nil
		}
		items, err := deps.Backups.ListBackups(ctx)
		if err != nil {
			return nil, mapErr(err)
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
		Summary:       "Create a PG17 backup archive with SHA-256 checksum (never exports .master.key; owner/admin only)",
		Tags:          []string{"Ops"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateBackupBodyInput) (*BackupRecordOutput, error) {
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		if deps.Backups == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "backup manager requires PostgreSQL backend")
		}
		rec, err := deps.Backups.CreateBackup(ctx, coreops.BackupOptions{
			Label:     in.Body.Label,
			KeepLastN: in.Body.KeepLastN,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		return &BackupRecordOutput{Body: rec}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "verify-ops-backup",
		Method:      http.MethodPost,
		Path:        "/api/v1/ops/backups/{id}/verify",
		Summary:     "Re-compute SHA-256 and archive integrity checks for a PG17 backup (owner/admin only)",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *IDPathInput) (*BackupVerifyOutput, error) {
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		if deps.Backups == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "backup manager requires PostgreSQL backend")
		}
		res, err := deps.Backups.VerifyBackup(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		return &BackupVerifyOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "dry-run-restore-ops-backup",
		Method:      http.MethodPost,
		Path:        "/api/v1/ops/backups/{id}/dry-run-restore",
		Summary:     "Run a non-destructive PG17 restore preflight check for a backup archive (owner/admin only)",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *IDPathInput) (*BackupDryRunOutput, error) {
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		if deps.Backups == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "backup manager requires PostgreSQL backend")
		}
		rep, err := deps.Backups.DryRunRestore(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		return &BackupDryRunOutput{Body: toBackupDryRunView(rep)}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-ops-netmesh",
		Method:      http.MethodGet,
		Path:        "/api/v1/ops/netmesh",
		Summary:     "Inspect lazy-loaded Tailscale/Headscale NetMesh overlay status (zero overhead when disabled; never echoes auth_key; owner/admin only)",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, _ *struct{}) (*NetMeshStatusOutput, error) {
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		return &NetMeshStatusOutput{Body: toNetMeshStatusView(deps.NetMesh.GetStatus())}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "configure-ops-netmesh",
		Method:      http.MethodPut,
		Path:        "/api/v1/ops/netmesh",
		Summary:     "Configure, enable, or disable the lazy-loaded NetMesh overlay (never echoes auth_key; owner/admin only)",
		Tags:        []string{"Ops"},
	}, func(ctx context.Context, in *ConfigureNetMeshBodyInput) (*NetMeshStatusOutput, error) {
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		st, err := deps.NetMesh.Configure(ctx, platformnetmesh.MeshConfig{
			Enabled:       in.Body.Enabled,
			ControlURL:    in.Body.ControlURL,
			Hostname:      in.Body.Hostname,
			AuthKey:       in.Body.AuthKey,
			AdvertisePort: in.Body.AdvertisePort,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		return &NetMeshStatusOutput{Body: toNetMeshStatusView(st)}, nil
	})
}
