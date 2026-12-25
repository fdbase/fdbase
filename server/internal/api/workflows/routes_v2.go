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

// WorkflowMCPPublisherSync refreshes live `/api/v1/mcp` tool registrations whenever
// workflows are created, updated, toggled, imported, or deleted.
type WorkflowMCPPublisherSync interface {
	SyncWorkflow(ctx context.Context, wf modworkflows.Workflow) error
	SyncSpace(ctx context.Context, orgID, spaceID string) error
	UnregisterWorkflow(workflowID string)
}

// SetMCPPublisher safely attaches or detaches the Workflow-as-MCP-Tool publisher.
func (h *Handler) SetMCPPublisher(p WorkflowMCPPublisherSync) {
	if h == nil {
		return
	}
	h.mu.Lock()
	h.MCPPublisher = p
	h.mu.Unlock()
}

func (h *Handler) mcpPublisher() WorkflowMCPPublisherSync {
	if h == nil {
		return nil
	}
	h.mu.RLock()
	p := h.MCPPublisher
	h.mu.RUnlock()
	return p
}

func (h *Handler) syncWorkflowMCP(ctx context.Context, wf modworkflows.Workflow) {
	if pub := h.mcpPublisher(); pub != nil {
		_ = pub.SyncWorkflow(ctx, wf)
	}
}

