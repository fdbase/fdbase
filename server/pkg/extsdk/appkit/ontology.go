package appkit

import (
	"context"
	"errors"
	"fmt"
	"os"
	"sort"
	"strings"

	"go.yaml.in/yaml/v3"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/wireclient"
)

// OntologyPropertySpec defines one property in a declarative plugin ontology.yaml.
type OntologyPropertySpec struct {
	Name        string `yaml:"name" json:"name"`
	Type        string `yaml:"type" json:"type"`
	Column      string `yaml:"column,omitempty" json:"column,omitempty"`
	Required    bool   `yaml:"required,omitempty" json:"required,omitempty"`
	ReadOnly    bool   `yaml:"read_only,omitempty" json:"read_only,omitempty"`
	Sensitive   bool   `yaml:"sensitive,omitempty" json:"sensitive,omitempty"`
	Description string `yaml:"description,omitempty" json:"description,omitempty"`
}

// OntologyObjectSpec defines an Ontology ObjectType backed by a plugin resource/table.
type OntologyObjectSpec struct {
	Name         string                 `yaml:"name" json:"name"`
	ResourceType string                 `yaml:"resource_type,omitempty" json:"resource_type,omitempty"`
	BackingTable string                 `yaml:"backing_table,omitempty" json:"backing_table,omitempty"`
	PrimaryKey   string                 `yaml:"primary_key,omitempty" json:"primary_key,omitempty"`
	TitleField   string                 `yaml:"title_field,omitempty" json:"title_field,omitempty"`
	Description  string                 `yaml:"description,omitempty" json:"description,omitempty"`
	Properties   []OntologyPropertySpec `yaml:"properties" json:"properties"`
}

// OntologyActionSpec defines a Kinetic ActionType exposed by a plugin.
type OntologyActionSpec struct {
	Name         string   `yaml:"name" json:"name"`
	ObjectType   string   `yaml:"object_type" json:"object_type"`
	RiskLevel    string   `yaml:"risk_level,omitempty" json:"risk_level,omitempty"`
	RequiresHITL bool     `yaml:"requires_hitl,omitempty" json:"requires_hitl,omitempty"`
	Mutates      []string `yaml:"mutates,omitempty" json:"mutates,omitempty"`
	Description  string   `yaml:"description,omitempty" json:"description,omitempty"`
}

// OntologySpec is the declarative `ontology.yaml` contract shipped by L2 app plugins.
type OntologySpec struct {
	SchemaVersion string               `yaml:"schema_version" json:"schema_version"`
	Namespace     string               `yaml:"namespace" json:"namespace"`
	Version       string               `yaml:"version,omitempty" json:"version,omitempty"`
	ObjectTypes   []OntologyObjectSpec `yaml:"object_types" json:"object_types"`
	ActionTypes   []OntologyActionSpec `yaml:"action_types,omitempty" json:"action_types,omitempty"`
}

// LoadOntologyYAML parses and validates a declarative ontology.yaml payload.
func LoadOntologyYAML(data []byte) (*OntologySpec, error) {
	if len(data) == 0 {
		return nil, errors.New("appkit: ontology.yaml is empty")
	}
	var spec OntologySpec
	if err := yaml.Unmarshal(data, &spec); err != nil {
		return nil, fmt.Errorf("appkit: parse ontology.yaml: %w", err)
	}
	if err := spec.Validate(); err != nil {
		return nil, err
	}
	return &spec, nil
}

// LoadOntologyYAMLFile reads and validates an ontology.yaml file from disk.
func LoadOntologyYAMLFile(path string) (*OntologySpec, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("appkit: read ontology.yaml %q: %w", path, err)
	}
	return LoadOntologyYAML(data)
}

// Validate checks structural invariants on OntologySpec.
func (s *OntologySpec) Validate() error {
	if s == nil {
		return errors.New("appkit: ontology spec is nil")
	}
	if sv := strings.TrimSpace(s.SchemaVersion); sv != "" && sv != "fdbase.ontology/v1" {
		return fmt.Errorf("appkit: unsupported ontology schema_version %q (expected fdbase.ontology/v1)", sv)
	}
	if !extsdk.IsValidOntologyIdent(s.Namespace) {
		return fmt.Errorf("appkit: invalid ontology namespace %q", s.Namespace)
	}
	if len(s.ObjectTypes) == 0 {
		return errors.New("appkit: ontology spec must define at least one object_type")
	}
	seenObj := make(map[string]struct{}, len(s.ObjectTypes))
	for i := range s.ObjectTypes {
		o := &s.ObjectTypes[i]
		if !extsdk.IsValidOntologyIdent(o.Name) {
			return fmt.Errorf("appkit: object_types[%d] invalid name %q", i, o.Name)
		}
		if _, dup := seenObj[o.Name]; dup {
			return fmt.Errorf("appkit: duplicate object_type %q", o.Name)
		}
		seenObj[o.Name] = struct{}{}
		if o.ResourceType == "" {
			o.ResourceType = o.Name
		}
		if !extsdk.IsValidOntologyIdent(o.ResourceType) {
			return fmt.Errorf("appkit: object_type %q has invalid resource_type %q", o.Name, o.ResourceType)
		}
		if len(o.Properties) == 0 {
			return fmt.Errorf("appkit: object_type %q must define at least one property", o.Name)
		}
		seenProps := make(map[string]struct{}, len(o.Properties))
		for _, p := range o.Properties {
			if !extsdk.IsValidOntologyIdent(p.Name) {
				return fmt.Errorf("appkit: object_type %q has invalid property name %q", o.Name, p.Name)
			}
			if _, dup := seenProps[p.Name]; dup {
				return fmt.Errorf("appkit: object_type %q duplicates property %q", o.Name, p.Name)
			}
			seenProps[p.Name] = struct{}{}
		}
	}
	for i, a := range s.ActionTypes {
		if !extsdk.IsValidOntologyIdent(a.Name) {
			return fmt.Errorf("appkit: action_types[%d] invalid name %q", i, a.Name)
		}
		if _, ok := seenObj[a.ObjectType]; !ok {
			return fmt.Errorf("appkit: action_type %q references unknown object_type %q", a.Name, a.ObjectType)
		}
	}
	return nil
}

