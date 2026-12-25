package workflows

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

// Execution & guardrail constants.
const (
	// MaxDepth enforces anti-storm guardrail #1: workflow recursion depth MUST NOT exceed 3.
	MaxDepth = 3

	// Workflow trigger types.
	TriggerManual   = "manual"
	TriggerSchedule = "schedule"
	TriggerEvent    = "event"
	TriggerWebhook  = "webhook"

	// Workflow step types supported by the sequential state machine.
	StepTypeNotify       = "notify"
	StepTypeHTTPWebhook  = "http_webhook"
	StepTypeTableUpsert  = "table_upsert"
	StepTypeApprovalGate = "approval_gate"
	StepTypeAgentPrompt  = "agent_prompt"
	StepTypeCondition    = "condition"
	StepTypeKBSearch     = "kb_search"

	// Workflow run statuses.
	RunStatusQueued           = "queued"
	RunStatusRunning          = "running"
	RunStatusWaitingApproval  = "waiting_approval"
	RunStatusWaiting          = "waiting"
	RunStatusSucceeded        = "succeeded"
	RunStatusPartialSucceeded = "partial_succeeded"
	RunStatusFailed           = "failed"
	RunStatusDeduped          = "deduped"

	// Workflow node run statuses.
	NodeStatusQueued          = "queued"
	NodeStatusRunning         = "running"
	NodeStatusWaitingApproval = "waiting_approval"
	NodeStatusWaiting         = "waiting"
	NodeStatusSucceeded       = "succeeded"
	NodeStatusFailed          = "failed"
	NodeStatusSkipped         = "skipped"

	// Schedule misfire policies.
	MisfirePolicySkip     = "skip"
	MisfirePolicyFireOnce = "fire_once"

	// Approval decisions consumed by ResumeFromApproval / approval.decided.
	DecisionApproved  = "approved"
	DecisionRejected  = "rejected"
	DecisionExpired   = "expired"
	DecisionCancelled = "cancelled"

	defaultRunListLimit = 50
	maxRunListLimit     = 200
)

// Sentinel errors returned by mod-workflows services.
var (
	ErrNotFound         = errors.New("workflows: not found")
	ErrInvalidInput     = errors.New("workflows: invalid input")
	ErrMaxDepthExceeded = errors.New("workflows: max recursion depth (3) exceeded")
	ErrWorkflowDisabled = errors.New("workflows: workflow is disabled")
	ErrRunNotWaiting    = errors.New("workflows: run is not waiting for approval")
	ErrInvalidCron      = errors.New("workflows: invalid cron expression")
)

// IsValidTriggerType reports whether triggerType is supported.
func IsValidTriggerType(triggerType string) bool {
	switch triggerType {
	case TriggerManual, TriggerSchedule, TriggerEvent, TriggerWebhook:
		return true
	default:
		return false
	}
}

// IsValidStepType reports whether stepType is supported by the state machine.
func IsValidStepType(stepType string) bool {
	switch stepType {
	case StepTypeNotify, StepTypeHTTPWebhook, StepTypeTableUpsert, StepTypeApprovalGate, StepTypeAgentPrompt, StepTypeCondition, StepTypeKBSearch:
		return true
	default:
		return false
	}
}

// IsValidMisfirePolicy reports whether policy is skip or fire_once.
func IsValidMisfirePolicy(policy string) bool {
	return policy == MisfirePolicySkip || policy == MisfirePolicyFireOnce
}

// WorkflowStep defines a single step inside a workflow state machine.
// When neither DependsOn nor ParallelGroup is set on any step, the workflow executes
// strictly sequentially to preserve implicit side-effect ordering and approval_gate barriers.
type WorkflowStep struct {
	ID             string          `json:"id,omitempty"`
	Name           string          `json:"name,omitempty"`
	Type           string          `json:"type"` // notify | http_webhook | table_upsert | approval_gate | agent_prompt | condition | kb_search
	Config         json.RawMessage `json:"config,omitempty"`
	MaxRetries     int             `json:"max_retries,omitempty"`
	RetryBackoffMS int             `json:"retry_backoff_ms,omitempty"`
	DependsOn      []string        `json:"depends_on,omitempty"`
	ParallelGroup  string          `json:"parallel_group,omitempty"`
}

// WorkflowRunSummary is a lightweight summary of the most recent run for a workflow,
// attached to workflow listings via LEFT JOIN LATERAL to avoid N+1 run fetches.
type WorkflowRunSummary struct {
	ID                string     `json:"id"`
	Status            string     `json:"status"`
	CurrentStepIndex  int        `json:"current_step_index"`
	WaitingApprovalID string     `json:"waiting_approval_id,omitempty"`
	Error             string     `json:"error,omitempty"`
	StartedAt         time.Time  `json:"started_at"`
	FinishedAt        *time.Time `json:"finished_at,omitempty"`
	UpdatedAt         time.Time  `json:"updated_at"`
}