func (h *Handler) unregisterWorkflowMCP(workflowID string) {
	if pub := h.mcpPublisher(); pub != nil {
		pub.UnregisterWorkflow(workflowID)
	}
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

type ImportDifyWorkflowBodyInput struct {
	Slug string `path:"slug"`
	Body struct {
		YAML        string `json:"yaml" minLength:"1"`
		Name        string `json:"name,omitempty"`
		Description string `json:"description,omitempty"`
		DryRun      bool   `json:"dry_run,omitempty"`
		Enabled     *bool  `json:"enabled,omitempty"`
	}
}

type ImportDifyWorkflowOutput struct {
	Body struct {
		DryRun   bool                          `json:"dry_run"`
		Result   modworkflows.DifyImportResult `json:"result"`
		Workflow *modworkflows.Workflow        `json:"workflow,omitempty"`
	}
}

type ImportN8nWorkflowBodyInput struct {
	Slug string `path:"slug"`
	Body struct {
		JSON        string `json:"json" minLength:"1"`
		Name        string `json:"name,omitempty"`
		Description string `json:"description,omitempty"`
		DryRun      bool   `json:"dry_run,omitempty"`
		Enabled     *bool  `json:"enabled,omitempty"`
	}
}

type ImportN8nWorkflowOutput struct {
	Body struct {
		DryRun   bool                         `json:"dry_run"`
		Result   modworkflows.N8nImportResult `json:"result"`
		Workflow *modworkflows.Workflow       `json:"workflow,omitempty"`
	}
}

type PreviewOpenAPISpecBodyInput struct {
	Slug string `path:"slug"`
	Body struct {
		Spec       string `json:"spec" minLength:"1"`
		SlugPrefix string `json:"slug_prefix,omitempty"`
	}
}

type PreviewOpenAPISpecOutput struct {
	Body modworkflows.OpenAPIConnectorPreview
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

	huma.Register(api, huma.Operation{
		OperationID: "import-dify-workflow",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/workflows/import/dify",
		Summary:     "Import a Dify Workflow/Chatflow DSL YAML (v0.1.x–v0.7.0) with dry-run diagnostics or create a v2 DAG workflow",
		Tags:        []string{"Workflows"},
	}, func(ctx context.Context, in *ImportDifyWorkflowBodyInput) (*ImportDifyWorkflowOutput, error) {
		if len(in.Body.YAML) > modworkflows.MaxDifyYAMLBytes {
			return nil, httpx.NewCodedError(http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "Dify YAML payload exceeds 2 MiB limit")
		}
		if h.Workflows == nil && !in.Body.DryRun {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "workflows module unavailable")
		}
		orgID := httpx.CurrentOrgID(ctx)
		var spaceID, spaceSlug string
		if h.Store != nil {
			sp, err := h.Store.GetSpaceBySlug(ctx, orgID, in.Slug)
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
				return nil, err
			}
			spaceID = sp.ID
			spaceSlug = sp.Slug
		} else {
			if h.Auth != nil {
				return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "space store unavailable")
			}
			spaceSlug = strings.TrimSpace(in.Slug)
		}

		res, err := modworkflows.ImportDifyYAML([]byte(in.Body.YAML))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if customName := strings.TrimSpace(in.Body.Name); customName != "" {
			res.WorkflowName = customName
		}
		if customDesc := strings.TrimSpace(in.Body.Description); customDesc != "" {
			res.Description = customDesc
		}

		out := &ImportDifyWorkflowOutput{}
		out.Body.DryRun = in.Body.DryRun
		out.Body.Result = res
		if in.Body.DryRun {
			return out, nil
		}

		enabledVal := len(res.MissingCredentials) == 0 && len(res.MissingKnowledgeBases) == 0
		if in.Body.Enabled != nil {
			enabledVal = *in.Body.Enabled
		}
		graphCopy := res.Graph
		wf, err := h.Workflows.CreateWorkflow(ctx, modworkflows.CreateWorkflowInput{
			OrgID:         orgID,
			SpaceID:       spaceID,
			SpaceSlug:     spaceSlug,
			Name:          res.WorkflowName,
			Description:   res.Description,
			TriggerType:   res.TriggerType,
			TriggerConfig: res.TriggerConfig,
			SchemaVersion: 2,
			Graph:         &graphCopy,
			Enabled:       &enabledVal,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if wf.TriggerType == modworkflows.TriggerWebhook && wf.WebhookToken == "" {
			if rot, rErr := h.Workflows.RotateWebhook(ctx, wf.ID); rErr == nil {
				wf.WebhookToken = rot.WebhookToken
				wf.HasWebhookSecret = true
			}
		}
		h.syncWorkflowMCP(ctx, wf)
		out.Body.Workflow = &wf
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "import-n8n-workflow",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/workflows/import/n8n",
		Summary:     "Import an n8n Workflow JSON export with dry-run diagnostics or create a v2 DAG workflow",
		Tags:        []string{"Workflows"},
	}, func(ctx context.Context, in *ImportN8nWorkflowBodyInput) (*ImportN8nWorkflowOutput, error) {
		if len(in.Body.JSON) > modworkflows.MaxN8nJSONBytes {
			return nil, httpx.NewCodedError(http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "n8n JSON payload exceeds 2 MiB limit")
		}
		if h.Workflows == nil && !in.Body.DryRun {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "workflows module unavailable")
		}
		orgID := httpx.CurrentOrgID(ctx)
		var spaceID, spaceSlug string
		if h.Store != nil {
			sp, err := h.Store.GetSpaceBySlug(ctx, orgID, in.Slug)
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
				return nil, err
			}
			spaceID = sp.ID
			spaceSlug = sp.Slug
		} else {
			if h.Auth != nil {
				return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "space store unavailable")
			}
			spaceSlug = strings.TrimSpace(in.Slug)
		}

		res, err := modworkflows.ImportN8nWorkflow([]byte(in.Body.JSON))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if customName := strings.TrimSpace(in.Body.Name); customName != "" {
			res.WorkflowName = customName
		}
		if customDesc := strings.TrimSpace(in.Body.Description); customDesc != "" {
			res.Description = customDesc
		}

		out := &ImportN8nWorkflowOutput{}
		out.Body.DryRun = in.Body.DryRun
		out.Body.Result = res
		if in.Body.DryRun {
			return out, nil
		}

		enabledVal := len(res.MissingCredentials) == 0 && len(res.UnsupportedNodes) == 0
		if in.Body.Enabled != nil {
			enabledVal = *in.Body.Enabled
		}
		graphCopy := res.Graph
		wf, err := h.Workflows.CreateWorkflow(ctx, modworkflows.CreateWorkflowInput{
			OrgID:         orgID,
			SpaceID:       spaceID,
			SpaceSlug:     spaceSlug,
			Name:          res.WorkflowName,
			Description:   res.Description,
			TriggerType:   res.TriggerType,
			TriggerConfig: res.TriggerConfig,
			SchemaVersion: 2,
			Graph:         &graphCopy,
			Enabled:       &enabledVal,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if wf.TriggerType == modworkflows.TriggerWebhook && wf.WebhookToken == "" {
			if rot, rErr := h.Workflows.RotateWebhook(ctx, wf.ID); rErr == nil {
				wf.WebhookToken = rot.WebhookToken
				wf.HasWebhookSecret = true
			}
		}
		h.syncWorkflowMCP(ctx, wf)
		out.Body.Workflow = &wf
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "preview-openapi-connector",
		Method:      http.MethodPost,
		Path:        "/api/v1/spaces/{slug}/workflows/openapi/preview",
		Summary:     "Parse an OpenAPI 3.x YAML/JSON specification and preview mountable declarative HTTP tool operations",
		Tags:        []string{"Workflows"},
	}, func(ctx context.Context, in *PreviewOpenAPISpecBodyInput) (*PreviewOpenAPISpecOutput, error) {
		if len(in.Body.Spec) > modworkflows.MaxOpenAPISpecBytes {
			return nil, httpx.NewCodedError(http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "OpenAPI spec payload exceeds 2 MiB limit")
		}
		orgID := httpx.CurrentOrgID(ctx)
		if h.Store != nil {
			sp, err := h.Store.GetSpaceBySlug(ctx, orgID, in.Slug)
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
				return nil, err
			}
		} else if h.Auth != nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "space store unavailable")
		}

		preview, err := modworkflows.ParseOpenAPISpec([]byte(in.Body.Spec), in.Body.SlugPrefix)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if preview.Operations == nil {
			preview.Operations = []modworkflows.OpenAPIToolSpec{}
		}
		if preview.SecuritySchemes == nil {
			preview.SecuritySchemes = []modworkflows.OpenAPISecurityScheme{}
		}
		if preview.Warnings == nil {
			preview.Warnings = []string{}
		}
		return &PreviewOpenAPISpecOutput{Body: preview}, nil
	})
}
