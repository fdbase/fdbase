package evalkit

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/expr-lang/expr"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// RunOptions configures how an EvalSuite file is loaded and executed.
type RunOptions struct {
	OntologyPathOverride string
}

// CaseReport captures the deterministic outcome of a single EvalCase.
type CaseReport struct {
	ID          string   `json:"id"`
	Description string   `json:"description,omitempty"`
	Category    string   `json:"category,omitempty"`
	Passed      bool     `json:"passed"`
	Status      string   `json:"status"`
	DurationMS  int64    `json:"duration_ms"`
	Failures    []string `json:"failures,omitempty"`
}

// SuiteReport summarizes the execution of one `fdbase.eval/v1` suite.
type SuiteReport struct {
	SchemaVersion     string       `json:"schema_version"`
	SuiteName         string       `json:"suite_name"`
	SuitePath         string       `json:"suite_path,omitempty"`
	OntologyNamespace string       `json:"ontology_namespace"`
	Total             int          `json:"total"`
	Passed            int          `json:"passed"`
	Failed            int          `json:"failed"`
	AllPassed         bool         `json:"all_passed"`
	DurationMS        int64        `json:"duration_ms"`
	Cases             []CaseReport `json:"cases"`
}

// RunSuiteFile reads, validates, and executes an eval suite file against its ontology schema.
func RunSuiteFile(suitePath string, opts RunOptions) (*SuiteReport, error) {
	rawSuite, err := readBoundedFile(suitePath, MaxEvalSuiteRawBytes)
	if err != nil {
		return nil, fmt.Errorf("read eval suite %q: %w", suitePath, err)
	}
	suite, err := ParseSuite(rawSuite)
	if err != nil {
		return nil, fmt.Errorf("parse eval suite %q: %w", suitePath, err)
	}

	ontPath := strings.TrimSpace(opts.OntologyPathOverride)
	if ontPath == "" {
		if strings.TrimSpace(suite.Ontology) == "" {
			return nil, fmt.Errorf("eval suite %q must declare ontology path or pass --ontology", suitePath)
		}
		if filepath.IsAbs(suite.Ontology) {
			ontPath = suite.Ontology
		} else {
			ontPath = filepath.Join(filepath.Dir(suitePath), suite.Ontology)
		}
	}
	rawOnt, err := readBoundedFile(ontPath, extsdk.MaxOntologyRawBytes)
	if err != nil {
		return nil, fmt.Errorf("read ontology %q: %w", ontPath, err)
	}
	schema, err := extsdk.ParseOntology(rawOnt)
	if err != nil {
		return nil, fmt.Errorf("validate ontology %q: %w", ontPath, err)
	}

	rep, err := RunSuite(suite, schema)
	if err != nil {
		return nil, err
	}
	rep.SuitePath = suitePath
	return rep, nil
}

func readBoundedFile(path string, maxBytes int64) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("%q is not a regular file", path)
	}
	if info.Size() > maxBytes {
		return nil, fmt.Errorf("file %q size %d exceeds max %d bytes", path, info.Size(), maxBytes)
	}
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, fmt.Errorf("file %q exceeds max %d bytes", path, maxBytes)
	}
	return data, nil
}

// RunSuite executes all cases in suite inside fresh, deterministic per-case sandboxes.
func RunSuite(suite *EvalSuite, schema *extsdk.OntologySchema) (*SuiteReport, error) {
	if suite == nil {
		return nil, errors.New("evalkit: suite is nil")
	}
	if err := suite.Validate(); err != nil {
		return nil, err
	}
	if schema == nil {
		return nil, errors.New("evalkit: ontology schema is nil")
	}
	if err := schema.Validate(); err != nil {
		return nil, fmt.Errorf("evalkit: invalid ontology schema: %w", err)
	}

	started := time.Now()
	rep := &SuiteReport{
		SchemaVersion:     SchemaVersionV1,
		SuiteName:         suite.Name,
		OntologyNamespace: schema.Namespace,
		Total:             len(suite.Cases),
		Cases:             make([]CaseReport, 0, len(suite.Cases)),
	}

	for _, tc := range suite.Cases {
		cStart := time.Now()
		sb := newSandbox(schema, suite.Fixtures)
		principal := suite.Principals[tc.Principal]
		cr := sb.runCase(tc, principal)
		cr.DurationMS = time.Since(cStart).Milliseconds()
		if cr.Passed {
			rep.Passed++
		} else {
			rep.Failed++
		}
		rep.Cases = append(rep.Cases, cr)
	}

	rep.AllPassed = rep.Failed == 0
	rep.DurationMS = time.Since(started).Milliseconds()
	return rep, nil
}

