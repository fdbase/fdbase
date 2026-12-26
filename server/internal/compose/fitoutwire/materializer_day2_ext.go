package fitoutwire

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"sort"
	"strings"

	"github.com/fdbase/fdbase/server/internal/ext/fitout"
	"github.com/fdbase/fdbase/server/internal/modules/devstudio"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/modules/workflows"
	"github.com/fdbase/fdbase/server/internal/storage"
)

func qualifySpaceAssetSlug(explicitSpaceSlug, assetSlug string) string {
	sp := strings.TrimSpace(explicitSpaceSlug)
	if sp == "" {
		return assetSlug
	}
	return normalizeSpaceSlug(sp) + "/" + assetSlug
}

func lookupPriorLedger(
	prior map[string]fitout.AssetLedgerEntry,
	kind, primarySlug, fallbackSlug string,
) (fitout.AssetLedgerEntry, bool) {
	if len(prior) == 0 {
		return fitout.AssetLedgerEntry{}, false
	}
	if e, ok := prior[fitout.LedgerKey(kind, primarySlug)]; ok {
		return e, true
	}
	if fallbackSlug != "" {
		if e, ok := prior[fitout.LedgerKey(kind, fallbackSlug)]; ok {
			return e, true
		}
	}
	return fitout.AssetLedgerEntry{}, false
}

// --- Canonical Live Asset State Hashing (Day-2 L5 Drift Detection) ---

func hashTableMetaLive(cur tables.TableWithSchema, declaredFields []tables.AddFieldInput) string {
	locks := append([]string(nil), cur.Table.ApprovalLockFields...)
	sort.Strings(locks)

	declaredKeys := make(map[string]bool, len(declaredFields))
	for _, df := range declaredFields {
		declaredKeys[df.FieldKey] = true
	}
	type fldSnap struct {
		Key       string         `json:"key"`
		Name      string         `json:"name"`
		Type      string         `json:"type"`
		Sensitive bool           `json:"sensitive"`
		Options   map[string]any `json:"options,omitempty"`
	}
	var fields []fldSnap
	for _, f := range cur.Fields {
		if len(declaredKeys) > 0 && !declaredKeys[f.FieldKey] {
			continue
		}
		fields = append(fields, fldSnap{
			Key:       f.FieldKey,
			Name:      f.Name,
			Type:      f.Type,
			Sensitive: f.Sensitive,
			Options:   f.Options,
		})
	}
	sort.Slice(fields, func(i, j int) bool { return fields[i].Key < fields[j].Key })

	return hashCanonicalJSON(map[string]any{
		"name":                 cur.Table.Name,
		"description":          cur.Table.Description,
		"backing_mode":         cur.Table.BackingMode,
		"approval_lock_fields": locks,
		"fields":               fields,
	})
}

func hashViewLive(v tables.View) string {
	return hashCanonicalJSON(map[string]any{
		"name":   v.Name,
		"kind":   v.Kind,
		"config": v.Config,
	})
}

func hashWorkflowLive(wf workflows.Workflow) string {
	var trigCfg any
	if len(bytes.TrimSpace(wf.TriggerConfig)) > 0 {
		_ = json.Unmarshal(wf.TriggerConfig, &trigCfg)
	}
	var toolSchema any
	if len(bytes.TrimSpace(wf.ToolSchema)) > 0 {
		_ = json.Unmarshal(wf.ToolSchema, &toolSchema)
	}
	sv := wf.SchemaVersion
	if sv <= 0 {
		sv = 1
	}
	return hashCanonicalJSON(map[string]any{
		"name":              wf.Name,
		"description":       wf.Description,
		"trigger_type":      wf.TriggerType,
		"trigger_config":    trigCfg,
		"enabled":           wf.Enabled,
		"schema_version":    sv,
		"steps":             wf.Steps,
		"graph":             wf.Graph,
		"published_as_tool": wf.PublishedAsTool,
		"tool_schema":       toolSchema,
	})
}

func hashSkillLive(sk devstudio.Skill) string {
	return hashCanonicalJSON(map[string]any{
		"name":        sk.Name,
		"description": sk.Description,
		"content_md":  sk.ContentMD,
		"enabled":     sk.Enabled,
	})
}

// --- Declarative Business Roles ---

