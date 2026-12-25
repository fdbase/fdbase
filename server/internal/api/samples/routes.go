package samples

import (
	"context"
	"errors"
	"net/http"
	"sync"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	modsamples "github.com/fdbase/fdbase/server/internal/modules/samples"
	"github.com/fdbase/fdbase/server/internal/storage"
)

func init() {
	httpx.RegisterCodedErrorMapper(func(err error) (int, string) {
		switch {
		case errors.Is(err, modsamples.ErrUnknownKit):
			return http.StatusNotFound, "NOT_FOUND"
		case errors.Is(err, modsamples.ErrInvalidInput):
			return http.StatusBadRequest, "INVALID_INPUT"
		default:
			return 0, ""
		}
	})
}

// PublicRoutes declares the unauthenticated public routes owned by the optional samples plugin
// so the Layer 1 router never hardcodes `/api/v1/samples`.
func PublicRoutes() []httpx.PublicRoute {
	return []httpx.PublicRoute{
		{Method: http.MethodGet, Path: "/api/v1/samples"},
	}
}

// Handler exposes Layer 3 Sample Kits HTTP endpoints (`/api/v1/samples` and `/api/v1/spaces/{slug}/samples/{kit}/install`).
type Handler struct {
	Auth       *auth.Service
	Store      storage.Store
	Approvals  *approvals.Service
	Tables     contracts.TablesBridge
	KBVFS      contracts.KBVFSBridge
	KBRefinery contracts.RefineryTrigger

	mu sync.RWMutex
}

// SetKBRefinery safely attaches or detaches the optional ext-refinery trigger callback across Cordis lifecycles.
func (h *Handler) SetKBRefinery(t contracts.RefineryTrigger) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.KBRefinery = t
	h.mu.Unlock()
}

func (h *Handler) kbRefinery() contracts.RefineryTrigger {
	if h == nil {
		return nil
	}
	h.mu.RLock()
	t := h.KBRefinery
	h.mu.RUnlock()
	return t
}

var (
	_ httpx.RouteRegistrar      = (*Handler)(nil)
	_ httpx.PublicRouteDeclarer = (*Handler)(nil)
)

func (h *Handler) PublicRoutes() []httpx.PublicRoute {
	return PublicRoutes()
}

func (h *Handler) RegisterRaw(chi.Router, httpx.StreamingMounter) {}

type ListSamplesOutput struct {
	Body struct {
		Items []modsamples.SampleKitInfo `json:"items"`
	}
}

type InstallSampleInput struct {
	Slug string `path:"slug"`
	Kit  string `path:"kit"`
}

type InstallSampleOutput struct {
	Body struct {
		Installed          bool     `json:"installed"`
		AlreadyInstalled   bool     `json:"already_installed"`
		KitID              string   `json:"kit_id"`
		SpaceID            string   `json:"space_id,omitempty"`
		SpaceSlug          string   `json:"space_slug"`
		TablesCreated      int      `json:"tables_created"`
		FilesCreated       int      `json:"files_created"`
		ApprovalsCreated   int      `json:"approvals_created"`
		FilesWritten       []string `json:"files_written"`
		TableID            string   `json:"table_id"`
		TableSlug          string   `json:"table_slug"`
		RecordsSeeded      int      `json:"records_seeded"`
		ApprovalID         string   `json:"approval_id"`
		LowMarginHighlight bool     `json:"low_margin_highlight"`
	}
}

func (h *Handler) RegisterHuma(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "list-samples",
		Method:      http.MethodGet,
		Path:        "/api/v1/samples",
		Summary:     "List built-in zero-key bilingual sample kits",
		Tags:        []string{"Samples"},
	}, func(_ context.Context, _ *struct{}) (*ListSamplesOutput, error) {
		kits := modsamples.ListKits()
		if kits == nil {
			kits = []modsamples.SampleKitInfo{}
		}
		out := &ListSamplesOutput{}
		out.Body.Items = kits
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "install-sample-kit",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/samples/{kit}/install",
		Summary:     "Idempotently install a zero-key bilingual sample kit into a space",
		Tags:        []string{"Samples"},
	}, func(ctx context.Context, in *InstallSampleInput) (*InstallSampleOutput, error) {
		if h.Store == nil || h.KBVFS == nil || h.Tables == nil || h.Approvals == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "sample installer requires PostgreSQL backend (kb, tables, approvals)")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}

		sampleDeps := modsamples.Dependencies{
			Files:     &kbSampleFileWriter{vfs: h.KBVFS, refinery: h.kbRefinery()},
			Tables:    &pgSampleTableSeeder{store: h.Tables},
			Approvals: modsamples.NewApprovalSeeder(h.Approvals),
		}
		res, err := modsamples.InstallKit(ctx, in.Kit, sampleDeps, modsamples.InstallInput{
			OrgID:     httpx.CurrentOrgID(ctx),
			SpaceID:   sp.ID,
			SpaceSlug: sp.Slug,
			ActorID:   httpx.CurrentUserID(ctx),
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if res.FilesWritten == nil {
			res.FilesWritten = []string{}
		}
		tablesCreated := 0
		if !res.AlreadyInstalled && res.TableID != "" {
			tablesCreated = 1
		}
		approvalsCreated := 0
		if !res.AlreadyInstalled && res.ApprovalID != "" {
			approvalsCreated = 1
		}

		out := &InstallSampleOutput{}
		out.Body.Installed = true
		out.Body.AlreadyInstalled = res.AlreadyInstalled
		out.Body.KitID = res.KitID
		out.Body.SpaceID = res.SpaceID
		out.Body.SpaceSlug = res.SpaceSlug
		out.Body.TablesCreated = tablesCreated
		out.Body.FilesCreated = len(res.FilesWritten)
		out.Body.ApprovalsCreated = approvalsCreated
		out.Body.FilesWritten = res.FilesWritten
		out.Body.TableID = res.TableID
		out.Body.TableSlug = res.TableSlug
		out.Body.RecordsSeeded = res.RecordsSeeded
		out.Body.ApprovalID = res.ApprovalID
		out.Body.LowMarginHighlight = res.LowMarginHighlight
		return out, nil
	})
}

