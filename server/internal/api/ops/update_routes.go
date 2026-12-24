package ops

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/config"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/platform/updater"
)

// SystemUpdateStatusView wraps coreops.UpdateStatus and includes `updater_available`
// alongside `updater_socket_ready` so Web UI, CLI, and OpenAPI consumers stay 100% aligned.
type SystemUpdateStatusView struct {
	coreops.UpdateStatus
	UpdaterAvailable bool `json:"updater_available"`
}

type SystemUpdateStatusOutput struct {
	Body SystemUpdateStatusView
}

type SystemUpdatePlanInput struct {
	Target string `query:"target" doc:"Optional target release version (defaults to active channel latest)"`
}

// BackupReadiness reports whether a real PG17 full dump or attested external PITR is currently ready.
type BackupReadiness struct {
	Ready            bool   `json:"ready"`
	Mode             string `json:"mode,omitempty"`
	Reason           string `json:"reason,omitempty"`
	ExternalDBBackup bool   `json:"external_db_backup"`
}

// SystemUpdatePlanView extends updater.UpgradePlan with live backup readiness status.
type SystemUpdatePlanView struct {
	updater.UpgradePlan
	BackupReadiness BackupReadiness `json:"backup_readiness"`
}

type SystemUpdatePlanOutput struct {
	Body SystemUpdatePlanView
}

type SetUpdateChannelInput struct {
	Body struct {
		Channel string `json:"channel" enum:"stable,beta,lts"`
	}
}

type SnoozeUpdateInput struct {
	Body struct {
		Version string `json:"version,omitempty"`
		Days    int    `json:"days,omitempty"`
	}
}

type DismissUpdateInput struct {
	Body struct {
		Version string `json:"version,omitempty"`
	}
}

type ApplyUpdateInput struct {
	Body struct {
		TargetVersion string `json:"target_version,omitempty"`
		BundleID      string `json:"bundle_id,omitempty"`
		BundlePath    string `json:"bundle_path,omitempty"`
		ManifestPath  string `json:"manifest_path,omitempty"`
		SigPath       string `json:"sig_path,omitempty"`
		SkipBackup    bool   `json:"skip_backup,omitempty"`
	}
}

type RollbackUpdateInput struct {
	Body struct {
		Reason string `json:"reason,omitempty"`
	}
}

type UpdaterJobOutput struct {
	Body coreops.UpdaterJobResponse
}

func (h *Handler) registerUpdateRawRoutes(_ chi.Router, mountStreaming httpx.StreamingMounter) {
	mountStreaming(http.MethodPost, "/api/v1/system/update/import", h.handleImportOfflineBundle)
	mountStreaming(http.MethodGet, "/api/v1/system/update/events", h.handleUpgradeEventsSSE)
}