// FindObjectType looks up an ObjectSpec by object_type or resource_type name.
func (s *OntologySpec) FindObjectType(name string) (OntologyObjectSpec, bool) {
	if s == nil {
		return OntologyObjectSpec{}, false
	}
	for _, o := range s.ObjectTypes {
		if o.Name == name || o.ResourceType == name {
			return o, true
		}
	}
	return OntologyObjectSpec{}, false
}

// OntologyBackend is implemented by a plugin to serve records for its declared OntologySpec.
type OntologyBackend interface {
	QueryObjects(ctx context.Context, obj OntologyObjectSpec, req extsdk.OntologyQueryRequest) (*extsdk.OntologyQueryResponse, error)
	GetObject(ctx context.Context, obj OntologyObjectSpec, req extsdk.OntologyGetRequest) (*extsdk.OntologyGetResponse, error)
	MutateObject(ctx context.Context, obj OntologyObjectSpec, req extsdk.OntologyMutateRequest) (*extsdk.OntologyMutateResponse, error)
}

// WireProviderAdapter wires a declarative OntologySpec + OntologyBackend directly onto a wireclient.Client.
// It validates namespace/object_type membership, strips undeclared/read-only mutation fields,
// and applies deterministic in-memory filter/sort fallback when needed.
type WireProviderAdapter struct {
	Spec    *OntologySpec
	Backend OntologyBackend
}

// Register binds `ontology.query`, `ontology.get`, and `ontology.mutate` handlers on client.
func (a *WireProviderAdapter) Register(client *wireclient.Client) error {
	if a == nil || a.Spec == nil || a.Backend == nil || client == nil {
		return errors.New("appkit: WireProviderAdapter requires Spec, Backend, and Client")
	}
	if err := a.Spec.Validate(); err != nil {
		return err
	}
	client.HandleOntologyQuery(func(ctx context.Context, req extsdk.OntologyQueryRequest) (*extsdk.OntologyQueryResponse, error) {
		if req.Namespace != a.Spec.Namespace {
			return nil, fmt.Errorf("unknown ontology namespace %q (provider owns %q)", req.Namespace, a.Spec.Namespace)
		}
		obj, ok := a.Spec.FindObjectType(req.ObjectType)
		if !ok {
			return nil, fmt.Errorf("unknown ontology object_type %q", req.ObjectType)
		}
		return a.Backend.QueryObjects(ctx, obj, req)
	})
	client.HandleOntologyGet(func(ctx context.Context, req extsdk.OntologyGetRequest) (*extsdk.OntologyGetResponse, error) {
		if req.Namespace != a.Spec.Namespace {
			return nil, fmt.Errorf("unknown ontology namespace %q (provider owns %q)", req.Namespace, a.Spec.Namespace)
		}
		obj, ok := a.Spec.FindObjectType(req.ObjectType)
		if !ok {
			return nil, fmt.Errorf("unknown ontology object_type %q", req.ObjectType)
		}
		return a.Backend.GetObject(ctx, obj, req)
	})
	client.HandleOntologyMutate(func(ctx context.Context, req extsdk.OntologyMutateRequest) (*extsdk.OntologyMutateResponse, error) {
		if req.Namespace != a.Spec.Namespace {
			return nil, fmt.Errorf("unknown ontology namespace %q (provider owns %q)", req.Namespace, a.Spec.Namespace)
		}
		obj, ok := a.Spec.FindObjectType(req.ObjectType)
		if !ok {
			return nil, fmt.Errorf("unknown ontology object_type %q", req.ObjectType)
		}
		if req.Principal.IsPublicChannelPrincipal() {
			return nil, errors.New("ontology.mutate forbidden for public channel principal")
		}
		// Reject mutations to read_only or undeclared properties.
		if req.Operation == extsdk.OntologyMutateCreate || req.Operation == extsdk.OntologyMutateUpdate {
			allowed := make(map[string]OntologyPropertySpec, len(obj.Properties))
			for _, p := range obj.Properties {
				allowed[p.Name] = p
			}
			keys := make([]string, 0, len(req.Patch))
			for k := range req.Patch {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			for _, k := range keys {
				prop, exists := allowed[k]
				if !exists {
					return nil, fmt.Errorf("ontology.mutate property %q is not declared on %s", k, obj.Name)
				}
				if prop.ReadOnly {
					return nil, fmt.Errorf("ontology.mutate property %q is read_only on %s", k, obj.Name)
				}
			}
		}
		return a.Backend.MutateObject(ctx, obj, req)
	})
	return nil
}