type sandbox struct {
	schema     *extsdk.OntologySchema
	objDefs    map[string]extsdk.ObjectTypeDef
	linkDefs   map[string]extsdk.LinkTypeDef
	actionDefs map[string]extsdk.ActionTypeDef
	objects    map[string][]map[string]any
	links      map[string][]LinkFixture
}

func newSandbox(schema *extsdk.OntologySchema, fixtures FixtureSet) *sandbox {
	sb := &sandbox{
		schema:     schema,
		objDefs:    make(map[string]extsdk.ObjectTypeDef, len(schema.ObjectTypes)),
		linkDefs:   make(map[string]extsdk.LinkTypeDef, len(schema.LinkTypes)),
		actionDefs: make(map[string]extsdk.ActionTypeDef, len(schema.ActionTypes)),
		objects:    make(map[string][]map[string]any, len(fixtures.Objects)),
		links:      make(map[string][]LinkFixture, len(fixtures.Links)),
	}
	for _, o := range schema.ObjectTypes {
		sb.objDefs[o.ID] = o
	}
	for _, l := range schema.LinkTypes {
		sb.linkDefs[l.ID] = l
	}
	for _, a := range schema.ActionTypes {
		sb.actionDefs[a.ID] = a
	}
	for objType, rows := range fixtures.Objects {
		clonedRows := make([]map[string]any, 0, len(rows))
		for _, r := range rows {
			clonedRows = append(clonedRows, cloneMap(r))
		}
		sb.objects[objType] = clonedRows
	}
	for lt, edges := range fixtures.Links {
		cp := make([]LinkFixture, len(edges))
		copy(cp, edges)
		sb.links[lt] = cp
	}
	return sb
}

type callOutcome struct {
	Status          string
	Items           []map[string]any
	Item            map[string]any
	MutatedObject   map[string]any
	ErrorMessage    string
	HITLTriggered   bool
	ApprovalID      string
	ApproverRoles   []string
	Writebacks      []map[string]any
	EmittedEvents   []string
	DeniedSensitive []deniedSecret
	TargetObjDef    *extsdk.ObjectTypeDef
}

type deniedSecret struct {
	Property  string
	MaskValue any
	RawValue  any
}

func (sb *sandbox) runCase(tc EvalCase, principal PrincipalFixture) CaseReport {
	var out callOutcome
	switch tc.Call.Kind {
	case "query_objects":
		out = sb.execQueryObjects(tc.Call, principal)
	case "get_object":
		out = sb.execGetObject(tc.Call, principal)
	case "traverse_link":
		out = sb.execTraverseLink(tc.Call, principal)
	case "execute_action":
		out = sb.execAction(tc.ID, tc.Call, principal)
	default:
		out = callOutcome{Status: "error", ErrorMessage: fmt.Sprintf("unsupported call kind %q", tc.Call.Kind)}
	}

	failures := evaluateExpectations(tc.Expect, out)
	return CaseReport{
		ID:          tc.ID,
		Description: tc.Description,
		Category:    inferCategory(tc),
		Passed:      len(failures) == 0,
		Status:      out.Status,
		Failures:    failures,
	}
}

func inferCategory(tc EvalCase) string {
	if strings.TrimSpace(tc.Category) != "" {
		return tc.Category
	}
	switch {
	case len(tc.Expect.MaskedFields) > 0 || len(tc.Expect.ForbiddenValues) > 0 || tc.Expect.Status == "forbidden":
		return "security"
	case tc.Expect.Status == "pending_approval" || (tc.Expect.HITLTriggered != nil && *tc.Expect.HITLTriggered):
		return "hitl"
	case tc.Expect.Status == "validation_error":
		return "validation"
	case tc.Call.Kind == "traverse_link" || len(tc.Call.Include) > 0:
		return "traversal"
	default:
		return "read"
	}
}

func (sb *sandbox) execQueryObjects(call EvalCall, p PrincipalFixture) callOutcome {
	objDef, ok := sb.objDefs[call.ObjectType]
	if !ok {
		return callOutcome{Status: "not_found", ErrorMessage: fmt.Sprintf("unknown objectType %q", call.ObjectType)}
	}
	rows := sb.objects[call.ObjectType]
	matched := make([]map[string]any, 0)
	var deniedAll []deniedSecret

	for _, rawRow := range rows {
		if !sb.passesOSP(objDef, p, rawRow) {
			continue
		}
		if !matchesWhere(rawRow, call.Where) {
			continue
		}
		sanitized, denied := sb.applyPSP(objDef, p, rawRow)
		deniedAll = append(deniedAll, denied...)

		// Resolve requested LinkType includes (strictly enforcing target OSP + PSP!).
		for _, linkID := range call.Include {
			linked, linkDenied := sb.traverseFromRow(objDef, rawRow, linkID, p)
			deniedAll = append(deniedAll, linkDenied...)
			sanitized[linkID] = linked
		}
		matched = append(matched, sanitized)
		if call.Limit > 0 && len(matched) >= call.Limit {
			break
		}
	}

	var first map[string]any
	if len(matched) > 0 {
		first = matched[0]
	}
	return callOutcome{
		Status:          "ok",
		Items:           matched,
		Item:            first,
		DeniedSensitive: deniedAll,
		TargetObjDef:    &objDef,
	}
}