func (h *Handler) registerUpdateHumaRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "get-system-update-status",
		Method:      http.MethodGet,
		Path:        "/api/v1/system/update",
		Summary:     "Get cached system update status, security advisories, rollout state, upgrade commands, and HA peer parity (owner/admin only)",
		Tags:        []string{"System"},
	}, func(ctx context.Context, _ *struct{}) (*SystemUpdateStatusOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		return &SystemUpdateStatusOutput{Body: h.buildUpdateStatusView(ctx)}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "check-system-update",
		Method:      http.MethodPost,
		Path:        "/api/v1/system/update/check",
		Summary:     "Trigger an immediate signed release manifest check with 60s manual cooldown (owner/admin only)",
		Tags:        []string{"System"},
	}, func(ctx context.Context, _ *struct{}) (*SystemUpdateStatusOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if h.Updates == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "system update service unavailable")
		}
		st, err := h.Updates.CheckNow(ctx)
		if err != nil {
			status := mapUpdateErrStatus(err)
			if status == http.StatusInternalServerError {
				status = http.StatusBadGateway
			}
			return nil, httpx.NewCodedError(status, "", err.Error())
		}
		return &SystemUpdateStatusOutput{Body: toUpdateStatusView(st)}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-system-update-plan",
		Method:      http.MethodGet,
		Path:        "/api/v1/system/update/plan",
		Summary:     "Compute deterministic multi-hop upgrade plan, migration risk, deploy-mode commands, and PG17 backup readiness (owner/admin only)",
		Tags:        []string{"System"},
	}, func(ctx context.Context, in *SystemUpdatePlanInput) (*SystemUpdatePlanOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if h.Updates == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "system update service unavailable")
		}
		plan, err := h.Updates.Plan(ctx, in.Target)
		if err != nil {
			return nil, mapUpdateErr(err)
		}
		return &SystemUpdatePlanOutput{
			Body: SystemUpdatePlanView{
				UpgradePlan:     *plan,
				BackupReadiness: h.buildBackupReadiness(),
			},
		}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "set-system-update-channel",
		Method:      http.MethodPut,
		Path:        "/api/v1/system/update/channel",
		Summary:     "Switch active release channel (stable, beta, or lts) (owner/admin only)",
		Tags:        []string{"System"},
	}, func(ctx context.Context, in *SetUpdateChannelInput) (*SystemUpdateStatusOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if h.Updates == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "system update service unavailable")
		}
		st, err := h.Updates.SetChannel(ctx, in.Body.Channel)
		if err != nil {
			return nil, mapUpdateErr(err)
		}
		h.recordUpdateAudit(ctx, "system.update_channel_changed", map[string]any{
			"channel": st.Channel,
		})
		return &SystemUpdateStatusOutput{Body: toUpdateStatusView(st)}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "snooze-system-update",
		Method:      http.MethodPost,
		Path:        "/api/v1/system/update/snooze",
		Summary:     "Snooze routine update notification for a version (1-30 days; immediate high/critical CVEs and yanked releases bypass regular snooze) (owner/admin only)",
		Tags:        []string{"System"},
	}, func(ctx context.Context, in *SnoozeUpdateInput) (*SystemUpdateStatusOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if h.Updates == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "system update service unavailable")
		}
		version := strings.TrimSpace(in.Body.Version)
		if version == "" {
			version = strings.TrimSpace(h.Updates.Status(ctx).LatestVersion)
		}
		if err := h.Updates.Snooze(ctx, version, in.Body.Days); err != nil {
			return nil, mapUpdateErr(err)
		}
		return &SystemUpdateStatusOutput{Body: h.buildUpdateStatusView(ctx)}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "dismiss-system-update",
		Method:      http.MethodPost,
		Path:        "/api/v1/system/update/dismiss",
		Summary:     "Dismiss routine update prompt for a specific version (immediate high/critical CVEs and yanked releases always bypass dismiss) (owner/admin only)",
		Tags:        []string{"System"},
	}, func(ctx context.Context, in *DismissUpdateInput) (*SystemUpdateStatusOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if h.Updates == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "system update service unavailable")
		}
		version := strings.TrimSpace(in.Body.Version)
		if version == "" {
			version = strings.TrimSpace(h.Updates.Status(ctx).LatestVersion)
		}
		if err := h.Updates.Dismiss(ctx, version); err != nil {
			return nil, mapUpdateErr(err)
		}
		return &SystemUpdateStatusOutput{Body: h.buildUpdateStatusView(ctx)}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "apply-system-update",
		Method:        http.MethodPost,
		Path:          "/api/v1/system/update/apply",
		Summary:       "Delegate an atomic host upgrade to the privileged OEM/systemd fdbase-updater Unix socket (owner/admin only)",
		Tags:          []string{"System"},
		DefaultStatus: http.StatusAccepted,
	}, func(ctx context.Context, in *ApplyUpdateInput) (*UpdaterJobOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if h.Updates == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "system update service unavailable")
		}
		// Never forward raw caller-controlled filesystem paths to the privileged root updater!
		if strings.TrimSpace(in.Body.BundlePath) != "" || strings.TrimSpace(in.Body.ManifestPath) != "" || strings.TrimSpace(in.Body.SigPath) != "" {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "raw filesystem paths (bundle_path, manifest_path, sig_path) are forbidden; use bundle_id from /api/v1/system/update/import")
		}
		externalBackup := h.Updates.ExternalDBBackup() || (h.Backups != nil && h.Backups.ExternalDBBackup())
		if in.Body.SkipBackup && !externalBackup {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "skip_backup=true is only permitted when FDBASE_EXTERNAL_DB_BACKUP=true")
		}
		req := coreops.UpdaterUpgradeRequest{
			TargetVersion: strings.TrimSpace(in.Body.TargetVersion),
			BundleID:      strings.TrimSpace(in.Body.BundleID),
			SkipBackup:    in.Body.SkipBackup,
		}
		if req.TargetVersion == "" && req.BundleID == "" {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "target_version or bundle_id is required")
		}
		resp, err := h.Updates.TriggerUpgrade(ctx, req)
		if err != nil {
			return nil, mapUpdateErr(err)
		}
		h.recordUpdateAudit(ctx, "system.update_apply_triggered", map[string]any{
			"job_id":         resp.JobID,
			"target_version": req.TargetVersion,
			"bundle_id":      req.BundleID,
			"skip_backup":    req.SkipBackup,
		})
		return &UpdaterJobOutput{Body: *resp}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "rollback-system-update",
		Method:        http.MethodPost,
		Path:          "/api/v1/system/update/rollback",
		Summary:       "Delegate an atomic A/B rollback to the privileged OEM/systemd fdbase-updater Unix socket (owner/admin only)",
		Tags:          []string{"System"},
		DefaultStatus: http.StatusAccepted,
	}, func(ctx context.Context, in *RollbackUpdateInput) (*UpdaterJobOutput, error) {
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		if h.Updates == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "system update service unavailable")
		}
		reason := strings.TrimSpace(in.Body.Reason)
		resp, err := h.Updates.TriggerRollback(ctx, coreops.UpdaterRollbackRequest{Reason: reason})
		if err != nil {
			return nil, mapUpdateErr(err)
		}
		h.recordUpdateAudit(ctx, "system.update_rollback_triggered", map[string]any{
			"job_id": resp.JobID,
			"reason": reason,
		})
		return &UpdaterJobOutput{Body: *resp}, nil
	})

	// Document raw streaming/upload endpoints in OpenAPI 3.1.
	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "import-system-update-bundle",
		Method:      http.MethodPost,
		Path:        "/api/v1/system/update/import",
		Summary:     "Upload, cryptographically verify (Ed25519 + seq + SHA-256), and stage an air-gapped .fdbpkg offline bundle (owner/admin only)",
		Tags:        []string{"System"},
		RequestBody: &huma.RequestBody{
			Required: true,
			Content: map[string]*huma.MediaType{
				"multipart/form-data": {
					Schema: &huma.Schema{
						Type: huma.TypeObject,
						Properties: map[string]*huma.Schema{
							"bundle": {Type: huma.TypeString, Format: "binary"},
						},
					},
				},
				"application/octet-stream": {
					Schema: &huma.Schema{Type: huma.TypeString, Format: "binary"},
				},
			},
		},
		Responses: map[string]*huma.Response{
			"200": {
				Description: "Verified and staged offline .fdbpkg bundle",
				Content: map[string]*huma.MediaType{
					"application/json": {
						Schema: &huma.Schema{Type: huma.TypeObject},
					},
				},
			},
			"400": {Description: "Bundle verification failed (invalid format, signature, seq rollback, or checksum mismatch)"},
			"413": {Description: "Bundle exceeds maximum allowed size"},
		},
	})

	api.OpenAPI().AddOperation(&huma.Operation{
		OperationID: "stream-system-update-events",
		Method:      http.MethodGet,
		Path:        "/api/v1/system/update/events",
		Summary:     "Stream live OEM/systemd upgrade progress events over SSE with Last-Event-ID reconnection support (owner/admin only)",
		Tags:        []string{"System"},
		Parameters: []*huma.Param{
			{Name: "job_id", In: "query", Required: false, Schema: &huma.Schema{Type: huma.TypeString}},
			{Name: "last_event_id", In: "query", Required: false, Schema: &huma.Schema{Type: huma.TypeString}},
			{Name: "follow", In: "query", Required: false, Schema: &huma.Schema{Type: huma.TypeBoolean}},
		},
		Responses: map[string]*huma.Response{
			"200": {
				Description: "Server-Sent Events stream of UpgradeEvent payloads",
				Content: map[string]*huma.MediaType{
					"text/event-stream": {
						Schema: &huma.Schema{Type: huma.TypeString},
					},
				},
			},
		},
	})
}

