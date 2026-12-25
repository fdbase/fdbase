package extsdk

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"

	"go.yaml.in/yaml/v3"
)

const (
	// OntologySchemaVersionV1 is the canonical schemaVersion for FDBase Open Enterprise Ontology documents.
	OntologySchemaVersionV1 = "fdbase.ontology/v1"

	// OntologyURIScheme is the canonical URI scheme for binding to an Ontology ObjectType (`ontology://<ns>/<objectType>`).
	OntologyURIScheme = "ontology://"

	// ActionURIScheme is the canonical URI scheme for binding to an Ontology ActionType (`action://<ns>/<actionType>`).
	ActionURIScheme = "action://"

	// Limits to guard parsers and validators against resource-exhaustion payloads.
	MaxOntologyRawBytes    = 1 << 20 // 1 MiB max raw YAML/JSON ontology document
	MaxOntologyObjectTypes = 256
	MaxOntologyLinkTypes   = 512
	MaxOntologyActionTypes = 256
	MaxOntologyInterfaces  = 128
	MaxOntologyExprLength  = 1024
)

// BackingKind identifies how an Ontology ObjectType is physically stored or projected.
type BackingKind string

const (
	BackingKindNativeTable        BackingKind = "native_table"
	BackingKindVFSAsset           BackingKind = "vfs_asset"
	BackingKindExternalProjection BackingKind = "external_projection"
	BackingKindWireProvider       BackingKind = "wire_provider"
)

// PropertyType identifies the semantic type of an Ontology ObjectType property.
type PropertyType string

const (
	PropTypeText         PropertyType = "text"
	PropTypeNumber       PropertyType = "number"
	PropTypeInteger      PropertyType = "integer"
	PropTypeCurrency     PropertyType = "currency"
	PropTypePercent      PropertyType = "percent"
	PropTypeBoolean      PropertyType = "boolean"
	PropTypeDate         PropertyType = "date"
	PropTypeDateTime     PropertyType = "datetime"
	PropTypeSingleSelect PropertyType = "single_select"
	PropTypeMultiSelect  PropertyType = "multi_select"
	PropTypeJSON         PropertyType = "json"
	PropTypeFormula      PropertyType = "formula"
	PropTypeObjectRef    PropertyType = "object_ref"
	PropTypeURI          PropertyType = "uri"
)

// PropertySensitivity classifies data confidentiality for PSP (Property Security Policy) enforcement.
type PropertySensitivity string

const (
	SensitivityPublic       PropertySensitivity = "public"
	SensitivityInternal     PropertySensitivity = "internal"
	SensitivityRestricted   PropertySensitivity = "restricted"
	SensitivityConfidential PropertySensitivity = "confidential"
)

// LinkCardinality defines the structural multiplicity of a typed LinkType.
type LinkCardinality string

const (
	CardinalityOneToOne   LinkCardinality = "one_to_one"
	CardinalityOneToMany  LinkCardinality = "one_to_many"
	CardinalityManyToOne  LinkCardinality = "many_to_one"
	CardinalityManyToMany LinkCardinality = "many_to_many"
)

// LinkStorageKind defines how a LinkType is materialized or traversed.
type LinkStorageKind string

const (
	LinkStorageJoin      LinkStorageKind = "join"
	LinkStorageLinkTable LinkStorageKind = "link_table"
)

// ActionParamType identifies the typed parameter accepted by an ActionType.
type ActionParamType string

const (
	ActionParamText       ActionParamType = "text"
	ActionParamNumber     ActionParamType = "number"
	ActionParamInteger    ActionParamType = "integer"
	ActionParamCurrency   ActionParamType = "currency"
	ActionParamPercent    ActionParamType = "percent"
	ActionParamBoolean    ActionParamType = "boolean"
	ActionParamDate       ActionParamType = "date"
	ActionParamDateTime   ActionParamType = "datetime"
	ActionParamJSON       ActionParamType = "json"
	ActionParamObjectRef  ActionParamType = "object_ref"
	ActionParamURI        ActionParamType = "uri"
	ActionParamStringList ActionParamType = "string_list"
)

// ActionEffectKind identifies one atomic effect produced by a Kinetic ActionType.
type ActionEffectKind string

const (
	EffectMutateObject       ActionEffectKind = "mutate_object"
	EffectCreateObject       ActionEffectKind = "create_object"
	EffectDeleteObject       ActionEffectKind = "delete_object"
	EffectCreateLink         ActionEffectKind = "create_link"
	EffectDeleteLink         ActionEffectKind = "delete_link"
	EffectConnectorWriteback ActionEffectKind = "connector_writeback"
	EffectEmitEvent          ActionEffectKind = "emit_event"
	EffectWireFunction       ActionEffectKind = "wire_function"
)

// OntologySchema is the top-level declarative SSOT for `fdbase.ontology/v1`.
type OntologySchema struct {
	SchemaVersion string          `json:"schemaVersion" yaml:"schemaVersion"`
	Namespace     string          `json:"namespace" yaml:"namespace"`
	Description   string          `json:"description,omitempty" yaml:"description,omitempty"`
	Interfaces    []InterfaceDef  `json:"interfaces,omitempty" yaml:"interfaces,omitempty"`
	ObjectTypes   []ObjectTypeDef `json:"objectTypes" yaml:"objectTypes"`
	LinkTypes     []LinkTypeDef   `json:"linkTypes,omitempty" yaml:"linkTypes,omitempty"`
	ActionTypes   []ActionTypeDef `json:"actionTypes,omitempty" yaml:"actionTypes,omitempty"`
}

// InterfaceDef defines a polymorphic semantic contract shared across multiple ObjectTypes.
type InterfaceDef struct {
	ID          string            `json:"id" yaml:"id"`
	DisplayName map[string]string `json:"displayName,omitempty" yaml:"displayName,omitempty"`
	Description string            `json:"description,omitempty" yaml:"description,omitempty"`
	Properties  []string          `json:"properties" yaml:"properties"`
}

// ObjectTypeDef defines a business entity in the Semantic plane.
type ObjectTypeDef struct {
	ID                string                       `json:"id" yaml:"id"`
	DisplayName       map[string]string            `json:"displayName,omitempty" yaml:"displayName,omitempty"`
	Description       string                       `json:"description,omitempty" yaml:"description,omitempty"`
	Implements        []string                     `json:"implements,omitempty" yaml:"implements,omitempty"`
	InterfaceMappings map[string]map[string]string `json:"interfaceMappings,omitempty" yaml:"interfaceMappings,omitempty"`
	Backing           BackingSourceDef             `json:"backing" yaml:"backing"`
	PrimaryKey        string                       `json:"primaryKey,omitempty" yaml:"primaryKey,omitempty"`
	TitleProperty     string                       `json:"titleProperty,omitempty" yaml:"titleProperty,omitempty"`
	Properties        []PropertyDef                `json:"properties" yaml:"properties"`
	Policies          *ObjectPoliciesDef           `json:"policies,omitempty" yaml:"policies,omitempty"`
}

