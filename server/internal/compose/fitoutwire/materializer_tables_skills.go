package fitoutwire

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/fdbase/fdbase/server/internal/ext/fitout"
	extmanifest "github.com/fdbase/fdbase/server/internal/ext/manifest"
	"github.com/fdbase/fdbase/server/internal/modules/devstudio"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/storage"
)

type tableAssetJSON struct {
	ID                 string            `json:"id"`
	Slug               string            `json:"slug"`
	SpaceSlug          string            `json:"space_slug,omitempty"`
	Name               string            `json:"name"`
	Description        string            `json:"description"`
	BackingMode        string            `json:"backing_mode"`
	ApprovalLockFields []string          `json:"approval_lock_fields"`
	Fields             []tableFieldAsset `json:"fields"`
	Views              []tableViewAsset  `json:"views"`
}

type tableViewAsset struct {
	Slug   string         `json:"slug"`
	Name   string         `json:"name"`
	Kind   string         `json:"kind"`
	Type   string         `json:"type"`
	Config map[string]any `json:"config"`
}

type tableFieldAsset struct {
	FieldKey      string          `json:"field_key"`
	Key           string          `json:"key"`
	Name          string          `json:"name"`
	Label         string          `json:"label"`
	Type          string          `json:"type"`
	AIBlockPreset string          `json:"ai_block_preset"`
	Sensitive     bool            `json:"sensitive"`
	Required      bool            `json:"required"`
	Formula       string          `json:"formula"`
	Expression    string          `json:"expression"`
	Options       json.RawMessage `json:"options"`
}