// Workflow represents a space-scoped automation rule running under the space service principal by default.
type Workflow struct {
	ID                    string              `json:"id"`
	OrgID                 string              `json:"org_id"`
	SpaceID               string              `json:"space_id"`
	SpaceSlug             string              `json:"space_slug,omitempty"`
	Name                  string              `json:"name"`
	Description           string              `json:"description"`
	RunAsServicePrincipal bool                `json:"run_as_service_principal"`
	TriggerType           string              `json:"trigger_type"`
	TriggerConfig         json.RawMessage     `json:"trigger_config"`
	Steps                 []WorkflowStep      `json:"steps"`
	SchemaVersion         int                 `json:"schema_version"`
	Graph                 *WorkflowGraph      `json:"graph,omitempty"`
	PublishedAsTool       bool                `json:"published_as_tool,omitempty"`
	ToolSchema            json.RawMessage     `json:"tool_schema,omitempty"`
	Enabled               bool                `json:"enabled"`
	Version               int                 `json:"version"`
	WebhookToken          string              `json:"webhook_token,omitempty"`
	HasWebhookSecret      bool                `json:"has_webhook_secret,omitempty"`
	Schedule              *WorkflowSchedule   `json:"schedule,omitempty"`
	LatestRun             *WorkflowRunSummary `json:"latest_run,omitempty"`
	CreatedAt             time.Time           `json:"created_at"`
	UpdatedAt             time.Time           `json:"updated_at"`
}

// WorkflowSchedule defines a timezone- and holiday-aware cron schedule attached to a workflow.
type WorkflowSchedule struct {
	ID             string     `json:"id"`
	WorkflowID     string     `json:"workflow_id"`
	CronExpr       string     `json:"cron_expr"`
	Timezone       string     `json:"timezone"`
	HolidayCountry string     `json:"holiday_country,omitempty"`
	WorkdaysOnly   bool       `json:"workdays_only"`
	MisfirePolicy  string     `json:"misfire_policy"`
	NextRunAt      *time.Time `json:"next_run_at,omitempty"`
	LastRunAt      *time.Time `json:"last_run_at,omitempty"`
	Enabled        bool       `json:"enabled"`
	CreatedAt      time.Time  `json:"created_at"`
	UpdatedAt      time.Time  `json:"updated_at"`
}

// WorkflowRun represents a single execution instance of a workflow.
type WorkflowRun struct {
	ID                string          `json:"id"`
	WorkflowID        string          `json:"workflow_id"`
	OrgID             string          `json:"org_id"`
	SpaceID           string          `json:"space_id"`
	Status            string          `json:"status"`
	Depth             int             `json:"depth"`
	DedupeKey         string          `json:"dedupe_key,omitempty"`
	CurrentStepIndex  int             `json:"current_step_index"`
	WaitingApprovalID string          `json:"waiting_approval_id,omitempty"`
	IsDryRun          bool            `json:"is_dry_run,omitempty"`
	ParentRunID       string          `json:"parent_run_id,omitempty"`
	EngineVersion     int             `json:"engine_version,omitempty"`
	FrontierJSON      json.RawMessage `json:"frontier_json,omitempty"`
	PinDataJSON       json.RawMessage `json:"pin_data_json,omitempty"`
	LeaseOwner        string          `json:"lease_owner,omitempty"`
	LeaseExpiresAt    *time.Time      `json:"lease_expires_at,omitempty"`
	IsPartialRun      bool            `json:"is_partial_run,omitempty"`
	TargetNodeID      string          `json:"target_node_id,omitempty"`
	TriggerEvent      json.RawMessage `json:"trigger_event"`
	ContextJSON       json.RawMessage `json:"context_json,omitempty"`
	Error             string          `json:"error,omitempty"`
	StartedAt         time.Time       `json:"started_at"`
	FinishedAt        *time.Time      `json:"finished_at,omitempty"`
	UpdatedAt         time.Time       `json:"updated_at"`
}

