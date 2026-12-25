package ontology

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const maxScenarioSteps = 32

// ScenarioObjectKey uniquely addresses one object instance inside an ephemeral ScenarioOverlay.
type ScenarioObjectKey struct {
	ObjectType string
	ObjectID   string
}

// ScenarioOverlay is a zero-copy ephemeral in-memory copy-on-write patch layer for What-If
// multi-step Action simulations. Untouched properties stay zero-copy in base; mutations live
// exclusively in `patches`/`created`/`deleted` and NEVER touch PostgreSQL or external connectors.
type ScenarioOverlay struct {
	base         map[ScenarioObjectKey]authorizedRow
	patches      map[ScenarioObjectKey]map[string]any
	created      map[ScenarioObjectKey]authorizedRow
	deleted      map[ScenarioObjectKey]bool
	touchOrder   []ScenarioObjectKey
	touchedSet   map[ScenarioObjectKey]struct{}
	linksAdded   []LinkEdge
	linksDeleted map[string]bool
}

// NewScenarioOverlay constructs an empty ephemeral read-only scenario overlay.
func NewScenarioOverlay() *ScenarioOverlay {
	return &ScenarioOverlay{
		base:         make(map[ScenarioObjectKey]authorizedRow),
		patches:      make(map[ScenarioObjectKey]map[string]any),
		created:      make(map[ScenarioObjectKey]authorizedRow),
		deleted:      make(map[ScenarioObjectKey]bool),
		touchedSet:   make(map[ScenarioObjectKey]struct{}),
		linksDeleted: make(map[string]bool),
	}
}

func (o *ScenarioOverlay) markTouched(k ScenarioObjectKey) {
	if _, seen := o.touchedSet[k]; !seen {
		o.touchedSet[k] = struct{}{}
		o.touchOrder = append(o.touchOrder, k)
	}
}

func (o *ScenarioOverlay) seedBase(k ScenarioObjectKey, row authorizedRow) {
	if _, exists := o.base[k]; !exists {
		o.base[k] = row
	}
}

func (o *ScenarioOverlay) applyPatch(k ScenarioObjectKey, patch map[string]any) {
	if len(patch) == 0 {
		return
	}
	o.markTouched(k)
	p := o.patches[k]
	if p == nil {
		p = make(map[string]any, len(patch))
		o.patches[k] = p
	}
	for pk, pv := range patch {
		p[pk] = pv
	}
}

func (o *ScenarioOverlay) applyCreate(k ScenarioObjectKey, row authorizedRow) {
	o.markTouched(k)
	delete(o.deleted, k)
	o.created[k] = row
}

func (o *ScenarioOverlay) applyDelete(k ScenarioObjectKey) {
	o.markTouched(k)
	o.deleted[k] = true
}

// Materialize returns the current overlaid view of key (re-evaluating AOT formulas when patched).
func (o *ScenarioOverlay) Materialize(cot *CompiledObjectType, k ScenarioObjectKey) (*authorizedRow, bool, bool) {
	if o.deleted[k] {
		return nil, false, true
	}
	baseRow, isCreated := o.created[k]
	if !isCreated {
		var ok bool
		baseRow, ok = o.base[k]
		if !ok {
			return nil, false, false
		}
	}
	patch := o.patches[k]
	if len(patch) == 0 {
		cp := baseRow
		return &cp, true, false
	}

	merged := make(map[string]any, len(baseRow.props)+len(patch))
	for pk, pv := range baseRow.props {
		merged[pk] = pv
	}
	for pk, pv := range patch {
		merged[pk] = pv
	}
	if cot != nil {
		for _, cf := range cot.Formulas {
			if cf.Err != nil || cf.Prog == nil {
				continue
			}
			if val, err := runCompiledExpr(cf.Prog, merged); err == nil {
				merged[cf.Key] = val
			}
		}
	}
	return &authorizedRow{
		id:         baseRow.id,
		backingURI: baseRow.backingURI,
		props:      merged,
		lineage:    baseRow.lineage,
		updatedAt:  baseRow.updatedAt,
	}, true, false
}