func (m *Materializer) materializeRolesStaged(
	req fitout.MaterializeRequest,
	summary *fitout.MaterializedResourceSummary,
	ledger *[]fitout.AssetLedgerEntry,
) error {
	if len(req.Spec.Roles) == 0 {
		return nil
	}
	for _, role := range req.Spec.Roles {
		roleSlug := strings.ToLower(strings.TrimSpace(role.Slug))
		if roleSlug == "" {
			continue
		}
		h := hashCanonicalJSON(role)
		prior, hadPrior := lookupPriorLedger(req.PriorLedger, fitout.AssetKindRole, roleSlug, "")
		switch {
		case !hadPrior:
			summary.Created++
		case prior.BaseHash != h:
			summary.Updated++
		default:
			summary.Reused++
		}
		summary.IDs = append(summary.IDs, roleSlug)
		*ledger = append(*ledger, fitout.AssetLedgerEntry{
			OrgID:              req.OrgID,
			FitoutSlug:         req.Slug,
			AssetKind:          fitout.AssetKindRole,
			AssetSlug:          roleSlug,
			ResourceID:         roleSlug,
			BaseHash:           h,
			LastAppliedVersion: req.Version,
			Metadata: map[string]any{
				"slug":          roleSlug,
				"base_role":     role.BaseRole,
				"name":          role.Name,
				"permissions":   role.Permissions,
				"abac_defaults": role.ABACDefaults,
			},
		})
	}
	return nil
}

// --- Native Living KB Handbooks & VFS Document Templates ---

func collectKBDocumentSpecs(spec fitout.Spec) []fitout.KBDocumentAsset {
	out := make([]fitout.KBDocumentAsset, 0, len(spec.Assets.KBDocuments)+4)
	seen := make(map[string]bool)
	for _, d := range spec.Assets.KBDocuments {
		p := cleanAssetRef(d.Path)
		if p == "" {
			continue
		}
		d.Path = p
		key := d.SpaceSlug + ":" + p + ":" + d.TargetPath
		if !seen[key] {
			seen[key] = true
			out = append(out, d)
		}
	}
	// Auto-bridge legacy assets.brand.kb_handbooks declarations so commercial Fit-Out bundles
	// materialize their handbooks natively into their Living KB space.
	if len(spec.Assets.Brand) > 0 {
		if rawList, ok := spec.Assets.Brand["kb_handbooks"]; ok {
			switch items := rawList.(type) {
			case []string:
				for _, s := range items {
					if p := cleanAssetRef(s); p != "" && !seen[":"+p+":"] {
						seen[":"+p+":"] = true
						out = append(out, fitout.KBDocumentAsset{Path: p})
					}
				}
			case []any:
				for _, it := range items {
					if s, ok := it.(string); ok {
						if p := cleanAssetRef(s); p != "" && !seen[":"+p+":"] {
							seen[":"+p+":"] = true
							out = append(out, fitout.KBDocumentAsset{Path: p})
						}
					}
				}
			}
		}
	}
	return out
}

func pickPreferredKBSpace(spaceMap map[string]storage.Space, defaultSpace storage.Space) storage.Space {
	var slugs []string
	for sl := range spaceMap {
		if strings.HasSuffix(sl, "-living-kb") || strings.HasSuffix(sl, "-kb") || sl == "living-kb" {
			slugs = append(slugs, sl)
		}
	}
	if len(slugs) > 0 {
		sort.Strings(slugs)
		return spaceMap[slugs[0]]
	}
	return defaultSpace
}

func detectVFSMimeType(filePath, explicit string) string {
	if m := strings.TrimSpace(explicit); m != "" {
		return m
	}
	switch strings.ToLower(path.Ext(filePath)) {
	case ".md", ".markdown":
		return "text/markdown"
	case ".txt":
		return "text/plain"
	case ".json":
		return "application/json"
	case ".yaml", ".yml":
		return "application/yaml"
	case ".csv":
		return "text/csv"
	case ".pdf":
		return "application/pdf"
	case ".docx":
		return "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
	case ".xlsx":
		return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
	case ".pptx":
		return "application/vnd.openxmlformats-officedocument.presentationml.presentation"
	default:
		return "application/octet-stream"
	}
}

func (m *Materializer) materializeKBDocumentsStaged(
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
	docs := collectKBDocumentSpecs(req.Spec)
	if len(docs) == 0 {
		return nil
	}
	vfs := m.resolveKBVFS()
	if vfs == nil {
		// If KB came only from legacy brand.kb_handbooks and VFS is unwired in a minimal unit test, skip gracefully;
		// explicit assets.kb_documents fails closed when KB VFS is absent.
		if len(req.Spec.Assets.KBDocuments) > 0 {
			return errors.New("kb vfs service is not active; cannot materialize declared assets.kb_documents")
		}
		return nil
	}

	kbFallbackSpace := pickPreferredKBSpace(spaceMap, defaultSpace)
	for _, doc := range docs {
		rawBytes, ok := files[doc.Path]
		if !ok {
			if len(req.Spec.Assets.KBDocuments) > 0 {
				return fmt.Errorf("declared kb_documents asset %q not found in archive", doc.Path)
			}
			continue
		}
		targetSpace, err := m.resolveAssetSpace(ctx, req.OrgID, doc.SpaceSlug, spaceMap, kbFallbackSpace)
		if err != nil {
			return fmt.Errorf("kb_documents %q: %w", doc.Path, err)
		}
		targetRel := cleanAssetRef(doc.TargetPath)
		if targetRel == "" {
			targetRel = path.Join("handbooks", path.Base(doc.Path))
		}
		mimeType := detectVFSMimeType(targetRel, doc.MimeType)
		ledgerSlug := targetSpace.Slug + "/" + targetRel

		if err := m.writeManagedVFSAssetStaged(ctx, vfs, req, targetSpace, fitout.AssetKindKBDocument, ledgerSlug, targetRel, rawBytes, mimeType, summary, drifts, ledger, journal); err != nil {
			return fmt.Errorf("materialize kb_document %q -> %s:%s: %w", doc.Path, targetSpace.Slug, targetRel, err)
		}
	}
	return nil
}

