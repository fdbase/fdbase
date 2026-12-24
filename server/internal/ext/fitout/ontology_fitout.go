package fitout

import (
	"bytes"
	"encoding/json"
	"fmt"
	"path"
	"sort"
	"strings"

	"github.com/realchendahuang/fdbase/server/internal/ext/overlay"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

const (
	// DefaultOntologyFileName is the canonical archive-root ontology file name.
	DefaultOntologyFileName = "ontology.yaml"
)

// OntologyDiff reports a deterministic, side-effect-free Dry-Run Diff for Ontology
// definitions bundled in a Layer 4 Fit-Out package while auditing Layer 5 Tenant
// Overlay customizations preserved across install, upgrade, and rollback.
type OntologyDiff struct {
	Namespace                string   `json:"namespace,omitempty"`
	AddedObjects             []string `json:"added_objects"`
	UpdatedObjects           []string `json:"updated_objects"`
	RemovedObjects           []string `json:"removed_objects,omitempty"`
	AddedLinks               []string `json:"added_links,omitempty"`
	UpdatedLinks             []string `json:"updated_links,omitempty"`
	RemovedLinks             []string `json:"removed_links,omitempty"`
	AddedActions             []string `json:"added_actions"`
	UpdatedActions           []string `json:"updated_actions"`
	RemovedActions           []string `json:"removed_actions,omitempty"`
	PreservedTenantOverrides []string `json:"preserved_tenant_overrides"`
	SafeNonDestructive       bool     `json:"safe_non_destructive"`
}

// validateOntologySpecFields validates optional fitout.json ontology and evals declarations.
func validateOntologySpecFields(s *Spec) error {
	if s == nil {
		return nil
	}
	if ont := strings.TrimSpace(s.Ontology); ont != "" {
		norm, err := ValidateArchivePath(ont)
		if err != nil {
			return fmt.Errorf("%w: ontology: %v", ErrInvalidSpec, err)
		}
		s.Ontology = norm
	}
	if len(s.Evals) > 0 {
		cleaned := make([]string, 0, len(s.Evals))
		seen := make(map[string]bool, len(s.Evals))
		for _, rawPattern := range s.Evals {
			norm, err := ValidateEvalPattern(rawPattern)
			if err != nil {
				return fmt.Errorf("%w: evals: %v", ErrInvalidSpec, err)
			}
			if !seen[norm] {
				seen[norm] = true
				cleaned = append(cleaned, norm)
			}
		}
		s.Evals = cleaned
	}
	return nil
}

// ValidateEvalPattern validates a relative archive path or POSIX glob pattern in fitout.json evals.
func ValidateEvalPattern(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("%w: empty eval path pattern", ErrUnsafePath)
	}
	if strings.ContainsRune(trimmed, '\x00') || strings.ContainsRune(trimmed, '\\') {
		return "", fmt.Errorf("%w: invalid character in eval pattern %q", ErrUnsafePath, raw)
	}
	if strings.HasPrefix(trimmed, "/") {
		return "", fmt.Errorf("%w: absolute eval pattern %q is forbidden", ErrUnsafePath, raw)
	}
	if len(trimmed) >= 2 && ((trimmed[0] >= 'a' && trimmed[0] <= 'z') || (trimmed[0] >= 'A' && trimmed[0] <= 'Z')) && trimmed[1] == ':' {
		return "", fmt.Errorf("%w: drive-letter eval pattern %q is forbidden", ErrUnsafePath, raw)
	}
	trimmed = strings.TrimPrefix(trimmed, "./")
	for _, seg := range strings.Split(trimmed, "/") {
		if seg == "" || seg == "." || seg == ".." {
			return "", fmt.Errorf("%w: invalid segment %q in eval pattern %q", ErrUnsafePath, seg, raw)
		}
	}
	if _, err := path.Match(trimmed, "evals/sample.yaml"); err != nil {
		return "", fmt.Errorf("%w: malformed eval glob %q: %v", ErrInvalidSpec, raw, err)
	}
	return path.Clean(trimmed), nil
}