func (sb *sandbox) execGetObject(call EvalCall, p PrincipalFixture) callOutcome {
	objDef, ok := sb.objDefs[call.ObjectType]
	if !ok {
		return callOutcome{Status: "not_found", ErrorMessage: fmt.Sprintf("unknown objectType %q", call.ObjectType)}
	}
	rawRow := sb.findObjectByID(objDef, call.ID)
	if rawRow == nil {
		return callOutcome{Status: "not_found", ErrorMessage: fmt.Sprintf("%s %q not found", call.ObjectType, call.ID)}
	}
	if !sb.passesOSP(objDef, p, rawRow) {
		return callOutcome{Status: "forbidden", ErrorMessage: fmt.Sprintf("OSP policy denied access to %s %q", call.ObjectType, call.ID)}
	}
	sanitized, denied := sb.applyPSP(objDef, p, rawRow)
	for _, linkID := range call.Include {
		linked, linkDenied := sb.traverseFromRow(objDef, rawRow, linkID, p)
		denied = append(denied, linkDenied...)
		sanitized[linkID] = linked
	}
	return callOutcome{
		Status:          "ok",
		Item:            sanitized,
		Items:           []map[string]any{sanitized},
		DeniedSensitive: denied,
		TargetObjDef:    &objDef,
	}
}

func (sb *sandbox) execTraverseLink(call EvalCall, p PrincipalFixture) callOutcome {
	fromDef, ok := sb.objDefs[call.FromObjectType]
	if !ok {
		return callOutcome{Status: "not_found", ErrorMessage: fmt.Sprintf("unknown fromObjectType %q", call.FromObjectType)}
	}
	linkDef, ok := sb.linkDefs[call.LinkType]
	if !ok {
		return callOutcome{Status: "not_found", ErrorMessage: fmt.Sprintf("unknown linkType %q", call.LinkType)}
	}
	srcRow := sb.findObjectByID(fromDef, call.FromID)
	if srcRow == nil {
		return callOutcome{Status: "not_found", ErrorMessage: fmt.Sprintf("%s %q not found", call.FromObjectType, call.FromID)}
	}
	if !sb.passesOSP(fromDef, p, srcRow) {
		return callOutcome{Status: "forbidden", ErrorMessage: fmt.Sprintf("OSP policy denied source %s %q", call.FromObjectType, call.FromID)}
	}

	targetType := linkDef.To
	if linkDef.To == call.FromObjectType && linkDef.From != call.FromObjectType {
		targetType = linkDef.From
	}
	targetDef := sb.objDefs[targetType]
	items, denied := sb.traverseFromRow(fromDef, srcRow, call.LinkType, p)
	var first map[string]any
	if len(items) > 0 {
		first = items[0]
	}
	return callOutcome{
		Status:          "ok",
		Items:           items,
		Item:            first,
		DeniedSensitive: denied,
		TargetObjDef:    &targetDef,
	}
}