func (m *Materializer) materializeVFSTemplatesStaged(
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
	if len(req.Spec.Assets.VFSTemplates) == 0 {
		return nil
	}
	vfs := m.resolveKBVFS()
	if vfs == nil {
		return errors.New("kb vfs service is not active; cannot materialize declared assets.vfs_templates")
	}

	for _, tpl := range req.Spec.Assets.VFSTemplates {
		refPath := cleanAssetRef(tpl.Path)
		rawBytes, ok := files[refPath]
		if !ok {
			return fmt.Errorf("declared vfs_templates asset %q not found in archive", refPath)
		}
		targetSpace, err := m.resolveAssetSpace(ctx, req.OrgID, tpl.SpaceSlug, spaceMap, defaultSpace)
		if err != nil {
			return fmt.Errorf("vfs_templates %q: %w", refPath, err)
		}
		targetRel := cleanAssetRef(tpl.TargetPath)
		if targetRel == "" {
			targetRel = path.Join("templates", path.Base(refPath))
		}
		mimeType := detectVFSMimeType(targetRel, tpl.MimeType)
		ledgerSlug := targetSpace.Slug + "/" + targetRel

		if err := m.writeManagedVFSAssetStaged(ctx, vfs, req, targetSpace, fitout.AssetKindVFSTemplate, ledgerSlug, targetRel, rawBytes, mimeType, summary, drifts, ledger, journal); err != nil {
			return fmt.Errorf("materialize vfs_template %q -> %s:%s: %w", refPath, targetSpace.Slug, targetRel, err)
		}
	}
	return nil
}

func (m *Materializer) writeManagedVFSAssetStaged(
	ctx context.Context,
	vfs *kb.VFSService,
	req fitout.MaterializeRequest,
	targetSpace storage.Space,
	assetKind, ledgerSlug, targetRel string,
	rawBytes []byte,
	mimeType string,
	summary *fitout.MaterializedResourceSummary,
	drifts *[]fitout.AssetDriftItem,
	ledger *[]fitout.AssetLedgerEntry,
	journal *rollbackJournal,
) error {
	if strings.TrimSpace(targetSpace.Slug) == "" {
		return errors.New("target space slug is empty for VFS asset")
	}
	actorID := validUUIDOrEmpty(req.Actor)
	wantHash := sha256HexBytes(rawBytes)

	prevBytes, prevMeta, readErr := vfs.ReadFile(ctx, targetSpace.Slug, targetRel)
	existed := readErr == nil && prevMeta != nil

	if existed {
		curHash := sha256HexBytes(prevBytes)
		prior, hadPrior := lookupPriorLedger(req.PriorLedger, assetKind, ledgerSlug, targetRel)
		drifted := hadPrior && prior.BaseHash != "" && curHash != prior.BaseHash
		if drifted && !req.ForceOverwriteDrift {
			*drifts = append(*drifts, fitout.AssetDriftItem{
				AssetKind:   assetKind,
				AssetSlug:   ledgerSlug,
				SpaceSlug:   targetSpace.Slug,
				ResourceID:  prevMeta.ID,
				BaseHash:    prior.BaseHash,
				CurrentHash: curHash,
				Resolution:  fitout.DriftResolutionPreserved,
				Detail:      "VFS document customized in L5; preserved",
			})
			*ledger = append(*ledger, fitout.AssetLedgerEntry{
				OrgID:              req.OrgID,
				FitoutSlug:         req.Slug,
				AssetKind:          assetKind,
				AssetSlug:          ledgerSlug,
				SpaceID:            targetSpace.ID,
				SpaceSlug:          targetSpace.Slug,
				ResourceID:         prevMeta.ID,
				BaseHash:           curHash,
				LastAppliedVersion: req.Version,
				PreservedDrift:     true,
			})
			summary.Preserved++
			summary.Reused++
			summary.IDs = append(summary.IDs, prevMeta.ID)
			return nil
		}
		if drifted && req.ForceOverwriteDrift {
			*drifts = append(*drifts, fitout.AssetDriftItem{
				AssetKind:   assetKind,
				AssetSlug:   ledgerSlug,
				SpaceSlug:   targetSpace.Slug,
				ResourceID:  prevMeta.ID,
				BaseHash:    prior.BaseHash,
				CurrentHash: curHash,
				Resolution:  fitout.DriftResolutionOverwritten,
				Detail:      "VFS document overwritten due to force_overwrite_drift=true",
			})
		}
		if curHash == wantHash {
			*ledger = append(*ledger, fitout.AssetLedgerEntry{
				OrgID:              req.OrgID,
				FitoutSlug:         req.Slug,
				AssetKind:          assetKind,
				AssetSlug:          ledgerSlug,
				SpaceID:            targetSpace.ID,
				SpaceSlug:          targetSpace.Slug,
				ResourceID:         prevMeta.ID,
				BaseHash:           curHash,
				LastAppliedVersion: req.Version,
			})
			summary.Reused++
			summary.IDs = append(summary.IDs, prevMeta.ID)
			return nil
		}
	}

	written, err := vfs.WriteFile(ctx, targetSpace.Slug, targetRel, rawBytes, mimeType, actorID)
	if err != nil {
		return err
	}
	spSlug := targetSpace.Slug
	if !existed {
		journal.push(func(rCtx context.Context) error {
			_, rErr := vfs.SoftDeleteFile(rCtx, spSlug, targetRel, actorID)
			return rErr
		})
		summary.Created++
	} else {
		restoreBytes := append([]byte(nil), prevBytes...)
		restoreMime := prevMeta.MimeType
		if restoreMime == "" {
			restoreMime = mimeType
		}
		journal.push(func(rCtx context.Context) error {
			_, rErr := vfs.WriteFile(rCtx, spSlug, targetRel, restoreBytes, restoreMime, actorID)
			return rErr
		})
		summary.Updated++
	}
	summary.IDs = append(summary.IDs, written.ID)
	*ledger = append(*ledger, fitout.AssetLedgerEntry{
		OrgID:              req.OrgID,
		FitoutSlug:         req.Slug,
		AssetKind:          assetKind,
		AssetSlug:          ledgerSlug,
		SpaceID:            targetSpace.ID,
		SpaceSlug:          targetSpace.Slug,
		ResourceID:         written.ID,
		BaseHash:           wantHash,
		LastAppliedVersion: req.Version,
	})
	return nil
}