// BackingSourceDef specifies the physical storage or materialized projection backing an ObjectType.
type BackingSourceDef struct {
	Kind         BackingKind `json:"kind" yaml:"kind"`
	TableSlug    string      `json:"tableSlug,omitempty" yaml:"tableSlug,omitempty"`
	Connector    string      `json:"connector,omitempty" yaml:"connector,omitempty"`
	SourceTable  string      `json:"sourceTable,omitempty" yaml:"sourceTable,omitempty"`
	SyncMode     SyncMode    `json:"syncMode,omitempty" yaml:"syncMode,omitempty"`
	CursorColumn string      `json:"cursorColumn,omitempty" yaml:"cursorColumn,omitempty"`
	SyncInterval string      `json:"syncInterval,omitempty" yaml:"syncInterval,omitempty"`
	PathGlob     string      `json:"pathGlob,omitempty" yaml:"pathGlob,omitempty"`
	PluginSlug   string      `json:"pluginSlug,omitempty" yaml:"pluginSlug,omitempty"`
	Plugin       string      `json:"plugin,omitempty" yaml:"plugin,omitempty"`
	ResourceType string      `json:"resourceType,omitempty" yaml:"resourceType,omitempty"`
	ResourceKind string      `json:"resourceKind,omitempty" yaml:"resourceKind,omitempty"`
}

// ResolvedPluginSlug returns the canonical wire provider plugin slug from PluginSlug or its YAML/JSON alias Plugin.
func (b BackingSourceDef) ResolvedPluginSlug() string {
	if s := strings.TrimSpace(b.PluginSlug); s != "" {
		return s
	}
	return strings.TrimSpace(b.Plugin)
}

// ResolvedResourceType returns the canonical wire provider resource type from ResourceType or its alias ResourceKind.
func (b BackingSourceDef) ResolvedResourceType() string {
	if s := strings.TrimSpace(b.ResourceType); s != "" {
		return s
	}
	return strings.TrimSpace(b.ResourceKind)
}

// PropertyDef defines a typed attribute on an ObjectType.
type PropertyDef struct {
	Key         string              `json:"key" yaml:"key"`
	DisplayName map[string]string   `json:"displayName,omitempty" yaml:"displayName,omitempty"`
	Description string              `json:"description,omitempty" yaml:"description,omitempty"`
	Type        PropertyType        `json:"type" yaml:"type"`
	Required    bool                `json:"required,omitempty" yaml:"required,omitempty"`
	Indexed     bool                `json:"indexed,omitempty" yaml:"indexed,omitempty"`
	Unique      bool                `json:"unique,omitempty" yaml:"unique,omitempty"`
	Sensitivity PropertySensitivity `json:"sensitivity,omitempty" yaml:"sensitivity,omitempty"`
	Expr        string              `json:"expr,omitempty" yaml:"expr,omitempty"`
	ObjectType  string              `json:"objectType,omitempty" yaml:"objectType,omitempty"`
	EnumValues  []string            `json:"enumValues,omitempty" yaml:"enumValues,omitempty"`
	Default     any                 `json:"default,omitempty" yaml:"default,omitempty"`
}

// ObjectPoliciesDef defines Dynamic Security policies (OSP row filter + PSP property masks).
type ObjectPoliciesDef struct {
	RowFilter     string            `json:"rowFilter,omitempty" yaml:"rowFilter,omitempty"`
	PropertyMasks []PropertyMaskDef `json:"propertyMasks,omitempty" yaml:"propertyMasks,omitempty"`
}

// PropertyMaskDef gates visibility of a single sensitive property via a declarative expression.
type PropertyMaskDef struct {
	Property  string `json:"property" yaml:"property"`
	AllowWhen string `json:"allowWhen" yaml:"allowWhen"`
	MaskValue any    `json:"maskValue,omitempty" yaml:"maskValue,omitempty"`
}

// LinkTypeDef defines a typed directional relationship between two ObjectTypes.
type LinkTypeDef struct {
	ID          string            `json:"id" yaml:"id"`
	DisplayName map[string]string `json:"displayName,omitempty" yaml:"displayName,omitempty"`
	Description string            `json:"description,omitempty" yaml:"description,omitempty"`
	From        string            `json:"from" yaml:"from"`
	To          string            `json:"to" yaml:"to"`
	Cardinality LinkCardinality   `json:"cardinality" yaml:"cardinality"`
	Join        *LinkJoinDef      `json:"join,omitempty" yaml:"join,omitempty"`
	Storage     LinkStorageKind   `json:"storage,omitempty" yaml:"storage,omitempty"`
}

// LinkJoinDef defines property-equality join keys for a join-backed LinkType.
type LinkJoinDef struct {
	FromProperty string `json:"fromProperty" yaml:"fromProperty"`
	ToProperty   string `json:"toProperty" yaml:"toProperty"`
}

// ActionTypeDef defines a governed Kinetic mutation/writeback operation.
type ActionTypeDef struct {
	ID          string                `json:"id" yaml:"id"`
	DisplayName map[string]string     `json:"displayName,omitempty" yaml:"displayName,omitempty"`
	Description string                `json:"description,omitempty" yaml:"description,omitempty"`
	RiskLevel   RiskLevel             `json:"riskLevel,omitempty" yaml:"riskLevel,omitempty"`
	Parameters  []ActionParamDef      `json:"parameters,omitempty" yaml:"parameters,omitempty"`
	Validations []ActionValidationDef `json:"validations,omitempty" yaml:"validations,omitempty"`
	HITL        *ActionHITLDef        `json:"hitl,omitempty" yaml:"hitl,omitempty"`
	Effects     []ActionEffectDef     `json:"effects" yaml:"effects"`
}

// ActionParamDef defines a typed input parameter for an ActionType.
type ActionParamDef struct {
	Name        string            `json:"name" yaml:"name"`
	DisplayName map[string]string `json:"displayName,omitempty" yaml:"displayName,omitempty"`
	Description string            `json:"description,omitempty" yaml:"description,omitempty"`
	Type        ActionParamType   `json:"type" yaml:"type"`
	ObjectType  string            `json:"objectType,omitempty" yaml:"objectType,omitempty"`
	Required    bool              `json:"required,omitempty" yaml:"required,omitempty"`
	Default     any               `json:"default,omitempty" yaml:"default,omitempty"`
}

// ActionValidationDef defines a pre-flight validation invariant evaluated before staging/commit.
type ActionValidationDef struct {
	Expr    string `json:"expr" yaml:"expr"`
	Message string `json:"message" yaml:"message"`
}

// ActionHITLDef defines dynamic Human-in-the-Loop approval triggers wired to L1 core/approvals.
type ActionHITLDef struct {
	AlwaysRequire       bool     `json:"alwaysRequire,omitempty" yaml:"alwaysRequire,omitempty"`
	RequireApprovalWhen string   `json:"requireApprovalWhen,omitempty" yaml:"requireApprovalWhen,omitempty"`
	ApproverRoles       []string `json:"approverRoles,omitempty" yaml:"approverRoles,omitempty"`
}