func (h *Handler) handleImportOfflineBundle(w http.ResponseWriter, r *http.Request) {
	if _, err := httpx.RequireAdminOrOwner(r.Context(), h.Auth); err != nil {
		httpx.WriteHumaOrPlainErr(w, err)
		return
	}
	if h.Updates == nil {
		httpx.WriteJSONStatusError(w, http.StatusServiceUnavailable, "system update service unavailable")
		return
	}

	var (
		bundleReader io.Reader
		filename     string
		cleanup      func()
	)

	ct := strings.TrimSpace(r.Header.Get("Content-Type"))
	mediaType, _, parseErr := mime.ParseMediaType(ct)
	if parseErr == nil && strings.HasPrefix(mediaType, "multipart/") {
		mr, err := r.MultipartReader()
		if err != nil {
			httpx.WriteJSONStatusError(w, http.StatusBadRequest, fmt.Sprintf("invalid multipart upload: %v", err))
			return
		}
		var found io.ReadCloser
		for {
			part, pErr := mr.NextPart()
			if errors.Is(pErr, io.EOF) {
				break
			}
			if pErr != nil {
				httpx.WriteJSONStatusError(w, http.StatusBadRequest, fmt.Sprintf("read multipart stream: %v", pErr))
				return
			}
			formName := strings.TrimSpace(part.FormName())
			if formName == "bundle" || formName == "file" || part.FileName() != "" {
				found = part
				filename = strings.TrimSpace(part.FileName())
				break
			}
			_ = part.Close()
		}
		if found == nil {
			httpx.WriteJSONStatusError(w, http.StatusBadRequest, `multipart upload missing "bundle" file part`)
			return
		}
		bundleReader = found
		cleanup = func() { _ = found.Close() }
	} else {
		filename = strings.TrimSpace(r.Header.Get("X-FDBase-Filename"))
		if filename == "" {
			filename = strings.TrimSpace(r.URL.Query().Get("filename"))
		}
		if filename == "" {
			filename = "offline-bundle.fdbpkg"
		}
		bundleReader = r.Body
	}
	if cleanup != nil {
		defer cleanup()
	}
	if filename == "" {
		filename = "offline-bundle.fdbpkg"
	}
	filename = filepath.Base(filename)

	res, err := h.Updates.ImportOfflineBundle(r.Context(), bundleReader, filename)
	if err != nil {
		httpx.WriteJSONStatusError(w, mapUpdateErrStatus(err), err.Error())
		return
	}

	statusView := h.buildUpdateStatusView(r.Context())
	stagedVersion := statusView.LatestVersion
	if stagedVersion == "" && res.Manifest != nil {
		if ch, ok := res.Manifest.Channels[statusView.Channel]; ok {
			stagedVersion = ch.Latest
		}
	}

	h.recordUpdateAudit(r.Context(), "system.update_bundle_imported", map[string]any{
		"filename":     filename,
		"manifest_seq": res.Manifest.Seq,
		"version":      stagedVersion,
		"total_bytes":  res.TotalBytes,
	})

	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"ok":              true,
		"manifest_seq":    res.Manifest.Seq,
		"version":         stagedVersion,
		"bundle_id":       filepath.Base(res.StagingDir),
		"staging_dir":     res.StagingDir,
		"extracted_files": res.ExtractedFiles,
		"total_bytes":     res.TotalBytes,
		"status":          statusView,
	})
}

