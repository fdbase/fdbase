package ontology

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"sort"
	"strings"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	modontology "github.com/realchendahuang/fdbase/server/internal/modules/ontology"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func init() {
	httpx.RegisterErrorMapper(func(err error) int {
		switch {
		case errors.Is(err, modontology.ErrForbidden):
			return http.StatusForbidden
		case errors.Is(err, modontology.ErrNotFound):
			return http.StatusNotFound
		case errors.Is(err, modontology.ErrConflict):
			return http.StatusConflict
		case errors.Is(err, modontology.ErrInvalidInput),
			errors.Is(err, modontology.ErrPolicyViolation):
			return http.StatusBadRequest
		case errors.Is(err, modontology.ErrValidationFailed):
			return http.StatusUnprocessableEntity
		case errors.Is(err, modontology.ErrDatabaseRequired),
			errors.Is(err, modontology.ErrBackingUnavailable):
			return http.StatusServiceUnavailable
		default:
			return 0
		}
	})
}

// Handler exposes the FDBase Open Enterprise Ontology HTTP & OpenAPI 3.1 API under `/api/v1/ontology/...`.
type Handler struct {
	Auth     *auth.Service
	Store    storage.Store
	Ontology *modontology.Service
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

func (h *Handler) RegisterRaw(chi.Router, httpx.StreamingMounter) {}

func currentSDKPrincipal(ctx context.Context) extsdk.Principal {
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return extsdk.Principal{}
	}
	return extsdk.Principal{
		UserID: p.User.ID,
		OrgID:  p.Org.ID,
		Role:   p.User.Role,
		Scopes: append([]string(nil), p.Scopes...),
		Attrs:  p.CloneAttrs(),
	}
}

func (h *Handler) resolveAuthorizedSpace(ctx context.Context, slug, perm string) (storage.Space, error) {
	if h.Ontology == nil {
		return storage.Space{}, huma.Error503ServiceUnavailable("ontology engine is not active")
	}
	if h.Store == nil {
		return storage.Space{}, huma.Error503ServiceUnavailable("storage backend is not configured")
	}
	sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), slug)
	if err != nil {
		return storage.Space{}, httpx.MapErr(err)
	}
	if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, perm); err != nil {
		return storage.Space{}, err
	}
	return sp, nil
}

// --- Huma Input / Output Schemas ---

type ListSchemasInput struct {
	Slug string `path:"slug"`
}

type ListSchemasOutput struct {
	Body struct {
		Items []modontology.OntologyRecord `json:"items"`
	}
}

type UpsertSchemaInput struct {
	Slug string `path:"slug"`
	Body struct {
		// Either a structured `fdbase.ontology/v1` JSON object (`schema`) or raw YAML/JSON string (`raw`).
		Schema *extsdk.OntologySchema `json:"schema,omitempty"`
		Raw    string                 `json:"raw,omitempty"`
	}
}

type UpsertSchemaOutput struct {
	Body struct {
		Record modontology.OntologyRecord     `json:"record"`
		Diff   modontology.OntologySchemaDiff `json:"diff"`
	}
}

type PlanSchemaOutput struct {
	Body struct {
		Diff      modontology.OntologySchemaDiff `json:"diff"`
		Effective extsdk.OntologySchema          `json:"effective_schema"`
	}
}

type NamespacePathInput struct {
	Slug      string `path:"slug"`
	Namespace string `path:"namespace"`
}

type SchemaRecordOutput struct {
	Body modontology.OntologyRecord
}

type ListDeploymentsInput struct {
	Slug      string `path:"slug"`
	Namespace string `path:"namespace"`
	Limit     int    `query:"limit" default:"20"`
}

type ListDeploymentsOutput struct {
	Body struct {
		Items []modontology.OntologyDeployment `json:"items"`
	}
}

type RollbackSchemaInput struct {
	Slug      string `path:"slug"`
	Namespace string `path:"namespace"`
	Body      struct {
		TargetVersion int `json:"target_version" minimum:"1"`
	}
}