// ActionEffectDef defines one atomic effect executed upon ActionType approval & commit.
type ActionEffectDef struct {
	Kind         ActionEffectKind `json:"kind" yaml:"kind"`
	Target       string           `json:"target,omitempty" yaml:"target,omitempty"`
	ObjectType   string           `json:"objectType,omitempty" yaml:"objectType,omitempty"`
	LinkType     string           `json:"linkType,omitempty" yaml:"linkType,omitempty"`
	From         string           `json:"from,omitempty" yaml:"from,omitempty"`
	To           string           `json:"to,omitempty" yaml:"to,omitempty"`
	Patch        map[string]any   `json:"patch,omitempty" yaml:"patch,omitempty"`
	Connector    string           `json:"connector,omitempty" yaml:"connector,omitempty"`
	Operation    string           `json:"operation,omitempty" yaml:"operation,omitempty"`
	Payload      map[string]any   `json:"payload,omitempty" yaml:"payload,omitempty"`
	Type         string           `json:"type,omitempty" yaml:"type,omitempty"`
	PluginSlug   string           `json:"pluginSlug,omitempty" yaml:"pluginSlug,omitempty"`
	FunctionName string           `json:"functionName,omitempty" yaml:"functionName,omitempty"`
}

// OntologyURI represents a parsed canonical `ontology://<namespace>/<objectType>` binding URI.
type OntologyURI struct {
	Namespace  string `json:"namespace"`
	ObjectType string `json:"object_type"`
}

// String formats OntologyURI into canonical `ontology://<namespace>/<objectType>`.
func (u OntologyURI) String() string {
	return FormatOntologyURI(u.Namespace, u.ObjectType)
}

// FormatOntologyURI formats namespace and objectType into `ontology://<namespace>/<objectType>`.
func FormatOntologyURI(namespace, objectType string) string {
	return OntologyURIScheme + namespace + "/" + objectType
}

// ParseOntologyURI strictly parses and validates `ontology://<namespace>/<objectType>`.
func ParseOntologyURI(raw string) (OntologyURI, error) {
	if !isValidOntologyURISeq(raw) {
		return OntologyURI{}, fmt.Errorf("invalid ontology URI %q: expected ontology://<namespace>/<object_type>", raw)
	}
	rest := raw[len(OntologyURIScheme):]
	slash := strings.IndexByte(rest, '/')
	return OntologyURI{
		Namespace:  rest[:slash],
		ObjectType: rest[slash+1:],
	}, nil
}

// IsValidOntologyURI reports whether raw is a valid canonical `ontology://<namespace>/<objectType>` URI.
func IsValidOntologyURI(raw string) bool {
	return isValidOntologyURISeq(raw)
}

// ActionURI represents a parsed canonical `action://<namespace>/<actionType>` binding URI.
type ActionURI struct {
	Namespace  string `json:"namespace"`
	ActionType string `json:"action_type"`
}

// String formats ActionURI into canonical `action://<namespace>/<actionType>`.
func (u ActionURI) String() string {
	return FormatActionURI(u.Namespace, u.ActionType)
}

// FormatActionURI formats namespace and actionType into `action://<namespace>/<actionType>`.
func FormatActionURI(namespace, actionType string) string {
	return ActionURIScheme + namespace + "/" + actionType
}

// ParseActionURI strictly parses and validates `action://<namespace>/<actionType>`.
func ParseActionURI(raw string) (ActionURI, error) {
	if !isValidActionURISeq(raw) {
		return ActionURI{}, fmt.Errorf("invalid action URI %q: expected action://<namespace>/<action_type>", raw)
	}
	rest := raw[len(ActionURIScheme):]
	slash := strings.IndexByte(rest, '/')
	return ActionURI{
		Namespace:  rest[:slash],
		ActionType: rest[slash+1:],
	}, nil
}

// IsValidActionURI reports whether raw is a valid canonical `action://<namespace>/<actionType>` URI.
func IsValidActionURI(raw string) bool {
	return isValidActionURISeq(raw)
}

// isValidOntologyIdentSeq matches ^[a-z][a-z0-9_]{0,63}$ with zero allocations.
func isValidOntologyIdentSeq[T byteSeq](s T) bool {
	n := len(s)
	if n == 0 || n > 64 || !isLowerAlpha(s[0]) {
		return false
	}
	for i := 1; i < n; i++ {
		c := s[i]
		if !isLowerAlnum(c) && c != '_' {
			return false
		}
	}
	return true
}

// IsValidOntologyIdent reports whether s is a valid ontology identifier (`^[a-z][a-z0-9_]{0,63}$`).
func IsValidOntologyIdent(s string) bool {
	return isValidOntologyIdentSeq(s)
}

func isValidTwoSegmentURISeq[T byteSeq](raw T, scheme string) bool {
	if len(raw) <= len(scheme)+2 || len(raw) > len(scheme)+130 {
		return false
	}
	for i := 0; i < len(scheme); i++ {
		if raw[i] != scheme[i] {
			return false
		}
	}
	rest := raw[len(scheme):]
	slash := -1
	for i := 0; i < len(rest); i++ {
		if rest[i] == '/' {
			if slash >= 0 {
				return false // extra slash
			}
			slash = i
		}
	}
	if slash <= 0 || slash >= len(rest)-1 {
		return false
	}
	return isValidOntologyIdentSeq(rest[:slash]) && isValidOntologyIdentSeq(rest[slash+1:])
}

func isValidOntologyURISeq[T byteSeq](raw T) bool {
	return isValidTwoSegmentURISeq(raw, OntologyURIScheme)
}

func isValidActionURISeq[T byteSeq](raw T) bool {
	return isValidTwoSegmentURISeq(raw, ActionURIScheme)
}

// DecodeOntologyRaw decodes JSON or YAML bytes into an OntologySchema without running Validate().
// Strict unknown-field rejection, size limits (MaxOntologyRawBytes), and single-document enforcement
// are applied to both JSON and YAML inputs.
func DecodeOntologyRaw(data []byte) (*OntologySchema, error) {
	if len(data) > MaxOntologyRawBytes {
		return nil, fmt.Errorf("ontology document size %d exceeds max %d bytes", len(data), MaxOntologyRawBytes)
	}
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 {
		return nil, errors.New("ontology document is empty")
	}
	if trimmed[0] == '{' {
		dec := json.NewDecoder(bytes.NewReader(trimmed))
		dec.DisallowUnknownFields()
		var s OntologySchema
		if err := dec.Decode(&s); err != nil {
			return nil, fmt.Errorf("parse ontology json: %w", err)
		}
		var trailing any
		if err := dec.Decode(&trailing); err != io.EOF {
			return nil, errors.New("parse ontology json: unexpected trailing data")
		}
		return &s, nil
	}

	dec := yaml.NewDecoder(bytes.NewReader(trimmed))
	dec.KnownFields(true)
	var s OntologySchema
	if err := dec.Decode(&s); err != nil {
		return nil, fmt.Errorf("parse ontology yaml: %w", err)
	}
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		return nil, errors.New("parse ontology yaml: unexpected trailing document")
	}
	return &s, nil
}

// ParseOntologyJSON parses and validates a JSON `fdbase.ontology/v1` document.
func ParseOntologyJSON(data []byte) (*OntologySchema, error) {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil, errors.New("ontology JSON document must be a JSON object")
	}
	s, err := DecodeOntologyRaw(trimmed)
	if err != nil {
		return nil, err
	}
	if err := s.Validate(); err != nil {
		return nil, err
	}
	return s, nil
}

