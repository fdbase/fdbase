package workflows

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/compose/workflowexec"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	modworkflows "github.com/fdbase/fdbase/server/internal/modules/workflows"
)

// NodeCatalogProvider supplies the 5-in-1 Workflow v2 unified node & tool catalog
// (native control/AI/data nodes + Ontology + MCP + ext/wire v2 plugins).
type NodeCatalogProvider interface {
	ListUnifiedNodeCatalog(ctx context.Context, q workflowexec.CatalogQuery) ([]workflowexec.NodeCatalogItem, error)
}

// SetNodeCatalog safely attaches or detaches the dynamic node catalog provider.
func (h *Handler) SetNodeCatalog(p NodeCatalogProvider) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.NodeCatalog = p
	h.mu.Unlock()
}

func (h *Handler) nodeCatalog() NodeCatalogProvider {
	if h == nil {
		return nil
	}
	h.mu.RLock()
	p := h.NodeCatalog
	h.mu.RUnlock()
	return p
}

type ListWorkflowNodeCatalogOutput struct {
	Body struct {
		Items []workflowexec.NodeCatalogItem `json:"items"`
	}
}

type PartialRunWorkflowBodyInput struct {
	ID   string                       `path:"id"`
	Body modworkflows.PartialRunInput `json:"body"`
}

type ListWorkflowCredentialsOutput struct {
	Body struct {
		Items []modworkflows.Credential `json:"items"`
	}
}

type CreateWorkflowCredentialBodyInput struct {
	Slug string `path:"slug"`
	Body struct {
		Name           string          `json:"name" minLength:"1"`
		Slug           string          `json:"slug,omitempty"`
		Kind           string          `json:"kind,omitempty"`
		ProviderKind   string          `json:"provider_kind,omitempty"`
		Secret         json.RawMessage `json:"secret"`
		AllowedDomains []string        `json:"allowed_domains,omitempty"`
		OAuthMeta      json.RawMessage `json:"oauth_meta,omitempty"`
	}
}

type WorkflowCredentialOutput struct {
	Body modworkflows.Credential
}

