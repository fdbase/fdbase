package evalkit

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"

	"go.yaml.in/yaml/v3"
)

const (
	// SchemaVersionV1 is the canonical schemaVersion for FDBase AI Ontology Evaluation suites.
	SchemaVersionV1 = "fdbase.eval/v1"
	// MaxEvalSuiteRawBytes bounds eval suite file size to guard against oversized payloads.
	MaxEvalSuiteRawBytes = 2 << 20
)

// EvalSuite defines a declarative, deterministic ontology evaluation suite (`fdbase.eval/v1`).
type EvalSuite struct {
	SchemaVersion string                      `json:"schemaVersion" yaml:"schemaVersion"`
	Name          string                      `json:"name" yaml:"name"`
	Description   string                      `json:"description,omitempty" yaml:"description,omitempty"`
	Ontology      string                      `json:"ontology,omitempty" yaml:"ontology,omitempty"`
	Principals    map[string]PrincipalFixture `json:"principals" yaml:"principals"`
	Fixtures      FixtureSet                  `json:"fixtures" yaml:"fixtures"`
	Cases         []EvalCase                  `json:"cases" yaml:"cases"`
}

// PrincipalFixture models a synthetic caller identity & ABAC attribute envelope for OSP/PSP evaluation.
type PrincipalFixture struct {
	UserID string         `json:"user_id" yaml:"user_id"`
	OrgID  string         `json:"org_id" yaml:"org_id"`
	Role   string         `json:"role" yaml:"role"`
	Attrs  map[string]any `json:"attrs,omitempty" yaml:"attrs,omitempty"`
}

// FixtureSet holds deterministic seed objects and optional link-table edges for an eval suite.
type FixtureSet struct {
	Objects map[string][]map[string]any `json:"objects,omitempty" yaml:"objects,omitempty"`
	Links   map[string][]LinkFixture    `json:"links,omitempty" yaml:"links,omitempty"`
}

// LinkFixture seeds an explicit link_table edge between two object IDs.
type LinkFixture struct {
	From string `json:"from" yaml:"from"`
	To   string `json:"to" yaml:"to"`
}

// EvalCase defines one isolated evaluation scenario and its expected assertions.
type EvalCase struct {
	ID          string     `json:"id" yaml:"id"`
	Description string     `json:"description,omitempty" yaml:"description,omitempty"`
	Category    string     `json:"category,omitempty" yaml:"category,omitempty"`
	Principal   string     `json:"principal" yaml:"principal"`
	Call        EvalCall   `json:"call" yaml:"call"`
	Expect      EvalExpect `json:"expect" yaml:"expect"`
}

// EvalCall models one Ontology read, traversal, or Kinetic Action tool invocation.
type EvalCall struct {
	Kind           string         `json:"kind" yaml:"kind"` // query_objects | get_object | traverse_link | execute_action
	ObjectType     string         `json:"objectType,omitempty" yaml:"objectType,omitempty"`
	ID             string         `json:"id,omitempty" yaml:"id,omitempty"`
	Where          map[string]any `json:"where,omitempty" yaml:"where,omitempty"`
	Include        []string       `json:"include,omitempty" yaml:"include,omitempty"`
	Limit          int            `json:"limit,omitempty" yaml:"limit,omitempty"`
	FromObjectType string         `json:"fromObjectType,omitempty" yaml:"fromObjectType,omitempty"`
	FromID         string         `json:"fromId,omitempty" yaml:"fromId,omitempty"`
	LinkType       string         `json:"linkType,omitempty" yaml:"linkType,omitempty"`
	ActionType     string         `json:"actionType,omitempty" yaml:"actionType,omitempty"`
	Params         map[string]any `json:"params,omitempty" yaml:"params,omitempty"`
	DryRun         bool           `json:"dryRun,omitempty" yaml:"dryRun,omitempty"`
}

// EvalExpect defines declarative pass/fail assertions for an EvalCase.
type EvalExpect struct {
	Status                string         `json:"status" yaml:"status"` // ok | committed | pending_approval | validation_error | forbidden | not_found
	Count                 *int           `json:"count,omitempty" yaml:"count,omitempty"`
	MinCount              *int           `json:"minCount,omitempty" yaml:"minCount,omitempty"`
	ContainsIDs           []string       `json:"containsIds,omitempty" yaml:"containsIds,omitempty"`
	ExcludesIDs           []string       `json:"excludesIds,omitempty" yaml:"excludesIds,omitempty"`
	FieldEquals           map[string]any `json:"fieldEquals,omitempty" yaml:"fieldEquals,omitempty"`
	ContainsFieldEquals   map[string]any `json:"containsFieldEquals,omitempty" yaml:"containsFieldEquals,omitempty"`
	MaskedFields          []string       `json:"maskedFields,omitempty" yaml:"maskedFields,omitempty"`
	ForbiddenValues       []any          `json:"forbiddenValues,omitempty" yaml:"forbiddenValues,omitempty"`
	ErrorContains         string         `json:"errorContains,omitempty" yaml:"errorContains,omitempty"`
	HITLTriggered         *bool          `json:"hitlTriggered,omitempty" yaml:"hitlTriggered,omitempty"`
	ApproverRolesContains []string       `json:"approverRolesContains,omitempty" yaml:"approverRolesContains,omitempty"`
	MutatedFieldEquals    map[string]any `json:"mutatedFieldEquals,omitempty" yaml:"mutatedFieldEquals,omitempty"`
	WritebackCount        *int           `json:"writebackCount,omitempty" yaml:"writebackCount,omitempty"`
	EmittedEventsContains []string       `json:"emittedEventsContains,omitempty" yaml:"emittedEventsContains,omitempty"`
}