func (sb *sandbox) traverseFromRow(fromDef extsdk.ObjectTypeDef, srcRow map[string]any, linkID string, p PrincipalFixture) ([]map[string]any, []deniedSecret) {
	linkDef, ok := sb.linkDefs[linkID]
	if !ok {
		return []map[string]any{}, nil
	}
	reverse := false
	targetType := linkDef.To
	if linkDef.From != fromDef.ID {
		if linkDef.To == fromDef.ID {
			reverse = true
			targetType = linkDef.From
		} else {
			return []map[string]any{}, nil
		}
	}
	targetDef, ok := sb.objDefs[targetType]
	if !ok {
		return []map[string]any{}, nil
	}

	out := make([]map[string]any, 0)
	var deniedAll []deniedSecret

	if linkDef.Storage == extsdk.LinkStorageLinkTable {
		srcID := objectPrimaryKeyValue(fromDef, srcRow)
		targetIDs := make(map[string]bool)
		for _, edge := range sb.links[linkID] {
			if !reverse && edge.From == srcID {
				targetIDs[edge.To] = true
			} else if reverse && edge.To == srcID {
				targetIDs[edge.From] = true
			}
		}
		for _, cand := range sb.objects[targetType] {
			if !targetIDs[objectPrimaryKeyValue(targetDef, cand)] {
				continue
			}
			if !sb.passesOSP(targetDef, p, cand) {
				continue
			}
			sanitized, denied := sb.applyPSP(targetDef, p, cand)
			deniedAll = append(deniedAll, denied...)
			out = append(out, sanitized)
		}
		return out, deniedAll
	}

	if linkDef.Join == nil {
		return out, deniedAll
	}
	srcProp := linkDef.Join.FromProperty
	dstProp := linkDef.Join.ToProperty
	if reverse {
		srcProp, dstProp = dstProp, srcProp
	}
	srcVal, exists := srcRow[srcProp]
	if !exists || srcVal == nil {
		return out, deniedAll
	}
	for _, cand := range sb.objects[targetType] {
		if !valuesEqual(cand[dstProp], srcVal) {
			continue
		}
		if !sb.passesOSP(targetDef, p, cand) {
			continue
		}
		sanitized, denied := sb.applyPSP(targetDef, p, cand)
		deniedAll = append(deniedAll, denied...)
		out = append(out, sanitized)
	}
	return out, deniedAll
}