// ParseOntologyYAML parses and validates a YAML `fdbase.ontology/v1` document.
func ParseOntologyYAML(data []byte) (*OntologySchema, error) {
	s, err := DecodeOntologyRaw(data)
	if err != nil {
		return nil, err
	}
	if err := s.Validate(); err != nil {
		return nil, err
	}
	return s, nil
}

// ParseOntology auto-detects JSON or YAML, decodes, and validates a `fdbase.ontology/v1` document.
func ParseOntology(data []byte) (*OntologySchema, error) {
	s, err := DecodeOntologyRaw(data)
	if err != nil {
		return nil, err
	}
	if err := s.Validate(); err != nil {
		return nil, err
	}
	return s, nil
}

// Validate enforces all L2 `fdbase.ontology/v1` structural, referential, kinetic, and security invariants.
func (s *OntologySchema) Validate() error {
	if s == nil {
		return errors.New("ontology schema is nil")
	}
	if s.SchemaVersion != OntologySchemaVersionV1 {
		return fmt.Errorf("unsupported ontology schemaVersion %q (expected %q)", s.SchemaVersion, OntologySchemaVersionV1)
	}
	if !IsValidOntologyIdent(s.Namespace) {
		return fmt.Errorf("invalid ontology namespace %q: must match ^[a-z][a-z0-9_]{0,63}$", s.Namespace)
	}
	if len(s.Interfaces) > MaxOntologyInterfaces {
		return fmt.Errorf("ontology interfaces count %d exceeds limit %d", len(s.Interfaces), MaxOntologyInterfaces)
	}
	if len(s.ObjectTypes) == 0 {
		return errors.New("ontology must define at least one objectType")
	}
	if len(s.ObjectTypes) > MaxOntologyObjectTypes {
		return fmt.Errorf("ontology objectTypes count %d exceeds limit %d", len(s.ObjectTypes), MaxOntologyObjectTypes)
	}
	if len(s.LinkTypes) > MaxOntologyLinkTypes {
		return fmt.Errorf("ontology linkTypes count %d exceeds limit %d", len(s.LinkTypes), MaxOntologyLinkTypes)
	}
	if len(s.ActionTypes) > MaxOntologyActionTypes {
		return fmt.Errorf("ontology actionTypes count %d exceeds limit %d", len(s.ActionTypes), MaxOntologyActionTypes)
	}

	// 1. Validate interfaces.
	ifaceMap := make(map[string]map[string]struct{}, len(s.Interfaces))
	for i, iface := range s.Interfaces {
		if !IsValidOntologyIdent(iface.ID) {
			return fmt.Errorf("interfaces[%d].id %q is invalid", i, iface.ID)
		}
		if _, dup := ifaceMap[iface.ID]; dup {
			return fmt.Errorf("duplicate interface id %q", iface.ID)
		}
		if len(iface.Properties) == 0 {
			return fmt.Errorf("interface %q must declare at least one property", iface.ID)
		}
		propSet := make(map[string]struct{}, len(iface.Properties))
		for j, p := range iface.Properties {
			if !IsValidOntologyIdent(p) {
				return fmt.Errorf("interface %q properties[%d] %q is invalid", iface.ID, j, p)
			}
			if _, dup := propSet[p]; dup {
				return fmt.Errorf("interface %q has duplicate property %q", iface.ID, p)
			}
			propSet[p] = struct{}{}
		}
		ifaceMap[iface.ID] = propSet
	}

	// 2. First pass over objectTypes to index IDs and property sets for cross-references.
	objProps := make(map[string]map[string]PropertyDef, len(s.ObjectTypes))
	for i, obj := range s.ObjectTypes {
		if !IsValidOntologyIdent(obj.ID) {
			return fmt.Errorf("objectTypes[%d].id %q is invalid", i, obj.ID)
		}
		if _, dup := objProps[obj.ID]; dup {
			return fmt.Errorf("duplicate objectType id %q", obj.ID)
		}
		if len(obj.Properties) == 0 {
			return fmt.Errorf("objectType %q must declare at least one property", obj.ID)
		}
		pmap := make(map[string]PropertyDef, len(obj.Properties))
		for j, prop := range obj.Properties {
			if !IsValidOntologyIdent(prop.Key) {
				return fmt.Errorf("objectType %q properties[%d].key %q is invalid", obj.ID, j, prop.Key)
			}
			if _, dup := pmap[prop.Key]; dup {
				return fmt.Errorf("objectType %q has duplicate property %q", obj.ID, prop.Key)
			}
			pmap[prop.Key] = prop
		}
		objProps[obj.ID] = pmap
	}

	// 3. Detailed objectType validation.
	for _, obj := range s.ObjectTypes {
		pmap := objProps[obj.ID]
		if err := validateObjectBacking(obj.ID, obj.Backing); err != nil {
			return err
		}
		implemented := make(map[string]struct{}, len(obj.Implements))
		for _, ifaceID := range obj.Implements {
			if _, ok := ifaceMap[ifaceID]; !ok {
				return fmt.Errorf("objectType %q implements undeclared interface %q", obj.ID, ifaceID)
			}
			if _, dup := implemented[ifaceID]; dup {
				return fmt.Errorf("objectType %q has duplicate implements entry %q", obj.ID, ifaceID)
			}
			implemented[ifaceID] = struct{}{}
		}
		for ifaceID, mapping := range obj.InterfaceMappings {
			if _, ok := implemented[ifaceID]; !ok {
				return fmt.Errorf("objectType %q interfaceMappings references interface %q not listed in implements", obj.ID, ifaceID)
			}
			ifacePropSet := ifaceMap[ifaceID]
			for ifaceProp, objPropKey := range mapping {
				if _, ok := ifacePropSet[ifaceProp]; !ok {
					return fmt.Errorf("objectType %q interfaceMappings[%q] references unknown interface property %q", obj.ID, ifaceID, ifaceProp)
				}
				if _, ok := pmap[objPropKey]; !ok {
					return fmt.Errorf("objectType %q interfaceMappings[%q][%q] references unknown property %q", obj.ID, ifaceID, ifaceProp, objPropKey)
				}
			}
		}
		// Every implemented interface's declared properties must exist directly on the ObjectType
		// or be explicitly bound via interfaceMappings.
		for _, ifaceID := range obj.Implements {
			mapping := obj.InterfaceMappings[ifaceID]
			for ifaceProp := range ifaceMap[ifaceID] {
				if _, direct := pmap[ifaceProp]; direct {
					continue
				}
				if mappedKey, mapped := mapping[ifaceProp]; mapped {
					if _, exists := pmap[mappedKey]; exists {
						continue
					}
				}
				return fmt.Errorf("objectType %q implements interface %q but does not provide or map property %q", obj.ID, ifaceID, ifaceProp)
			}
		}

		// Primary key & title property validation.
		if obj.Backing.Kind != BackingKindVFSAsset && strings.TrimSpace(obj.PrimaryKey) == "" {
			return fmt.Errorf("objectType %q requires primaryKey for backing kind %q", obj.ID, obj.Backing.Kind)
		}
		if obj.PrimaryKey != "" {
			if _, ok := pmap[obj.PrimaryKey]; !ok {
				return fmt.Errorf("objectType %q primaryKey %q not found in properties", obj.ID, obj.PrimaryKey)
			}
		}
		if obj.TitleProperty != "" {
			if _, ok := pmap[obj.TitleProperty]; !ok {
				return fmt.Errorf("objectType %q titleProperty %q not found in properties", obj.ID, obj.TitleProperty)
			}
		}

		// Validate each property.
		for _, prop := range obj.Properties {
			if !IsValidPropertyType(prop.Type) {
				return fmt.Errorf("objectType %q property %q has unsupported type %q", obj.ID, prop.Key, prop.Type)
			}
			if !IsValidPropertySensitivity(prop.Sensitivity) {
				return fmt.Errorf("objectType %q property %q has invalid sensitivity %q", obj.ID, prop.Key, prop.Sensitivity)
			}
			if prop.Type == PropTypeFormula {
				if err := ValidateOntologyFormulaExpr(prop.Expr); err != nil {
					return fmt.Errorf("objectType %q formula property %q: %w", obj.ID, prop.Key, err)
				}
			}
			if prop.Type == PropTypeObjectRef {
				if _, ok := objProps[prop.ObjectType]; !ok {
					return fmt.Errorf("objectType %q property %q references undeclared objectType %q", obj.ID, prop.Key, prop.ObjectType)
				}
			}
		}

		// Validate Dynamic Security policies (OSP + PSP).
		if obj.Policies != nil {
			if strings.TrimSpace(obj.Policies.RowFilter) != "" {
				if err := ValidateOntologyPolicyExpr(obj.Policies.RowFilter); err != nil {
					return fmt.Errorf("objectType %q policies.rowFilter: %w", obj.ID, err)
				}
			}
			seenMasked := make(map[string]struct{}, len(obj.Policies.PropertyMasks))
			for j, mask := range obj.Policies.PropertyMasks {
				if _, ok := pmap[mask.Property]; !ok {
					return fmt.Errorf("objectType %q policies.propertyMasks[%d] references unknown property %q", obj.ID, j, mask.Property)
				}
				if _, dup := seenMasked[mask.Property]; dup {
					return fmt.Errorf("objectType %q policies.propertyMasks has duplicate property %q", obj.ID, mask.Property)
				}
				seenMasked[mask.Property] = struct{}{}
				if err := ValidateOntologyPolicyExpr(mask.AllowWhen); err != nil {
					return fmt.Errorf("objectType %q policies.propertyMasks[%q].allowWhen: %w", obj.ID, mask.Property, err)
				}
			}
		}
	}

	// 4. Validate linkTypes.
	linkMap := make(map[string]LinkTypeDef, len(s.LinkTypes))
	for i, lt := range s.LinkTypes {
		if !IsValidOntologyIdent(lt.ID) {
			return fmt.Errorf("linkTypes[%d].id %q is invalid", i, lt.ID)
		}
		if _, dup := linkMap[lt.ID]; dup {
			return fmt.Errorf("duplicate linkType id %q", lt.ID)
		}
		fromProps, ok := objProps[lt.From]
		if !ok {
			return fmt.Errorf("linkType %q references undeclared from objectType %q", lt.ID, lt.From)
		}
		toProps, ok := objProps[lt.To]
		if !ok {
			return fmt.Errorf("linkType %q references undeclared to objectType %q", lt.ID, lt.To)
		}
		if !IsValidLinkCardinality(lt.Cardinality) {
			return fmt.Errorf("linkType %q has invalid cardinality %q", lt.ID, lt.Cardinality)
		}
		switch lt.Storage {
		case "", LinkStorageJoin:
			if lt.Join == nil {
				return fmt.Errorf("linkType %q requires either join definition or storage: link_table", lt.ID)
			}
			if _, ok := fromProps[lt.Join.FromProperty]; !ok {
				return fmt.Errorf("linkType %q join.fromProperty %q not found on objectType %q", lt.ID, lt.Join.FromProperty, lt.From)
			}
			if _, ok := toProps[lt.Join.ToProperty]; !ok {
				return fmt.Errorf("linkType %q join.toProperty %q not found on objectType %q", lt.ID, lt.Join.ToProperty, lt.To)
			}
		case LinkStorageLinkTable:
			if lt.Join != nil {
				return fmt.Errorf("linkType %q with storage link_table must not specify join", lt.ID)
			}
		default:
			return fmt.Errorf("linkType %q has invalid storage %q", lt.ID, lt.Storage)
		}
		linkMap[lt.ID] = lt
	}

	// 5. Validate actionTypes.
	seenActions := make(map[string]struct{}, len(s.ActionTypes))
	for i, act := range s.ActionTypes {
		if !IsValidOntologyIdent(act.ID) {
			return fmt.Errorf("actionTypes[%d].id %q is invalid", i, act.ID)
		}
		if _, dup := seenActions[act.ID]; dup {
			return fmt.Errorf("duplicate actionType id %q", act.ID)
		}
		seenActions[act.ID] = struct{}{}

		if act.RiskLevel != "" && !IsValidRiskLevel(act.RiskLevel) {
			return fmt.Errorf("actionType %q has invalid riskLevel %q", act.ID, act.RiskLevel)
		}

		paramMap := make(map[string]ActionParamDef, len(act.Parameters))
		for j, param := range act.Parameters {
			if !IsValidOntologyIdent(param.Name) {
				return fmt.Errorf("actionType %q parameters[%d].name %q is invalid", act.ID, j, param.Name)
			}
			if _, dup := paramMap[param.Name]; dup {
				return fmt.Errorf("actionType %q has duplicate parameter %q", act.ID, param.Name)
			}
			if !IsValidActionParamType(param.Type) {
				return fmt.Errorf("actionType %q parameter %q has invalid type %q", act.ID, param.Name, param.Type)
			}
			if param.Type == ActionParamObjectRef {
				if _, ok := objProps[param.ObjectType]; !ok {
					return fmt.Errorf("actionType %q parameter %q references undeclared objectType %q", act.ID, param.Name, param.ObjectType)
				}
			}
			paramMap[param.Name] = param
		}

		for j, val := range act.Validations {
			if err := ValidateOntologyActionExpr(val.Expr); err != nil {
				return fmt.Errorf("actionType %q validations[%d].expr: %w", act.ID, j, err)
			}
			if strings.TrimSpace(val.Message) == "" {
				return fmt.Errorf("actionType %q validations[%d].message is required", act.ID, j)
			}
		}

		if act.HITL != nil {
			if strings.TrimSpace(act.HITL.RequireApprovalWhen) != "" {
				if err := ValidateOntologyActionExpr(act.HITL.RequireApprovalWhen); err != nil {
					return fmt.Errorf("actionType %q hitl.requireApprovalWhen: %w", act.ID, err)
				}
			}
			for j, role := range act.HITL.ApproverRoles {
				if !IsValidOntologyIdent(role) {
					return fmt.Errorf("actionType %q hitl.approverRoles[%d] %q is invalid", act.ID, j, role)
				}
			}
		}

		if len(act.Effects) == 0 {
			return fmt.Errorf("actionType %q must define at least one effect", act.ID)
		}
		for j, eff := range act.Effects {
			if err := validateActionEffect(act.ID, j, eff, paramMap, objProps, linkMap); err != nil {
				return err
			}
		}
	}

	return nil
}