func (m *Materializer) materializeTablesStaged(
	ctx context.Context,
	req fitout.MaterializeRequest,
	defaultSpace storage.Space,
	spaceMap map[string]storage.Space,
	files map[string][]byte,
	summary *fitout.MaterializedResourceSummary,
	drifts *[]fitout.AssetDriftItem,
	ledger *[]fitout.AssetLedgerEntry,
	journal *rollbackJournal,
) error {
	if len(req.Spec.Assets.Tables) == 0 {
		return nil
	}
	if m.deps.Tables == nil {
		return errors.New("tables module is not active; cannot materialize declared assets.tables")
	}

	seen := make(map[string]bool, len(req.Spec.Assets.Tables))
	for _, rawRef := range req.Spec.Assets.Tables {
		refPath := cleanAssetRef(rawRef)
		if refPath == "" || seen[refPath] {
			continue
		}
		seen[refPath] = true

		rawBytes, ok := files[refPath]
		if !ok {
			return fmt.Errorf("declared table asset %q not found in archive", refPath)
		}
		var doc tableAssetJSON
		if err := json.Unmarshal(rawBytes, &doc); err != nil {
			return fmt.Errorf("parse table asset %q: %w", refPath, err)
		}

		targetSpace, err := m.resolveAssetSpace(ctx, req.OrgID, doc.SpaceSlug, spaceMap, defaultSpace)
		if err != nil {
			return fmt.Errorf("table asset %q: %w", refPath, err)
		}
		if strings.TrimSpace(targetSpace.ID) == "" && strings.TrimSpace(targetSpace.Slug) == "" {
			return errors.New("no target space available to materialize tables")
		}

		tblSlug := normalizeTableSlug(doc.Slug, doc.ID, refPath)
		tblLedgerSlug := qualifySpaceAssetSlug(doc.SpaceSlug, tblSlug)
		tblName := strings.TrimSpace(doc.Name)
		if tblName == "" {
			tblName = humanizeSlug(tblSlug)
		}
		tblDesc := strings.TrimSpace(doc.Description)

		addFields, err := parseTableFields(refPath, doc.Fields)
		if err != nil {
			return err
		}
		declaredViews, err := parseTableViews(refPath, doc.Views)
		if err != nil {
			return err
		}
		backingMode := strings.TrimSpace(doc.BackingMode)
		if backingMode != "" && backingMode != tables.BackingModeNativeTable && backingMode != tables.BackingModeExternalProjection {
			return fmt.Errorf("table asset %q invalid backing_mode %q", refPath, backingMode)
		}

		spaceKey := targetSpace.ID
		if spaceKey == "" {
			spaceKey = targetSpace.Slug
		}
		existing, err := m.deps.Tables.GetTableBySlug(ctx, spaceKey, tblSlug)
		if err != nil {
			if !errors.Is(err, tables.ErrNotFound) {
				return fmt.Errorf("lookup table %q: %w", tblSlug, err)
			}
			created, cErr := m.deps.Tables.CreateTable(ctx, tables.CreateTableInput{
				OrgID:              req.OrgID,
				SpaceID:            targetSpace.ID,
				SpaceSlug:          targetSpace.Slug,
				Slug:               tblSlug,
				Name:               tblName,
				Description:        tblDesc,
				ApprovalLockFields: doc.ApprovalLockFields,
				CreatedBy:          validUUIDOrEmpty(req.Actor),
				Fields:             addFields,
			})
			if cErr != nil {
				return fmt.Errorf("create table %q (%s): %w", tblSlug, refPath, cErr)
			}
			createdTableID := created.Table.ID
			journal.push(func(rCtx context.Context) error {
				return m.deps.Tables.DeleteTable(rCtx, createdTableID)
			})
			if backingMode != "" && created.Table.BackingMode != backingMode {
				bm := backingMode
				if _, uErr := m.deps.Tables.UpdateTable(ctx, created.Table.ID, tables.UpdateTableInput{
					BackingMode: &bm,
				}); uErr != nil {
					return fmt.Errorf("set backing_mode %q on table %q: %w", backingMode, tblSlug, uErr)
				}
			}
			if _, vErr := m.syncTableViewsStaged(ctx, req, targetSpace, created.Table.ID, tblSlug, tblLedgerSlug, created.Views, declaredViews, true, drifts, ledger, journal); vErr != nil {
				return vErr
			}
			refreshed, gErr := m.deps.Tables.GetTableWithSchema(ctx, created.Table.ID)
			if gErr != nil {
				refreshed = created
			}
			*ledger = append(*ledger, fitout.AssetLedgerEntry{
				OrgID:              req.OrgID,
				FitoutSlug:         req.Slug,
				AssetKind:          fitout.AssetKindTable,
				AssetSlug:          tblLedgerSlug,
				SpaceID:            targetSpace.ID,
				SpaceSlug:          targetSpace.Slug,
				ResourceID:         created.Table.ID,
				BaseHash:           hashTableMetaLive(refreshed, addFields),
				LastAppliedVersion: req.Version,
			})
			summary.Created++
			summary.IDs = append(summary.IDs, created.Table.ID)
			continue
		}

		// Existing table: detect Day-2 L5 customizations on table/field metadata while ALWAYS applying additive new columns.
		priorEntry, hadPrior := lookupPriorLedger(req.PriorLedger, fitout.AssetKindTable, tblLedgerSlug, tblSlug)
		curHash := hashTableMetaLive(existing, addFields)
		tblDrifted := hadPrior && priorEntry.BaseHash != "" && curHash != priorEntry.BaseHash

		existingByKey := make(map[string]tables.Field, len(existing.Fields))
		for _, f := range existing.Fields {
			existingByKey[f.FieldKey] = f
		}

		changed := false
		for _, fi := range addFields {
			if _, exists := existingByKey[fi.FieldKey]; !exists {
				addedField, aErr := m.deps.Tables.AddField(ctx, existing.Table.ID, fi)
				if aErr != nil {
					return fmt.Errorf("add field %q on table %q: %w", fi.FieldKey, tblSlug, aErr)
				}
				tblID := existing.Table.ID
				fldID := addedField.ID
				journal.push(func(rCtx context.Context) error {
					return m.deps.Tables.DeleteField(rCtx, tblID, fldID, true)
				})
				changed = true
			}
		}

		preservedThisTable := false
		if tblDrifted && !req.ForceOverwriteDrift {
			preservedThisTable = true
			*drifts = append(*drifts, fitout.AssetDriftItem{
				AssetKind:   fitout.AssetKindTable,
				AssetSlug:   tblLedgerSlug,
				SpaceSlug:   targetSpace.Slug,
				ResourceID:  existing.Table.ID,
				BaseHash:    priorEntry.BaseHash,
				CurrentHash: curHash,
				Resolution:  fitout.DriftResolutionPreserved,
				Detail:      "table metadata/approval_lock_fields/field options customized in L5; preserved (new columns added additively)",
			})
		} else {
			if tblDrifted && req.ForceOverwriteDrift {
				*drifts = append(*drifts, fitout.AssetDriftItem{
					AssetKind:   fitout.AssetKindTable,
					AssetSlug:   tblLedgerSlug,
					SpaceSlug:   targetSpace.Slug,
					ResourceID:  existing.Table.ID,
					BaseHash:    priorEntry.BaseHash,
					CurrentHash: curHash,
					Resolution:  fitout.DriftResolutionOverwritten,
					Detail:      "table metadata overwritten due to force_overwrite_drift=true",
				})
			}
			needsMetaUpdate := existing.Table.Name != tblName || existing.Table.Description != tblDesc ||
				!stringSetsEqual(existing.Table.ApprovalLockFields, doc.ApprovalLockFields) ||
				(backingMode != "" && existing.Table.BackingMode != backingMode)
			if needsMetaUpdate {
				prevName := existing.Table.Name
				prevDesc := existing.Table.Description
				prevLocks := append([]string(nil), existing.Table.ApprovalLockFields...)
				prevBM := existing.Table.BackingMode
				tblID := existing.Table.ID

				n, d := tblName, tblDesc
				updTbl := tables.UpdateTableInput{
					Name:               &n,
					Description:        &d,
					ApprovalLockFields: doc.ApprovalLockFields,
				}
				if backingMode != "" && existing.Table.BackingMode != backingMode {
					bm := backingMode
					updTbl.BackingMode = &bm
				}
				if _, uErr := m.deps.Tables.UpdateTable(ctx, existing.Table.ID, updTbl); uErr != nil {
					return fmt.Errorf("update table metadata %q: %w", tblSlug, uErr)
				}
				journal.push(func(rCtx context.Context) error {
					pn, pd, pbm := prevName, prevDesc, prevBM
					_, rErr := m.deps.Tables.UpdateTable(rCtx, tblID, tables.UpdateTableInput{
						Name:               &pn,
						Description:        &pd,
						BackingMode:        &pbm,
						ApprovalLockFields: prevLocks,
					})
					return rErr
				})
				changed = true
			}

			for _, fi := range addFields {
				cur, exists := existingByKey[fi.FieldKey]
				if !exists {
					continue
				}
				if fieldNeedsNonDestructiveUpdate(cur, fi) {
					prevFld := cur
					tblID := existing.Table.ID
					upd := tables.UpdateFieldInput{MergeOptions: true}
					if cur.Name != fi.Name {
						n := fi.Name
						upd.Name = &n
					}
					if cur.Sensitive != fi.Sensitive {
						s := fi.Sensitive
						upd.Sensitive = &s
					}
					if len(fi.Options) > 0 && !jsonMapsEqual(cur.Options, mergeMapCopy(cur.Options, fi.Options)) {
						upd.Options = fi.Options
					}
					if _, uErr := m.deps.Tables.UpdateField(ctx, existing.Table.ID, cur.ID, upd); uErr != nil {
						return fmt.Errorf("update field %q on table %q: %w", fi.FieldKey, tblSlug, uErr)
					}
					journal.push(func(rCtx context.Context) error {
						pn := prevFld.Name
						ps := prevFld.Sensitive
						_, rErr := m.deps.Tables.UpdateField(rCtx, tblID, prevFld.ID, tables.UpdateFieldInput{
							Name:         &pn,
							Sensitive:    &ps,
							Options:      prevFld.Options,
							MergeOptions: false,
						})
						return rErr
					})
					changed = true
				}
			}
		}

		viewsChanged, vErr := m.syncTableViewsStaged(ctx, req, targetSpace, existing.Table.ID, tblSlug, tblLedgerSlug, existing.Views, declaredViews, false, drifts, ledger, journal)
		if vErr != nil {
			return vErr
		}
		if viewsChanged {
			changed = true
		}

		refreshed, gErr := m.deps.Tables.GetTableWithSchema(ctx, existing.Table.ID)
		if gErr != nil {
			refreshed = existing
		}
		*ledger = append(*ledger, fitout.AssetLedgerEntry{
			OrgID:              req.OrgID,
			FitoutSlug:         req.Slug,
			AssetKind:          fitout.AssetKindTable,
			AssetSlug:          tblLedgerSlug,
			SpaceID:            targetSpace.ID,
			SpaceSlug:          targetSpace.Slug,
			ResourceID:         existing.Table.ID,
			BaseHash:           hashTableMetaLive(refreshed, addFields),
			LastAppliedVersion: req.Version,
			PreservedDrift:     preservedThisTable,
		})

		if preservedThisTable && !changed {
			summary.Preserved++
			summary.Reused++
		} else if changed {
			if preservedThisTable {
				summary.Preserved++
			}
			summary.Updated++
		} else {
			summary.Reused++
		}
		summary.IDs = append(summary.IDs, existing.Table.ID)
	}
	return nil
}

