package workflows

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

// Workflow v2 DAG node types (additive superset of the 7 v1 step types).
const (
	NodeTypeTrigger     = "trigger"
	NodeTypeEnd         = "end"
	NodeTypeIfElse      = "if_else"
	NodeTypeSwitch      = "switch"
	NodeTypeMerge       = "merge"
	NodeTypeIteration   = "iteration"
	NodeTypeLoop        = "loop"
	NodeTypeWaitTimer   = "wait_timer"
	NodeTypeWaitWebhook = "wait_webhook"
	NodeTypeSubWorkflow = "sub_workflow"
	NodeTypeCode        = "code"
	NodeTypeTransform   = "transform"
	NodeTypeSet         = "set"
	NodeTypeTool        = "tool"
	NodeTypeLLMChat     = "llm_chat"
	NodeTypeLLMClassify = "llm_classify"
	NodeTypeLLMExtract  = "llm_extract"
	NodeTypeHTTPRequest = "http_request"

	// Error policy strategies for DAG v2 nodes.
	ErrorStrategyFailRun         = "fail_run"
	ErrorStrategyContinueDefault = "continue_default"
	ErrorStrategyRouteErrorEdge  = "route_error_edge"

	// Join modes for nodes with multiple incoming edges.
	JoinModeAll  = "all"
	JoinModeAny  = "any"
	JoinModeNOfM = "n_of_m"

	// Wait kinds persisted in workflow_run_waits.
	WaitKindApproval    = "approval"
	WaitKindTimer       = "timer"
	WaitKindWebhook     = "webhook"
	WaitKindSubWorkflow = "subworkflow"

	// Wait statuses persisted in workflow_run_waits.
	WaitStatusWaiting   = "waiting"
	WaitStatusResumed   = "resumed"
	WaitStatusExpired   = "expired"
	WaitStatusCancelled = "cancelled"

	// Credential kinds persisted in workflow_credentials.
	CredentialKindHTTPBearer   = "http_bearer"
	CredentialKindAPIKey       = "api_key"
	CredentialKindBasic        = "basic"
	CredentialKindOAuth2       = "oauth2"
	CredentialKindDifyPlugin   = "dify_plugin"
	CredentialKindAPPiece      = "ap_piece"
	CredentialKindN8NCommunity = "n8n_community"
	CredentialKindCustom       = "custom"

	// Canonical virtual trigger node ID injected when compiling v1 steps[] to v2 DAG.
	VirtualTriggerNodeID = "__trigger__"
)

// Sentinel errors for Workflow v2 DAG validation, execution, sandboxing, and credentials.
var (
	ErrInvalidGraph           = errors.New("workflows: invalid workflow graph")
	ErrGraphCycle             = errors.New("workflows: workflow graph contains a cycle")
	ErrNodeNotFound           = errors.New("workflows: target node not found in graph")
	ErrCredentialDomainDenied = errors.New("workflows: target domain is not allowed by credential")
	ErrSandboxTimeout         = errors.New("workflows: code sandbox execution timed out")
	ErrSandboxOOM             = errors.New("workflows: code sandbox memory limit exceeded")
	ErrSandboxOutputTooLarge  = errors.New("workflows: code sandbox output exceeds maximum size")
)

// NodeExecutionClass categorizes how the DAG scheduler propagates outgoing edges for a node.
type NodeExecutionClass string

const (
	NodeClassRoot       NodeExecutionClass = "root"
	NodeClassExecutable NodeExecutionClass = "executable"
	NodeClassBranch     NodeExecutionClass = "branch"
	NodeClassContainer  NodeExecutionClass = "container"
	NodeClassResponse   NodeExecutionClass = "response"
)

// IsValidDAGNodeType reports whether nodeType is supported by the Workflow v2 DAG engine.
func IsValidDAGNodeType(nodeType string) bool {
	if IsValidStepType(nodeType) {
		return true
	}
	switch nodeType {
	case NodeTypeTrigger, NodeTypeEnd,
		NodeTypeIfElse, NodeTypeSwitch, NodeTypeMerge,
		NodeTypeIteration, NodeTypeLoop,
		NodeTypeWaitTimer, NodeTypeWaitWebhook, NodeTypeSubWorkflow,
		NodeTypeCode, NodeTypeTransform, NodeTypeSet,
		NodeTypeTool, NodeTypeLLMChat, NodeTypeLLMClassify, NodeTypeLLMExtract,
		NodeTypeHTTPRequest:
		return true
	default:
		return false
	}
}