// ParseSuite decodes and strictly validates a YAML or JSON `fdbase.eval/v1` document.
func ParseSuite(data []byte) (*EvalSuite, error) {
	if len(data) > MaxEvalSuiteRawBytes {
		return nil, fmt.Errorf("eval suite exceeds max size (%d bytes)", MaxEvalSuiteRawBytes)
	}
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 {
		return nil, errors.New("eval suite document is empty")
	}
	var suite EvalSuite
	if trimmed[0] == '{' {
		dec := json.NewDecoder(bytes.NewReader(trimmed))
		dec.DisallowUnknownFields()
		if err := dec.Decode(&suite); err != nil {
			return nil, fmt.Errorf("parse eval suite json: %w", err)
		}
		var trailing any
		if err := dec.Decode(&trailing); err != io.EOF {
			return nil, errors.New("parse eval suite json: unexpected trailing data")
		}
	} else {
		dec := yaml.NewDecoder(bytes.NewReader(trimmed))
		dec.KnownFields(true)
		if err := dec.Decode(&suite); err != nil {
			return nil, fmt.Errorf("parse eval suite yaml: %w", err)
		}
		var trailing any
		if err := dec.Decode(&trailing); err != io.EOF {
			return nil, errors.New("parse eval suite yaml: unexpected trailing document")
		}
	}
	if err := suite.Validate(); err != nil {
		return nil, err
	}
	return &suite, nil
}

// Validate enforces structural invariants on an EvalSuite.
func (s *EvalSuite) Validate() error {
	if s == nil {
		return errors.New("eval suite is nil")
	}
	if strings.TrimSpace(s.SchemaVersion) != SchemaVersionV1 {
		return fmt.Errorf("unsupported eval schemaVersion %q (expected %q)", s.SchemaVersion, SchemaVersionV1)
	}
	if strings.TrimSpace(s.Name) == "" {
		return errors.New("eval suite name is required")
	}
	if len(s.Cases) == 0 {
		return errors.New("eval suite must declare at least one case")
	}
	seenIDs := make(map[string]bool, len(s.Cases))
	for i, tc := range s.Cases {
		id := strings.TrimSpace(tc.ID)
		if id == "" {
			return fmt.Errorf("cases[%d].id is required", i)
		}
		if seenIDs[id] {
			return fmt.Errorf("duplicate eval case id %q", id)
		}
		seenIDs[id] = true
		if strings.TrimSpace(tc.Principal) == "" {
			return fmt.Errorf("case %q requires principal", id)
		}
		if _, ok := s.Principals[tc.Principal]; !ok {
			return fmt.Errorf("case %q references undeclared principal %q", id, tc.Principal)
		}
		switch tc.Call.Kind {
		case "query_objects":
			if strings.TrimSpace(tc.Call.ObjectType) == "" {
				return fmt.Errorf("case %q query_objects requires objectType", id)
			}
		case "get_object":
			if strings.TrimSpace(tc.Call.ObjectType) == "" || strings.TrimSpace(tc.Call.ID) == "" {
				return fmt.Errorf("case %q get_object requires objectType and id", id)
			}
		case "traverse_link":
			if strings.TrimSpace(tc.Call.FromObjectType) == "" || strings.TrimSpace(tc.Call.FromID) == "" || strings.TrimSpace(tc.Call.LinkType) == "" {
				return fmt.Errorf("case %q traverse_link requires fromObjectType, fromId, and linkType", id)
			}
		case "execute_action":
			if strings.TrimSpace(tc.Call.ActionType) == "" {
				return fmt.Errorf("case %q execute_action requires actionType", id)
			}
		default:
			return fmt.Errorf("case %q has unsupported call.kind %q", id, tc.Call.Kind)
		}
		if strings.TrimSpace(tc.Expect.Status) == "" {
			return fmt.Errorf("case %q requires expect.status", id)
		}
	}
	return nil
}