type parsedTableView struct {
	Slug   string
	Name   string
	Kind   string
	Config map[string]any
}

func parseTableViews(assetPath string, rawViews []tableViewAsset) ([]parsedTableView, error) {
	if len(rawViews) == 0 {
		return nil, nil
	}
	out := make([]parsedTableView, 0, len(rawViews))
	for i, v := range rawViews {
		kind := strings.ToLower(strings.TrimSpace(firstNonEmpty(v.Kind, v.Type)))
		if kind == "" {
			kind = tables.ViewKindGrid
		}
		if !tables.IsValidViewKind(kind) {
			return nil, fmt.Errorf("table asset %q view[%d] has unsupported kind %q", assetPath, i, kind)
		}
		slug := strings.TrimSpace(v.Slug)
		name := strings.TrimSpace(v.Name)
		if name == "" {
			name = humanizeSlug(slug)
		}
		if name == "" {
			name = kind
		}
		cfg := make(map[string]any, len(v.Config)+1)
		for k, val := range v.Config {
			cfg[k] = val
		}
		if slug != "" {
			if _, exists := cfg["slug"]; !exists {
				cfg["slug"] = slug
			}
		}
		out = append(out, parsedTableView{Slug: slug, Name: name, Kind: kind, Config: cfg})
	}
	return out, nil
}