// NodeClassOf returns the scheduling execution class for a DAG node type.
func NodeClassOf(nodeType string) NodeExecutionClass {
	switch nodeType {
	case NodeTypeTrigger:
		return NodeClassRoot
	case NodeTypeIfElse, NodeTypeSwitch, StepTypeCondition, NodeTypeLLMClassify, StepTypeApprovalGate:
		return NodeClassBranch
	case NodeTypeIteration, NodeTypeLoop:
		return NodeClassContainer
	case NodeTypeEnd:
		return NodeClassResponse
	default:
		return NodeClassExecutable
	}
}

// NormalizeErrorStrategy maps canonical and alias error strategy names to canonical constants.
func NormalizeErrorStrategy(raw string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", ErrorStrategyFailRun, "stop":
		return ErrorStrategyFailRun, true
	case ErrorStrategyContinueDefault, "continue", "default_value":
		return ErrorStrategyContinueDefault, true
	case ErrorStrategyRouteErrorEdge, "error_branch":
		return ErrorStrategyRouteErrorEdge, true
	default:
		return "", false
	}
}

// NormalizeJoinMode validates and normalizes a node join_mode value.
func NormalizeJoinMode(raw string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", JoinModeAll:
		return JoinModeAll, true
	case JoinModeAny:
		return JoinModeAny, true
	case JoinModeNOfM:
		return JoinModeNOfM, true
	default:
		return "", false
	}
}

// IsValidCredentialKind reports whether kind is an allowed workflow_credentials.kind value.
func IsValidCredentialKind(kind string) bool {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case CredentialKindHTTPBearer, CredentialKindAPIKey, CredentialKindBasic, CredentialKindOAuth2,
		CredentialKindDifyPlugin, CredentialKindAPPiece, CredentialKindN8NCommunity, CredentialKindCustom:
		return true
	default:
		return false
	}
}

// NodePosition stores ReactFlow-compatible 2D canvas coordinates.
type NodePosition struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
}

// GraphViewport stores the last saved ReactFlow viewport state.
type GraphViewport struct {
	X    float64 `json:"x"`
	Y    float64 `json:"y"`
	Zoom float64 `json:"zoom"`
}

// RetryPolicy configures bounded non-blocking retries for a DAG node.
type RetryPolicy struct {
	MaxRetries int  `json:"max_retries,omitempty"`
	BackoffMS  int  `json:"backoff_ms,omitempty"`
	Jitter     bool `json:"jitter,omitempty"`
}

// ErrorPolicy controls node-level fault isolation behavior.
type ErrorPolicy struct {
	Strategy      string          `json:"strategy,omitempty"`       // fail_run (default) | continue_default | route_error_edge
	DefaultOutput json.RawMessage `json:"default_output,omitempty"` // output payload used when strategy == continue_default
}

// WorkflowNode defines a single node in a Workflow v2 DAG.
type WorkflowNode struct {
	ID           string            `json:"id"`
	Type         string            `json:"type"`
	Name         string            `json:"name,omitempty"`
	ParentID     string            `json:"parent_id,omitempty"`
	Position     NodePosition      `json:"position"`
	Config       json.RawMessage   `json:"config,omitempty"`
	Credentials  map[string]string `json:"credentials,omitempty"`
	Retry        *RetryPolicy      `json:"retry,omitempty"`
	ErrorPolicy  *ErrorPolicy      `json:"error_policy,omitempty"`
	JoinMode     string            `json:"join_mode,omitempty"`
	JoinRequired int               `json:"join_required,omitempty"`
	PinData      json.RawMessage   `json:"pin_data,omitempty"`
	Disabled     bool              `json:"disabled,omitempty"`
}

// WorkflowEdge defines a directed connection between two ports in a Workflow v2 DAG.
type WorkflowEdge struct {
	ID           string `json:"id"`
	Source       string `json:"source"`
	SourceHandle string `json:"source_handle,omitempty"`
	Target       string `json:"target"`
	TargetHandle string `json:"target_handle,omitempty"`
}

// WorkflowDAGSettings defines workflow-wide DAG execution limits and error handling.
type WorkflowDAGSettings struct {
	MaxSteps        int    `json:"max_steps,omitempty"`
	MaxDurationSec  int    `json:"max_duration_sec,omitempty"`
	MaxConcurrency  int    `json:"max_concurrency,omitempty"`
	ErrorWorkflowID string `json:"error_workflow_id,omitempty"`
}