// ResolveArchiveOntology parses and validates the bundled fdbase.ontology/v1 schema
// (from spec.Ontology or archive-root ontology.{yaml,yml,json}) and resolves all eval
// suite file paths matching spec.Evals patterns inside an ExtractedArchive.
func ResolveArchiveOntology(extracted *ExtractedArchive, spec *Spec) (*extsdk.OntologySchema, []string, error) {
	if extracted == nil {
		return nil, nil, fmt.Errorf("%w: extracted archive is nil", ErrInvalidSpec)
	}
	var ontPath string
	if spec != nil && strings.TrimSpace(spec.Ontology) != "" {
		ontPath = strings.TrimSpace(spec.Ontology)
		if _, ok := extracted.Files[ontPath]; !ok {
			return nil, nil, fmt.Errorf("%w: declared ontology file %q not found in archive", ErrInvalidSpec, ontPath)
		}
	} else {
		for _, candidate := range []string{"ontology.yaml", "ontology.yml", "ontology.json"} {
			if _, ok := extracted.Files[candidate]; ok {
				ontPath = candidate
				break
			}
		}
	}

	var schema *extsdk.OntologySchema
	if ontPath != "" {
		parsed, err := extsdk.ParseOntology(extracted.Files[ontPath])
		if err != nil {
			return nil, nil, fmt.Errorf("%w: parse ontology %q: %v", ErrInvalidSpec, ontPath, err)
		}
		schema = parsed
	}

	evalPaths := make([]string, 0)
	if spec != nil && len(spec.Evals) > 0 {
		allFiles := make([]string, 0, len(extracted.Files))
		for p := range extracted.Files {
			allFiles = append(allFiles, p)
		}
		sort.Strings(allFiles)

		seen := make(map[string]bool)
		for _, rawPattern := range spec.Evals {
			pattern, err := ValidateEvalPattern(rawPattern)
			if err != nil {
				return nil, nil, fmt.Errorf("%w: evals: %v", ErrInvalidSpec, err)
			}
			isGlob := strings.ContainsAny(pattern, "*?[")
			matched := 0
			for _, f := range allFiles {
				ok, mErr := path.Match(pattern, f)
				if mErr != nil {
					return nil, nil, fmt.Errorf("%w: eval pattern %q: %v", ErrInvalidSpec, pattern, mErr)
				}
				if ok {
					matched++
					if !seen[f] {
						seen[f] = true
						evalPaths = append(evalPaths, f)
					}
				}
			}
			if matched == 0 {
				if isGlob {
					return nil, nil, fmt.Errorf("%w: eval glob %q matched zero files in archive", ErrInvalidSpec, pattern)
				}
				return nil, nil, fmt.Errorf("%w: declared eval file %q not found in archive", ErrInvalidSpec, pattern)
			}
		}
		sort.Strings(evalPaths)
	}

	return schema, evalPaths, nil
}