func viewLedgerSlug(tblLedgerSlug string, dv parsedTableView) string {
	key := strings.TrimSpace(dv.Slug)
	if key == "" {
		key = dv.Kind + ":" + strings.TrimSpace(dv.Name)
	}
	return tblLedgerSlug + "/" + key
}

func (m *Materializer) syncTableViewsStaged(
	ctx context.Context,
	req fitout.MaterializeRequest,
	targetSpace storage.Space,
	tableID, tblSlug, tblLedgerSlug string,
	existingViews []tables.View,
	declared []parsedTableView,
	isNewTable bool,
	drifts *[]fitout.AssetDriftItem,
	ledger *[]fitout.AssetLedgerEntry,
	journal *rollbackJournal,
) (bool, error) {
	if len(declared) == 0 {
		return false, nil
	}
	changed := false
	if isNewTable && len(existingViews) == 1 {
		first := declared[0]
		n, k, pos := first.Name, first.Kind, 0
		updatedFirst, err := m.deps.Tables.UpdateView(ctx, tableID, existingViews[0].ID, tables.UpdateViewInput{
			Name:     &n,
			Kind:     &k,
			Config:   first.Config,
			Position: &pos,
		})
		if err != nil {
			return false, fmt.Errorf("update default view %q on table %q: %w", first.Name, tblSlug, err)
		}
		*ledger = append(*ledger, fitout.AssetLedgerEntry{
			OrgID:              req.OrgID,
			FitoutSlug:         req.Slug,
			AssetKind:          fitout.AssetKindView,
			AssetSlug:          viewLedgerSlug(tblLedgerSlug, first),
			SpaceID:            targetSpace.ID,
			SpaceSlug:          targetSpace.Slug,
			ResourceID:         updatedFirst.ID,
			BaseHash:           hashViewLive(updatedFirst),
			LastAppliedVersion: req.Version,
		})
		for _, v := range declared[1:] {
			cv, cErr := m.deps.Tables.CreateView(ctx, tableID, v.Name, v.Kind, v.Config)
			if cErr != nil {
				return false, fmt.Errorf("create view %q (%s) on table %q: %w", v.Name, v.Kind, tblSlug, cErr)
			}
			*ledger = append(*ledger, fitout.AssetLedgerEntry{
				OrgID:              req.OrgID,
				FitoutSlug:         req.Slug,
				AssetKind:          fitout.AssetKindView,
				AssetSlug:          viewLedgerSlug(tblLedgerSlug, v),
				SpaceID:            targetSpace.ID,
				SpaceSlug:          targetSpace.Slug,
				ResourceID:         cv.ID,
				BaseHash:           hashViewLive(cv),
				LastAppliedVersion: req.Version,
			})
		}
		return true, nil
	}

	bySlug := make(map[string]tables.View, len(existingViews))
	byNameKind := make(map[string]tables.View, len(existingViews))
	for _, ev := range existingViews {
		if sl, ok := ev.Config["slug"].(string); ok && strings.TrimSpace(sl) != "" {
			bySlug[strings.TrimSpace(sl)] = ev
		}
		byNameKind[ev.Kind+"\x00"+ev.Name] = ev
	}
	for _, dv := range declared {
		vKey := viewLedgerSlug(tblLedgerSlug, dv)
		var match *tables.View
		if dv.Slug != "" {
			if ev, ok := bySlug[dv.Slug]; ok {
				match = &ev
			}
		}
		if match == nil {
			if ev, ok := byNameKind[dv.Kind+"\x00"+dv.Name]; ok {
				match = &ev
			}
		}
		if match == nil {
			cv, err := m.deps.Tables.CreateView(ctx, tableID, dv.Name, dv.Kind, dv.Config)
			if err != nil {
				return false, fmt.Errorf("create view %q (%s) on table %q: %w", dv.Name, dv.Kind, tblSlug, err)
			}
			vid := cv.ID
			journal.push(func(rCtx context.Context) error {
				return m.deps.Tables.DeleteView(rCtx, tableID, vid)
			})
			*ledger = append(*ledger, fitout.AssetLedgerEntry{
				OrgID:              req.OrgID,
				FitoutSlug:         req.Slug,
				AssetKind:          fitout.AssetKindView,
				AssetSlug:          vKey,
				SpaceID:            targetSpace.ID,
				SpaceSlug:          targetSpace.Slug,
				ResourceID:         cv.ID,
				BaseHash:           hashViewLive(cv),
				LastAppliedVersion: req.Version,
			})
			changed = true
			continue
		}

		priorView, hadPrior := lookupPriorLedger(req.PriorLedger, fitout.AssetKindView, vKey, "")
		curViewHash := hashViewLive(*match)
		viewDrifted := hadPrior && priorView.BaseHash != "" && curViewHash != priorView.BaseHash
		if viewDrifted && !req.ForceOverwriteDrift {
			*drifts = append(*drifts, fitout.AssetDriftItem{
				AssetKind:   fitout.AssetKindView,
				AssetSlug:   vKey,
				SpaceSlug:   targetSpace.Slug,
				ResourceID:  match.ID,
				BaseHash:    priorView.BaseHash,
				CurrentHash: curViewHash,
				Resolution:  fitout.DriftResolutionPreserved,
				Detail:      "view configuration customized in L5; preserved",
			})
			*ledger = append(*ledger, fitout.AssetLedgerEntry{
				OrgID:              req.OrgID,
				FitoutSlug:         req.Slug,
				AssetKind:          fitout.AssetKindView,
				AssetSlug:          vKey,
				SpaceID:            targetSpace.ID,
				SpaceSlug:          targetSpace.Slug,
				ResourceID:         match.ID,
				BaseHash:           curViewHash,
				LastAppliedVersion: req.Version,
				PreservedDrift:     true,
			})
			continue
		}
		if viewDrifted && req.ForceOverwriteDrift {
			*drifts = append(*drifts, fitout.AssetDriftItem{
				AssetKind:   fitout.AssetKindView,
				AssetSlug:   vKey,
				SpaceSlug:   targetSpace.Slug,
				ResourceID:  match.ID,
				BaseHash:    priorView.BaseHash,
				CurrentHash: curViewHash,
				Resolution:  fitout.DriftResolutionOverwritten,
				Detail:      "view configuration overwritten due to force_overwrite_drift=true",
			})
		}

		mergedCfg := mergeMapCopy(match.Config, dv.Config)
		if req.IsRollback {
			mergedCfg = dv.Config
		}
		finalView := *match
		if match.Name != dv.Name || match.Kind != dv.Kind || !jsonMapsEqual(match.Config, mergedCfg) {
			prevView := *match
			n, k := dv.Name, dv.Kind
			uv, err := m.deps.Tables.UpdateView(ctx, tableID, match.ID, tables.UpdateViewInput{
				Name:   &n,
				Kind:   &k,
				Config: mergedCfg,
			})
			if err != nil {
				return false, fmt.Errorf("update view %q (%s) on table %q: %w", dv.Name, dv.Kind, tblSlug, err)
			}
			finalView = uv
			journal.push(func(rCtx context.Context) error {
				pn, pk := prevView.Name, prevView.Kind
				_, rErr := m.deps.Tables.UpdateView(rCtx, tableID, prevView.ID, tables.UpdateViewInput{
					Name:   &pn,
					Kind:   &pk,
					Config: prevView.Config,
				})
				return rErr
			})
			changed = true
		}
		*ledger = append(*ledger, fitout.AssetLedgerEntry{
			OrgID:              req.OrgID,
			FitoutSlug:         req.Slug,
			AssetKind:          fitout.AssetKindView,
			AssetSlug:          vKey,
			SpaceID:            targetSpace.ID,
			SpaceSlug:          targetSpace.Slug,
			ResourceID:         finalView.ID,
			BaseHash:           hashViewLive(finalView),
			LastAppliedVersion: req.Version,
		})
	}
	return changed, nil
}