// WorkflowNodeRun represents the execution record of a single step within a WorkflowRun.
type WorkflowNodeRun struct {
	ID              string          `json:"id"`
	RunID           string          `json:"run_id"`
	StepIndex       int             `json:"step_index"`
	NodeID          string          `json:"node_id,omitempty"`
	StepType        string          `json:"step_type"`
	BranchHandle    string          `json:"branch_handle,omitempty"`
	IterationIndex  int             `json:"iteration_index,omitempty"`
	ParentNodeRunID string          `json:"parent_node_run_id,omitempty"`
	Status          string          `json:"status"`
	InputJSON       json.RawMessage `json:"input_json"`
	OutputJSON      json.RawMessage `json:"output_json"`
	OutputBlobURI   string          `json:"output_blob_uri,omitempty"`
	Attempt         int             `json:"attempt"`
	Error           string          `json:"error,omitempty"`
	StartedAt       time.Time       `json:"started_at"`
	FinishedAt      *time.Time      `json:"finished_at,omitempty"`
}

// WorkflowRunWithNodes combines a WorkflowRun with its ordered step execution history.
type WorkflowRunWithNodes struct {
	WorkflowRun
	Nodes []WorkflowNodeRun `json:"nodes"`
	Waits []WorkflowRunWait `json:"waits,omitempty"`
}

// HolidayEntry represents a single calendar date override (either holiday off-day or makeup workday).
type HolidayEntry struct {
	Date     string `json:"date"`       // YYYY-MM-DD
	IsOffDay bool   `json:"is_off_day"` // true = holiday/rest day; false = makeup workday (e.g. CN 调休补班)
	Name     string `json:"name"`
	Source   string `json:"source,omitempty"`
}

// HolidayCheckResult provides full workday/holiday resolution details for a given date & country.
type HolidayCheckResult struct {
	Date        string `json:"date"`
	CountryCode string `json:"country_code"`
	OrgID       string `json:"org_id,omitempty"`
	IsWorkday   bool   `json:"is_workday"`
	IsOffDay    bool   `json:"is_off_day"`
	HolidayName string `json:"holiday_name,omitempty"`
	Source      string `json:"source"`
	OrgOverride bool   `json:"org_override"`
}

// CreateWorkflowInput defines parameters for creating a workflow.
type CreateWorkflowInput struct {
	OrgID                 string               `json:"org_id,omitempty"`
	SpaceID               string               `json:"space_id,omitempty"`
	SpaceSlug             string               `json:"space_slug,omitempty"`
	Name                  string               `json:"name"`
	Description           string               `json:"description,omitempty"`
	RunAsServicePrincipal *bool                `json:"run_as_service_principal,omitempty"` // defaults to true
	TriggerType           string               `json:"trigger_type,omitempty"`             // defaults to manual
	TriggerConfig         json.RawMessage      `json:"trigger_config,omitempty"`
	Steps                 []WorkflowStep       `json:"steps"`
	SchemaVersion         int                  `json:"schema_version,omitempty"`
	Graph                 *WorkflowGraph       `json:"graph,omitempty"`
	PublishedAsTool       *bool                `json:"published_as_tool,omitempty"`
	ToolSchema            json.RawMessage      `json:"tool_schema,omitempty"`
	Enabled               *bool                `json:"enabled,omitempty"` // defaults to true
	Schedule              *UpsertScheduleInput `json:"schedule,omitempty"`
}

// UpdateWorkflowInput defines partial/full updates to an existing workflow.
type UpdateWorkflowInput struct {
	Name                  *string              `json:"name,omitempty"`
	Description           *string              `json:"description,omitempty"`
	RunAsServicePrincipal *bool                `json:"run_as_service_principal,omitempty"`
	TriggerType           *string              `json:"trigger_type,omitempty"`
	TriggerConfig         json.RawMessage      `json:"trigger_config,omitempty"`
	Steps                 *[]WorkflowStep      `json:"steps,omitempty"`
	SchemaVersion         *int                 `json:"schema_version,omitempty"`
	Graph                 *WorkflowGraph       `json:"graph,omitempty"`
	PublishedAsTool       *bool                `json:"published_as_tool,omitempty"`
	ToolSchema            json.RawMessage      `json:"tool_schema,omitempty"`
	Enabled               *bool                `json:"enabled,omitempty"`
	Schedule              *UpsertScheduleInput `json:"schedule,omitempty"`
}

// DueScheduleClaim represents an HA-safe claimed due workflow schedule ready to trigger.
type DueScheduleClaim struct {
	Schedule     WorkflowSchedule `json:"schedule"`
	WorkflowID   string           `json:"workflow_id"`
	OrgID        string           `json:"org_id"`
	SpaceID      string           `json:"space_id"`
	ScheduledFor time.Time        `json:"scheduled_for"`
	NextRunAt    time.Time        `json:"next_run_at"`
}

// ListWorkflowsFilter filters workflows returned by ListWorkflows.
type ListWorkflowsFilter struct {
	OrgID       string
	SpaceID     string
	SpaceSlug   string
	TriggerType string
	EnabledOnly bool
}