// PlanOntologyTransition computes a deterministic Dry-Run Diff between current and incoming
// OntologySchema definitions and lists all preserved L5 Tenant Overlay customizations.
// Upgrades and rollbacks are strictly non-destructive (never dropping tables or columns).
func PlanOntologyTransition(
	current *extsdk.OntologySchema,
	incoming *extsdk.OntologySchema,
	tenantOverlay map[string]any,
) *OntologyDiff {
	diff := &OntologyDiff{
		AddedObjects:             []string{},
		UpdatedObjects:           []string{},
		AddedActions:             []string{},
		UpdatedActions:           []string{},
		PreservedTenantOverrides: []string{},
		SafeNonDestructive:       true,
	}

	if incoming != nil {
		diff.Namespace = incoming.Namespace
	} else if current != nil {
		diff.Namespace = current.Namespace
	}

	curObjs := indexObjectTypes(current)
	incObjs := indexObjectTypes(incoming)
	for id, incObj := range incObjs {
		curObj, exists := curObjs[id]
		if !exists {
			diff.AddedObjects = append(diff.AddedObjects, id)
			continue
		}
		if !jsonEqual(curObj, incObj) {
			diff.UpdatedObjects = append(diff.UpdatedObjects, id)
		}
	}
	for id := range curObjs {
		if _, exists := incObjs[id]; !exists {
			diff.RemovedObjects = append(diff.RemovedObjects, id)
		}
	}

	curLinks := indexLinkTypes(current)
	incLinks := indexLinkTypes(incoming)
	for id, incLink := range incLinks {
		curLink, exists := curLinks[id]
		if !exists {
			diff.AddedLinks = append(diff.AddedLinks, id)
			continue
		}
		if !jsonEqual(curLink, incLink) {
			diff.UpdatedLinks = append(diff.UpdatedLinks, id)
		}
	}
	for id := range curLinks {
		if _, exists := incLinks[id]; !exists {
			diff.RemovedLinks = append(diff.RemovedLinks, id)
		}
	}

	curActs := indexActionTypes(current)
	incActs := indexActionTypes(incoming)
	for id, incAct := range incActs {
		curAct, exists := curActs[id]
		if !exists {
			diff.AddedActions = append(diff.AddedActions, id)
			continue
		}
		if !jsonEqual(curAct, incAct) {
			diff.UpdatedActions = append(diff.UpdatedActions, id)
		}
	}
	for id := range curActs {
		if _, exists := incActs[id]; !exists {
			diff.RemovedActions = append(diff.RemovedActions, id)
		}
	}

	sort.Strings(diff.AddedObjects)
	sort.Strings(diff.UpdatedObjects)
	sort.Strings(diff.RemovedObjects)
	sort.Strings(diff.AddedLinks)
	sort.Strings(diff.UpdatedLinks)
	sort.Strings(diff.RemovedLinks)
	sort.Strings(diff.AddedActions)
	sort.Strings(diff.UpdatedActions)
	sort.Strings(diff.RemovedActions)

	diff.PreservedTenantOverrides = extractOntologyTenantOverrides(tenantOverlay)
	return diff
}

// PlanTransitionWithOntology computes a full L4 Fit-Out TransitionPlan including structured
// OntologyDiff and unified Layer 5 Tenant Overlay preservation reporting.
func PlanTransitionWithOntology(
	currentBundle *overlay.FitoutBundle,
	incomingVersion string,
	incomingDefaults map[string]any,
	tenantOverlay map[string]any,
	assetsSummary AssetsSummary,
	currentOntology *extsdk.OntologySchema,
	incomingOntology *extsdk.OntologySchema,
) TransitionPlan {
	plan := PlanTransition(currentBundle, incomingVersion, incomingDefaults, tenantOverlay, assetsSummary)
	if currentOntology != nil || incomingOntology != nil {
		plan.OntologyDiff = PlanOntologyTransition(currentOntology, incomingOntology, tenantOverlay)
	}
	return plan
}