// --- Controlled Demo Seeds (Zero Approval-Lock Stripping) ---

type demoSeedTableGroup struct {
	SpaceSlug string           `json:"space_slug,omitempty"`
	TableSlug string           `json:"table_slug"`
	Records   []map[string]any `json:"records"`
}

func parseDemoSeedPayload(raw []byte, defaultSpaceSlug, defaultTableSlug string) ([]demoSeedTableGroup, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return nil, nil
	}
	// Format 1: Array of {table_slug, space_slug, records: [...]}
	if trimmed[0] == '[' {
		var groups []demoSeedTableGroup
		if err := json.Unmarshal(trimmed, &groups); err != nil {
			return nil, err
		}
		for i := range groups {
			if groups[i].SpaceSlug == "" {
				groups[i].SpaceSlug = defaultSpaceSlug
			}
			if groups[i].TableSlug == "" {
				groups[i].TableSlug = defaultTableSlug
			}
		}
		return groups, nil
	}
	// Format 2: Object with either {"table_slug": "...", "records": [...]} or {"tables": {"<tbl_slug>": [...]}}
	var envelope struct {
		SpaceSlug string                      `json:"space_slug,omitempty"`
		TableSlug string                      `json:"table_slug,omitempty"`
		Records   []map[string]any            `json:"records,omitempty"`
		Tables    map[string]json.RawMessage  `json:"tables,omitempty"`
	}
	if err := json.Unmarshal(trimmed, &envelope); err != nil {
		return nil, err
	}
	spSlug := firstNonEmpty(envelope.SpaceSlug, defaultSpaceSlug)
	var out []demoSeedTableGroup
	if len(envelope.Records) > 0 || envelope.TableSlug != "" {
		tSlug := firstNonEmpty(envelope.TableSlug, defaultTableSlug)
		if tSlug == "" {
			return nil, errors.New("demo seed object missing table_slug")
		}
		out = append(out, demoSeedTableGroup{
			SpaceSlug: spSlug,
			TableSlug: tSlug,
			Records:   envelope.Records,
		})
	}
	if len(envelope.Tables) > 0 {
		keys := make([]string, 0, len(envelope.Tables))
		for k := range envelope.Tables {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			entryRaw := bytes.TrimSpace(envelope.Tables[k])
			if len(entryRaw) == 0 {
				continue
			}
			if entryRaw[0] == '[' {
				var rows []map[string]any
				if err := json.Unmarshal(entryRaw, &rows); err != nil {
					return nil, fmt.Errorf("tables.%s: %w", k, err)
				}
				out = append(out, demoSeedTableGroup{SpaceSlug: spSlug, TableSlug: k, Records: rows})
			} else {
				var grp demoSeedTableGroup
				if err := json.Unmarshal(entryRaw, &grp); err != nil {
					return nil, fmt.Errorf("tables.%s: %w", k, err)
				}
				if grp.TableSlug == "" {
					grp.TableSlug = k
				}
				if grp.SpaceSlug == "" {
					grp.SpaceSlug = spSlug
				}
				out = append(out, grp)
			}
		}
	}
	return out, nil
}