func validateObjectBacking(objID string, b BackingSourceDef) error {
	hasWireFields := b.PluginSlug != "" || b.Plugin != "" || b.ResourceType != "" || b.ResourceKind != ""
	switch b.Kind {
	case BackingKindNativeTable:
		if !isValidSpaceSegment(b.TableSlug) {
			return fmt.Errorf("objectType %q backing.tableSlug %q is invalid", objID, b.TableSlug)
		}
		if b.Connector != "" || b.SourceTable != "" || b.PathGlob != "" || hasWireFields {
			return fmt.Errorf("objectType %q native_table backing must not set connector/sourceTable/pathGlob/pluginSlug/resourceType", objID)
		}
	case BackingKindExternalProjection:
		if !isValidSpaceSegment(b.Connector) {
			return fmt.Errorf("objectType %q backing.connector %q is invalid", objID, b.Connector)
		}
		if !isValidSourceTableIdent(b.SourceTable) {
			return fmt.Errorf("objectType %q backing.sourceTable %q is invalid", objID, b.SourceTable)
		}
		if b.SyncMode != "" && !IsValidSyncMode(b.SyncMode) {
			return fmt.Errorf("objectType %q backing.syncMode %q is invalid", objID, b.SyncMode)
		}
		if b.SyncMode == SyncModeIncrementalCursor && !isValidSourceColumnIdent(b.CursorColumn) {
			return fmt.Errorf("objectType %q incremental_cursor backing requires valid cursorColumn", objID)
		}
		if strings.TrimSpace(b.SyncInterval) != "" {
			d, err := time.ParseDuration(b.SyncInterval)
			if err != nil || d < 10*time.Second {
				return fmt.Errorf("objectType %q backing.syncInterval %q must be a valid duration >= 10s", objID, b.SyncInterval)
			}
		}
		if b.TableSlug != "" || b.PathGlob != "" || hasWireFields {
			return fmt.Errorf("objectType %q external_projection backing must not set tableSlug/pathGlob/pluginSlug/resourceType", objID)
		}
	case BackingKindVFSAsset:
		if err := validateSafePathGlob(b.PathGlob); err != nil {
			return fmt.Errorf("objectType %q backing.pathGlob: %w", objID, err)
		}
		if b.TableSlug != "" || b.Connector != "" || b.SourceTable != "" || hasWireFields {
			return fmt.Errorf("objectType %q vfs_asset backing must not set tableSlug/connector/sourceTable/pluginSlug/resourceType", objID)
		}
	case BackingKindWireProvider:
		ps := strings.TrimSpace(b.PluginSlug)
		pa := strings.TrimSpace(b.Plugin)
		if ps != "" && pa != "" && ps != pa {
			return fmt.Errorf("objectType %q wire_provider backing has conflicting pluginSlug %q and plugin %q", objID, ps, pa)
		}
		pluginSlug := b.ResolvedPluginSlug()
		if !isValidExtSlug(pluginSlug) {
			return fmt.Errorf("objectType %q wire_provider backing requires valid pluginSlug (got %q)", objID, pluginSlug)
		}
		rt := strings.TrimSpace(b.ResourceType)
		rk := strings.TrimSpace(b.ResourceKind)
		if rt != "" && rk != "" && rt != rk {
			return fmt.Errorf("objectType %q wire_provider backing has conflicting resourceType %q and resourceKind %q", objID, rt, rk)
		}
		resType := b.ResolvedResourceType()
		if !IsValidOntologyIdent(resType) {
			return fmt.Errorf("objectType %q wire_provider backing requires valid resourceType (got %q)", objID, resType)
		}
		if b.TableSlug != "" || b.Connector != "" || b.SourceTable != "" || b.PathGlob != "" || b.SyncMode != "" || b.CursorColumn != "" || b.SyncInterval != "" {
			return fmt.Errorf("objectType %q wire_provider backing must not set tableSlug/connector/sourceTable/pathGlob/sync fields", objID)
		}
	default:
		return fmt.Errorf("objectType %q has unsupported backing.kind %q", objID, b.Kind)
	}
	return nil
}