// ApplyTenantOntologyOverlay applies Layer 5 Tenant Overlay customizations onto a base L4
// OntologySchema without mutating base. It guarantees 100% preservation of:
//   - Customer-added custom properties under `ontology.objects.<object_id>.custom_properties`
//   - Customer-customized HITL approval rules under `ontology.actions.<action_id>.hitl`
//
// The resulting schema is re-validated via extsdk.OntologySchema.Validate() so tenant
// overlays cannot introduce unsafe expressions or break ontology invariants.
func ApplyTenantOntologyOverlay(
	base *extsdk.OntologySchema,
	tenantOverlay map[string]any,
) (*extsdk.OntologySchema, []string, error) {
	if base == nil {
		return nil, nil, fmt.Errorf("%w: base ontology schema is nil", ErrInvalidInput)
	}
	cloned, err := cloneOntologySchema(base)
	if err != nil {
		return nil, nil, fmt.Errorf("%w: clone ontology schema: %v", ErrInvalidSpec, err)
	}

	ontMap, ok := tenantOverlay["ontology"].(map[string]any)
	if !ok || len(ontMap) == 0 {
		return cloned, []string{}, nil
	}

	preserved := make([]string, 0)

	// 1. Preserve tenant-added custom properties on ObjectTypes.
	if objOverrides, ok := ontMap["objects"].(map[string]any); ok {
		objIdx := make(map[string]int, len(cloned.ObjectTypes))
		for i, o := range cloned.ObjectTypes {
			objIdx[o.ID] = i
		}
		objIDs := sortedMapKeys(objOverrides)
		for _, objID := range objIDs {
			idx, exists := objIdx[objID]
			if !exists {
				continue
			}
			cfg, ok := objOverrides[objID].(map[string]any)
			if !ok {
				continue
			}
			customPropsRaw, ok := cfg["custom_properties"].(map[string]any)
			if !ok || len(customPropsRaw) == 0 {
				continue
			}
			existingProps := make(map[string]int, len(cloned.ObjectTypes[idx].Properties))
			for pi, p := range cloned.ObjectTypes[idx].Properties {
				existingProps[p.Key] = pi
			}
			for _, propKey := range sortedMapKeys(customPropsRaw) {
				propVal := customPropsRaw[propKey]
				if propVal == nil {
					continue
				}
				rawBytes, mErr := json.Marshal(propVal)
				if mErr != nil {
					return nil, nil, fmt.Errorf("%w: marshal custom property %s.%s: %v", ErrInvalidSpec, objID, propKey, mErr)
				}
				dec := json.NewDecoder(bytes.NewReader(rawBytes))
				dec.DisallowUnknownFields()
				var propDef extsdk.PropertyDef
				if uErr := dec.Decode(&propDef); uErr != nil {
					return nil, nil, fmt.Errorf("%w: parse custom property %s.%s: %v", ErrInvalidSpec, objID, propKey, uErr)
				}
				if strings.TrimSpace(propDef.Key) == "" {
					propDef.Key = propKey
				} else if propDef.Key != propKey {
					return nil, nil, fmt.Errorf("%w: custom property %s.%s key mismatch %q", ErrInvalidSpec, objID, propKey, propDef.Key)
				}
				if _, already := existingProps[propDef.Key]; already {
					return nil, nil, fmt.Errorf("%w: tenant overlay cannot overwrite base L4 property %s.%s", ErrInvalidSpec, objID, propDef.Key)
				}
				cloned.ObjectTypes[idx].Properties = append(cloned.ObjectTypes[idx].Properties, propDef)
				existingProps[propDef.Key] = len(cloned.ObjectTypes[idx].Properties) - 1
				preserved = append(preserved, fmt.Sprintf("ontology.objects.%s.custom_properties.%s", objID, propDef.Key))
			}
		}
	}

	// 2. Preserve tenant-customized HITL approval thresholds and approver roles on ActionTypes.
	if actOverrides, ok := ontMap["actions"].(map[string]any); ok {
		actIdx := make(map[string]int, len(cloned.ActionTypes))
		for i, a := range cloned.ActionTypes {
			actIdx[a.ID] = i
		}
		for _, actID := range sortedMapKeys(actOverrides) {
			idx, exists := actIdx[actID]
			if !exists {
				continue
			}
			cfg, ok := actOverrides[actID].(map[string]any)
			if !ok {
				return nil, nil, fmt.Errorf("%w: ontology.actions.%s must be an object", ErrInvalidSpec, actID)
			}
			hitlVal, hasHitl := cfg["hitl"]
			if !hasHitl || hitlVal == nil {
				continue
			}
			hitlRaw, ok := hitlVal.(map[string]any)
			if !ok {
				return nil, nil, fmt.Errorf("%w: ontology.actions.%s.hitl must be an object", ErrInvalidSpec, actID)
			}
			if len(hitlRaw) == 0 {
				continue
			}
			baseAlwaysRequire := cloned.ActionTypes[idx].HITL != nil && cloned.ActionTypes[idx].HITL.AlwaysRequire
			if cloned.ActionTypes[idx].HITL == nil {
				cloned.ActionTypes[idx].HITL = &extsdk.ActionHITLDef{}
			}
			for _, fieldName := range sortedMapKeys(hitlRaw) {
				v := hitlRaw[fieldName]
				switch fieldName {
				case "alwaysRequire":
					b, ok := v.(bool)
					if !ok {
						return nil, nil, fmt.Errorf("%w: ontology.actions.%s.hitl.alwaysRequire must be boolean", ErrInvalidSpec, actID)
					}
					if baseAlwaysRequire && !b {
						return nil, nil, fmt.Errorf("%w: tenant overlay cannot disable mandatory base alwaysRequire HITL on action %q", ErrInvalidSpec, actID)
					}
					cloned.ActionTypes[idx].HITL.AlwaysRequire = b
					preserved = append(preserved, fmt.Sprintf("ontology.actions.%s.hitl.alwaysRequire", actID))
				case "requireApprovalWhen":
					s, ok := v.(string)
					if !ok {
						return nil, nil, fmt.Errorf("%w: ontology.actions.%s.hitl.requireApprovalWhen must be string", ErrInvalidSpec, actID)
					}
					cloned.ActionTypes[idx].HITL.RequireApprovalWhen = s
					preserved = append(preserved, fmt.Sprintf("ontology.actions.%s.hitl.requireApprovalWhen", actID))
				case "approverRoles":
					roles, ok := toStringSlice(v)
					if !ok {
						return nil, nil, fmt.Errorf("%w: ontology.actions.%s.hitl.approverRoles must be string array", ErrInvalidSpec, actID)
					}
					cloned.ActionTypes[idx].HITL.ApproverRoles = roles
					preserved = append(preserved, fmt.Sprintf("ontology.actions.%s.hitl.approverRoles", actID))
				default:
					return nil, nil, fmt.Errorf("%w: unknown HITL override field %q on action %q", ErrInvalidSpec, fieldName, actID)
				}
			}
		}
	}

	sort.Strings(preserved)
	if err := cloned.Validate(); err != nil {
		return nil, nil, fmt.Errorf("%w: merged tenant ontology overlay failed validation: %v", ErrInvalidSpec, err)
	}
	return cloned, preserved, nil
}