const defaultUpgradeSSEHeartbeat = 20 * time.Second

func (h *Handler) handleUpgradeEventsSSE(w http.ResponseWriter, r *http.Request) {
	if _, err := httpx.RequireAdminOrOwner(r.Context(), h.Auth); err != nil {
		httpx.WriteHumaOrPlainErr(w, err)
		return
	}
	if h.Updates == nil {
		httpx.WriteJSONStatusError(w, http.StatusServiceUnavailable, "system update service unavailable")
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		httpx.WriteJSONStatusError(w, http.StatusInternalServerError, "streaming unsupported")
		return
	}

	lastEventID := strings.TrimSpace(r.Header.Get("Last-Event-ID"))
	if lastEventID == "" {
		lastEventID = strings.TrimSpace(r.URL.Query().Get("last_event_id"))
	}
	jobID := strings.TrimSpace(r.URL.Query().Get("job_id"))
	follow := true
	if rawFollow := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("follow"))); rawFollow == "0" || rawFollow == "false" {
		follow = false
	}

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.Header().Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	// Emit immediate ready comment so clients and reverse proxies know the stream is established.
	if _, err := fmt.Fprint(w, ": connected\n\n"); err != nil {
		return
	}
	flusher.Flush()

	ctx, cancel := context.WithCancel(r.Context())
	eventsPath := h.Updates.EventsFilePath()
	eventCh := make(chan coreops.UpgradeEvent, 16)
	done := make(chan struct{})
	var readErr error
	go func() {
		defer close(done)
		defer close(eventCh)
		readErr = coreops.ReadUpgradeEvents(ctx, eventsPath, jobID, lastEventID, follow, func(ev coreops.UpgradeEvent) error {
			select {
			case eventCh <- ev:
				return nil
			case <-ctx.Done():
				return ctx.Err()
			}
		})
	}()
	defer func() {
		cancel()
		<-done
	}()

	heartbeat := h.UpgradeSSEHeartbeat
	if heartbeat <= 0 {
		heartbeat = defaultUpgradeSSEHeartbeat
	}
	var ticker *time.Ticker
	var tickCh <-chan time.Time
	if follow {
		ticker = time.NewTicker(heartbeat)
		defer ticker.Stop()
		tickCh = ticker.C
	}

	for {
		select {
		case <-ctx.Done():
			return
		case <-tickCh:
			if _, wErr := fmt.Fprint(w, ": keepalive\n\n"); wErr != nil {
				return
			}
			flusher.Flush()
		case ev, open := <-eventCh:
			if !open {
				<-done
				if readErr != nil && errors.Is(readErr, os.ErrNotExist) && !follow {
					_, _ = fmt.Fprint(w, ": no upgrade events\n\n")
					flusher.Flush()
				}
				return
			}
			raw, mErr := json.Marshal(ev)
			if mErr != nil {
				return
			}
			if ev.ID != "" {
				if _, wErr := fmt.Fprintf(w, "id: %s\n", ev.ID); wErr != nil {
					return
				}
			}
			if _, wErr := fmt.Fprintf(w, "event: upgrade\ndata: %s\n\n", raw); wErr != nil {
				return
			}
			flusher.Flush()
		}
	}
}