// ScenarioActionStep defines one Action invocation inside a multi-step What-If scenario chain.
type ScenarioActionStep struct {
	ActionType string         `json:"action_type"`
	Parameters map[string]any `json:"parameters,omitempty"`
}

// ScenarioReadSpec requests a post-simulation read-back of one object from the ephemeral overlay.
type ScenarioReadSpec struct {
	ObjectType string `json:"object_type"`
	ObjectID   string `json:"object_id"`
}

// ScenarioSimulateInput configures a multi-step read-only ScenarioOverlay simulation.
type ScenarioSimulateInput struct {
	Namespace string               `json:"namespace"`
	Steps     []ScenarioActionStep `json:"steps"`
	ReadBack  []ScenarioReadSpec   `json:"read_back,omitempty"`
}

// ScenarioStepResult captures validation, HITL prediction, and PSP-masked diff for one simulated step.
type ScenarioStepResult struct {
	StepIndex        int                 `json:"step_index"`
	ActionType       string              `json:"action_type"`
	ActionURI        string              `json:"action_uri"`
	Status           string              `json:"status"` // simulated | rejected
	RequiresApproval bool                `json:"requires_approval,omitempty"`
	ApproverRoles    []string            `json:"approver_roles,omitempty"`
	ValidationErrors []ValidationFailure `json:"validation_errors,omitempty"`
	StagingDiff      []StagingDiffItem   `json:"staging_diff,omitempty"`
	Error            string              `json:"error,omitempty"`
}

// ScenarioSimulateResult summarizes a multi-step What-If simulation with zero DB mutations.
type ScenarioSimulateResult struct {
	Namespace        string               `json:"namespace"`
	Valid            bool                 `json:"valid"`
	RequiresApproval bool                 `json:"requires_approval"`
	ApproverRoles    []string             `json:"approver_roles,omitempty"`
	Steps            []ScenarioStepResult `json:"steps"`
	OverlayDiff      []StagingDiffItem    `json:"overlay_diff"`
	ReadBack         []ObjectInstance     `json:"read_back,omitempty"`
	DurationMicros   int64                `json:"duration_micros"`
}