func validateSafePathGlob(glob string) error {
	if strings.TrimSpace(glob) == "" {
		return errors.New("pathGlob is required")
	}
	if len(glob) > 256 {
		return errors.New("pathGlob exceeds 256 bytes")
	}
	if strings.HasPrefix(glob, "/") || strings.Contains(glob, "\\") || strings.ContainsRune(glob, '\x00') {
		return fmt.Errorf("unsafe pathGlob %q", glob)
	}
	for _, seg := range strings.Split(glob, "/") {
		if seg == ".." || seg == "." {
			return fmt.Errorf("pathGlob %q must not contain traversal segments", glob)
		}
	}
	return nil
}

func isValidSourceTableIdent(s string) bool {
	if len(s) == 0 || len(s) > 128 {
		return false
	}
	parts := strings.Split(s, ".")
	if len(parts) > 2 {
		return false
	}
	for _, p := range parts {
		if !isValidSourceColumnIdent(p) {
			return false
		}
	}
	return true
}

func isValidSourceColumnIdent(s string) bool {
	if len(s) == 0 || len(s) > 64 {
		return false
	}
	c0 := s[0]
	if !((c0 >= 'a' && c0 <= 'z') || (c0 >= 'A' && c0 <= 'Z') || c0 == '_') {
		return false
	}
	for i := 1; i < len(s); i++ {
		c := s[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_') {
			return false
		}
	}
	return true
}

