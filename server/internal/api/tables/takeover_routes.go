package tables

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	coretables "github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

var handlerTakeoverDiscoverers sync.Map // map[*Handler]coretables.TakeoverSchemaDiscoverer

// SetHandlerTakeoverDiscoverer attaches (or detaches when nil) a TakeoverSchemaDiscoverer
// directly on a tables HTTP Handler (e.g. for standalone tests or host composition).
func SetHandlerTakeoverDiscoverer(h *Handler, d coretables.TakeoverSchemaDiscoverer) {
	if h == nil {
		return
	}
	if d == nil {
		handlerTakeoverDiscoverers.Delete(h)
		return
	}
	handlerTakeoverDiscoverers.Store(h, d)
}

func (h *Handler) resolveTakeoverDiscoverer() coretables.TakeoverSchemaDiscoverer {
	if h != nil {
		if v, ok := handlerTakeoverDiscoverers.Load(h); ok {
			if d, ok := v.(coretables.TakeoverSchemaDiscoverer); ok && d != nil {
				return d
			}
		}
		if h.Tables != nil {
			if d := h.Tables.TakeoverSchemaDiscoverer(); d != nil {
				return d
			}
		}
	}
	return nil
}

// DiscoverTakeoverSchemaInput is the Huma request payload for POST /api/v1/tables/takeover/discover.
type DiscoverTakeoverSchemaInput struct {
	Body struct {
		ConnectorInstanceID string         `json:"connector_instance_id,omitempty"`
		SourceURL           string         `json:"source_url,omitempty"`
		ConnectorSlug       string         `json:"connector_slug,omitempty"`
		SpaceSlug           string         `json:"space_slug,omitempty"`
		SourceTable         string         `json:"source_table,omitempty"`
		IncludeViews        bool           `json:"include_views,omitempty"`
		Config              map[string]any `json:"config,omitempty"`
	}
}

// DiscoverTakeoverSchemaOutput is the Huma response payload for POST /api/v1/tables/takeover/discover.
type DiscoverTakeoverSchemaOutput struct {
	Body coretables.DiscoverTakeoverResult
}

// ReconcileTableTakeoverInput is the Huma request payload for POST /api/v1/tables/{id}/takeover/reconcile.
type ReconcileTableTakeoverInput struct {
	ID   string `path:"id"`
	Body coretables.ReconcileTakeoverInput
}

// ReconcileTableTakeoverOutput is the Huma response payload for POST /api/v1/tables/{id}/takeover/reconcile.
type ReconcileTableTakeoverOutput struct {
	Body coretables.ShadowDiffReport
}

// CutoverTableInput is the Huma request payload for POST /api/v1/tables/{id}/takeover/cutover.
type CutoverTableInput struct {
	ID   string `path:"id"`
	Body coretables.CutoverTableInput
}

// CutoverTableOutput is the Huma response payload for POST /api/v1/tables/{id}/takeover/cutover.
type CutoverTableOutput struct {
	Body coretables.CutoverTableResult
}

type takeoverNotReadyHTTPResponse struct {
	Code           string                       `json:"code"`
	Message        string                       `json:"message"`
	ReadinessScore int                          `json:"readiness_score"`
	Report         *coretables.ShadowDiffReport `json:"report,omitempty"`
}

func (e *takeoverNotReadyHTTPResponse) Error() string  { return e.Message }
func (e *takeoverNotReadyHTTPResponse) GetStatus() int { return http.StatusConflict }