func (h *Handler) buildUpdateStatusView(ctx context.Context) SystemUpdateStatusView {
	if h.Updates == nil {
		return SystemUpdateStatusView{
			UpdateStatus: coreops.UpdateStatus{
				CurrentVersion: config.Version,
				Commit:         config.Commit,
				BuildTime:      config.BuildTime,
				ImageVariant:   config.ImageVariant,
				BootID:         config.CurrentBootID(),
				DeployMode:     config.DetectDeployMode(),
				Channel:        config.DefaultUpdateChannel,
				Urgency:        updater.UrgencyNone,
			},
			UpdaterAvailable: false,
		}
	}
	return toUpdateStatusView(h.Updates.Status(ctx))
}

func toUpdateStatusView(st coreops.UpdateStatus) SystemUpdateStatusView {
	return SystemUpdateStatusView{
		UpdateStatus:     st,
		UpdaterAvailable: st.UpdaterSocketReady,
	}
}

func (h *Handler) buildBackupReadiness() BackupReadiness {
	if h.Backups == nil {
		return BackupReadiness{
			Ready:  false,
			Reason: "backup manager is not configured",
		}
	}
	ready, detail := h.Backups.CanCreateFullDump()
	br := BackupReadiness{
		Ready:            ready,
		ExternalDBBackup: h.Backups.ExternalDBBackup(),
	}
	if ready {
		br.Mode = detail
	} else {
		br.Reason = detail
	}
	return br
}