// SimulateScenario chains N Kinetic ActionType dry-runs against an ephemeral zero-copy in-memory
// ScenarioOverlay (0 DB mutations, < 1 ms compute, full OSP/PSP enforcement, never bypasses L1 HITL).
func (s *Service) SimulateScenario(
	ctx context.Context,
	spaceID, spaceSlug string,
	principal extsdk.Principal,
	in ScenarioSimulateInput,
) (*ScenarioSimulateResult, error) {
	start := time.Now()
	if len(in.Steps) == 0 {
		return nil, fmt.Errorf("%w: scenario requires at least one action step", ErrInvalidInput)
	}
	if len(in.Steps) > maxScenarioSteps {
		return nil, fmt.Errorf("%w: scenario exceeds max %d steps", ErrInvalidInput, maxScenarioSteps)
	}

	compiled, err := s.getCompiledSchema(ctx, spaceID, in.Namespace)
	if err != nil {
		return nil, err
	}

	ov := NewScenarioOverlay()
	ospPreds := make(map[string]compiledPolicyPred, len(compiled.Objects))
	pspPlans := make(map[string]*compiledPSPPlan, len(compiled.Objects))

	getOSPPred := func(cot *CompiledObjectType) compiledPolicyPred {
		if pred, ok := ospPreds[cot.Def.ID]; ok {
			return pred
		}
		pred := compileOSPForRequest(cot, principal)
		ospPreds[cot.Def.ID] = pred
		return pred
	}
	getPSPPlan := func(cot *CompiledObjectType) *compiledPSPPlan {
		if plan, ok := pspPlans[cot.Def.ID]; ok {
			return plan
		}
		p := compilePSPPlan(cot, principal)
		pspPlans[cot.Def.ID] = &p
		return &p
	}

	loadOverlayRow := func(cot *CompiledObjectType, objectID string) (*authorizedRow, error) {
		key := ScenarioObjectKey{ObjectType: cot.Def.ID, ObjectID: objectID}
		if row, exists, deleted := ov.Materialize(cot, key); deleted {
			return nil, fmt.Errorf("%w: object %s:%s deleted in scenario overlay", ErrNotFound, cot.Def.ID, objectID)
		} else if exists {
			// Enforce OSP fail-closed against the current overlaid state too!
			if cot.HasOSP {
				pred := getOSPPred(cot)
				if allowed, pErr := pred.Eval(row.props); pErr != nil || !allowed {
					return nil, fmt.Errorf("%w: object %q blocked by object security policy", ErrForbidden, objectID)
				}
			}
			return row, nil
		}
		// Lazy-load once from backing store (strictly enforcing OSP fail-closed).
		row, err := s.fetchSingleAuthorizedRowCompiled(ctx, spaceID, spaceSlug, principal, compiled.Namespace, cot, objectID)
		if err != nil {
			return nil, err
		}
		ov.seedBase(key, *row)
		return row, nil
	}

	stepResults := make([]ScenarioStepResult, 0, len(in.Steps))
	allValid := true
	anyApproval := false
	roleSet := make(map[string]struct{})

	for stepIdx, step := range in.Steps {
		cat, ok := compiled.Actions[step.ActionType]
		if !ok {
			return nil, fmt.Errorf("%w: actionType %q not found in namespace %q", ErrNotFound, step.ActionType, in.Namespace)
		}
		actDef := cat.Def
		actionURI := extsdk.FormatActionURI(in.Namespace, actDef.ID)

		params, err := validateAndCoerceActionParams(actDef, step.Parameters)
		if err != nil {
			return nil, fmt.Errorf("step %d (%s): %w", stepIdx, actDef.ID, err)
		}

		// Resolve targets through the live ScenarioOverlay so step i+1 sees step i's mutations.
		targetsMap := make(map[string]map[string]any)
		targetMeta := make(map[string]resolvedTargetMeta)
		for _, p := range actDef.Parameters {
			if p.Type != extsdk.ActionParamObjectRef {
				continue
			}
			rawID, ok := params[p.Name].(string)
			if !ok || rawID == "" {
				continue
			}
			cot, ok := compiled.Objects[p.ObjectType]
			if !ok {
				return nil, fmt.Errorf("%w: target objectType %q not found", ErrNotFound, p.ObjectType)
			}
			row, err := loadOverlayRow(cot, rawID)
			if err != nil {
				return nil, fmt.Errorf("step %d (%s): %w", stepIdx, actDef.ID, err)
			}
			targetsMap[p.Name] = row.props
			targetMeta[p.Name] = resolvedTargetMeta{
				compiledObj: cot,
				objectType:  cot.Def,
				objectID:    row.id,
				backingURI:  row.backingURI,
				props:       cloneMapShallow(row.props),
			}
		}

		_, evalEnv, evalEffects := buildProjectedTargetsCompiled(cat, params, targetsMap, principal)

		valFailures, err := evaluateActionValidationsCompiled(cat, evalEnv)
		if err != nil {
			return nil, fmt.Errorf("step %d (%s): %w", stepIdx, actDef.ID, err)
		}
		if len(valFailures) > 0 {
			allValid = false
			stepResults = append(stepResults, ScenarioStepResult{
				StepIndex:        stepIdx,
				ActionType:       actDef.ID,
				ActionURI:        actionURI,
				Status:           ActionStatusRejected,
				ValidationErrors: valFailures,
				Error:            valFailures[0].Message,
			})
			break
		}

		execID := fmt.Sprintf("sim-%d", stepIdx)
		stagingDiff, _, err := s.computeStagingDiff(ctx, spaceSlug, in.Namespace, execID, compiled, cat, params, targetsMap, targetMeta, evalEnv, evalEffects, principal, true)
		if err != nil {
			return nil, fmt.Errorf("step %d (%s): %w", stepIdx, actDef.ID, err)
		}

		requiresApproval, approverRoles, err := evaluateHITLGateCompiled(cat, evalEnv)
		if err != nil {
			return nil, fmt.Errorf("step %d (%s): %w", stepIdx, actDef.ID, err)
		}
		if requiresApproval {
			anyApproval = true
			for _, role := range approverRoles {
				roleSet[role] = struct{}{}
			}
		}

		// Apply step effects ONLY to the ephemeral in-memory ScenarioOverlay (ZERO DB writes!).
		for effIdx, eff := range actDef.Effects {
			ce := cat.Effects[effIdx]
			switch eff.Kind {
			case extsdk.EffectMutateObject:
				tm, ok := targetMeta[eff.Target]
				if !ok {
					continue
				}
				var patch map[string]any
				if effIdx < len(evalEffects) && evalEffects[effIdx].evaluated {
					patch = evalEffects[effIdx].patch
				} else {
					patch = evalCompiledPatchMap(ce.Patch, evalEnv)
				}
				ov.applyPatch(ScenarioObjectKey{ObjectType: tm.objectType.ID, ObjectID: tm.objectID}, patch)

			case extsdk.EffectCreateObject:
				cot, ok := compiled.Objects[eff.ObjectType]
				if !ok {
					continue
				}
				var patch map[string]any
				if effIdx < len(evalEffects) && evalEffects[effIdx].evaluated {
					patch = evalEffects[effIdx].patch
				} else {
					patch = evalCompiledPatchMap(ce.Patch, evalEnv)
				}
				simID := fmt.Sprintf("sim_%d_%d", stepIdx, effIdx)
				if cot.Def.PrimaryKey != "" {
					if pkVal, ok := patch[cot.Def.PrimaryKey]; ok && pkVal != nil {
						if pkStr := strings.TrimSpace(fastStringVal(pkVal)); pkStr != "" {
							simID = pkStr
						}
					}
				}
				props := normalizeObjectPropertiesCompiled(cot, BackingRecord{ID: simID, Properties: patch})
				ov.applyCreate(ScenarioObjectKey{ObjectType: cot.Def.ID, ObjectID: simID}, authorizedRow{
					id:    simID,
					props: props,
				})

			case extsdk.EffectDeleteObject:
				tm, ok := targetMeta[eff.Target]
				if !ok {
					continue
				}
				ov.applyDelete(ScenarioObjectKey{ObjectType: tm.objectType.ID, ObjectID: tm.objectID})

			case extsdk.EffectCreateLink:
				fromID := evalEffects[effIdx].fromID
				toID := evalEffects[effIdx].toID
				if lt, ok := compiled.Links[eff.LinkType]; ok {
					ov.linksAdded = append(ov.linksAdded, LinkEdge{
						LinkType: eff.LinkType,
						FromID:   fromID,
						FromURI:  FormatObjectURI(spaceSlug, in.Namespace, lt.From, fromID),
						ToID:     toID,
						ToURI:    FormatObjectURI(spaceSlug, in.Namespace, lt.To, toID),
					})
				}

			case extsdk.EffectDeleteLink:
				fromID := evalEffects[effIdx].fromID
				toID := evalEffects[effIdx].toID
				ov.linksDeleted[eff.LinkType+":"+fromID+"->"+toID] = true
			}
		}

		stepResults = append(stepResults, ScenarioStepResult{
			StepIndex:        stepIdx,
			ActionType:       actDef.ID,
			ActionURI:        actionURI,
			Status:           "simulated",
			RequiresApproval: requiresApproval,
			ApproverRoles:    approverRoles,
			StagingDiff:      stagingDiff,
		})
	}

	// Build net cumulative PSP-masked OverlayDiff across all touched objects.
	overlayDiff := make([]StagingDiffItem, 0, len(ov.touchOrder))
	for i, key := range ov.touchOrder {
		cot := compiled.Objects[key.ObjectType]
		plan := getPSPPlan(cot)
		uri := FormatObjectURI(spaceSlug, in.Namespace, key.ObjectType, key.ObjectID)

		if ov.deleted[key] {
			var beforeMasked map[string]any
			if b, ok := ov.base[key]; ok {
				beforeMasked, _ = plan.Apply(b.props, false)
			}
			overlayDiff = append(overlayDiff, StagingDiffItem{
				Index:      i,
				Kind:       extsdk.EffectDeleteObject,
				ObjectType: key.ObjectType,
				ObjectID:   key.ObjectID,
				ObjectURI:  uri,
				Before:     beforeMasked,
			})
			continue
		}
		if _, isCreated := ov.created[key]; isCreated {
			row, _, _ := ov.Materialize(cot, key)
			var afterMasked map[string]any
			if row != nil {
				afterMasked, _ = plan.Apply(row.props, false)
			}
			overlayDiff = append(overlayDiff, StagingDiffItem{
				Index:      i,
				Kind:       extsdk.EffectCreateObject,
				ObjectType: key.ObjectType,
				ObjectID:   key.ObjectID,
				ObjectURI:  uri,
				After:      afterMasked,
				Patch:      afterMasked,
			})
			continue
		}
		if patch := ov.patches[key]; len(patch) > 0 {
			baseRow := ov.base[key]
			before := make(map[string]any, len(patch))
			for pk := range patch {
				before[pk] = baseRow.props[pk]
			}
			curRow, _, _ := ov.Materialize(cot, key)
			beforeMasked, _ := plan.Apply(before, false)
			patchMasked, _ := plan.Apply(patch, false)
			var afterMasked map[string]any
			if curRow != nil {
				afterMasked, _ = plan.Apply(curRow.props, false)
			}
			overlayDiff = append(overlayDiff, StagingDiffItem{
				Index:      i,
				Kind:       extsdk.EffectMutateObject,
				ObjectType: key.ObjectType,
				ObjectID:   key.ObjectID,
				ObjectURI:  uri,
				Before:     beforeMasked,
				After:      afterMasked,
				Patch:      patchMasked,
			})
		}
	}

	// Optional read-back of overlaid objects with PSP masking.
	var readBack []ObjectInstance
	if len(in.ReadBack) > 0 {
		readBack = make([]ObjectInstance, 0, len(in.ReadBack))
		for _, spec := range in.ReadBack {
			cot, ok := compiled.Objects[spec.ObjectType]
			if !ok {
				return nil, fmt.Errorf("%w: read_back objectType %q not found", ErrNotFound, spec.ObjectType)
			}
			row, err := loadOverlayRow(cot, spec.ObjectID)
			if err != nil {
				return nil, err
			}
			plan := getPSPPlan(cot)
			readBack = append(readBack, buildObjectInstanceWithPlan(spaceSlug, in.Namespace, cot.Def, plan, *row, false))
		}
	}

	var allRoles []string
	if len(roleSet) > 0 {
		allRoles = make([]string, 0, len(roleSet))
		for r := range roleSet {
			allRoles = append(allRoles, r)
		}
		sort.Strings(allRoles)
	}

	return &ScenarioSimulateResult{
		Namespace:        in.Namespace,
		Valid:            allValid,
		RequiresApproval: anyApproval,
		ApproverRoles:    allRoles,
		Steps:            stepResults,
		OverlayDiff:      overlayDiff,
		ReadBack:         readBack,
		DurationMicros:   time.Since(start).Microseconds(),
	}, nil
}