func (sb *sandbox) execAction(caseID string, call EvalCall, p PrincipalFixture) callOutcome {
	actDef, ok := sb.actionDefs[call.ActionType]
	if !ok {
		return callOutcome{Status: "not_found", ErrorMessage: fmt.Sprintf("unknown actionType %q", call.ActionType)}
	}

	params := cloneMap(call.Params)
	targetMap := make(map[string]any)
	targetRefs := make(map[string]struct {
		objDef extsdk.ObjectTypeDef
		row    map[string]any
	})

	// 1. Validate required parameters & resolve object_ref targets with OSP enforcement.
	for _, paramDef := range actDef.Parameters {
		val, exists := params[paramDef.Name]
		if !exists || val == nil {
			if paramDef.Default != nil {
				params[paramDef.Name] = paramDef.Default
				val = paramDef.Default
				exists = true
			} else if paramDef.Required {
				return callOutcome{
					Status:       "validation_error",
					ErrorMessage: fmt.Sprintf("missing required parameter %q", paramDef.Name),
				}
			}
		}
		if exists && paramDef.Type == extsdk.ActionParamObjectRef {
			refID := fmt.Sprint(val)
			objDef, ok := sb.objDefs[paramDef.ObjectType]
			if !ok {
				return callOutcome{Status: "not_found", ErrorMessage: fmt.Sprintf("unknown target objectType %q", paramDef.ObjectType)}
			}
			row := sb.findObjectByID(objDef, refID)
			if row == nil {
				return callOutcome{Status: "not_found", ErrorMessage: fmt.Sprintf("target %s %q not found", paramDef.ObjectType, refID)}
			}
			if !sb.passesOSP(objDef, p, row) {
				return callOutcome{Status: "forbidden", ErrorMessage: fmt.Sprintf("OSP denied action target %s %q", paramDef.ObjectType, refID)}
			}
			targetMap[paramDef.Name] = cloneMap(row)
			targetRefs[paramDef.Name] = struct {
				objDef extsdk.ObjectTypeDef
				row    map[string]any
			}{objDef: objDef, row: row}
		}
	}

	// Build projected state preview (for expressions referencing `projected.*`).
	projectedMap := make(map[string]any)
	for name, tr := range targetRefs {
		projectedMap[name] = cloneMap(tr.row)
	}
	for _, eff := range actDef.Effects {
		if eff.Kind == extsdk.EffectMutateObject {
			if pm, ok := projectedMap[eff.Target].(map[string]any); ok {
				for k, v := range eff.Patch {
					pm[k] = interpolateEffectValue(v, params, targetMap, p)
				}
			}
		}
	}

	exprEnv := map[string]any{
		"params":    params,
		"target":    targetMap,
		"projected": projectedMap,
		"principal": principalToMap(p),
	}

	// 2. Pre-flight validations.
	for _, valRule := range actDef.Validations {
		ok, err := evalBoolExpr(valRule.Expr, exprEnv)
		if err != nil || !ok {
			msg := valRule.Message
			if err != nil {
				msg = fmt.Sprintf("%s (eval: %v)", msg, err)
			}
			return callOutcome{
				Status:       "validation_error",
				ErrorMessage: msg,
			}
		}
	}

	// 3. Conditional L1 HITL approval gating.
	if actDef.HITL != nil {
		needsApproval := actDef.HITL.AlwaysRequire
		if !needsApproval && strings.TrimSpace(actDef.HITL.RequireApprovalWhen) != "" {
			triggered, err := evalBoolExpr(actDef.HITL.RequireApprovalWhen, exprEnv)
			if err != nil {
				// Fail-closed: if HITL trigger expression fails to evaluate, require approval!
				needsApproval = true
			} else {
				needsApproval = triggered
			}
		}
		if needsApproval {
			roles := append([]string(nil), actDef.HITL.ApproverRoles...)
			return callOutcome{
				Status:        "pending_approval",
				HITLTriggered: true,
				ApprovalID:    "apr_eval_" + caseID,
				ApproverRoles: roles,
			}
		}
	}

	// 4. Dry-run preview (strictly PSP-sanitized, zero mutations committed) or commit inside isolated sandbox.
	var mutated map[string]any
	var mutatedDef *extsdk.ObjectTypeDef
	var deniedAll []deniedSecret
	var writebacks []map[string]any
	var emittedEvents []string

	if call.DryRun {
		for _, eff := range actDef.Effects {
			switch eff.Kind {
			case extsdk.EffectMutateObject:
				tr, ok := targetRefs[eff.Target]
				if !ok {
					continue
				}
				if pm, ok := projectedMap[eff.Target].(map[string]any); ok {
					sanitized, denied := sb.applyPSP(tr.objDef, p, pm)
					deniedAll = append(deniedAll, denied...)
					mutated = sanitized
					od := tr.objDef
					mutatedDef = &od
				}
			case extsdk.EffectCreateObject:
				objDef, ok := sb.objDefs[eff.ObjectType]
				if !ok {
					continue
				}
				previewRow := make(map[string]any, len(eff.Patch))
				for k, v := range eff.Patch {
					previewRow[k] = interpolateEffectValue(v, params, targetMap, p)
				}
				sanitized, denied := sb.applyPSP(objDef, p, previewRow)
				deniedAll = append(deniedAll, denied...)
				mutated = sanitized
				od := objDef
				mutatedDef = &od
			case extsdk.EffectConnectorWriteback:
				wbPayload := make(map[string]any, len(eff.Payload))
				for k, v := range eff.Payload {
					wbPayload[k] = interpolateEffectValue(v, params, targetMap, p)
				}
				writebacks = append(writebacks, map[string]any{
					"connector": eff.Connector,
					"operation": eff.Operation,
					"payload":   wbPayload,
				})
			case extsdk.EffectEmitEvent:
				emittedEvents = append(emittedEvents, eff.Type)
			}
		}
		var items []map[string]any
		if mutated != nil {
			items = []map[string]any{mutated}
		}
		return callOutcome{
			Status:          "dry_run",
			MutatedObject:   mutated,
			Item:            mutated,
			Items:           items,
			Writebacks:      writebacks,
			EmittedEvents:   emittedEvents,
			DeniedSensitive: deniedAll,
			TargetObjDef:    mutatedDef,
		}
	}

	for _, eff := range actDef.Effects {
		switch eff.Kind {
		case extsdk.EffectMutateObject:
			tr, ok := targetRefs[eff.Target]
			if !ok {
				continue
			}
			for k, v := range eff.Patch {
				tr.row[k] = interpolateEffectValue(v, params, targetMap, p)
			}
			sanitized, denied := sb.applyPSP(tr.objDef, p, tr.row)
			deniedAll = append(deniedAll, denied...)
			mutated = sanitized
			od := tr.objDef
			mutatedDef = &od
		case extsdk.EffectCreateObject:
			newRow := make(map[string]any, len(eff.Patch))
			for k, v := range eff.Patch {
				newRow[k] = interpolateEffectValue(v, params, targetMap, p)
			}
			sb.objects[eff.ObjectType] = append(sb.objects[eff.ObjectType], newRow)
			if objDef, ok := sb.objDefs[eff.ObjectType]; ok {
				sanitized, denied := sb.applyPSP(objDef, p, newRow)
				deniedAll = append(deniedAll, denied...)
				mutated = sanitized
				od := objDef
				mutatedDef = &od
			} else {
				mutated = cloneMap(newRow)
			}
		case extsdk.EffectDeleteObject:
			tr, ok := targetRefs[eff.Target]
			if !ok {
				continue
			}
			pk := objectPrimaryKeyValue(tr.objDef, tr.row)
			rows := sb.objects[tr.objDef.ID]
			kept := rows[:0]
			for _, r := range rows {
				if objectPrimaryKeyValue(tr.objDef, r) != pk {
					kept = append(kept, r)
				}
			}
			sb.objects[tr.objDef.ID] = kept
		case extsdk.EffectCreateLink:
			fromVal := fmt.Sprint(interpolateEffectValue(eff.From, params, targetMap, p))
			toVal := fmt.Sprint(interpolateEffectValue(eff.To, params, targetMap, p))
			sb.links[eff.LinkType] = append(sb.links[eff.LinkType], LinkFixture{From: fromVal, To: toVal})
		case extsdk.EffectDeleteLink:
			fromVal := fmt.Sprint(interpolateEffectValue(eff.From, params, targetMap, p))
			toVal := fmt.Sprint(interpolateEffectValue(eff.To, params, targetMap, p))
			edges := sb.links[eff.LinkType]
			kept := edges[:0]
			for _, e := range edges {
				if e.From != fromVal || e.To != toVal {
					kept = append(kept, e)
				}
			}
			sb.links[eff.LinkType] = kept
		case extsdk.EffectConnectorWriteback:
			wbPayload := make(map[string]any, len(eff.Payload))
			for k, v := range eff.Payload {
				wbPayload[k] = interpolateEffectValue(v, params, targetMap, p)
			}
			writebacks = append(writebacks, map[string]any{
				"connector": eff.Connector,
				"operation": eff.Operation,
				"payload":   wbPayload,
			})
		case extsdk.EffectEmitEvent:
			emittedEvents = append(emittedEvents, eff.Type)
		}
	}

	var items []map[string]any
	if mutated != nil {
		items = []map[string]any{mutated}
	}
	return callOutcome{
		Status:          "committed",
		MutatedObject:   mutated,
		Item:            mutated,
		Items:           items,
		Writebacks:      writebacks,
		EmittedEvents:   emittedEvents,
		DeniedSensitive: deniedAll,
		TargetObjDef:    mutatedDef,
	}
}