func (m *Materializer) materializeDemoSeedsStaged(
	ctx context.Context,
	req fitout.MaterializeRequest,
	defaultSpace storage.Space,
	spaceMap map[string]storage.Space,
	files map[string][]byte,
	summary *fitout.MaterializedResourceSummary,
	ledger *[]fitout.AssetLedgerEntry,
	journal *rollbackJournal,
) error {
	if len(req.Spec.Assets.DemoSeeds) == 0 {
		return nil
	}
	if m.deps.Tables == nil {
		return errors.New("tables module is not active; cannot materialize declared assets.demo_seeds")
	}

	approvalTag := fmt.Sprintf("fitout-seed:%s@%s", req.Slug, req.Version)
	seedCtx := tables.WithApprovedExecution(tables.WithSystemGovernanceBypass(ctx), approvalTag)
	actor := tables.Actor{
		ID:   validUUIDOrEmpty(req.Actor),
		Type: tables.ActorImport,
	}

	for _, seedAsset := range req.Spec.Assets.DemoSeeds {
		refPath := cleanAssetRef(seedAsset.Path)
		rawBytes, ok := files[refPath]
		if !ok {
			return fmt.Errorf("declared demo_seeds asset %q not found in archive", refPath)
		}
		groups, err := parseDemoSeedPayload(rawBytes, seedAsset.SpaceSlug, seedAsset.TableSlug)
		if err != nil {
			return fmt.Errorf("parse demo_seeds %q: %w", refPath, err)
		}

		for _, grp := range groups {
			targetSpace, sErr := m.resolveAssetSpace(ctx, req.OrgID, grp.SpaceSlug, spaceMap, defaultSpace)
			if sErr != nil {
				return fmt.Errorf("demo_seeds %q table %q: %w", refPath, grp.TableSlug, sErr)
			}
			normTbl := normalizeTableSlug(grp.TableSlug, "", "")
			spaceKey := firstNonEmpty(targetSpace.ID, targetSpace.Slug)
			tblSchema, tErr := m.deps.Tables.GetTableBySlug(seedCtx, spaceKey, normTbl)
			if tErr != nil {
				return fmt.Errorf("demo_seeds %q lookup table %q in space %q: %w", refPath, normTbl, targetSpace.Slug, tErr)
			}

			existingByAnchor := make(map[string]string)
			if qRes, qErr := m.deps.Tables.QueryRecords(seedCtx, tblSchema.Table.ID, tables.QueryRecordsInput{
				Limit:          500,
				IncludeDeleted: true,
				SkipTotal:      true,
			}); qErr == nil {
				for _, rec := range qRes.Items {
					for _, cs := range rec.CellSources {
						if cs.Anchor != "" {
							existingByAnchor[cs.Anchor] = rec.ID
						}
					}
				}
			}

			for idx, row := range grp.Records {
				if len(row) == 0 {
					continue
				}
				rowCopy := make(map[string]any, len(row))
				var explicitKey string
				for k, v := range row {
					if k == "_seed_id" || k == "_id" {
						if s, ok := v.(string); ok {
							explicitKey = strings.TrimSpace(s)
						}
						continue
					}
					rowCopy[k] = v
				}
				seedIdentity := explicitKey
				if seedIdentity == "" {
					seedIdentity = fmt.Sprintf("%s:%s:%d", refPath, normTbl, idx)
				}
				seedLedgerSlug := qualifySpaceAssetSlug(grp.SpaceSlug, fmt.Sprintf("%s/%s", normTbl, seedIdentity))
				seedAnchor := "declarative_demo_seed:" + seedIdentity

				var existingRecID string
				if prior, hadPrior := lookupPriorLedger(req.PriorLedger, fitout.AssetKindDemoSeed, seedLedgerSlug, fmt.Sprintf("%s/%s", normTbl, seedIdentity)); hadPrior && prior.ResourceID != "" {
					if _, getErr := m.deps.Tables.GetRecord(seedCtx, tblSchema.Table.ID, prior.ResourceID, true); getErr == nil {
						existingRecID = prior.ResourceID
					}
				}
				if existingRecID == "" {
					if anchoredID, ok := existingByAnchor[seedAnchor]; ok {
						existingRecID = anchoredID
					}
				}
				if existingRecID != "" {
					summary.Reused++
					summary.IDs = append(summary.IDs, existingRecID)
					*ledger = append(*ledger, fitout.AssetLedgerEntry{
						OrgID:              req.OrgID,
						FitoutSlug:         req.Slug,
						AssetKind:          fitout.AssetKindDemoSeed,
						AssetSlug:          seedLedgerSlug,
						SpaceID:            targetSpace.ID,
						SpaceSlug:          targetSpace.Slug,
						ResourceID:         existingRecID,
						BaseHash:           hashCanonicalJSON(rowCopy),
						LastAppliedVersion: req.Version,
					})
					continue
				}

				cellSources := make(map[string]tables.CellSource, len(rowCopy))
				for k := range rowCopy {
					cellSources[k] = tables.CellSource{
						URI:         fmt.Sprintf("fdb://fitout/%s/%s", req.Slug, req.Version),
						SourceTitle: approvalTag,
						Confidence:  1.0,
						Anchor:      seedAnchor,
					}
				}
				createdRec, uErr := m.deps.Tables.UpsertRecord(seedCtx, tblSchema.Table.ID, actor, tables.UpsertRecordInput{
					Data:        rowCopy,
					CellSources: cellSources,
					BatchID:     approvalTag,
				})
				if uErr != nil {
					return fmt.Errorf("demo_seeds %q insert row %d into %q: %w", refPath, idx, normTbl, uErr)
				}
				tblID := tblSchema.Table.ID
				rid := createdRec.ID
				journal.push(func(rCtx context.Context) error {
					bCtx := tables.WithApprovedExecution(tables.WithSystemGovernanceBypass(rCtx), approvalTag+":rollback")
					return m.deps.Tables.SoftDeleteRecord(bCtx, tblID, rid, actor)
				})
				summary.Created++
				summary.IDs = append(summary.IDs, createdRec.ID)
				*ledger = append(*ledger, fitout.AssetLedgerEntry{
					OrgID:              req.OrgID,
					FitoutSlug:         req.Slug,
					AssetKind:          fitout.AssetKindDemoSeed,
					AssetSlug:          seedLedgerSlug,
					SpaceID:            targetSpace.ID,
					SpaceSlug:          targetSpace.Slug,
					ResourceID:         createdRec.ID,
					BaseHash:           hashCanonicalJSON(rowCopy),
					LastAppliedVersion: req.Version,
				})
			}
		}
	}
	return nil
}