// UpsertScheduleInput creates or updates the cron schedule of a workflow.
type UpsertScheduleInput struct {
	WorkflowID     string `json:"workflow_id,omitempty"`
	CronExpr       string `json:"cron_expr"`
	Timezone       string `json:"timezone,omitempty"`
	HolidayCountry string `json:"holiday_country,omitempty"`
	WorkdaysOnly   bool   `json:"workdays_only"`
	MisfirePolicy  string `json:"misfire_policy,omitempty"` // skip | fire_once
	Enabled        *bool  `json:"enabled,omitempty"`        // defaults to true
}

// SchedulePreviewInput requests upcoming execution slots for a cron/timezone/holiday configuration.
type SchedulePreviewInput struct {
	CronExpr       string `json:"cron_expr"`
	Timezone       string `json:"timezone,omitempty"`
	HolidayCountry string `json:"holiday_country,omitempty"`
	WorkdaysOnly   bool   `json:"workdays_only"`
	Count          int    `json:"count,omitempty"`
}

// SchedulePreviewSkippedHoliday summarizes a holiday skipped before an occurrence.
type SchedulePreviewSkippedHoliday struct {
	Date   string `json:"date"`
	Name   string `json:"name,omitempty"`
	Reason string `json:"reason,omitempty"`
}

// SchedulePreviewSlot describes one upcoming scheduled execution timestamp in both UTC and schedule timezone.
type SchedulePreviewSlot struct {
	RunAt           time.Time                       `json:"run_at"`
	LocalTime       string                          `json:"local_time"`
	Date            string                          `json:"date"`
	Weekday         string                          `json:"weekday"`
	IsWorkday       bool                            `json:"is_workday"`
	HolidayName     string                          `json:"holiday_name,omitempty"`
	OrgOverride     bool                            `json:"org_override,omitempty"`
	Source          string                          `json:"source,omitempty"`
	Adjusted        bool                            `json:"adjusted,omitempty"`
	Note            string                          `json:"note,omitempty"`
	SkippedHolidays []SchedulePreviewSkippedHoliday `json:"skipped_holidays,omitempty"`
}

// SchedulePreviewResult returns upcoming trigger timestamps plus any holidays skipped in the near window.
type SchedulePreviewResult struct {
	Valid           bool                  `json:"valid"`
	CronExpr        string                `json:"cron_expr"`
	Timezone        string                `json:"timezone"`
	HolidayCountry  string                `json:"holiday_country,omitempty"`
	WorkdaysOnly    bool                  `json:"workdays_only"`
	NextRuns        []string              `json:"next_runs"`
	Occurrences     []SchedulePreviewSlot `json:"occurrences"`
	SkippedHolidays []HolidayCheckResult  `json:"skipped_holidays"`
	Error           string                `json:"error,omitempty"`
}

// TriggerRunInput supplies runtime metadata when triggering a workflow run.
type TriggerRunInput struct {
	Depth        int             `json:"depth,omitempty"`
	DedupeKey    string          `json:"dedupe_key,omitempty"`
	DedupeWindow time.Duration   `json:"-"`
	TriggerEvent json.RawMessage `json:"trigger_event,omitempty"`
	Force        bool            `json:"force,omitempty"` // allow manual trigger even when disabled
	DryRun       bool            `json:"dry_run,omitempty"`
}

var (
	emptyJSONObject = json.RawMessage(`{}`)
	nullJSONBytes   = []byte("null")
)

func normalizeJSONObject(field string, raw json.RawMessage) (json.RawMessage, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, nullJSONBytes) {
		return emptyJSONObject, nil
	}
	if !json.Valid(trimmed) {
		return nil, fmt.Errorf("%w: %s must be valid JSON", ErrInvalidInput, field)
	}
	return json.RawMessage(trimmed), nil
}

func validateSteps(steps []WorkflowStep) error {
	return validateStepsForSchema(steps, false)
}

func validateStepsForSchema(steps []WorkflowStep, allowDAGTypes bool) error {
	for i, step := range steps {
		st := strings.TrimSpace(step.Type)
		valid := IsValidStepType(st)
		if !valid && allowDAGTypes {
			valid = IsValidDAGNodeType(st)
		}
		if !valid {
			return fmt.Errorf("%w: steps[%d].type %q is not supported", ErrInvalidInput, i, step.Type)
		}
		if len(step.Config) > 0 && !json.Valid(step.Config) {
			return fmt.Errorf("%w: steps[%d].config is not valid JSON", ErrInvalidInput, i)
		}
	}
	if hasExplicitDAG(steps) {
		if _, err := BuildDAGPlan(steps); err != nil {
			return err
		}
	}
	return nil
}