type kbSampleFileWriter struct {
	vfs      contracts.KBVFSBridge
	refinery contracts.RefineryTrigger
}

func (w *kbSampleFileWriter) WriteAndIndexFile(ctx context.Context, in modsamples.FileWriteInput) (modsamples.FileWriteResult, error) {
	sf, err := w.vfs.WriteFile(ctx, in.SpaceSlug, in.RelPath, in.Content, in.MimeType, in.ActorID)
	if err != nil {
		return modsamples.FileWriteResult{}, err
	}
	sourceURI := w.vfs.BuildFileSourceURI(in.SpaceSlug, sf.ID)
	if w.refinery != nil {
		if refRes, refErr := w.refinery.TriggerRefine(ctx, in.SpaceSlug, in.RelPath, false); refErr == nil && refRes != nil && refRes.SourceURI != "" {
			sourceURI = refRes.SourceURI
		}
	}
	return modsamples.FileWriteResult{
		FileID:    sf.ID,
		RelPath:   sf.RelPath,
		SourceURI: sourceURI,
		SHA256:    sf.SHA256,
		Skipped:   false,
	}, nil
}

type pgSampleTableSeeder struct {
	store contracts.TablesBridge
}

func (s *pgSampleTableSeeder) EnsureSampleTable(ctx context.Context, in modsamples.TableSeedInput) (modsamples.TableSeedResult, error) {
	spaceKey := in.SpaceID
	if spaceKey == "" {
		spaceKey = in.SpaceSlug
	}
	if existing, err := s.store.GetTableBySlug(ctx, spaceKey, in.Slug); err == nil {
		return modsamples.TableSeedResult{
			TableID: existing.Table.ID,
			Slug:    existing.Table.Slug,
			Created: false,
		}, nil
	} else if !errors.Is(err, contracts.ErrSynergyNotFound) {
		return modsamples.TableSeedResult{}, err
	}

	fields := make([]contracts.TableBridgeAddFieldInput, 0, len(in.Fields))
	for _, f := range in.Fields {
		pos := f.Position
		fields = append(fields, contracts.TableBridgeAddFieldInput{
			FieldKey:      f.FieldKey,
			Name:          f.Name,
			Type:          f.Type,
			AIBlockPreset: f.AIBlockPreset,
			Options:       f.Options,
			Position:      &pos,
			Sensitive:     f.Sensitive,
		})
	}

	created, err := s.store.CreateTable(ctx, contracts.TableBridgeCreateInput{
		OrgID:              in.OrgID,
		SpaceID:            in.SpaceID,
		SpaceSlug:          in.SpaceSlug,
		Slug:               in.Slug,
		Name:               in.Name,
		Description:        in.Description,
		ApprovalLockFields: in.ApprovalLockFields,
		CreatedBy:          in.ActorID,
		Fields:             fields,
	})
	if err != nil {
		return modsamples.TableSeedResult{}, err
	}

	actorID := in.ActorID
	if actorID == "" {
		actorID = "sample_kit_installer"
	}

	var firstRecID, lowMarginID string
	seeded := 0
	minMarginPct := s.store.DefaultMinMarginPct()
	for _, r := range in.Records {
		csMap := make(map[string]contracts.TableBridgeCellSource, len(r.CellSources))
		for col, raw := range r.CellSources {
			cs := contracts.TableBridgeCellSource{}
			if v, ok := raw["uri"].(string); ok {
				cs.URI = v
			} else if v, ok := raw["source_uri"].(string); ok {
				cs.URI = v
			}
			if v, ok := raw["file_id"].(string); ok {
				cs.FileID = v
			}
			if v, ok := raw["anchor"].(string); ok {
				cs.Anchor = v
			}
			if v, ok := raw["page"].(int); ok {
				cs.Page = v
			} else if v, ok := raw["page"].(float64); ok {
				cs.Page = int(v)
			}
			if v, ok := raw["confidence"].(float64); ok {
				cs.Confidence = v
			}
			csMap[col] = cs
		}

		rec, err := s.store.UpsertRecord(ctx, created.Table.ID, "import", actorID, contracts.TableBridgeUpsertRecordInput{
			Data:                 r.Data,
			CellSources:          csMap,
			TrustedBootstrapSeed: true,
		})
		if err != nil {
			return modsamples.TableSeedResult{}, err
		}
		seeded++
		if firstRecID == "" {
			firstRecID = rec.ID
		}
		if mp, ok := rec.Computed["margin_pct"].(float64); ok && mp < minMarginPct {
			lowMarginID = rec.ID
		}
	}

	return modsamples.TableSeedResult{
		TableID:        created.Table.ID,
		Slug:           created.Table.Slug,
		Created:        true,
		RecordsSeeded:  seeded,
		FirstRecordID:  firstRecID,
		LowMarginRowID: lowMarginID,
	}, nil
}
