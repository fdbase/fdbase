package ontology

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// TableFieldDescriptor describes a single column from a native table for implicit ObjectType projection.
type TableFieldDescriptor struct {
	FieldKey  string         `json:"field_key"`
	Name      string         `json:"name"`
	Type      string         `json:"type"`
	Indexed   bool           `json:"indexed,omitempty"`
	Sensitive bool           `json:"sensitive,omitempty"`
	Options   map[string]any `json:"options,omitempty"`
}

// TableSchemaDescriptor carries full table metadata & columns needed to maintain an implicit
// Ontology ObjectType projection without importing internal/modules/tables.
type TableSchemaDescriptor struct {
	TableID     string                 `json:"table_id"`
	TableSlug   string                 `json:"table_slug"`
	TableName   string                 `json:"table_name"`
	Description string                 `json:"description,omitempty"`
	SpaceID     string                 `json:"space_id"`
	SpaceSlug   string                 `json:"space_slug,omitempty"`
	OrgID       string                 `json:"org_id,omitempty"`
	Fields      []TableFieldDescriptor `json:"fields"`
}

// TableSchemaDescriber is an optional extension of NativeTableBackend enabling full-schema
// synchronization on EventBaseFieldSchemaChanged.
type TableSchemaDescriber interface {
	DescribeTableSchema(ctx context.Context, spaceID, tableSlug string) (*TableSchemaDescriptor, error)
}

// ImplicitObjectTypeURI formats the canonical implicit projection URI `ontology://<space>/<table_slug>`.
func ImplicitObjectTypeURI(spaceSlug, tableSlug string) string {
	ns := normalizeImplicitOntologyIdent(spaceSlug, "tables")
	objID := normalizeImplicitOntologyIdent(tableSlug, "table")
	return extsdk.OntologyURIScheme + ns + "/" + objID
}

// ImplicitNamespaceForSpace returns the valid Ontology namespace identifier for implicit table projections
// inside a Space (preserving `ontology://<space>/<table_slug>` semantics).
func ImplicitNamespaceForSpace(spaceSlug string) string {
	return normalizeImplicitOntologyIdent(spaceSlug, "tables")
}

func normalizeImplicitOntologyIdent(raw, fallback string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	if s == "" {
		return fallback
	}
	var sb strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '_' {
			sb.WriteRune(r)
		} else {
			sb.WriteByte('_')
		}
		if sb.Len() >= 60 {
			break
		}
	}
	out := strings.Trim(sb.String(), "_")
	if out == "" {
		return fallback
	}
	if out[0] < 'a' || out[0] > 'z' {
		out = "t_" + out
	}
	if len(out) > 64 {
		out = out[:64]
	}
	if !extsdk.IsValidOntologyIdent(out) {
		return fallback
	}
	return out
}

func mapTableFieldTypeToOntologyPropType(fieldType string) extsdk.PropertyType {
	switch strings.ToLower(strings.TrimSpace(fieldType)) {
	case "number":
		return extsdk.PropTypeNumber
	case "auto_number", "integer":
		return extsdk.PropTypeInteger
	case "currency":
		return extsdk.PropTypeCurrency
	case "percent":
		return extsdk.PropTypePercent
	case "checkbox", "boolean":
		return extsdk.PropTypeBoolean
	case "date":
		return extsdk.PropTypeDate
	case "datetime":
		return extsdk.PropTypeDateTime
	case "single_select", "select":
		return extsdk.PropTypeSingleSelect
	case "multi_select":
		return extsdk.PropTypeMultiSelect
	case "formula", "lookup", "rollup":
		return extsdk.PropTypeFormula
	case "link", "relation":
		return extsdk.PropTypeObjectRef
	case "url", "attachment":
		return extsdk.PropTypeURI
	case "json":
		return extsdk.PropTypeJSON
	default:
		return extsdk.PropTypeText
	}
}