// --- Side-Effect-Free Day-2 Drift Inspection & Secret Readiness Probes ---

// InspectDrift evaluates live workspace assets against fitout_asset_ledger.base_hash without
// mutating any database state, powering dry-run `plan` drift reporting.
func (m *Materializer) InspectDrift(
	ctx context.Context,
	req fitout.DriftCheckRequest,
) ([]fitout.AssetDriftItem, []fitout.SecretReadinessStatus, error) {
	if m == nil {
		return nil, nil, nil
	}
	files := normalizeFileMap(req.Files)
	defaultSpace, _ := m.resolveTargetSpace(ctx, req.OrgID, req.SpaceID, storage.Space{})
	secrets := m.evaluateSecretReadiness(ctx, fitout.MaterializeRequest{
		OrgID:   req.OrgID,
		SpaceID: req.SpaceID,
		Slug:    req.Slug,
		Spec:    req.Spec,
		Files:   files,
	}, defaultSpace, files)

	if len(req.PriorLedger) == 0 {
		return nil, secrets, nil
	}

	resolution := fitout.DriftResolutionPreserved
	if req.ForceOverwriteDrift {
		resolution = fitout.DriftResolutionOverwritten
	}

	keys := make([]string, 0, len(req.PriorLedger))
	for k := range req.PriorLedger {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	var drifts []fitout.AssetDriftItem
	vfs := m.resolveKBVFS()

	for _, k := range keys {
		entry := req.PriorLedger[k]
		if entry.BaseHash == "" {
			continue
		}
		switch entry.AssetKind {
		case fitout.AssetKindWorkflow:
			if m.deps.Workflows == nil || entry.ResourceID == "" {
				continue
			}
			wf, err := m.deps.Workflows.GetWorkflow(ctx, entry.ResourceID)
			if err != nil {
				continue
			}
			curHash := hashWorkflowLive(wf)
			if curHash != entry.BaseHash {
				drifts = append(drifts, fitout.AssetDriftItem{
					AssetKind:   entry.AssetKind,
					AssetSlug:   entry.AssetSlug,
					SpaceSlug:   entry.SpaceSlug,
					ResourceID:  entry.ResourceID,
					BaseHash:    entry.BaseHash,
					CurrentHash: curHash,
					Resolution:  resolution,
					Detail:      "workflow customized in L5",
				})
			}
		case fitout.AssetKindSkill:
			if m.deps.DevStudio == nil {
				continue
			}
			skills, err := m.deps.DevStudio.ListSkills(ctx, devstudio.ListSkillsFilter{
				OrgID:   req.OrgID,
				SpaceID: firstNonEmpty(entry.SpaceID, defaultSpace.ID),
				Limit:   200,
			})
			if err != nil {
				continue
			}
			for _, sk := range skills {
				if (entry.ResourceID != "" && sk.ID == entry.ResourceID) || sk.Slug == entry.AssetSlug {
					curHash := hashSkillLive(sk)
					if curHash != entry.BaseHash {
						drifts = append(drifts, fitout.AssetDriftItem{
							AssetKind:   entry.AssetKind,
							AssetSlug:   entry.AssetSlug,
							SpaceSlug:   entry.SpaceSlug,
							ResourceID:  sk.ID,
							BaseHash:    entry.BaseHash,
							CurrentHash: curHash,
							Resolution:  resolution,
							Detail:      "SKILL.md customized in L5",
						})
					}
					break
				}
			}
		case fitout.AssetKindTable:
			if m.deps.Tables == nil || entry.ResourceID == "" {
				continue
			}
			tbl, err := m.deps.Tables.GetTableWithSchema(ctx, entry.ResourceID)
			if err != nil {
				continue
			}
			declaredFields := m.findDeclaredFieldsForTable(entry.AssetSlug, req.Spec, files)
			curHash := hashTableMetaLive(tbl, declaredFields)
			if curHash != entry.BaseHash {
				drifts = append(drifts, fitout.AssetDriftItem{
					AssetKind:   entry.AssetKind,
					AssetSlug:   entry.AssetSlug,
					SpaceSlug:   entry.SpaceSlug,
					ResourceID:  entry.ResourceID,
					BaseHash:    entry.BaseHash,
					CurrentHash: curHash,
					Resolution:  resolution,
					Detail:      "table metadata or approval_lock_fields customized in L5",
				})
			}
		case fitout.AssetKindView:
			if m.deps.Tables == nil || entry.ResourceID == "" {
				continue
			}
			// Locate parent table from asset slug prefix.
			for _, peer := range req.PriorLedger {
				if peer.AssetKind == fitout.AssetKindTable && peer.ResourceID != "" && strings.HasPrefix(entry.AssetSlug, peer.AssetSlug+"/") {
					if tbl, err := m.deps.Tables.GetTableWithSchema(ctx, peer.ResourceID); err == nil {
						for _, v := range tbl.Views {
							if v.ID == entry.ResourceID {
								curHash := hashViewLive(v)
								if curHash != entry.BaseHash {
									drifts = append(drifts, fitout.AssetDriftItem{
										AssetKind:   entry.AssetKind,
										AssetSlug:   entry.AssetSlug,
										SpaceSlug:   entry.SpaceSlug,
										ResourceID:  entry.ResourceID,
										BaseHash:    entry.BaseHash,
										CurrentHash: curHash,
										Resolution:  resolution,
										Detail:      "table view customized in L5",
									})
								}
								break
							}
						}
					}
					break
				}
			}
		case fitout.AssetKindKBDocument, fitout.AssetKindVFSTemplate:
			if vfs == nil || entry.SpaceSlug == "" {
				continue
			}
			relPath := strings.TrimPrefix(entry.AssetSlug, entry.SpaceSlug+"/")
			data, meta, err := vfs.ReadFile(ctx, entry.SpaceSlug, relPath)
			if err != nil || meta == nil {
				continue
			}
			curHash := sha256HexBytes(data)
			if curHash != entry.BaseHash {
				drifts = append(drifts, fitout.AssetDriftItem{
					AssetKind:   entry.AssetKind,
					AssetSlug:   entry.AssetSlug,
					SpaceSlug:   entry.SpaceSlug,
					ResourceID:  meta.ID,
					BaseHash:    entry.BaseHash,
					CurrentHash: curHash,
					Resolution:  resolution,
					Detail:      "VFS asset customized in L5",
				})
			}
		}
	}
	return drifts, secrets, nil
}

func (m *Materializer) findDeclaredFieldsForTable(tblLedgerSlug string, spec fitout.Spec, files map[string][]byte) []tables.AddFieldInput {
	for _, rawRef := range spec.Assets.Tables {
		refPath := cleanAssetRef(rawRef)
		rawBytes, ok := files[refPath]
		if !ok {
			continue
		}
		var doc tableAssetJSON
		if err := json.Unmarshal(rawBytes, &doc); err != nil {
			continue
		}
		tSlug := normalizeTableSlug(doc.Slug, doc.ID, refPath)
		if qualifySpaceAssetSlug(doc.SpaceSlug, tSlug) == tblLedgerSlug || tSlug == tblLedgerSlug {
			fields, err := parseTableFields(refPath, doc.Fields)
			if err == nil {
				return fields
			}
		}
	}
	return nil
}

func (m *Materializer) evaluateSecretReadiness(
	ctx context.Context,
	req fitout.MaterializeRequest,
	defaultSpace storage.Space,
	files map[string][]byte,
) []fitout.SecretReadinessStatus {
	declared := append([]fitout.RequiredSecretSpec(nil), req.Spec.RequiredSecrets...)
	seen := make(map[string]bool, len(declared))
	for _, s := range declared {
		seen[s.Key] = true
	}
	// Also auto-discover secret_config_key referenced inside bundled workflow trigger_config blocks.
	for _, rawRef := range req.Spec.Assets.Workflows {
		refPath := cleanAssetRef(rawRef)
		rawBytes, ok := files[refPath]
		if !ok {
			continue
		}
		var doc workflowAssetJSON
		if err := json.Unmarshal(rawBytes, &doc); err == nil && len(doc.TriggerConfig) > 0 {
			if sk, ok := doc.TriggerConfig["secret_config_key"].(string); ok {
				sk = strings.TrimSpace(sk)
				if sk != "" && !seen[sk] {
					seen[sk] = true
					declared = append(declared, fitout.RequiredSecretSpec{
						Key:   sk,
						Scope: "workflow",
					})
				}
			}
		}
	}
	if len(declared) == 0 {
		return nil
	}

	credSet := make(map[string]bool)
	if m.deps.Workflows != nil && strings.TrimSpace(req.OrgID) != "" {
		if creds, err := m.deps.Workflows.ListCredentials(ctx, req.OrgID, defaultSpace.ID, defaultSpace.Slug); err == nil {
			for _, c := range creds {
				credSet[strings.ToLower(strings.TrimSpace(c.Name))] = true
			}
		}
	}

	out := make([]fitout.SecretReadinessStatus, 0, len(declared))
	for _, item := range declared {
		key := strings.TrimSpace(item.Key)
		if key == "" {
			continue
		}
		scope := firstNonEmpty(item.Scope, "vault")
		configured := credSet[strings.ToLower(key)]
		if !configured && m.deps.SecretProbe != nil {
			configured = m.deps.SecretProbe(ctx, req.OrgID, defaultSpace.ID, key, scope)
		}
		if !configured {
			if val, ok := lookupNestedSecretValue(req.TenantOverlay, key); ok && val != "" {
				configured = true
			}
		}
		if !configured {
			envKey := "FDBASE_SECRET_" + strings.ToUpper(strings.ReplaceAll(strings.ReplaceAll(key, "-", "_"), ".", "_"))
			if strings.TrimSpace(os.Getenv(envKey)) != "" {
				configured = true
			}
		}
		reason := ""
		if !configured {
			if item.Optional {
				reason = "optional secret not yet configured"
			} else {
				reason = fmt.Sprintf("configure secret %q in %s credentials to enable associated triggers/connectors", key, scope)
			}
		}
		out = append(out, fitout.SecretReadinessStatus{
			Key:        key,
			Scope:      scope,
			Required:   !item.Optional,
			Configured: configured,
			Reason:     reason,
		})
	}
	return out
}

func lookupNestedSecretValue(m map[string]any, key string) (string, bool) {
	if len(m) == 0 {
		return "", false
	}
	if v, ok := m[key].(string); ok && strings.TrimSpace(v) != "" {
		return strings.TrimSpace(v), true
	}
	if secMap, ok := m["secrets"].(map[string]any); ok {
		if v, ok := secMap[key].(string); ok && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v), true
		}
	}
	return "", false
}