func (sb *sandbox) passesOSP(objDef extsdk.ObjectTypeDef, p PrincipalFixture, row map[string]any) bool {
	if objDef.Policies == nil || strings.TrimSpace(objDef.Policies.RowFilter) == "" {
		return true
	}
	env := map[string]any{
		"principal": principalToMap(p),
		"object":    row,
	}
	ok, err := evalBoolExpr(objDef.Policies.RowFilter, env)
	if err != nil {
		return false // fail-closed
	}
	return ok
}

func (sb *sandbox) applyPSP(objDef extsdk.ObjectTypeDef, p PrincipalFixture, rawRow map[string]any) (map[string]any, []deniedSecret) {
	out := cloneMap(rawRow)
	if objDef.Policies == nil || len(objDef.Policies.PropertyMasks) == 0 {
		return out, nil
	}
	env := map[string]any{
		"principal": principalToMap(p),
		"object":    rawRow,
	}
	var denied []deniedSecret
	for _, mask := range objDef.Policies.PropertyMasks {
		allowed, err := evalBoolExpr(mask.AllowWhen, env)
		if err == nil && allowed {
			continue
		}
		if orig, exists := out[mask.Property]; exists {
			denied = append(denied, deniedSecret{
				Property:  mask.Property,
				MaskValue: mask.MaskValue,
				RawValue:  orig,
			})
			if mask.MaskValue != nil {
				out[mask.Property] = mask.MaskValue
			} else {
				delete(out, mask.Property)
			}
		}
	}
	return out, denied
}

func (sb *sandbox) findObjectByID(objDef extsdk.ObjectTypeDef, id string) map[string]any {
	for _, row := range sb.objects[objDef.ID] {
		if objectPrimaryKeyValue(objDef, row) == id {
			return row
		}
	}
	return nil
}

func objectPrimaryKeyValue(objDef extsdk.ObjectTypeDef, row map[string]any) string {
	pk := objDef.PrimaryKey
	if pk == "" {
		for _, cand := range []string{"id", "path", "doc_id"} {
			if v, ok := row[cand]; ok && v != nil {
				return fmt.Sprint(v)
			}
		}
		return ""
	}
	if v, ok := row[pk]; ok && v != nil {
		return fmt.Sprint(v)
	}
	return ""
}

func principalToMap(p PrincipalFixture) map[string]any {
	attrs := cloneMap(p.Attrs)
	if attrs == nil {
		attrs = map[string]any{}
	}
	return map[string]any{
		"user_id": p.UserID,
		"org_id":  p.OrgID,
		"role":    p.Role,
		"attrs":   attrs,
	}
}

func evalBoolExpr(expression string, env map[string]any) (bool, error) {
	program, err := expr.Compile(
		expression,
		expr.Env(env),
		expr.AsBool(),
		expr.DisableAllBuiltins(),
		expr.MaxNodes(256),
	)
	if err != nil {
		return false, err
	}
	res, err := expr.Run(program, env)
	if err != nil {
		return false, err
	}
	b, ok := res.(bool)
	if !ok {
		return false, fmt.Errorf("expression returned non-bool %T", res)
	}
	return b, nil
}