func parseTableFields(assetPath string, rawFields []tableFieldAsset) ([]tables.AddFieldInput, error) {
	out := make([]tables.AddFieldInput, 0, len(rawFields))
	seenKeys := make(map[string]bool, len(rawFields))
	for i, f := range rawFields {
		key := strings.TrimSpace(f.FieldKey)
		if key == "" {
			key = strings.TrimSpace(f.Key)
		}
		if key == "" || !tables.IsValidFieldKey(key) {
			return nil, fmt.Errorf("table asset %q field[%d] has invalid field_key %q", assetPath, i, key)
		}
		if seenKeys[key] {
			return nil, fmt.Errorf("table asset %q duplicate field_key %q", assetPath, key)
		}
		seenKeys[key] = true

		name := strings.TrimSpace(f.Name)
		if name == "" {
			name = strings.TrimSpace(f.Label)
		}
		if name == "" {
			name = key
		}

		opts, err := parseFieldOptions(f.Options)
		if err != nil {
			return nil, fmt.Errorf("table asset %q field %q options: %w", assetPath, key, err)
		}
		if f.Required {
			opts["required"] = true
		}

		rawType := strings.ToLower(strings.TrimSpace(f.Type))
		var normType string
		switch rawType {
		case "", "string":
			normType = tables.FieldTypeText
		case "phone":
			normType = tables.FieldTypeText
			if _, ok := opts["format"]; !ok {
				opts["format"] = "phone"
			}
		case "json":
			normType = tables.FieldTypeLongText
			if _, ok := opts["format"]; !ok {
				opts["format"] = "json"
			}
		default:
			normType = tables.NormalizeFieldType(rawType)
		}
		if !tables.IsValidFieldType(normType) {
			return nil, fmt.Errorf("table asset %q field %q unsupported type %q", assetPath, key, f.Type)
		}
		if expr := firstNonEmpty(f.Expression, f.Formula); expr != "" {
			opts["expression"] = expr
		}

		pos := i
		out = append(out, tables.AddFieldInput{
			FieldKey:      key,
			Name:          name,
			Type:          normType,
			AIBlockPreset: strings.TrimSpace(f.AIBlockPreset),
			Options:       opts,
			Position:      &pos,
			Sensitive:     f.Sensitive,
		})
	}
	return out, nil
}