func validateActionEffect(
	actionID string,
	idx int,
	eff ActionEffectDef,
	params map[string]ActionParamDef,
	objProps map[string]map[string]PropertyDef,
	linkMap map[string]LinkTypeDef,
) error {
	switch eff.Kind {
	case EffectMutateObject:
		p, ok := params[eff.Target]
		if !ok || p.Type != ActionParamObjectRef {
			return fmt.Errorf("actionType %q effects[%d] mutate_object target %q must reference an object_ref parameter", actionID, idx, eff.Target)
		}
		if len(eff.Patch) == 0 {
			return fmt.Errorf("actionType %q effects[%d] mutate_object requires non-empty patch", actionID, idx)
		}
		targetProps := objProps[p.ObjectType]
		for k := range eff.Patch {
			if _, exists := targetProps[k]; !exists {
				return fmt.Errorf("actionType %q effects[%d] mutate_object patch references unknown property %q on objectType %q", actionID, idx, k, p.ObjectType)
			}
		}
	case EffectCreateObject:
		targetProps, ok := objProps[eff.ObjectType]
		if !ok {
			return fmt.Errorf("actionType %q effects[%d] create_object references undeclared objectType %q", actionID, idx, eff.ObjectType)
		}
		if len(eff.Patch) == 0 {
			return fmt.Errorf("actionType %q effects[%d] create_object requires non-empty patch", actionID, idx)
		}
		for k := range eff.Patch {
			if _, exists := targetProps[k]; !exists {
				return fmt.Errorf("actionType %q effects[%d] create_object patch references unknown property %q on objectType %q", actionID, idx, k, eff.ObjectType)
			}
		}
	case EffectDeleteObject:
		p, ok := params[eff.Target]
		if !ok || p.Type != ActionParamObjectRef {
			return fmt.Errorf("actionType %q effects[%d] delete_object target %q must reference an object_ref parameter", actionID, idx, eff.Target)
		}
	case EffectCreateLink, EffectDeleteLink:
		if _, ok := linkMap[eff.LinkType]; !ok {
			return fmt.Errorf("actionType %q effects[%d] %s references undeclared linkType %q", actionID, idx, eff.Kind, eff.LinkType)
		}
		if err := ValidateOntologyActionExpr(eff.From); err != nil {
			return fmt.Errorf("actionType %q effects[%d] %s invalid from expression: %w", actionID, idx, eff.Kind, err)
		}
		if err := ValidateOntologyActionExpr(eff.To); err != nil {
			return fmt.Errorf("actionType %q effects[%d] %s invalid to expression: %w", actionID, idx, eff.Kind, err)
		}
	case EffectConnectorWriteback:
		if !isValidSpaceSegment(eff.Connector) {
			return fmt.Errorf("actionType %q effects[%d] connector_writeback has invalid connector %q", actionID, idx, eff.Connector)
		}
		if !IsValidOntologyIdent(eff.Operation) {
			return fmt.Errorf("actionType %q effects[%d] connector_writeback has invalid operation %q", actionID, idx, eff.Operation)
		}
	case EffectEmitEvent:
		if !isValidEventType(eff.Type) {
			return fmt.Errorf("actionType %q effects[%d] emit_event has invalid event type %q", actionID, idx, eff.Type)
		}
	case EffectWireFunction:
		if !isValidExtSlug(eff.PluginSlug) {
			return fmt.Errorf("actionType %q effects[%d] wire_function has invalid pluginSlug %q", actionID, idx, eff.PluginSlug)
		}
		if !IsValidOntologyIdent(eff.FunctionName) {
			return fmt.Errorf("actionType %q effects[%d] wire_function has invalid functionName %q", actionID, idx, eff.FunctionName)
		}
	default:
		return fmt.Errorf("actionType %q effects[%d] has unsupported kind %q", actionID, idx, eff.Kind)
	}
	return nil
}

func isValidEventType(t string) bool {
	if len(t) < 3 || len(t) > 128 {
		return false
	}
	if strings.HasPrefix(t, "fdbase.core.") || strings.HasPrefix(t, "system.") {
		return false
	}
	for i := 0; i < len(t); i++ {
		c := t[i]
		if !isLowerAlnum(c) && c != '.' && c != '_' && c != '-' {
			return false
		}
	}
	return !strings.HasPrefix(t, ".") && !strings.HasSuffix(t, ".") && !strings.Contains(t, "..")
}

// IsValidPropertyType reports whether t is a supported Ontology property type.
func IsValidPropertyType(t PropertyType) bool {
	switch t {
	case PropTypeText, PropTypeNumber, PropTypeInteger, PropTypeCurrency,
		PropTypePercent, PropTypeBoolean, PropTypeDate, PropTypeDateTime,
		PropTypeSingleSelect, PropTypeMultiSelect, PropTypeJSON,
		PropTypeFormula, PropTypeObjectRef, PropTypeURI:
		return true
	default:
		return false
	}
}

// IsValidPropertySensitivity reports whether s is empty or a canonical sensitivity level.
func IsValidPropertySensitivity(s PropertySensitivity) bool {
	switch s {
	case "", SensitivityPublic, SensitivityInternal, SensitivityRestricted, SensitivityConfidential:
		return true
	default:
		return false
	}
}

// IsValidLinkCardinality reports whether c is a canonical LinkType cardinality.
func IsValidLinkCardinality(c LinkCardinality) bool {
	switch c {
	case CardinalityOneToOne, CardinalityOneToMany, CardinalityManyToOne, CardinalityManyToMany:
		return true
	default:
		return false
	}
}

// IsValidRiskLevel reports whether r is a canonical RiskLevel (L0-L3).
func IsValidRiskLevel(r RiskLevel) bool {
	switch r {
	case RiskL0, RiskL1, RiskL2, RiskL3:
		return true
	default:
		return false
	}
}

// IsValidActionParamType reports whether t is a canonical ActionType parameter type.
func IsValidActionParamType(t ActionParamType) bool {
	switch t {
	case ActionParamText, ActionParamNumber, ActionParamInteger, ActionParamCurrency,
		ActionParamPercent, ActionParamBoolean, ActionParamDate, ActionParamDateTime,
		ActionParamJSON, ActionParamObjectRef, ActionParamURI, ActionParamStringList:
		return true
	default:
		return false
	}
}

// ValidateOntologyPolicyExpr validates an OSP `rowFilter` or PSP `allowWhen` expression
// against the safe, statically-compilable predicate subset:
//   - Only `principal.*` and `object.*` identifier roots (plus keywords true/false/null/in/and/or/not)
//   - Zero function calls (prevents arbitrary host/builtin invocation)
//   - Zero SQL terminators/comments (`;`, `--`, `/*`, `*/`, backticks, `$`) or XSS payloads
//   - Balanced quotes, parentheses, and list brackets
func ValidateOntologyPolicyExpr(expr string) error {
	return validateSafeOntologyExpr(expr, map[string]bool{
		"principal": true,
		"object":    true,
	}, false)
}

// ValidateOntologyActionExpr validates an ActionType `validations[].expr` or `hitl.requireApprovalWhen`
// expression against the safe `expr` sandbox subset (`params`, `target`, `projected`, `principal`).
func ValidateOntologyActionExpr(expr string) error {
	return validateSafeOntologyExpr(expr, map[string]bool{
		"params":    true,
		"target":    true,
		"projected": true,
		"principal": true,
	}, true)
}