func (h *Handler) registerV2Routes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "list-space-workflow-node-catalog",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/workflows/node-catalog",
		Summary:     "List unified Workflow v2 node & tool catalog (native, Ontology, MCP, and ecosystem plugins)",
		Tags:        []string{"Workflows"},
	}, func(ctx context.Context, in *SpaceSlugPathInput) (*ListWorkflowNodeCatalogOutput, error) {
		orgID := httpx.CurrentOrgID(ctx)
		var spaceID, spaceSlug string
		if h.Store != nil {
			sp, err := h.Store.GetSpaceBySlug(ctx, orgID, in.Slug)
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
				return nil, err
			}
			spaceID = sp.ID
			spaceSlug = sp.Slug
		} else {
			spaceSlug = strings.TrimSpace(in.Slug)
		}

		var items []workflowexec.NodeCatalogItem
		if cat := h.nodeCatalog(); cat != nil {
			listed, err := cat.ListUnifiedNodeCatalog(ctx, workflowexec.CatalogQuery{
				OrgID:     orgID,
				SpaceID:   spaceID,
				SpaceSlug: spaceSlug,
			})
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			items = listed
		} else {
			items = workflowexec.BuiltinWorkflowNodeCatalog()
		}
		if items == nil {
			items = []workflowexec.NodeCatalogItem{}
		}
		out := &ListWorkflowNodeCatalogOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "partial-run-workflow",
		Method:      http.MethodPost,
		Path:        "/api/v1/workflows/{id}/partial-run",
		Summary:     "Execute a single target node or minimal ancestor subgraph with optional Pin Data",
		Tags:        []string{"Workflows"},
	}, func(ctx context.Context, in *PartialRunWorkflowBodyInput) (*WorkflowRunOutput, error) {
		if h.Workflows == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "workflows module unavailable")
		}
		existing, err := h.Workflows.GetWorkflow(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if h.Auth != nil && existing.OrgID != "" && existing.OrgID != httpx.CurrentOrgID(ctx) {
			return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "workflow not found")
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, existing.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}
		run, err := h.Workflows.PartialRunWorkflow(ctx, in.ID, in.Body)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if run.Nodes == nil {
			run.Nodes = []modworkflows.WorkflowNodeRun{}
		}
		return &WorkflowRunOutput{Body: run}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-space-workflow-credentials",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/workflow-credentials",
		Summary:     "List encrypted workflow credentials metadata for a space (plaintext secrets are never returned)",
		Tags:        []string{"Workflows"},
	}, func(ctx context.Context, in *SpaceSlugPathInput) (*ListWorkflowCredentialsOutput, error) {
		if h.Workflows == nil {
			out := &ListWorkflowCredentialsOutput{}
			out.Body.Items = []modworkflows.Credential{}
			return out, nil
		}
		orgID := httpx.CurrentOrgID(ctx)
		sp, err := h.Store.GetSpaceBySlug(ctx, orgID, in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		items, err := h.Workflows.ListCredentials(ctx, orgID, sp.ID, sp.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items == nil {
			items = []modworkflows.Credential{}
		}
		out := &ListWorkflowCredentialsOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-space-workflow-credential",
		Method:        http.MethodPost,
		Path:          "/api/v1/spaces/{slug}/workflow-credentials",
		Summary:       "Create a Vault-encrypted workflow credential with optional domain allowlist",
		Tags:          []string{"Workflows"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateWorkflowCredentialBodyInput) (*WorkflowCredentialOutput, error) {
		if h.Workflows == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "workflows module unavailable")
		}
		orgID := httpx.CurrentOrgID(ctx)
		sp, err := h.Store.GetSpaceBySlug(ctx, orgID, in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		kind := strings.TrimSpace(in.Body.Kind)
		if kind == "" {
			kind = strings.TrimSpace(in.Body.ProviderKind)
		}
		createdBy := ""
		if p, ok := auth.PrincipalFromContext(ctx); ok {
			createdBy = p.User.ID
		}
		cred, err := h.Workflows.CreateCredential(ctx, modworkflows.CreateCredentialInput{
			OrgID:          orgID,
			SpaceID:        sp.ID,
			SpaceSlug:      sp.Slug,
			Slug:           in.Body.Slug,
			Name:           in.Body.Name,
			Kind:           kind,
			Secret:         in.Body.Secret,
			AllowedDomains: in.Body.AllowedDomains,
			OAuthMeta:      in.Body.OAuthMeta,
			CreatedBy:      createdBy,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &WorkflowCredentialOutput{Body: cred}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-workflow-credential",
		Method:      http.MethodDelete,
		Path:        "/api/v1/workflow-credentials/{id}",
		Summary:     "Delete a Vault-encrypted workflow credential",
		Tags:        []string{"Workflows"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*httpx.DeletedOutput, error) {
		if h.Workflows == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "workflows module unavailable")
		}
		orgID := httpx.CurrentOrgID(ctx)
		if h.Auth != nil {
			creds, err := h.Workflows.ListCredentials(ctx, orgID, "", "")
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			var target *modworkflows.Credential
			for i := range creds {
				if creds[i].ID == in.ID {
					target = &creds[i]
					break
				}
			}
			if target == nil {
				return nil, httpx.NewCodedError(http.StatusNotFound, "NOT_FOUND", "credential not found")
			}
			if strings.TrimSpace(target.SpaceID) != "" {
				if err := httpx.CheckSpacePermission(ctx, h.Auth, target.SpaceID, auth.PermWrite); err != nil {
					return nil, err
				}
			} else {
				if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
					return nil, err
				}
			}
		}
		if err := h.Workflows.DeleteCredential(ctx, orgID, in.ID); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})
}