func extractOntologyTenantOverrides(tenantOverlay map[string]any) []string {
	if len(tenantOverlay) == 0 {
		return []string{}
	}
	all := overlay.ComputeOverriddenKeys(tenantOverlay)
	out := make([]string, 0, len(all))
	for _, k := range all {
		if k == "ontology" || strings.HasPrefix(k, "ontology.") {
			out = append(out, k)
		}
	}
	sort.Strings(out)
	return out
}

func indexObjectTypes(s *extsdk.OntologySchema) map[string]extsdk.ObjectTypeDef {
	if s == nil {
		return nil
	}
	m := make(map[string]extsdk.ObjectTypeDef, len(s.ObjectTypes))
	for _, o := range s.ObjectTypes {
		m[o.ID] = o
	}
	return m
}

func indexLinkTypes(s *extsdk.OntologySchema) map[string]extsdk.LinkTypeDef {
	if s == nil {
		return nil
	}
	m := make(map[string]extsdk.LinkTypeDef, len(s.LinkTypes))
	for _, l := range s.LinkTypes {
		m[l.ID] = l
	}
	return m
}

func indexActionTypes(s *extsdk.OntologySchema) map[string]extsdk.ActionTypeDef {
	if s == nil {
		return nil
	}
	m := make(map[string]extsdk.ActionTypeDef, len(s.ActionTypes))
	for _, a := range s.ActionTypes {
		m[a.ID] = a
	}
	return m
}

func cloneOntologySchema(s *extsdk.OntologySchema) (*extsdk.OntologySchema, error) {
	raw, err := json.Marshal(s)
	if err != nil {
		return nil, err
	}
	var out extsdk.OntologySchema
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

func sortedMapKeys(m map[string]any) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func toStringSlice(v any) ([]string, bool) {
	switch tv := v.(type) {
	case []string:
		cp := make([]string, len(tv))
		copy(cp, tv)
		return cp, true
	case []any:
		out := make([]string, 0, len(tv))
		for _, item := range tv {
			s, ok := item.(string)
			if !ok {
				return nil, false
			}
			out = append(out, s)
		}
		return out, true
	default:
		return nil, false
	}
}