// ValidateOntologyFormulaExpr validates a PropTypeFormula arithmetic/logical expression.
// Runtime evaluation runs inside the bounded expr sandbox (same budget as tables/formula.go);
// this L2 static guard rejects empty/oversized formulas, control chars, XSS payloads,
// SQL comment/statement terminators, prototype-pollution keys, and unbalanced delimiters.
func ValidateOntologyFormulaExpr(expr string) error {
	trimmed := strings.TrimSpace(expr)
	if trimmed == "" {
		return errors.New("requires expr")
	}
	if len(trimmed) > MaxOntologyExprLength {
		return fmt.Errorf("expr length %d exceeds max %d", len(trimmed), MaxOntologyExprLength)
	}
	if HasUnsafeToneIRPayload(trimmed) {
		return errors.New("expr contains disallowed XSS/script payload")
	}
	parenDepth := 0
	bracketDepth := 0
	for i := 0; i < len(trimmed); i++ {
		c := trimmed[i]
		if (c < 0x20 && c != '\t' && c != '\n' && c != '\r') || c == 0x7f {
			return errors.New("expr contains control character")
		}
		if c == '\'' || c == '"' {
			quote := c
			i++
			closed := false
			for i < len(trimmed) {
				if trimmed[i] == '\\' {
					i += 2
					continue
				}
				if trimmed[i] == quote {
					closed = true
					break
				}
				i++
			}
			if !closed {
				return errors.New("expr has unterminated string literal")
			}
			continue
		}
		switch c {
		case ';', '`', '$', '{', '}':
			return fmt.Errorf("expr contains forbidden token %q", string(c))
		case '-':
			if i+1 < len(trimmed) && trimmed[i+1] == '-' {
				return errors.New("expr contains forbidden SQL comment '--'")
			}
		case '/':
			if i+1 < len(trimmed) && (trimmed[i+1] == '*' || trimmed[i+1] == '/') {
				return errors.New("expr contains forbidden comment token")
			}
		case '*':
			if i+1 < len(trimmed) && trimmed[i+1] == '/' {
				return errors.New("expr contains forbidden comment token")
			}
		case '(':
			parenDepth++
			if parenDepth > 16 {
				return errors.New("expr parenthesis nesting exceeds limit")
			}
		case ')':
			parenDepth--
			if parenDepth < 0 {
				return errors.New("expr has unbalanced ')'")
			}
		case '[':
			bracketDepth++
			if bracketDepth > 8 {
				return errors.New("expr bracket nesting exceeds limit")
			}
		case ']':
			bracketDepth--
			if bracketDepth < 0 {
				return errors.New("expr has unbalanced ']'")
			}
		}
	}
	if parenDepth != 0 {
		return errors.New("expr has unclosed '('")
	}
	if bracketDepth != 0 {
		return errors.New("expr has unclosed '['")
	}
	if strings.Contains(trimmed, "__proto__") || strings.Contains(trimmed, "constructor") {
		return errors.New("expr references forbidden prototype property")
	}
	return nil
}

var ontologyExprKeywords = map[string]bool{
	"true":  true,
	"false": true,
	"null":  true,
	"nil":   true,
	"in":    true,
	"not":   true,
	"and":   true,
	"or":    true,
}

var ontologyExprBoolOpKeywords = map[string]bool{
	"not": true,
	"and": true,
	"or":  true,
}

func validateSafeOntologyExpr(expr string, allowedRoots map[string]bool, allowArithmetic bool) error {
	trimmed := strings.TrimSpace(expr)
	if trimmed == "" {
		return errors.New("expression is empty")
	}
	if len(trimmed) > MaxOntologyExprLength {
		return fmt.Errorf("expression length %d exceeds max %d", len(trimmed), MaxOntologyExprLength)
	}
	if HasUnsafeToneIRPayload(trimmed) {
		return errors.New("expression contains disallowed XSS/script payload")
	}

	parenDepth := 0
	bracketDepth := 0
	i := 0
	n := len(trimmed)
	for i < n {
		c := trimmed[i]
		if c < 0x20 && c != '\t' && c != '\n' && c != '\r' {
			return errors.New("expression contains control character")
		}
		if c == 0x7f {
			return errors.New("expression contains control character")
		}

		// Quoted string literal ('...' or "...")
		if c == '\'' || c == '"' {
			quote := c
			i++
			closed := false
			for i < n {
				sc := trimmed[i]
				if sc == '\\' {
					i += 2
					continue
				}
				if sc == quote {
					i++
					closed = true
					break
				}
				i++
			}
			if !closed {
				return errors.New("expression has unterminated string literal")
			}
			continue
		}

		// Forbidden tokens outside string literals.
		switch c {
		case ';', '`', '$', '{', '}':
			return fmt.Errorf("expression contains forbidden token %q", string(c))
		case '-':
			if i+1 < n && trimmed[i+1] == '-' {
				return errors.New("expression contains forbidden SQL comment '--'")
			}
			if !allowArithmetic {
				// Allow negative number literals like -1, disallow subtraction operator otherwise.
				if i+1 >= n || !isDigit(trimmed[i+1]) {
					return errors.New("policy expression does not allow '-' operator")
				}
			}
			i++
			continue
		case '/':
			if i+1 < n && (trimmed[i+1] == '*' || trimmed[i+1] == '/') {
				return errors.New("expression contains forbidden comment token")
			}
			if !allowArithmetic {
				return errors.New("policy expression does not allow '/' operator")
			}
			i++
			continue
		case '*', '+', '%':
			if c == '*' && i+1 < n && trimmed[i+1] == '/' {
				return errors.New("expression contains forbidden comment token")
			}
			if !allowArithmetic {
				return fmt.Errorf("policy expression does not allow arithmetic operator %q", string(c))
			}
			i++
			continue
		case '(':
			parenDepth++
			if parenDepth > 16 {
				return errors.New("expression parenthesis nesting exceeds limit")
			}
			i++
			continue
		case ')':
			parenDepth--
			if parenDepth < 0 {
				return errors.New("expression has unbalanced ')'")
			}
			i++
			continue
		case '[':
			bracketDepth++
			if bracketDepth > 8 {
				return errors.New("expression bracket nesting exceeds limit")
			}
			i++
			continue
		case ']':
			bracketDepth--
			if bracketDepth < 0 {
				return errors.New("expression has unbalanced ']'")
			}
			i++
			continue
		case ' ', '\t', '\n', '\r', ',', '!', '=', '<', '>', '&', '|':
			i++
			continue
		}

		// Numeric literal.
		if isDigit(c) {
			for i < n && (isDigit(trimmed[i]) || trimmed[i] == '.') {
				i++
			}
			continue
		}

		// Identifier or dotted path (e.g. principal.attrs.regions, target.order_id.fld_status).
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c == '_' {
			start := i
			for i < n {
				ch := trimmed[i]
				if (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || isDigit(ch) || ch == '_' || ch == '.' {
					i++
					continue
				}
				break
			}
			ident := trimmed[start:i]
			// Reject function calls (`ident(`) across all whitespace including \r and \n.
			// Grouping parentheses are only permitted directly after boolean operator keywords (`not`, `and`, `or`).
			ws := i
			for ws < n && (trimmed[ws] == ' ' || trimmed[ws] == '\t' || trimmed[ws] == '\n' || trimmed[ws] == '\r') {
				ws++
			}
			if ws < n && trimmed[ws] == '(' && !ontologyExprBoolOpKeywords[ident] {
				return fmt.Errorf("expression forbids function call %q", ident)
			}
			if strings.HasPrefix(ident, ".") || strings.HasSuffix(ident, ".") || strings.Contains(ident, "..") {
				return fmt.Errorf("expression has malformed path %q", ident)
			}
			if ontologyExprKeywords[ident] {
				continue
			}
			root := ident
			if dot := strings.IndexByte(ident, '.'); dot >= 0 {
				root = ident[:dot]
			}
			if !allowedRoots[root] {
				return fmt.Errorf("expression references disallowed identifier root %q", root)
			}
			if strings.Contains(ident, "__proto__") || strings.Contains(ident, "constructor") {
				return fmt.Errorf("expression references forbidden property in %q", ident)
			}
			continue
		}

		return fmt.Errorf("expression contains unexpected character %q", string(c))
	}

	if parenDepth != 0 {
		return errors.New("expression has unclosed '('")
	}
	if bracketDepth != 0 {
		return errors.New("expression has unclosed '['")
	}
	return nil
}