func (h *Handler) registerTakeoverRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "discover-takeover-schema",
		Method:      http.MethodPost,
		Path:        "/api/v1/tables/takeover/discover",
		Summary:     "Discover external Feishu Bitable/Wiki or connector schema with normalized FDBase fields and 7-view suggestions",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *DiscoverTakeoverSchemaInput) (*DiscoverTakeoverSchemaOutput, error) {
		instanceID := strings.TrimSpace(in.Body.ConnectorInstanceID)
		sourceURL := strings.TrimSpace(in.Body.SourceURL)
		connectorSlug := strings.TrimSpace(in.Body.ConnectorSlug)
		spaceSlug := strings.TrimSpace(in.Body.SpaceSlug)
		sourceTable := strings.TrimSpace(in.Body.SourceTable)

		if instanceID == "" && sourceURL == "" {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", "either connector_instance_id or source_url is required")
		}
		if err := coretables.RejectPlaintextTakeoverConfigSecrets(in.Body.Config); err != nil {
			return nil, httpx.MapErr(err)
		}

		// Verify caller authentication and optional space permission.
		spaceID := ""
		if spaceSlug != "" && h.Store != nil {
			sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), spaceSlug)
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
				return nil, err
			}
			spaceID = sp.ID
		} else if h.Auth != nil && strings.TrimSpace(httpx.CurrentUserID(ctx)) == "" {
			return nil, httpx.NewCodedError(http.StatusUnauthorized, "UNAUTHORIZED", "authentication required")
		}

		var parsedRef *coretables.ParsedFeishuURLRef
		if sourceURL != "" {
			parsed, err := coretables.ParseFeishuTakeoverURL(sourceURL)
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			parsedRef = &parsed
			if connectorSlug == "" {
				connectorSlug = coretables.DefaultFeishuConnectorSlug
			}
			if sourceTable == "" && parsed.TableID != "" {
				sourceTable = parsed.TableID
			}
		}

		discoverer := h.resolveTakeoverDiscoverer()
		if discoverer == nil {
			if parsedRef != nil {
				return &DiscoverTakeoverSchemaOutput{
					Body: buildPreflightOnlyDiscoverResult(parsedRef, instanceID, connectorSlug, "connector sidecar is not running; returning read-only URL preflight"),
				}, nil
			}
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SIDECAR_UNAVAILABLE", "connector schema discovery sidecar is unavailable")
		}

		principal, _ := coretables.PrincipalFromContext(ctx)
		if principal.UserID == "" {
			principal.UserID = httpx.CurrentUserID(ctx)
		}
		if principal.OrgID == "" {
			principal.OrgID = httpx.CurrentOrgID(ctx)
		}

		rawResp, err := discoverer.DiscoverSchema(ctx, coretables.TakeoverDiscoveryRequest{
			OrgID:               httpx.CurrentOrgID(ctx),
			SpaceID:             spaceID,
			SpaceSlug:           spaceSlug,
			ConnectorInstanceID: instanceID,
			ConnectorSlug:       connectorSlug,
			SourceURL:           sourceURL,
			SourceTable:         sourceTable,
			IncludeViews:        in.Body.IncludeViews,
			Config:              in.Body.Config,
			Principal:           principal,
		})
		if err != nil {
			if parsedRef != nil && isSidecarUnavailableErr(err) {
				return &DiscoverTakeoverSchemaOutput{
					Body: buildPreflightOnlyDiscoverResult(parsedRef, instanceID, connectorSlug, sanitizeDiscoverSidecarErr(err)),
				}, nil
			}
			if isSidecarUnavailableErr(err) {
				return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SIDECAR_UNAVAILABLE", sanitizeDiscoverSidecarErr(err))
			}
			return nil, httpx.MapErr(err)
		}

		result := coretables.NormalizeDiscoveredSchema(rawResp, parsedRef, instanceID, connectorSlug)
		return &DiscoverTakeoverSchemaOutput{Body: result}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "reconcile-table-takeover",
		Method:      http.MethodPost,
		Path:        "/api/v1/tables/{id}/takeover/reconcile",
		Summary:     "Run 4-dimension Shadow Diff reconciliation (row parity, relation integrity, formula health, attachment VFS persistence)",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *ReconcileTableTakeoverInput) (*ReconcileTableTakeoverOutput, error) {
		if h.Tables == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "tables service requires PostgreSQL backend")
		}
		tws, err := h.Tables.GetTableWithSchema(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, tws.Table.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		report, err := h.Tables.ReconcileTableTakeover(ctx, tws.Table.ID, in.Body)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ReconcileTableTakeoverOutput{Body: report}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "cutover-table-to-native",
		Method:      http.MethodPost,
		Path:        "/api/v1/tables/{id}/takeover/cutover",
		Summary:     "Atomically cut over an external_projection table to native_table with readiness gating, audit snapshot, and idempotency",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *CutoverTableInput) (*CutoverTableOutput, error) {
		if h.Tables == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "tables service requires PostgreSQL backend")
		}
		tws, err := h.Tables.GetTableWithSchema(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, tws.Table.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		res, err := h.Tables.CutoverTableToNative(ctx, tws.Table.ID, currentTableActor(ctx), in.Body)
		if err != nil {
			var notReady *coretables.TakeoverNotReadyError
			if errors.As(err, &notReady) {
				return nil, &takeoverNotReadyHTTPResponse{
					Code:           "TAKEOVER_NOT_READY",
					Message:        notReady.Error(),
					ReadinessScore: notReady.ReadinessScore,
					Report:         notReady.Report,
				}
			}
			return nil, httpx.MapErr(err)
		}
		return &CutoverTableOutput{Body: res}, nil
	})
}

func buildPreflightOnlyDiscoverResult(
	parsed *coretables.ParsedFeishuURLRef,
	instanceID, connectorSlug, sidecarErr string,
) coretables.DiscoverTakeoverResult {
	var stats *coretables.TakeoverSourceStats
	sourceAppID := ""
	if parsed != nil {
		sourceAppID = parsed.AppToken
		stats = &coretables.TakeoverSourceStats{
			RecordCount:    0,
			SourceAppToken: parsed.AppToken,
			SourceTableID:  parsed.TableID,
		}
	}
	return coretables.DiscoverTakeoverResult{
		Status:              coretables.TakeoverDiscoverStatusPreflight,
		SourceSystem:        "feishu_bitable",
		ConnectorInstanceID: instanceID,
		ConnectorSlug:       connectorSlug,
		SourceAppID:         sourceAppID,
		SidecarAvailable:    false,
		SidecarError:        strings.TrimSpace(sidecarErr),
		ParsedRef:           parsed,
		Tables:              []coretables.TakeoverDiscoveredTable{},
		Fields:              []coretables.TakeoverDiscoveredField{},
		SuggestedViews:      coretables.BuildSuggestedSevenViews(nil),
		EstimatedRows:       0,
		ShadowStats:         stats,
		DiscoveredAt:        time.Now().UTC(),
	}
}

func isSidecarUnavailableErr(err error) bool {
	if err == nil {
		return false
	}
	if errors.Is(err, coretables.ErrTakeoverSidecarUnavailable) {
		return true
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "sidecar") ||
		strings.Contains(msg, "offline") ||
		strings.Contains(msg, "wire hub") ||
		strings.Contains(msg, "unavailable")
}

func sanitizeDiscoverSidecarErr(err error) string {
	if err == nil {
		return ""
	}
	// Strip any accidentally echoed bearer/token fragments just in case an upstream error is verbose.
	msg := strings.TrimSpace(err.Error())
	if len(msg) > 300 {
		msg = msg[:300]
	}
	return extsdk.ScrubSecrets(msg, nil)
}