// DeactivateBundleAssets soft-disables scheduled/webhook Workflows and DevStudio Skills
// recorded in fitout_asset_ledger upon uninstall or rollback without deleting user data.
func (m *Materializer) DeactivateBundleAssets(
	ctx context.Context,
	orgID, _ string,
	entries []fitout.AssetLedgerEntry,
) error {
	if m == nil || len(entries) == 0 {
		return nil
	}
	disabled := false
	var firstErr error
	for _, e := range entries {
		switch e.AssetKind {
		case fitout.AssetKindWorkflow:
			if m.deps.Workflows == nil || strings.TrimSpace(e.ResourceID) == "" {
				continue
			}
			en := disabled
			if _, err := m.deps.Workflows.UpdateWorkflow(ctx, strings.TrimSpace(e.ResourceID), workflows.UpdateWorkflowInput{
				Enabled: &en,
			}); err != nil && !errors.Is(err, workflows.ErrNotFound) && firstErr == nil {
				firstErr = err
			}
		case fitout.AssetKindSkill:
			if m.deps.DevStudio == nil || strings.TrimSpace(e.ResourceID) == "" || strings.TrimSpace(orgID) == "" {
				continue
			}
			en := disabled
			if _, err := m.deps.DevStudio.UpdateSkill(ctx, strings.TrimSpace(orgID), strings.TrimSpace(e.ResourceID), devstudio.UpdateSkillInput{
				Enabled: &en,
			}); err != nil && firstErr == nil {
				firstErr = err
			}
		}
	}
	return firstErr
}