func (h *Handler) recordUpdateAudit(ctx context.Context, action string, detail map[string]any) {
	if h.Audit == nil {
		return
	}
	h.Audit.Record(ctx, coreops.AuditWriteInput{
		OrgID:      httpx.CurrentOrgID(ctx),
		ActorType:  "user",
		ActorID:    httpx.CurrentUserID(ctx),
		Action:     action,
		TargetType: "system_update",
		IPAddr:     httpx.MetaFromContext(ctx).ClientIP,
		Detail:     detail,
	})
}

func mapUpdateErrStatus(err error) int {
	switch {
	case errors.Is(err, coreops.ErrCheckCooldown):
		return http.StatusTooManyRequests
	case errors.Is(err, updater.ErrOfflineMode):
		return http.StatusConflict
	case errors.Is(err, coreops.ErrManifestNotLoaded):
		return http.StatusNotFound
	case errors.Is(err, coreops.ErrUpdaterNotAvail):
		return http.StatusServiceUnavailable
	case errors.Is(err, updater.ErrBundleTooLarge):
		return http.StatusRequestEntityTooLarge
	case errors.Is(err, coreops.ErrInvalidInput),
		errors.Is(err, updater.ErrInvalidSemVer),
		errors.Is(err, updater.ErrUnknownChannel),
		errors.Is(err, updater.ErrUnknownVersion),
		errors.Is(err, updater.ErrBundleInvalidFormat),
		errors.Is(err, updater.ErrBundlePathTraversal),
		errors.Is(err, updater.ErrBundleMissingManifest),
		errors.Is(err, updater.ErrMissingSignature),
		errors.Is(err, updater.ErrInvalidEnvelope),
		errors.Is(err, updater.ErrUnknownRootKey),
		errors.Is(err, updater.ErrRevokedKey),
		errors.Is(err, updater.ErrInvalidKeyCert),
		errors.Is(err, updater.ErrKeyCertExpired),
		errors.Is(err, updater.ErrInvalidSignature),
		errors.Is(err, updater.ErrInvalidManifest),
		errors.Is(err, updater.ErrRollbackDetected),
		errors.Is(err, updater.ErrManifestExpired),
		errors.Is(err, updater.ErrChecksumMismatch),
		errors.Is(err, updater.ErrMissingChecksum):
		return http.StatusBadRequest
	default:
		return httpx.MapErrStatus(err)
	}
}

func mapUpdateErr(err error) error {
	if err == nil {
		return nil
	}
	return httpx.NewCodedError(mapUpdateErrStatus(err), "", err.Error())
}