func buildImplicitObjectTypeFromDescriptor(desc *TableSchemaDescriptor) extsdk.ObjectTypeDef {
	objID := normalizeImplicitOntologyIdent(desc.TableSlug, "table")
	props := make([]extsdk.PropertyDef, 0, len(desc.Fields)+1)
	seen := make(map[string]struct{}, len(desc.Fields)+1)
	titleProp := ""

	for _, f := range desc.Fields {
		key := strings.TrimSpace(f.FieldKey)
		if key == "" || !extsdk.IsValidOntologyIdent(key) {
			continue
		}
		if _, dup := seen[key]; dup {
			continue
		}
		seen[key] = struct{}{}
		if titleProp == "" && !f.Sensitive {
			titleProp = key
		}
		sens := extsdk.SensitivityInternal
		if f.Sensitive {
			sens = extsdk.SensitivityRestricted
		}
		prop := extsdk.PropertyDef{
			Key:         key,
			Type:        mapTableFieldTypeToOntologyPropType(f.Type),
			Indexed:     f.Indexed,
			Sensitivity: sens,
		}
		if name := strings.TrimSpace(f.Name); name != "" {
			prop.DisplayName = map[string]string{"en": name, "zh-CN": name}
		}
		props = append(props, prop)
	}

	if len(props) == 0 {
		props = append(props, extsdk.PropertyDef{
			Key:  "id",
			Type: extsdk.PropTypeText,
		})
	}
	if titleProp == "" {
		titleProp = props[0].Key
	}

	displayName := strings.TrimSpace(desc.TableName)
	if displayName == "" {
		displayName = desc.TableSlug
	}
	return extsdk.ObjectTypeDef{
		ID:            objID,
		DisplayName:   map[string]string{"en": displayName, "zh-CN": displayName},
		Description:   strings.TrimSpace(desc.Description),
		Backing:       extsdk.BackingSourceDef{Kind: extsdk.BackingKindNativeTable, TableSlug: desc.TableSlug},
		PrimaryKey:    titleProp,
		TitleProperty: titleProp,
		Properties:    props,
	}
}

// EventBus returns the EventBus attached to the Ontology Service, or nil if unset.
func (s *Service) EventBus() drivers.EventBus {
	if s == nil {
		return nil
	}
	return s.eventBus
}

// SyncImplicitTableObjectType upserts an implicit ObjectType (`ontology://<space>/<table_slug>`)
// into the space's implicit Ontology schema while preserving all human L5 RFC 7396 Overlays.
func (s *Service) SyncImplicitTableObjectType(
	ctx context.Context,
	desc TableSchemaDescriptor,
	actorID string,
) (*OntologyRecord, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	spaceID := strings.TrimSpace(desc.SpaceID)
	tableSlug := strings.TrimSpace(desc.TableSlug)
	if spaceID == "" || tableSlug == "" {
		return nil, fmt.Errorf("%w: space_id and table_slug are required", ErrInvalidInput)
	}

	orgID := strings.TrimSpace(desc.OrgID)
	spaceSlug := strings.TrimSpace(desc.SpaceSlug)
	if orgID == "" || spaceSlug == "" {
		_, _, spaces, _ := s.getGovBridges()
		if spaces != nil {
			if sl, oid, err := spaces.ResolveSpaceSlug(ctx, spaceID); err == nil {
				if spaceSlug == "" {
					spaceSlug = sl
				}
				if orgID == "" {
					orgID = oid
				}
			}
		}
	}
	if orgID == "" {
		return nil, fmt.Errorf("%w: org_id is required for implicit ontology projection", ErrInvalidInput)
	}

	ns := ImplicitNamespaceForSpace(spaceSlug)
	newObj := buildImplicitObjectTypeFromDescriptor(&desc)

	var baseSchema *extsdk.OntologySchema
	existing, err := s.GetSchema(ctx, spaceID, ns)
	if err == nil && existing != nil {
		cp := existing.BaseSchema
		cp.ObjectTypes = append([]extsdk.ObjectTypeDef(nil), existing.BaseSchema.ObjectTypes...)
		replaced := false
		for i := range cp.ObjectTypes {
			if cp.ObjectTypes[i].ID == newObj.ID ||
				(cp.ObjectTypes[i].Backing.Kind == extsdk.BackingKindNativeTable && cp.ObjectTypes[i].Backing.TableSlug == tableSlug) {
				// Preserve any base-level policies/interfaces already attached to this ObjectType.
				newObj.Policies = cp.ObjectTypes[i].Policies
				newObj.Implements = cp.ObjectTypes[i].Implements
				newObj.InterfaceMappings = cp.ObjectTypes[i].InterfaceMappings
				cp.ObjectTypes[i] = newObj
				replaced = true
				break
			}
		}
		if !replaced {
			cp.ObjectTypes = append(cp.ObjectTypes, newObj)
		}
		baseSchema = &cp
	} else if err != nil && !errors.Is(err, ErrNotFound) {
		return nil, err
	} else {
		baseSchema = &extsdk.OntologySchema{
			SchemaVersion: extsdk.OntologySchemaVersionV1,
			Namespace:     ns,
			Description:   "Auto-projected implicit ObjectTypes for Space multi-dimensional tables",
			ObjectTypes:   []extsdk.ObjectTypeDef{newObj},
		}
	}

	rec, _, err := s.UpsertSchema(ctx, orgID, spaceID, spaceSlug, actorID, baseSchema)
	if err != nil {
		return nil, err
	}
	return rec, nil
}