func parseFieldOptions(raw json.RawMessage) (map[string]any, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return map[string]any{}, nil
	}
	if trimmed[0] == '[' {
		var choices []string
		if err := json.Unmarshal(trimmed, &choices); err != nil {
			return nil, err
		}
		return map[string]any{"choices": choices}, nil
	}
	var obj map[string]any
	if err := json.Unmarshal(trimmed, &obj); err != nil {
		return nil, err
	}
	if obj == nil {
		obj = map[string]any{}
	}
	return obj, nil
}

func fieldNeedsNonDestructiveUpdate(cur tables.Field, want tables.AddFieldInput) bool {
	if cur.Name != want.Name || cur.Sensitive != want.Sensitive {
		return true
	}
	if len(want.Options) > 0 {
		merged := mergeMapCopy(cur.Options, want.Options)
		if !jsonMapsEqual(cur.Options, merged) {
			return true
		}
	}
	return false
}

func (m *Materializer) materializeSkillsStaged(
	ctx context.Context,
	req fitout.MaterializeRequest,
	targetSpace storage.Space,
	files map[string][]byte,
	summary *fitout.MaterializedResourceSummary,
	drifts *[]fitout.AssetDriftItem,
	ledger *[]fitout.AssetLedgerEntry,
	journal *rollbackJournal,
) error {
	type skillEntry struct {
		path     string
		explicit bool
	}
	var entries []skillEntry
	seen := make(map[string]bool)
	for _, rawRef := range req.Spec.Assets.Skills {
		p := cleanAssetRef(rawRef)
		if p == "" || seen[p] {
			continue
		}
		seen[p] = true
		entries = append(entries, skillEntry{path: p, explicit: true})
	}
	if _, hasRoot := files["SKILL.md"]; hasRoot && !seen["SKILL.md"] {
		seen["SKILL.md"] = true
		entries = append(entries, skillEntry{path: "SKILL.md", explicit: false})
	}
	if len(entries) == 0 {
		return nil
	}
	if m.deps.DevStudio == nil {
		for _, e := range entries {
			if e.explicit {
				return errors.New("dev-studio module is not active; cannot materialize declared assets.skills")
			}
		}
		return nil
	}

	existingList, err := m.deps.DevStudio.ListSkills(ctx, devstudio.ListSkillsFilter{
		OrgID:   req.OrgID,
		SpaceID: targetSpace.ID,
		Limit:   200,
	})
	if err != nil {
		return fmt.Errorf("list existing skills: %w", err)
	}
	existingBySlug := make(map[string]devstudio.Skill, len(existingList))
	for _, sk := range existingList {
		if sk.SpaceID == targetSpace.ID {
			existingBySlug[sk.Slug] = sk
		}
	}

	for _, e := range entries {
		rawBytes, ok := files[e.path]
		if !ok {
			if e.explicit {
				return fmt.Errorf("declared skill asset %q not found in archive", e.path)
			}
			continue
		}
		content := string(rawBytes)
		fm, _ := extmanifest.ParseSkillFrontmatter(content)

		skillSlug := deriveSkillSlug(req.Slug, e.path, fm.Name)
		name := firstNonEmpty(fm.Name, req.Spec.Name.DisplayName(skillSlug))
		desc := firstNonEmpty(fm.Description, req.Spec.Description.DisplayName(""))
		ver := firstNonEmpty(fm.Version, req.Version, "1.0.0")
		enabled := true

		prev, existed := existingBySlug[skillSlug]
		if existed {
			priorSk, hadPrior := lookupPriorLedger(req.PriorLedger, fitout.AssetKindSkill, skillSlug, "")
			curSkHash := hashSkillLive(prev)
			skDrifted := hadPrior && priorSk.BaseHash != "" && curSkHash != priorSk.BaseHash
			if skDrifted && !req.ForceOverwriteDrift {
				*drifts = append(*drifts, fitout.AssetDriftItem{
					AssetKind:   fitout.AssetKindSkill,
					AssetSlug:   skillSlug,
					SpaceSlug:   targetSpace.Slug,
					ResourceID:  prev.ID,
					BaseHash:    priorSk.BaseHash,
					CurrentHash: curSkHash,
					Resolution:  fitout.DriftResolutionPreserved,
					Detail:      "SKILL.md content or enabled state customized in L5; preserved",
				})
				*ledger = append(*ledger, fitout.AssetLedgerEntry{
					OrgID:              req.OrgID,
					FitoutSlug:         req.Slug,
					AssetKind:          fitout.AssetKindSkill,
					AssetSlug:          skillSlug,
					SpaceID:            targetSpace.ID,
					SpaceSlug:          targetSpace.Slug,
					ResourceID:         prev.ID,
					BaseHash:           curSkHash,
					LastAppliedVersion: req.Version,
					PreservedDrift:     true,
				})
				summary.Preserved++
				summary.Reused++
				summary.IDs = append(summary.IDs, prev.ID)
				continue
			}
			if skDrifted && req.ForceOverwriteDrift {
				*drifts = append(*drifts, fitout.AssetDriftItem{
					AssetKind:   fitout.AssetKindSkill,
					AssetSlug:   skillSlug,
					SpaceSlug:   targetSpace.Slug,
					ResourceID:  prev.ID,
					BaseHash:    priorSk.BaseHash,
					CurrentHash: curSkHash,
					Resolution:  fitout.DriftResolutionOverwritten,
					Detail:      "SKILL.md overwritten due to force_overwrite_drift=true",
				})
			}
		}

		installed, iErr := m.deps.DevStudio.InstallSkill(ctx, devstudio.InstallSkillInput{
			OrgID:       req.OrgID,
			SpaceID:     targetSpace.ID,
			Slug:        skillSlug,
			Name:        name,
			Description: desc,
			Version:     ver,
			SourcePath:  e.path,
			Content:     content,
			Enabled:     &enabled,
		})
		if iErr != nil {
			return fmt.Errorf("install skill %q (%s): %w", skillSlug, e.path, iErr)
		}
		if !existed {
			instID := installed.ID
			orgID := req.OrgID
			journal.push(func(rCtx context.Context) error {
				return m.deps.DevStudio.DeleteSkill(rCtx, orgID, instID)
			})
			summary.Created++
		} else {
			prevCopy := prev
			orgID := req.OrgID
			journal.push(func(rCtx context.Context) error {
				en := prevCopy.Enabled
				_, rErr := m.deps.DevStudio.InstallSkill(rCtx, devstudio.InstallSkillInput{
					OrgID:       orgID,
					SpaceID:     prevCopy.SpaceID,
					Slug:        prevCopy.Slug,
					Name:        prevCopy.Name,
					Description: prevCopy.Description,
					Version:     prevCopy.Version,
					SourcePath:  prevCopy.SourcePath,
					Content:     prevCopy.ContentMD,
					Enabled:     &en,
				})
				return rErr
			})
			if prev.ContentMD != installed.ContentMD || prev.Version != installed.Version || prev.Name != installed.Name || prev.Enabled != installed.Enabled {
				summary.Updated++
			} else {
				summary.Reused++
			}
		}
		*ledger = append(*ledger, fitout.AssetLedgerEntry{
			OrgID:              req.OrgID,
			FitoutSlug:         req.Slug,
			AssetKind:          fitout.AssetKindSkill,
			AssetSlug:          skillSlug,
			SpaceID:            targetSpace.ID,
			SpaceSlug:          targetSpace.Slug,
			ResourceID:         installed.ID,
			BaseHash:           hashSkillLive(*installed),
			LastAppliedVersion: req.Version,
		})
		summary.IDs = append(summary.IDs, installed.ID)
		existingBySlug[skillSlug] = *installed
	}
	return nil
}