type UpsertOverlayInput struct {
	Slug      string `path:"slug"`
	Namespace string `path:"namespace"`
	Body      struct {
		Patch map[string]any `json:"patch"`
	}
}

type QueryObjectsHTTPInput struct {
	Slug       string `path:"slug"`
	Namespace  string `path:"namespace"`
	ObjectType string `path:"objectType"`
	Body       struct {
		Filters    []modontology.FilterClause  `json:"filters,omitempty"`
		Where      map[string]any              `json:"where,omitempty"`
		Sort       []modontology.SortSpec      `json:"sort,omitempty"`
		Aggregates []modontology.AggregateSpec `json:"aggregates,omitempty"`
		Limit      int                         `json:"limit,omitempty"`
		Offset     int                         `json:"offset,omitempty"`
	}
}

type QueryObjectsHTTPOutput struct {
	Body modontology.QueryObjectsResult
}

type GetObjectHTTPInput struct {
	Slug       string `path:"slug"`
	Namespace  string `path:"namespace"`
	ObjectType string `path:"objectType"`
	ObjectID   string `path:"objectId"`
}

type ObjectInstanceHTTPOutput struct {
	Body modontology.ObjectInstance
}

type TraverseLinksHTTPInput struct {
	Slug      string `path:"slug"`
	Namespace string `path:"namespace"`
	LinkType  string `path:"linkType"`
	Body      struct {
		LinkPath []string `json:"link_path,omitempty"`
		FromIDs  []string `json:"from_ids,omitempty"`
		Limit    int      `json:"limit,omitempty"`
	}
}

type TraverseLinksHTTPOutput struct {
	Body modontology.TraverseLinksResult
}

type LinkMutationHTTPInput struct {
	Slug      string `path:"slug"`
	Namespace string `path:"namespace"`
	LinkType  string `path:"linkType"`
	Body      struct {
		FromID   string         `json:"from_id" minLength:"1"`
		ToID     string         `json:"to_id" minLength:"1"`
		Metadata map[string]any `json:"metadata,omitempty"`
	}
}

type LinkHTTPOutput struct {
	Body modontology.OntologyLink
}

type ExecuteActionHTTPInput struct {
	Slug       string `path:"slug"`
	Namespace  string `path:"namespace"`
	ActionType string `path:"actionType"`
	Body       struct {
		Parameters map[string]any `json:"parameters,omitempty"`
		DryRun     bool           `json:"dry_run,omitempty"`
	}
}

type ExecuteActionHTTPOutput struct {
	Status int
	Body   modontology.ActionExecuteResult
}

type ListActionExecutionsInput struct {
	Slug      string `path:"slug"`
	Namespace string `query:"namespace"`
	Limit     int    `query:"limit" default:"50"`
}

type ListActionExecutionsOutput struct {
	Body struct {
		Items []modontology.ActionExecutionRecord `json:"items"`
	}
}

type ActionExecutionPathInput struct {
	Slug        string `path:"slug"`
	ExecutionID string `path:"executionId"`
}

type ActionExecutionOutput struct {
	Body modontology.ActionExecutionRecord
}

func decodeOntologyPayload(schema *extsdk.OntologySchema, raw string) (*extsdk.OntologySchema, error) {
	if strings.TrimSpace(raw) != "" {
		return extsdk.ParseOntology([]byte(raw))
	}
	if schema == nil {
		return nil, modontology.ErrInvalidInput
	}
	// Round-trip through strict L2 validator to enforce all invariants.
	b, err := json.Marshal(schema)
	if err != nil {
		return nil, err
	}
	return extsdk.ParseOntologyJSON(b)
}