// WorkflowGraph is the authoritative v2 DAG definition persisted in workflows.graph_json.
type WorkflowGraph struct {
	SchemaVersion int                  `json:"schema_version,omitempty"`
	Nodes         []WorkflowNode       `json:"nodes"`
	Edges         []WorkflowEdge       `json:"edges"`
	Settings      *WorkflowDAGSettings `json:"settings,omitempty"`
	Viewport      *GraphViewport       `json:"viewport,omitempty"`
}

// WorkflowRunWait represents a 0-RAM suspension record persisted in workflow_run_waits.
type WorkflowRunWait struct {
	ID               string          `json:"id"`
	OrgID            string          `json:"org_id"`
	RunID            string          `json:"run_id"`
	NodeID           string          `json:"node_id"`
	IterationIndex   int             `json:"iteration_index"`
	WaitKind         string          `json:"wait_kind"`
	ExternalKey      string          `json:"external_key,omitempty"`
	ResumeAt         *time.Time      `json:"resume_at,omitempty"`
	PayloadJSON      json.RawMessage `json:"payload_json,omitempty"`
	ResumeResultJSON json.RawMessage `json:"resume_result_json,omitempty"`
	Status           string          `json:"status"`
	CreatedAt        time.Time       `json:"created_at"`
	ResumedAt        *time.Time      `json:"resumed_at,omitempty"`
	ConsumedAt       *time.Time      `json:"consumed_at,omitempty"`
}

// Credential is the public metadata view of a workflow credential (never contains plaintext secrets).
type Credential struct {
	ID             string          `json:"id"`
	OrgID          string          `json:"org_id"`
	SpaceID        string          `json:"space_id,omitempty"`
	Slug           string          `json:"slug"`
	Name           string          `json:"name"`
	Kind           string          `json:"kind"`
	AllowedDomains []string        `json:"allowed_domains"`
	OAuthMeta      json.RawMessage `json:"oauth_meta,omitempty"`
	CreatedBy      string          `json:"created_by,omitempty"`
	CreatedAt      time.Time       `json:"created_at"`
	UpdatedAt      time.Time       `json:"updated_at"`
}

// ResolvedCredential holds a decrypted credential strictly for in-memory runtime execution.
// Secret fields are tagged `json:"-"` so they are never accidentally serialized.
type ResolvedCredential struct {
	Credential
	Secret    map[string]any `json:"-"`
	RawSecret string         `json:"-"`
}

// CreateCredentialInput defines parameters for storing an encrypted workflow credential.
type CreateCredentialInput struct {
	OrgID          string          `json:"org_id,omitempty"`
	SpaceID        string          `json:"space_id,omitempty"`
	SpaceSlug      string          `json:"space_slug,omitempty"`
	Slug           string          `json:"slug"`
	Name           string          `json:"name"`
	Kind           string          `json:"kind"`
	Secret         json.RawMessage `json:"secret"`
	AllowedDomains []string        `json:"allowed_domains,omitempty"`
	OAuthMeta      json.RawMessage `json:"oauth_meta,omitempty"`
	CreatedBy      string          `json:"created_by,omitempty"`
}

// PartialRunInput controls single-node or ancestor-subgraph partial execution with optional Pin Data.
type PartialRunInput struct {
	TargetNodeID string                     `json:"target_node_id"`
	BaseRunID    string                     `json:"base_run_id,omitempty"`
	TriggerEvent json.RawMessage            `json:"trigger_event,omitempty"`
	PinData      map[string]json.RawMessage `json:"pin_data,omitempty"`
	DirtyNodes   []string                   `json:"dirty_nodes,omitempty"`
	Graph        *WorkflowGraph             `json:"graph,omitempty"`
	DryRun       bool                       `json:"dry_run,omitempty"`
}

// ToolInvokeRequest carries parameters for invoking a tool registered in CompositeToolRegistry.
type ToolInvokeRequest struct {
	ToolName    string          `json:"tool_name"`
	Arguments   json.RawMessage `json:"arguments"`
	Credentials map[string]any  `json:"-"`
}

// LLMCategory describes a classification target for an llm_classify node.
type LLMCategory struct {
	ID          string `json:"id"`
	Label       string `json:"label"`
	Description string `json:"description,omitempty"`
}