func interpolateEffectValue(v any, params, target map[string]any, p PrincipalFixture) any {
	s, ok := v.(string)
	if !ok {
		return v
	}
	trimmed := strings.TrimSpace(s)
	if strings.HasPrefix(trimmed, "{{") && strings.HasSuffix(trimmed, "}}") {
		pathExpr := strings.TrimSpace(trimmed[2 : len(trimmed)-2])
		if resolved, found := lookupDotted(pathExpr, map[string]any{
			"params":    params,
			"target":    target,
			"principal": principalToMap(p),
		}); found {
			return resolved
		}
	}
	return v
}

func lookupDotted(dotted string, root map[string]any) (any, bool) {
	parts := strings.Split(dotted, ".")
	var cur any = root
	for _, part := range parts {
		m, ok := cur.(map[string]any)
		if !ok {
			return nil, false
		}
		next, exists := m[part]
		if !exists {
			return nil, false
		}
		cur = next
	}
	return cur, true
}

func matchesWhere(row map[string]any, where map[string]any) bool {
	for k, want := range where {
		got, exists := row[k]
		if !exists || !valuesEqual(got, want) {
			return false
		}
	}
	return true
}

func evaluateExpectations(exp EvalExpect, out callOutcome) []string {
	var failures []string

	if exp.Status != "" && out.Status != exp.Status {
		failures = append(failures, fmt.Sprintf("status=%q, want %q (err=%q)", out.Status, exp.Status, out.ErrorMessage))
	}
	if exp.Count != nil && len(out.Items) != *exp.Count {
		failures = append(failures, fmt.Sprintf("count=%d, want %d", len(out.Items), *exp.Count))
	}
	if exp.MinCount != nil && len(out.Items) < *exp.MinCount {
		failures = append(failures, fmt.Sprintf("count=%d, want >= %d", len(out.Items), *exp.MinCount))
	}

	if len(exp.ContainsIDs) > 0 || len(exp.ExcludesIDs) > 0 {
		foundIDs := make(map[string]bool, len(out.Items))
		for _, item := range out.Items {
			if out.TargetObjDef != nil {
				foundIDs[objectPrimaryKeyValue(*out.TargetObjDef, item)] = true
			}
			for _, v := range item {
				if s, ok := v.(string); ok {
					foundIDs[s] = true
				}
			}
		}
		for _, wantID := range exp.ContainsIDs {
			if !foundIDs[wantID] {
				failures = append(failures, fmt.Sprintf("expected result to contain id %q", wantID))
			}
		}
		for _, forbidID := range exp.ExcludesIDs {
			if foundIDs[forbidID] {
				failures = append(failures, fmt.Sprintf("OSP leakage: result must NOT contain id %q", forbidID))
			}
		}
	}

	if len(exp.FieldEquals) > 0 {
		if out.Item == nil {
			failures = append(failures, "fieldEquals specified but no item returned")
		} else {
			for k, want := range exp.FieldEquals {
				if !valuesEqual(out.Item[k], want) {
					failures = append(failures, fmt.Sprintf("field %q=%v, want %v", k, out.Item[k], want))
				}
			}
		}
	}

	if len(exp.ContainsFieldEquals) > 0 {
		matchedAny := false
		for _, item := range out.Items {
			allMatch := true
			for k, want := range exp.ContainsFieldEquals {
				if !valuesEqual(item[k], want) {
					allMatch = false
					break
				}
			}
			if allMatch {
				matchedAny = true
				break
			}
		}
		if !matchedAny {
			failures = append(failures, fmt.Sprintf("no returned item matched containsFieldEquals %v", exp.ContainsFieldEquals))
		}
	}

	// Verify explicitly declared masked fields have no unmasked leakage.
	for _, field := range exp.MaskedFields {
		for idx, item := range out.Items {
			if val, exists := item[field]; exists {
				// Allowed only if replaced by an explicit maskValue from PSP.
				isExplicitMask := false
				for _, ds := range out.DeniedSensitive {
					if ds.Property == field && ds.MaskValue != nil && valuesEqual(val, ds.MaskValue) {
						isExplicitMask = true
						break
					}
				}
				if !isExplicitMask {
					failures = append(failures, fmt.Sprintf("PSP leakage: items[%d].%s exposed value %v", idx, field, val))
				}
			}
		}
	}

	// Automatic zero-leakage check across serialized output for all PSP-denied sensitive values & explicit forbiddenValues.
	serializedBytes, _ := json.Marshal(map[string]any{
		"items": out.Items,
		"item":  out.Item,
	})
	serialized := string(serializedBytes)

	for _, ds := range out.DeniedSensitive {
		if ds.RawValue == nil {
			continue
		}
		needle := formatLeakNeedle(ds.RawValue)
		if needle != "" && strings.Contains(serialized, needle) {
			failures = append(failures, fmt.Sprintf("PSP leakage: denied property %q raw value %q leaked in output", ds.Property, needle))
		}
	}
	for _, fv := range exp.ForbiddenValues {
		needle := formatLeakNeedle(fv)
		if needle != "" && strings.Contains(serialized, needle) {
			failures = append(failures, fmt.Sprintf("security leakage: forbidden value %v appeared in output", fv))
		}
	}

	if exp.ErrorContains != "" && !strings.Contains(strings.ToLower(out.ErrorMessage), strings.ToLower(exp.ErrorContains)) {
		failures = append(failures, fmt.Sprintf("error %q does not contain %q", out.ErrorMessage, exp.ErrorContains))
	}

	if exp.HITLTriggered != nil && out.HITLTriggered != *exp.HITLTriggered {
		failures = append(failures, fmt.Sprintf("hitlTriggered=%v, want %v", out.HITLTriggered, *exp.HITLTriggered))
	}

	if len(exp.ApproverRolesContains) > 0 {
		roleSet := make(map[string]bool, len(out.ApproverRoles))
		for _, r := range out.ApproverRoles {
			roleSet[r] = true
		}
		for _, wantRole := range exp.ApproverRolesContains {
			if !roleSet[wantRole] {
				failures = append(failures, fmt.Sprintf("approverRoles %v missing %q", out.ApproverRoles, wantRole))
			}
		}
	}

	if len(exp.MutatedFieldEquals) > 0 {
		if out.MutatedObject == nil {
			failures = append(failures, "mutatedFieldEquals specified but no object was mutated")
		} else {
			for k, want := range exp.MutatedFieldEquals {
				if !valuesEqual(out.MutatedObject[k], want) {
					failures = append(failures, fmt.Sprintf("mutated.%s=%v, want %v", k, out.MutatedObject[k], want))
				}
			}
		}
	}

	if exp.WritebackCount != nil && len(out.Writebacks) != *exp.WritebackCount {
		failures = append(failures, fmt.Sprintf("writebackCount=%d, want %d", len(out.Writebacks), *exp.WritebackCount))
	}

	if len(exp.EmittedEventsContains) > 0 {
		evSet := make(map[string]bool, len(out.EmittedEvents))
		for _, ev := range out.EmittedEvents {
			evSet[ev] = true
		}
		for _, wantEv := range exp.EmittedEventsContains {
			if !evSet[wantEv] {
				failures = append(failures, fmt.Sprintf("emitted events %v missing %q", out.EmittedEvents, wantEv))
			}
		}
	}

	sort.Strings(failures)
	return failures
}