func (h *Handler) RegisterHuma(api huma.API) {
	// --- 1. Ontology Registry & L5 Overlay Endpoints ---

	huma.Register(api, huma.Operation{
		OperationID: "list-ontology-schemas",
		Method:      http.MethodGet,
		Path:        "/api/v1/ontology/spaces/{slug}/schemas",
		Summary:     "List active Ontology schemas in a space",
		Tags:        []string{"Ontology"},
	}, func(ctx context.Context, in *ListSchemasInput) (*ListSchemasOutput, error) {
		sp, err := h.resolveAuthorizedSpace(ctx, in.Slug, auth.PermRead)
		if err != nil {
			return nil, err
		}
		items, err := h.Ontology.ListSchemas(ctx, sp.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &ListSchemasOutput{}
		out.Body.Items = items
		return out, nil
	})

	upsertSchemaHandler := func(ctx context.Context, in *UpsertSchemaInput) (*UpsertSchemaOutput, error) {
		sp, err := h.resolveAuthorizedSpace(ctx, in.Slug, auth.PermWrite)
		if err != nil {
			return nil, err
		}
		parsed, err := decodeOntologyPayload(in.Body.Schema, in.Body.Raw)
		if err != nil {
			return nil, huma.Error400BadRequest(err.Error())
		}
		rec, diff, err := h.Ontology.UpsertSchema(ctx, httpx.CurrentOrgID(ctx), sp.ID, sp.Slug, httpx.CurrentUserID(ctx), parsed)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &UpsertSchemaOutput{}
		out.Body.Record = *rec
		out.Body.Diff = *diff
		return out, nil
	}

	huma.Register(api, huma.Operation{
		OperationID: "apply-ontology-schema",
		Method:      http.MethodPost,
		Path:        "/api/v1/ontology/spaces/{slug}/schemas",
		Summary:     "Apply (register or upgrade) an fdbase.ontology/v1 schema while preserving L5 Tenant Overlay",
		Tags:        []string{"Ontology"},
	}, upsertSchemaHandler)

	huma.Register(api, huma.Operation{
		OperationID: "upsert-ontology-schema",
		Method:      http.MethodPut,
		Path:        "/api/v1/ontology/spaces/{slug}/schemas",
		Summary:     "Register or upgrade an fdbase.ontology/v1 schema while preserving L5 Tenant Overlay",
		Tags:        []string{"Ontology"},
	}, upsertSchemaHandler)

	huma.Register(api, huma.Operation{
		OperationID: "plan-ontology-schema",
		Method:      http.MethodPost,
		Path:        "/api/v1/ontology/spaces/{slug}/schemas/plan",
		Summary:     "Dry-run diff preview for upgrading an Ontology schema with L5 Tenant Overlay preservation",
		Tags:        []string{"Ontology"},
	}, func(ctx context.Context, in *UpsertSchemaInput) (*PlanSchemaOutput, error) {
		sp, err := h.resolveAuthorizedSpace(ctx, in.Slug, auth.PermRead)
		if err != nil {
			return nil, err
		}
		parsed, err := decodeOntologyPayload(in.Body.Schema, in.Body.Raw)
		if err != nil {
			return nil, huma.Error400BadRequest(err.Error())
		}
		diff, eff, err := h.Ontology.PlanSchemaUpgrade(ctx, sp.ID, parsed)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &PlanSchemaOutput{}
		out.Body.Diff = *diff
		out.Body.Effective = *eff
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-ontology-schema",
		Method:      http.MethodGet,
		Path:        "/api/v1/ontology/spaces/{slug}/schemas/{namespace}",
		Summary:     "Get an active Ontology schema and its L5 Tenant Overlay",
		Tags:        []string{"Ontology"},
	}, func(ctx context.Context, in *NamespacePathInput) (*SchemaRecordOutput, error) {
		sp, err := h.resolveAuthorizedSpace(ctx, in.Slug, auth.PermRead)
		if err != nil {
			return nil, err
		}
		rec, err := h.Ontology.GetSchema(ctx, sp.ID, in.Namespace)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		rec.SpaceSlug = sp.Slug
		return &SchemaRecordOutput{Body: *rec}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "archive-ontology-schema",
		Method:        http.MethodDelete,
		Path:          "/api/v1/ontology/spaces/{slug}/schemas/{namespace}",
		Summary:       "Archive an Ontology schema and LIFO-unregister its Ontology-as-MCP tools",
		Tags:          []string{"Ontology"},
		DefaultStatus: http.StatusNoContent,
	}, func(ctx context.Context, in *NamespacePathInput) (*struct{}, error) {
		sp, err := h.resolveAuthorizedSpace(ctx, in.Slug, auth.PermAdmin)
		if err != nil {
			return nil, err
		}
		if err := h.Ontology.ArchiveSchema(ctx, httpx.CurrentOrgID(ctx), sp.ID, in.Namespace, httpx.CurrentUserID(ctx)); err != nil {
			return nil, httpx.MapErr(err)
		}
		return &struct{}{}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-ontology-deployments",
		Method:      http.MethodGet,
		Path:        "/api/v1/ontology/spaces/{slug}/schemas/{namespace}/deployments",
		Summary:     "List immutable deployment revisions for an Ontology namespace",
		Tags:        []string{"Ontology"},
	}, func(ctx context.Context, in *ListDeploymentsInput) (*ListDeploymentsOutput, error) {
		sp, err := h.resolveAuthorizedSpace(ctx, in.Slug, auth.PermRead)
		if err != nil {
			return nil, err
		}
		items, err := h.Ontology.ListDeployments(ctx, sp.ID, in.Namespace, in.Limit)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &ListDeploymentsOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "rollback-ontology-schema",
		Method:      http.MethodPost,
		Path:        "/api/v1/ontology/spaces/{slug}/schemas/{namespace}/rollback",
		Summary:     "Rollback an Ontology base schema to a previous deployment version while preserving L5 Tenant Overlay",
		Tags:        []string{"Ontology"},
	}, func(ctx context.Context, in *RollbackSchemaInput) (*UpsertSchemaOutput, error) {
		sp, err := h.resolveAuthorizedSpace(ctx, in.Slug, auth.PermWrite)
		if err != nil {
			return nil, err
		}
		rec, diff, err := h.Ontology.RollbackSchema(ctx, httpx.CurrentOrgID(ctx), sp.ID, sp.Slug, in.Namespace, in.Body.TargetVersion, httpx.CurrentUserID(ctx))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &UpsertSchemaOutput{}
		out.Body.Record = *rec
		out.Body.Diff = *diff
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "upsert-ontology-overlay",
		Method:      http.MethodPut,
		Path:        "/api/v1/ontology/spaces/{slug}/schemas/{namespace}/overlay",
		Summary:     "Upsert L5 Tenant Overlay patch for an Ontology namespace",
		Tags:        []string{"Ontology"},
	}, func(ctx context.Context, in *UpsertOverlayInput) (*SchemaRecordOutput, error) {
		sp, err := h.resolveAuthorizedSpace(ctx, in.Slug, auth.PermWrite)
		if err != nil {
			return nil, err
		}
		rec, err := h.Ontology.UpsertTenantOverlay(ctx, httpx.CurrentOrgID(ctx), sp.ID, sp.Slug, in.Namespace, httpx.CurrentUserID(ctx), in.Body.Patch)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &SchemaRecordOutput{Body: *rec}, nil
	})

	// --- 2. Semantic Query & Typed Link Traversal Endpoints ---

	huma.Register(api, huma.Operation{
		OperationID: "query-ontology-objects",
		Method:      http.MethodPost,
		Path:        "/api/v1/ontology/spaces/{slug}/namespaces/{namespace}/objects/{objectType}/query",
		Summary:     "Query Ontology objects with OSP row security, aggregations, and PSP field masking",
		Tags:        []string{"Ontology"},
	}, func(ctx context.Context, in *QueryObjectsHTTPInput) (*QueryObjectsHTTPOutput, error) {
		sp, err := h.resolveAuthorizedSpace(ctx, in.Slug, auth.PermRead)
		if err != nil {
			return nil, err
		}
		filters := append([]modontology.FilterClause(nil), in.Body.Filters...)
		if len(in.Body.Where) > 0 {
			keys := make([]string, 0, len(in.Body.Where))
			for k := range in.Body.Where {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			for _, k := range keys {
				filters = append(filters, modontology.FilterClause{Property: k, Op: "eq", Value: in.Body.Where[k]})
			}
		}
		res, err := h.Ontology.QueryObjects(ctx, sp.ID, sp.Slug, currentSDKPrincipal(ctx), modontology.QueryObjectsInput{
			Namespace:  in.Namespace,
			ObjectType: in.ObjectType,
			Filters:    filters,
			Sort:       in.Body.Sort,
			Aggregates: in.Body.Aggregates,
			Limit:      in.Body.Limit,
			Offset:     in.Body.Offset,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &QueryObjectsHTTPOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-ontology-object",
		Method:      http.MethodGet,
		Path:        "/api/v1/ontology/spaces/{slug}/namespaces/{namespace}/objects/{objectType}/{objectId}",
		Summary:     "Get a single Ontology object instance with OSP row check and PSP field masking",
		Tags:        []string{"Ontology"},
	}, func(ctx context.Context, in *GetObjectHTTPInput) (*ObjectInstanceHTTPOutput, error) {
		sp, err := h.resolveAuthorizedSpace(ctx, in.Slug, auth.PermRead)
		if err != nil {
			return nil, err
		}
		inst, err := h.Ontology.GetObject(ctx, sp.ID, sp.Slug, currentSDKPrincipal(ctx), in.Namespace, in.ObjectType, in.ObjectID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ObjectInstanceHTTPOutput{Body: *inst}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "traverse-ontology-links",
		Method:      http.MethodPost,
		Path:        "/api/v1/ontology/spaces/{slug}/namespaces/{namespace}/links/{linkType}/traverse",
		Summary:     "Traverse 1-hop or multi-hop typed LinkTypes across backing sources with OSP/PSP enforcement",
		Tags:        []string{"Ontology"},
	}, func(ctx context.Context, in *TraverseLinksHTTPInput) (*TraverseLinksHTTPOutput, error) {
		sp, err := h.resolveAuthorizedSpace(ctx, in.Slug, auth.PermRead)
		if err != nil {
			return nil, err
		}
		res, err := h.Ontology.TraverseLinks(ctx, sp.ID, sp.Slug, currentSDKPrincipal(ctx), modontology.TraverseLinksInput{
			Namespace: in.Namespace,
			LinkType:  in.LinkType,
			LinkPath:  in.Body.LinkPath,
			FromIDs:   in.Body.FromIDs,
			Limit:     in.Body.Limit,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &TraverseLinksHTTPOutput{Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-ontology-link",
		Method:        http.MethodPost,
		Path:          "/api/v1/ontology/spaces/{slug}/namespaces/{namespace}/links/{linkType}",
		Summary:       "Create an explicit link_table relationship between two Ontology objects",
		Tags:          []string{"Ontology"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *LinkMutationHTTPInput) (*LinkHTTPOutput, error) {
		sp, err := h.resolveAuthorizedSpace(ctx, in.Slug, auth.PermWrite)
		if err != nil {
			return nil, err
		}
		link, err := h.Ontology.CreateLink(ctx, sp.ID, sp.Slug, in.Namespace, in.LinkType, in.Body.FromID, in.Body.ToID, httpx.CurrentUserID(ctx), in.Body.Metadata)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &LinkHTTPOutput{Body: *link}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "delete-ontology-link",
		Method:        http.MethodDelete,
		Path:          "/api/v1/ontology/spaces/{slug}/namespaces/{namespace}/links/{linkType}",
		Summary:       "Delete an explicit link_table relationship between two Ontology objects",
		Tags:          []string{"Ontology"},
		DefaultStatus: http.StatusNoContent,
	}, func(ctx context.Context, in *LinkMutationHTTPInput) (*struct{}, error) {
		sp, err := h.resolveAuthorizedSpace(ctx, in.Slug, auth.PermWrite)
		if err != nil {
			return nil, err
		}
		if err := h.Ontology.DeleteLink(ctx, sp.ID, sp.Slug, in.Namespace, in.LinkType, in.Body.FromID, in.Body.ToID); err != nil {
			return nil, httpx.MapErr(err)
		}
		return &struct{}{}, nil
	})

	// --- 3. Kinetic ActionType Execution, Ledger & Rollback Endpoints ---

	huma.Register(api, huma.Operation{
		OperationID: "execute-ontology-action",
		Method:      http.MethodPost,
		Path:        "/api/v1/ontology/spaces/{slug}/namespaces/{namespace}/actions/{actionType}/execute",
		Summary:     "Validate, dry-run, HITL-gate, or execute a Kinetic Ontology ActionType",
		Tags:        []string{"Ontology"},
	}, func(ctx context.Context, in *ExecuteActionHTTPInput) (*ExecuteActionHTTPOutput, error) {
		perm := auth.PermWrite
		if in.Body.DryRun {
			perm = auth.PermRead
		}
		sp, err := h.resolveAuthorizedSpace(ctx, in.Slug, perm)
		if err != nil {
			return nil, err
		}
		res, err := h.Ontology.ExecuteAction(ctx, httpx.CurrentOrgID(ctx), sp.ID, sp.Slug, currentSDKPrincipal(ctx), modontology.ActionExecuteInput{
			Namespace:  in.Namespace,
			ActionType: in.ActionType,
			Parameters: in.Body.Parameters,
			DryRun:     in.Body.DryRun,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		status := http.StatusOK
		switch res.Status {
		case modontology.ActionStatusPendingApproval:
			status = http.StatusAccepted
		case modontology.ActionStatusRejected:
			status = http.StatusUnprocessableEntity
		}
		return &ExecuteActionHTTPOutput{Status: status, Body: *res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-ontology-action-executions",
		Method:      http.MethodGet,
		Path:        "/api/v1/ontology/spaces/{slug}/actions/executions",
		Summary:     "List Kinetic ActionType execution audit ledger for a space",
		Tags:        []string{"Ontology"},
	}, func(ctx context.Context, in *ListActionExecutionsInput) (*ListActionExecutionsOutput, error) {
		sp, err := h.resolveAuthorizedSpace(ctx, in.Slug, auth.PermRead)
		if err != nil {
			return nil, err
		}
		items, err := h.Ontology.ListActionExecutions(ctx, sp.ID, in.Namespace, in.Limit)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &ListActionExecutionsOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-ontology-action-execution",
		Method:      http.MethodGet,
		Path:        "/api/v1/ontology/spaces/{slug}/actions/executions/{executionId}",
		Summary:     "Get details, staging diff, and approval status for one Kinetic ActionType execution",
		Tags:        []string{"Ontology"},
	}, func(ctx context.Context, in *ActionExecutionPathInput) (*ActionExecutionOutput, error) {
		sp, err := h.resolveAuthorizedSpace(ctx, in.Slug, auth.PermRead)
		if err != nil {
			return nil, err
		}
		rec, err := h.Ontology.GetActionExecution(ctx, sp.ID, in.ExecutionID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ActionExecutionOutput{Body: *rec}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "rollback-ontology-action-execution",
		Method:      http.MethodPost,
		Path:        "/api/v1/ontology/spaces/{slug}/actions/executions/{executionId}/rollback",
		Summary:     "Rollback local object mutations of a succeeded Kinetic ActionType execution using its snapshot",
		Tags:        []string{"Ontology"},
	}, func(ctx context.Context, in *ActionExecutionPathInput) (*ActionExecutionOutput, error) {
		sp, err := h.resolveAuthorizedSpace(ctx, in.Slug, auth.PermWrite)
		if err != nil {
			return nil, err
		}
		rec, err := h.Ontology.RollbackActionExecution(ctx, httpx.CurrentOrgID(ctx), sp.ID, in.ExecutionID, currentSDKPrincipal(ctx))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ActionExecutionOutput{Body: *rec}, nil
	})
}