// LLMDirectRequest carries parameters for direct core/gateway LLM inference without creating a Conversation.
type LLMDirectRequest struct {
	Mode           string          `json:"mode"` // "chat" | "classify" | "extract"
	Model          string          `json:"model,omitempty"`
	SystemPrompt   string          `json:"system_prompt,omitempty"`
	Prompt         string          `json:"prompt"`
	Categories     []LLMCategory   `json:"categories,omitempty"`
	ResponseSchema json.RawMessage `json:"response_schema,omitempty"`
	Temperature    *float64        `json:"temperature,omitempty"`
	MaxTokens      int             `json:"max_tokens,omitempty"`
}

// HTTPRequestV2Input carries parameters for the hardened v2 HTTP request executor.
type HTTPRequestV2Input struct {
	Method         string              `json:"method"`
	URL            string              `json:"url"`
	Headers        map[string]string   `json:"headers,omitempty"`
	QueryParams    map[string]string   `json:"query_params,omitempty"`
	Body           json.RawMessage     `json:"body,omitempty"`
	TimeoutSeconds int                 `json:"timeout_seconds,omitempty"`
	CredentialID   string              `json:"credential_id,omitempty"`
	Credential     *ResolvedCredential `json:"-"`
}

// V2NodeExecutor is an optional extension interface layered on top of ActionExecutor.
// Implementing it enables tool invocation, direct LLM gateway nodes, hardened HTTP v2 requests,
// and custom credential resolution without breaking legacy ActionExecutor mocks.
type V2NodeExecutor interface {
	InvokeTool(ctx context.Context, sc StepContext, req ToolInvokeRequest) (json.RawMessage, error)
	LLMDirect(ctx context.Context, sc StepContext, req LLMDirectRequest) (json.RawMessage, error)
	HTTPRequestV2(ctx context.Context, sc StepContext, req HTTPRequestV2Input) (json.RawMessage, error)
	ResolveCredential(ctx context.Context, orgID, spaceID, credentialID, targetURL string) (*ResolvedCredential, error)
}

// V2NodeExecutorFuncs is a functional adapter implementing V2NodeExecutor with safe defaults.
type V2NodeExecutorFuncs struct {
	InvokeToolFunc        func(ctx context.Context, sc StepContext, req ToolInvokeRequest) (json.RawMessage, error)
	LLMDirectFunc         func(ctx context.Context, sc StepContext, req LLMDirectRequest) (json.RawMessage, error)
	HTTPRequestV2Func     func(ctx context.Context, sc StepContext, req HTTPRequestV2Input) (json.RawMessage, error)
	ResolveCredentialFunc func(ctx context.Context, orgID, spaceID, credentialID, targetURL string) (*ResolvedCredential, error)
}

func (f V2NodeExecutorFuncs) InvokeTool(ctx context.Context, sc StepContext, req ToolInvokeRequest) (json.RawMessage, error) {
	if f.InvokeToolFunc != nil {
		return f.InvokeToolFunc(ctx, sc, req)
	}
	out, _ := json.Marshal(map[string]any{"tool_name": req.ToolName, "mode": "noop"})
	return out, nil
}

func (f V2NodeExecutorFuncs) LLMDirect(ctx context.Context, sc StepContext, req LLMDirectRequest) (json.RawMessage, error) {
	if f.LLMDirectFunc != nil {
		return f.LLMDirectFunc(ctx, sc, req)
	}
	res := map[string]any{"mode": req.Mode, "text": "", "simulated": true}
	if req.Mode == "classify" && len(req.Categories) > 0 {
		res["category_id"] = req.Categories[0].ID
		res["handle"] = "case_" + req.Categories[0].ID
	}
	out, _ := json.Marshal(res)
	return out, nil
}

func (f V2NodeExecutorFuncs) HTTPRequestV2(ctx context.Context, sc StepContext, req HTTPRequestV2Input) (json.RawMessage, error) {
	if f.HTTPRequestV2Func != nil {
		return f.HTTPRequestV2Func(ctx, sc, req)
	}
	out, _ := json.Marshal(map[string]any{
		"status_code":   200,
		"body":          map[string]any{},
		"response_body": "{}",
		"mode":          "noop",
	})
	return out, nil
}

func (f V2NodeExecutorFuncs) ResolveCredential(ctx context.Context, orgID, spaceID, credentialID, targetURL string) (*ResolvedCredential, error) {
	if f.ResolveCredentialFunc != nil {
		return f.ResolveCredentialFunc(ctx, orgID, spaceID, credentialID, targetURL)
	}
	return nil, ErrNotFound
}