// HandleTableFieldSchemaChanged processes `extsdk.EventBaseFieldSchemaChanged` CloudEvents to
// automatically maintain implicit `ontology://<space>/<table_slug>` ObjectType projections
// without overwriting any human L5 RFC 7396 Tenant Overlays.
func (s *Service) HandleTableFieldSchemaChanged(ctx context.Context, evt drivers.Event) error {
	if s == nil || s.pool == nil {
		return nil
	}
	var payload extsdk.BaseFieldSchemaChangedPayload
	if err := json.Unmarshal(evt.Data, &payload); err != nil {
		return nil
	}
	spaceID := strings.TrimSpace(payload.SpaceID)
	if spaceID == "" {
		spaceID = strings.TrimSpace(evt.SpaceID)
	}
	tableSlug := strings.TrimSpace(payload.TableSlug)
	if spaceID == "" || tableSlug == "" {
		return nil
	}
	orgID := strings.TrimSpace(evt.OrgID)
	spaceSlug := strings.TrimSpace(payload.SpaceSlug)

	// Prefer full table schema inspection via optional TableSchemaDescriber when mounted.
	nativeTbl, _, _, _, _ := s.getBackends()
	if describer, ok := nativeTbl.(TableSchemaDescriber); ok && describer != nil {
		if desc, err := describer.DescribeTableSchema(ctx, spaceID, tableSlug); err == nil && desc != nil {
			if desc.OrgID == "" {
				desc.OrgID = orgID
			}
			if desc.SpaceSlug == "" {
				desc.SpaceSlug = spaceSlug
			}
			_, syncErr := s.SyncImplicitTableObjectType(ctx, *desc, payload.ActorID)
			return syncErr
		}
	}

	// Incremental fallback when TableSchemaDescriber is not attached (e.g. standalone ontology mode).
	if orgID == "" || spaceSlug == "" {
		_, _, spaces, _ := s.getGovBridges()
		if spaces != nil {
			if sl, oid, err := spaces.ResolveSpaceSlug(ctx, spaceID); err == nil {
				if spaceSlug == "" {
					spaceSlug = sl
				}
				if orgID == "" {
					orgID = oid
				}
			}
		}
	}
	if orgID == "" {
		return nil
	}

	ns := ImplicitNamespaceForSpace(spaceSlug)
	objID := normalizeImplicitOntologyIdent(tableSlug, "table")
	fieldKey := strings.TrimSpace(payload.FieldKey)
	action := strings.ToLower(strings.TrimSpace(payload.Action))

	var props []extsdk.PropertyDef
	existing, err := s.GetSchema(ctx, spaceID, ns)
	if err == nil && existing != nil {
		for _, ot := range existing.BaseSchema.ObjectTypes {
			if ot.ID == objID || (ot.Backing.Kind == extsdk.BackingKindNativeTable && ot.Backing.TableSlug == tableSlug) {
				props = append(props, ot.Properties...)
				break
			}
		}
	}

	if fieldKey != "" && extsdk.IsValidOntologyIdent(fieldKey) {
		switch action {
		case "deleted":
			filtered := make([]extsdk.PropertyDef, 0, len(props))
			for _, p := range props {
				if p.Key != fieldKey {
					filtered = append(filtered, p)
				}
			}
			props = filtered
		default:
			newProp := extsdk.PropertyDef{
				Key:         fieldKey,
				Type:        mapTableFieldTypeToOntologyPropType(payload.FieldType),
				Sensitivity: extsdk.SensitivityInternal,
			}
			found := false
			for i := range props {
				if props[i].Key == fieldKey {
					props[i].Type = newProp.Type
					found = true
					break
				}
			}
			if !found {
				props = append(props, newProp)
			}
		}
	}

	fields := make([]TableFieldDescriptor, 0, len(props))
	for _, p := range props {
		name := p.Key
		if en, ok := p.DisplayName["en"]; ok && en != "" {
			name = en
		}
		fields = append(fields, TableFieldDescriptor{
			FieldKey:  p.Key,
			Name:      name,
			Type:      string(p.Type),
			Indexed:   p.Indexed,
			Sensitive: p.Sensitivity == extsdk.SensitivityRestricted || p.Sensitivity == extsdk.SensitivityConfidential,
		})
	}
	_, syncErr := s.SyncImplicitTableObjectType(ctx, TableSchemaDescriptor{
		TableID:   payload.TableID,
		TableSlug: tableSlug,
		TableName: tableSlug,
		SpaceID:   spaceID,
		SpaceSlug: spaceSlug,
		OrgID:     orgID,
		Fields:    fields,
	}, payload.ActorID)
	return syncErr
}