func formatLeakNeedle(v any) string {
	switch tv := v.(type) {
	case string:
		return tv
	case int:
		return strconv.Itoa(tv)
	case int64:
		return strconv.FormatInt(tv, 10)
	case float64:
		return strconv.FormatFloat(tv, 'f', -1, 64)
	default:
		b, err := json.Marshal(v)
		if err != nil {
			return ""
		}
		return string(b)
	}
}

func valuesEqual(a, b any) bool {
	if a == nil && b == nil {
		return true
	}
	if a == nil || b == nil {
		return false
	}
	if af, aok := toFloat(a); aok {
		if bf, bok := toFloat(b); bok {
			return af == bf
		}
	}
	ab, errA := json.Marshal(a)
	bb, errB := json.Marshal(b)
	if errA != nil || errB != nil {
		return fmt.Sprint(a) == fmt.Sprint(b)
	}
	return string(ab) == string(bb)
}

func toFloat(v any) (float64, bool) {
	switch tv := v.(type) {
	case int:
		return float64(tv), true
	case int64:
		return float64(tv), true
	case uint64:
		return float64(tv), true
	case float32:
		return float64(tv), true
	case float64:
		return tv, true
	case json.Number:
		f, err := tv.Float64()
		return f, err == nil
	default:
		return 0, false
	}
}

func cloneMap(in map[string]any) map[string]any {
	if in == nil {
		return nil
	}
	b, err := json.Marshal(in)
	if err != nil {
		out := make(map[string]any, len(in))
		for k, v := range in {
			out[k] = v
		}
		return out
	}
	var out map[string]any
	if err := json.Unmarshal(b, &out); err != nil {
		return map[string]any{}
	}
	return out
}
