package fitoutwire

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"regexp"
	"strings"
	"sync"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/ext/fitout"
	extmanifest "github.com/fdbase/fdbase/server/internal/ext/manifest"
	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/devstudio"
	"github.com/fdbase/fdbase/server/internal/modules/ontology"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/modules/workflows"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// Deps holds Layer 1/2/3 services used by Materializer to turn declarative Fit-Out
// bundles into live spaces, tables, workflows, skills, and Tone IR UI slots.
type Deps struct {
	Store       storage.Store
	Tables      *tables.Store
	Workflows   *workflows.Service
	DevStudio   *devstudio.Service
	Ontology    *ontology.Service
	Container   *extruntime.Container
	ExtRegistry *registry.Registry
}

// Materializer implements fitout.AssetMaterializer and fitout.FitoutUICleaner.
type Materializer struct {
	deps Deps

	mu          sync.Mutex
	fitoutScope map[string]*extruntime.Scope
	fitoutHash  map[string]string
}

var (
	_ fitout.AssetMaterializer = (*Materializer)(nil)
	_ fitout.FitoutUICleaner   = (*Materializer)(nil)
)

// NewMaterializer constructs a real declarative Fit-Out asset materializer.
func NewMaterializer(deps Deps) *Materializer {
	return &Materializer{
		deps:        deps,
		fitoutScope: make(map[string]*extruntime.Scope),
		fitoutHash:  make(map[string]string),
	}
}

// ResolveActiveCapabilities derives the live host capability set from Cordis Container
// and Extension Registry for Fit-Out compatibility pre-checks.
func ResolveActiveCapabilities(container *extruntime.Container, reg *registry.Registry) map[string]bool {
	caps := map[string]bool{
		"core":            true,
		"spaces":          true,
		"space:read":      true,
		"space:write":     true,
		"approvals":       true,
		"approval:create": true,
		"auth":            true,
		"gateway":         true,
		"brand":           true,
		"ops":             true,
		"fts":             true,
		"native_tools":    true,
		"wire_v2":         true,
	}

	addSlugAliases := func(slug string) {
		s := strings.ToLower(strings.TrimSpace(slug))
		if s == "" {
			return
		}
		caps[s] = true
		if !strings.HasPrefix(s, "ext-") {
			caps["ext-"+s] = true
			caps["ext-"+strings.ReplaceAll(s, "-", "")] = true
		}
		switch s {
		case "tables", "ext-tables":
			caps["tables"] = true
			caps["ext-tables"] = true
			caps["table:read"] = true
			caps["table:write"] = true
		case "workflows", "ext-workflows":
			caps["workflows"] = true
			caps["ext-workflows"] = true
		case "conversations", "ext-conversations":
			caps["conversations"] = true
			caps["ext-conversations"] = true
		case "dev-studio", "ext-devstudio", "ext-dev-studio":
			caps["dev-studio"] = true
			caps["ext-devstudio"] = true
			caps["ext-dev-studio"] = true
		case "kb", "ext-kb", "ext-vfs":
			caps["kb"] = true
			caps["ext-kb"] = true
			caps["ext-vfs"] = true
		case "git-kb", "ext-git", "ext-git-kb":
			caps["git-kb"] = true
			caps["ext-git"] = true
			caps["ext-git-kb"] = true
		case "rag-pgvector", "ext-rag-pgvector":
			caps["rag-pgvector"] = true
			caps["ext-rag-pgvector"] = true
			caps["pg.extension:vector"] = true
		case "ext-refinery", "refinery":
			caps["ext-refinery"] = true
			caps["refinery"] = true
		case "ontology", "ext-ontology", "mod-ontology":
			caps["ontology"] = true
			caps["ext-ontology"] = true
		case "connectors", "ext-connectors", "mod-connectors":
			caps["connectors"] = true
			caps["ext-connectors"] = true
		}
	}

	if container != nil {
		for _, slug := range container.ActivePlugins() {
			addSlugAliases(slug)
		}
		if container.HasPGCapability("pg.extension:vector") {
			caps["pg.extension:vector"] = true
		}
	}
	if reg != nil {
		for _, snap := range reg.List() {
			addSlugAliases(snap.Slug)
		}
	}
	return caps
}

// UnregisterFitoutUI disposes any live Cordis UI slots owned by a Fit-Out slug.
func (m *Materializer) UnregisterFitoutUI(ctx context.Context, slug string) {
	if m == nil {
		return
	}
	slug = strings.TrimSpace(slug)
	if slug == "" {
		return
	}
	m.mu.Lock()
	sc := m.fitoutScope[slug]
	delete(m.fitoutScope, slug)
	delete(m.fitoutHash, slug)
	m.mu.Unlock()
	if sc != nil {
		if ctx == nil {
			ctx = context.Background()
		}
		_ = sc.Dispose(ctx)
	}
}

// Materialize idempotently materializes Spaces, Tables (with exact fld_* keys & formulas),
// Workflows (with HITL approval metadata), Skills, and validated L1 Tone IR views.
// Never drops existing columns, tables, or tenant records.
func (m *Materializer) Materialize(ctx context.Context, req fitout.MaterializeRequest) (*fitout.MaterializeReport, error) {
	if m == nil {
		return (&fitout.MaterializeReport{}).Normalize(), nil
	}
	report := (&fitout.MaterializeReport{}).Normalize()
	files := normalizeFileMap(req.Files)

	// 1. Materialize declared spaces and resolve target space for tables/workflows/skills.
	firstSpace, err := m.materializeSpaces(ctx, req, files, &report.Spaces)
	if err != nil {
		return nil, err
	}
	targetSpace, err := m.resolveTargetSpace(ctx, req.OrgID, req.SpaceID, firstSpace)
	if err != nil {
		return nil, err
	}

	// 2. Materialize multi-dimensional tables (additive & non-destructive).
	if err := m.materializeTables(ctx, req, targetSpace, files, &report.Tables); err != nil {
		return nil, err
	}

	// 3. Materialize declarative workflows (preserving HITL approval_gate metadata).
	if err := m.materializeWorkflows(ctx, req, targetSpace, files, &report.Workflows); err != nil {
		return nil, err
	}

	// 4. Materialize SKILL.md assets via DevStudio (with mandatory static security scanning).
	if err := m.materializeSkills(ctx, req, targetSpace, files, &report.Skills); err != nil {
		return nil, err
	}

	// 5. Validate & register L1 Tone IR dashboards on Cordis UI manifest.
	if err := m.materializeToneBlocks(ctx, req, files, &report.ToneBlocks); err != nil {
		return nil, err
	}

	// 6. Materialize declarative Enterprise Ontology schema (if declared in fitout.json).
	if err := m.materializeOntology(ctx, req, targetSpace, files); err != nil {
		return nil, err
	}

	return report.Normalize(), nil
}

func normalizeFileMap(in map[string][]byte) map[string][]byte {
	out := make(map[string][]byte, len(in))
	for k, v := range in {
		clean := strings.TrimPrefix(path.Clean(strings.ReplaceAll(strings.TrimSpace(k), "\\", "/")), "./")
		out[clean] = v
	}
	return out
}

func cleanAssetRef(ref string) string {
	s := strings.TrimSpace(strings.ReplaceAll(ref, "\\", "/"))
	s = strings.TrimPrefix(s, "./")
	if s == "" || s == "." {
		return ""
	}
	return path.Clean(s)
}

type spaceAssetJSON struct {
	Slug        string `json:"slug"`
	Name        string `json:"name"`
	Kind        string `json:"kind"`
	Description string `json:"description"`
}

func (m *Materializer) materializeSpaces(
	ctx context.Context,
	req fitout.MaterializeRequest,
	files map[string][]byte,
	summary *fitout.MaterializedResourceSummary,
) (storage.Space, error) {
	if len(req.Spec.Assets.Spaces) == 0 || m.deps.Store == nil || strings.TrimSpace(req.OrgID) == "" {
		return storage.Space{}, nil
	}
	var first storage.Space
	seen := make(map[string]bool, len(req.Spec.Assets.Spaces))
	ownerID := validUUIDOrEmpty(req.Actor)

	for _, rawEntry := range req.Spec.Assets.Spaces {
		entry := strings.TrimSpace(rawEntry)
		if entry == "" {
			continue
		}
		var def spaceAssetJSON
		refPath := cleanAssetRef(entry)
		if rawBytes, ok := files[refPath]; ok && strings.HasSuffix(strings.ToLower(refPath), ".json") {
			if err := json.Unmarshal(rawBytes, &def); err != nil {
				return storage.Space{}, fmt.Errorf("parse space asset %q: %w", refPath, err)
			}
			if strings.TrimSpace(def.Slug) == "" {
				def.Slug = stemOf(refPath)
			}
		} else {
			def.Slug = entry
		}

		slug := normalizeSpaceSlug(def.Slug)
		if err := storage.ValidateSlug(slug); err != nil {
			return storage.Space{}, fmt.Errorf("invalid space slug %q (from %q): %w", slug, entry, err)
		}
		if seen[slug] {
			continue
		}
		seen[slug] = true

		if existing, err := m.deps.Store.GetSpaceBySlug(ctx, req.OrgID, slug); err == nil {
			summary.Reused++
			summary.IDs = append(summary.IDs, existing.ID)
			if first.ID == "" {
				first = existing
			}
			continue
		} else if !errors.Is(err, storage.ErrNotFound) {
			return storage.Space{}, fmt.Errorf("lookup space %q: %w", slug, err)
		}

		name := strings.TrimSpace(def.Name)
		if name == "" {
			name = humanizeSlug(slug)
		}
		kind := strings.TrimSpace(def.Kind)
		if kind == "" {
			kind = "department"
		}
		created, err := m.deps.Store.CreateSpace(ctx, storage.CreateSpaceInput{
			OrgID:       req.OrgID,
			OwnerID:     ownerID,
			Slug:        slug,
			Name:        name,
			Kind:        kind,
			Description: strings.TrimSpace(def.Description),
		})
		if errors.Is(err, storage.ErrConflict) {
			existing, getErr := m.deps.Store.GetSpaceBySlug(ctx, req.OrgID, slug)
			if getErr != nil {
				return storage.Space{}, fmt.Errorf("re-fetch space %q after conflict: %w", slug, getErr)
			}
			summary.Reused++
			summary.IDs = append(summary.IDs, existing.ID)
			if first.ID == "" {
				first = existing
			}
			continue
		}
		if err != nil {
			return storage.Space{}, fmt.Errorf("create space %q: %w", slug, err)
		}
		summary.Created++
		summary.IDs = append(summary.IDs, created.ID)
		if first.ID == "" {
			first = created
		}
	}
	return first, nil
}

func (m *Materializer) resolveTargetSpace(ctx context.Context, orgID, requestedSpaceID string, fallbackSpace storage.Space) (storage.Space, error) {
	if m.deps.Store == nil {
		return storage.Space{ID: strings.TrimSpace(requestedSpaceID)}, nil
	}
	orgID = strings.TrimSpace(orgID)
	reqSpace := strings.TrimSpace(requestedSpaceID)

	if reqSpace != "" {
		spaces, err := m.deps.Store.ListSpaces(ctx)
		if err != nil {
			return storage.Space{}, fmt.Errorf("list spaces: %w", err)
		}
		for _, sp := range spaces {
			if orgID != "" && sp.OrgID != "" && sp.OrgID != orgID {
				continue
			}
			if sp.ID == reqSpace || sp.Slug == reqSpace {
				return sp, nil
			}
		}
		return storage.Space{ID: reqSpace, OrgID: orgID}, nil
	}

	if orgID != "" {
		if sp, err := m.deps.Store.GetSpaceBySlug(ctx, orgID, "org-all"); err == nil {
			return sp, nil
		}
	}
	if fallbackSpace.ID != "" {
		return fallbackSpace, nil
	}
	spaces, err := m.deps.Store.ListSpaces(ctx)
	if err != nil {
		return storage.Space{}, fmt.Errorf("list spaces: %w", err)
	}
	for _, sp := range spaces {
		if orgID == "" || sp.OrgID == "" || sp.OrgID == orgID {
			return sp, nil
		}
	}
	return storage.Space{}, nil
}

type tableAssetJSON struct {
	ID                 string            `json:"id"`
	Slug               string            `json:"slug"`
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

func (m *Materializer) materializeTables(
	ctx context.Context,
	req fitout.MaterializeRequest,
	targetSpace storage.Space,
	files map[string][]byte,
	summary *fitout.MaterializedResourceSummary,
) error {
	if len(req.Spec.Assets.Tables) == 0 {
		return nil
	}
	if m.deps.Tables == nil {
		return errors.New("tables module is not active; cannot materialize declared assets.tables")
	}
	if strings.TrimSpace(targetSpace.ID) == "" && strings.TrimSpace(targetSpace.Slug) == "" {
		return errors.New("no target space available to materialize tables")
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

		tblSlug := normalizeTableSlug(doc.Slug, doc.ID, refPath)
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
			if backingMode != "" && created.Table.BackingMode != backingMode {
				bm := backingMode
				if _, uErr := m.deps.Tables.UpdateTable(ctx, created.Table.ID, tables.UpdateTableInput{
					BackingMode: &bm,
				}); uErr != nil {
					return fmt.Errorf("set backing_mode %q on table %q: %w", backingMode, tblSlug, uErr)
				}
			}
			if _, vErr := m.syncTableViews(ctx, created.Table.ID, tblSlug, created.Views, declaredViews, true); vErr != nil {
				return vErr
			}
			summary.Created++
			summary.IDs = append(summary.IDs, created.Table.ID)
			continue
		}

		// Table already exists: apply strictly non-destructive additive updates only.
		// Existing columns, extra user fields, and all table_records are 100% preserved.
		changed := false
		needsMetaUpdate := existing.Table.Name != tblName || existing.Table.Description != tblDesc ||
			(backingMode != "" && existing.Table.BackingMode != backingMode)
		if needsMetaUpdate {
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
			changed = true
		}

		existingByKey := make(map[string]tables.Field, len(existing.Fields))
		for _, f := range existing.Fields {
			existingByKey[f.FieldKey] = f
		}
		for _, fi := range addFields {
			cur, exists := existingByKey[fi.FieldKey]
			if !exists {
				if _, aErr := m.deps.Tables.AddField(ctx, existing.Table.ID, fi); aErr != nil {
					return fmt.Errorf("add field %q on table %q: %w", fi.FieldKey, tblSlug, aErr)
				}
				changed = true
				continue
			}
			if fieldNeedsNonDestructiveUpdate(cur, fi) {
				upd := tables.UpdateFieldInput{
					MergeOptions: true,
				}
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
				changed = true
			}
		}

		if viewsChanged, vErr := m.syncTableViews(ctx, existing.Table.ID, tblSlug, existing.Views, declaredViews, false); vErr != nil {
			return vErr
		} else if viewsChanged {
			changed = true
		}

		if changed {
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

func (m *Materializer) syncTableViews(
	ctx context.Context,
	tableID, tblSlug string,
	existingViews []tables.View,
	declared []parsedTableView,
	isNewTable bool,
) (bool, error) {
	if len(declared) == 0 {
		return false, nil
	}
	changed := false
	if isNewTable && len(existingViews) == 1 {
		first := declared[0]
		n, k, pos := first.Name, first.Kind, 0
		if _, err := m.deps.Tables.UpdateView(ctx, tableID, existingViews[0].ID, tables.UpdateViewInput{
			Name:     &n,
			Kind:     &k,
			Config:   first.Config,
			Position: &pos,
		}); err != nil {
			return false, fmt.Errorf("update default view %q on table %q: %w", first.Name, tblSlug, err)
		}
		for _, v := range declared[1:] {
			if _, err := m.deps.Tables.CreateView(ctx, tableID, v.Name, v.Kind, v.Config); err != nil {
				return false, fmt.Errorf("create view %q (%s) on table %q: %w", v.Name, v.Kind, tblSlug, err)
			}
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
			if _, err := m.deps.Tables.CreateView(ctx, tableID, dv.Name, dv.Kind, dv.Config); err != nil {
				return false, fmt.Errorf("create view %q (%s) on table %q: %w", dv.Name, dv.Kind, tblSlug, err)
			}
			changed = true
			continue
		}
		mergedCfg := mergeMapCopy(match.Config, dv.Config)
		if match.Name != dv.Name || match.Kind != dv.Kind || !jsonMapsEqual(match.Config, mergedCfg) {
			n, k := dv.Name, dv.Kind
			if _, err := m.deps.Tables.UpdateView(ctx, tableID, match.ID, tables.UpdateViewInput{
				Name:   &n,
				Kind:   &k,
				Config: mergedCfg,
			}); err != nil {
				return false, fmt.Errorf("update view %q (%s) on table %q: %w", dv.Name, dv.Kind, tblSlug, err)
			}
			changed = true
		}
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

type workflowAssetJSON struct {
	ID                    string                         `json:"id"`
	Slug                  string                         `json:"slug"`
	Name                  string                         `json:"name"`
	Description           string                         `json:"description"`
	RunAsServicePrincipal *bool                          `json:"run_as_service_principal,omitempty"`
	TriggerType           string                         `json:"trigger_type"`
	TriggerConfig         map[string]any                 `json:"trigger_config,omitempty"`
	Enabled               *bool                          `json:"enabled,omitempty"`
	Schedule              *workflows.UpsertScheduleInput `json:"schedule,omitempty"`
	Steps                 []workflows.WorkflowStep       `json:"steps,omitempty"`
	Nodes                 []workflowNodeAsset            `json:"nodes,omitempty"`
}

type workflowNodeAsset struct {
	ID            string          `json:"id"`
	Name          string          `json:"name"`
	Label         string          `json:"label"`
	Type          string          `json:"type"`
	ApprovalKind  string          `json:"approval_kind"`
	RiskLevel     string          `json:"risk_level"`
	Title         string          `json:"title"`
	Summary       string          `json:"summary"`
	ContextFields []string        `json:"context_fields"`
	Config        json.RawMessage `json:"config"`
}

func (m *Materializer) materializeWorkflows(
	ctx context.Context,
	req fitout.MaterializeRequest,
	targetSpace storage.Space,
	files map[string][]byte,
	summary *fitout.MaterializedResourceSummary,
) error {
	if len(req.Spec.Assets.Workflows) == 0 {
		return nil
	}
	if m.deps.Workflows == nil {
		return errors.New("workflows module is not active; cannot materialize declared assets.workflows")
	}
	if strings.TrimSpace(targetSpace.ID) == "" && strings.TrimSpace(targetSpace.Slug) == "" {
		return errors.New("no target space available to materialize workflows")
	}

	existingList, err := m.deps.Workflows.ListWorkflows(ctx, workflows.ListWorkflowsFilter{
		OrgID:     req.OrgID,
		SpaceID:   targetSpace.ID,
		SpaceSlug: targetSpace.Slug,
	})
	if err != nil {
		return fmt.Errorf("list existing workflows: %w", err)
	}
	existingByKey := make(map[string]workflows.Workflow, len(existingList))
	existingByName := make(map[string]workflows.Workflow, len(existingList))
	for _, wf := range existingList {
		existingByName[strings.ToLower(strings.TrimSpace(wf.Name))] = wf
		if k := extractFitoutWorkflowKey(wf.TriggerConfig); k != "" {
			existingByKey[k] = wf
		}
	}

	seen := make(map[string]bool, len(req.Spec.Assets.Workflows))
	for _, rawRef := range req.Spec.Assets.Workflows {
		refPath := cleanAssetRef(rawRef)
		if refPath == "" || seen[refPath] {
			continue
		}
		seen[refPath] = true

		rawBytes, ok := files[refPath]
		if !ok {
			return fmt.Errorf("declared workflow asset %q not found in archive", refPath)
		}
		var doc workflowAssetJSON
		if err := json.Unmarshal(rawBytes, &doc); err != nil {
			return fmt.Errorf("parse workflow asset %q: %w", refPath, err)
		}

		wfKeyStem := firstNonEmpty(doc.Slug, doc.ID, stemOf(refPath))
		wfMarker := req.Slug + "/" + wfKeyStem
		wfName := strings.TrimSpace(doc.Name)
		if wfName == "" {
			wfName = humanizeSlug(wfKeyStem)
		}
		wfDesc := strings.TrimSpace(doc.Description)
		trigType := strings.TrimSpace(doc.TriggerType)
		if trigType == "" {
			trigType = workflows.TriggerManual
		}
		if !workflows.IsValidTriggerType(trigType) {
			return fmt.Errorf("workflow asset %q unsupported trigger_type %q", refPath, trigType)
		}

		trigCfgMap := make(map[string]any, len(doc.TriggerConfig)+1)
		for k, v := range doc.TriggerConfig {
			trigCfgMap[k] = v
		}
		trigCfgMap["_fitout_workflow_key"] = wfMarker
		trigCfgRaw, err := json.Marshal(trigCfgMap)
		if err != nil {
			return fmt.Errorf("marshal trigger_config for %q: %w", refPath, err)
		}

		steps, err := normalizeWorkflowSteps(refPath, doc.Steps, doc.Nodes)
		if err != nil {
			return err
		}

		enabled := true
		if doc.Enabled != nil {
			enabled = *doc.Enabled
		}

		existing, found := existingByKey[wfMarker]
		if !found {
			existing, found = existingByName[strings.ToLower(wfName)]
		}

		if !found {
			created, cErr := m.deps.Workflows.CreateWorkflow(ctx, workflows.CreateWorkflowInput{
				OrgID:                 req.OrgID,
				SpaceID:               targetSpace.ID,
				SpaceSlug:             targetSpace.Slug,
				Name:                  wfName,
				Description:           wfDesc,
				RunAsServicePrincipal: doc.RunAsServicePrincipal,
				TriggerType:           trigType,
				TriggerConfig:         trigCfgRaw,
				Steps:                 steps,
				Enabled:               &enabled,
				Schedule:              doc.Schedule,
			})
			if cErr != nil {
				return fmt.Errorf("create workflow %q (%s): %w", wfName, refPath, cErr)
			}
			summary.Created++
			summary.IDs = append(summary.IDs, created.ID)
			existingByKey[wfMarker] = created
			existingByName[strings.ToLower(created.Name)] = created
			continue
		}

		if workflowChanged(existing, wfName, wfDesc, trigType, trigCfgRaw, steps, enabled) {
			n, d, tt := wfName, wfDesc, trigType
			st := steps
			en := enabled
			updated, uErr := m.deps.Workflows.UpdateWorkflow(ctx, existing.ID, workflows.UpdateWorkflowInput{
				Name:                  &n,
				Description:           &d,
				RunAsServicePrincipal: doc.RunAsServicePrincipal,
				TriggerType:           &tt,
				TriggerConfig:         trigCfgRaw,
				Steps:                 &st,
				Enabled:               &en,
				Schedule:              doc.Schedule,
			})
			if uErr != nil {
				return fmt.Errorf("update workflow %q (%s): %w", wfName, refPath, uErr)
			}
			summary.Updated++
			summary.IDs = append(summary.IDs, updated.ID)
			existingByKey[wfMarker] = updated
			existingByName[strings.ToLower(updated.Name)] = updated
		} else {
			summary.Reused++
			summary.IDs = append(summary.IDs, existing.ID)
		}
	}
	return nil
}

func normalizeWorkflowSteps(assetPath string, steps []workflows.WorkflowStep, nodes []workflowNodeAsset) ([]workflows.WorkflowStep, error) {
	if len(steps) > 0 {
		out := make([]workflows.WorkflowStep, 0, len(steps))
		for i, st := range steps {
			t := strings.TrimSpace(st.Type)
			if !workflows.IsValidStepType(t) {
				return nil, fmt.Errorf("workflow asset %q step[%d] unsupported type %q", assetPath, i, st.Type)
			}
			st.Type = t
			if len(bytes.TrimSpace(st.Config)) == 0 {
				st.Config = json.RawMessage(`{}`)
			}
			out = append(out, st)
		}
		return out, nil
	}
	if len(nodes) == 0 {
		return []workflows.WorkflowStep{}, nil
	}

	out := make([]workflows.WorkflowStep, 0, len(nodes))
	for i, n := range nodes {
		rawType := strings.ToLower(strings.TrimSpace(n.Type))
		stepType := rawType
		switch rawType {
		case "check", "validate":
			stepType = workflows.StepTypeCondition
		case "approval", "hitl", "approval_gate":
			stepType = workflows.StepTypeApprovalGate
		case "notification":
			stepType = workflows.StepTypeNotify
		}
		if !workflows.IsValidStepType(stepType) {
			return nil, fmt.Errorf("workflow asset %q node[%d] unsupported type %q", assetPath, i, n.Type)
		}

		cfgMap := map[string]any{}
		if len(bytes.TrimSpace(n.Config)) > 0 {
			_ = json.Unmarshal(n.Config, &cfgMap)
		}
		if n.ApprovalKind != "" {
			cfgMap["approval_kind"] = strings.TrimSpace(n.ApprovalKind)
		}
		if n.RiskLevel != "" {
			cfgMap["risk_level"] = strings.TrimSpace(n.RiskLevel)
		}
		if title := firstNonEmpty(n.Title, n.Label, n.Name); title != "" {
			if _, ok := cfgMap["title"]; !ok {
				cfgMap["title"] = title
			}
		}
		if n.Summary != "" {
			cfgMap["summary"] = strings.TrimSpace(n.Summary)
		}
		if len(n.ContextFields) > 0 {
			cfgMap["context_fields"] = n.ContextFields
		}
		cfgRaw, err := json.Marshal(cfgMap)
		if err != nil {
			return nil, fmt.Errorf("marshal node[%d] config in %q: %w", i, assetPath, err)
		}
		out = append(out, workflows.WorkflowStep{
			ID:     firstNonEmpty(n.ID, fmt.Sprintf("step_%d", i+1)),
			Name:   firstNonEmpty(n.Name, n.Label, n.ID),
			Type:   stepType,
			Config: cfgRaw,
		})
	}
	return out, nil
}

func extractFitoutWorkflowKey(raw json.RawMessage) string {
	if len(bytes.TrimSpace(raw)) == 0 {
		return ""
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		return ""
	}
	k, _ := m["_fitout_workflow_key"].(string)
	return strings.TrimSpace(k)
}

func workflowChanged(cur workflows.Workflow, name, desc, trigType string, trigCfg json.RawMessage, steps []workflows.WorkflowStep, enabled bool) bool {
	if cur.Name != name || cur.Description != desc || cur.TriggerType != trigType || cur.Enabled != enabled {
		return true
	}
	if !jsonRawEqual(cur.TriggerConfig, trigCfg) {
		return true
	}
	curStepsRaw, _ := json.Marshal(cur.Steps)
	wantStepsRaw, _ := json.Marshal(steps)
	return !jsonRawEqual(curStepsRaw, wantStepsRaw)
}

func (m *Materializer) materializeSkills(
	ctx context.Context,
	req fitout.MaterializeRequest,
	targetSpace storage.Space,
	files map[string][]byte,
	summary *fitout.MaterializedResourceSummary,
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
			summary.Created++
		} else if prev.ContentMD != installed.ContentMD || prev.Version != installed.Version || prev.Name != installed.Name {
			summary.Updated++
		} else {
			summary.Reused++
		}
		summary.IDs = append(summary.IDs, installed.ID)
		existingBySlug[skillSlug] = *installed
	}
	return nil
}

func (m *Materializer) materializeToneBlocks(
	ctx context.Context,
	req fitout.MaterializeRequest,
	files map[string][]byte,
	summary *fitout.MaterializedResourceSummary,
) error {
	var paths []string
	seen := make(map[string]bool)
	for _, rawRef := range req.Spec.Assets.ToneBlocks {
		p := cleanAssetRef(rawRef)
		if p == "" || seen[p] {
			continue
		}
		seen[p] = true
		paths = append(paths, p)
	}
	if _, hasRoot := files["tone-blocks.json"]; hasRoot && !seen["tone-blocks.json"] {
		seen["tone-blocks.json"] = true
		paths = append(paths, "tone-blocks.json")
	}
	if len(paths) == 0 {
		return nil
	}

	type parsedToneBlock struct {
		slotID  string
		docID   string
		titleEN string
		titleZH string
		doc     map[string]any
		raw     []byte
	}
	parsed := make([]parsedToneBlock, 0, len(paths))
	seenDocIDs := make(map[string]bool, len(paths))

	for idx, p := range paths {
		rawBytes, ok := files[p]
		if !ok {
			return fmt.Errorf("declared tone_blocks asset %q not found in archive", p)
		}
		if _, err := extsdk.ValidateToneIRDocument(rawBytes); err != nil {
			return fmt.Errorf("tone_blocks %q failed L1 Tone IR validation: %w", p, err)
		}
		var doc map[string]any
		if err := json.Unmarshal(rawBytes, &doc); err != nil || doc == nil {
			return fmt.Errorf("parse tone_blocks %q: %w", p, err)
		}
		docID, _ := doc["id"].(string)
		docID = normalizeSkillSlug(firstNonEmpty(docID, fmt.Sprintf("%s-view-%d", req.Slug, idx+1)))
		if seenDocIDs[docID] {
			// Skip byte-duplicate declarations pointing to identical Tone IR doc IDs.
			continue
		}
		seenDocIDs[docID] = true

		docTitle, _ := doc["title"].(string)
		titleEN := firstNonEmpty(req.Spec.Name.EN, docTitle, req.Slug)
		titleZH := firstNonEmpty(req.Spec.Name.ZH, docTitle, titleEN)
		if docTitle != "" {
			titleEN = docTitle
			if strings.TrimSpace(req.Spec.Name.ZH) == "" {
				titleZH = docTitle
			}
		}

		parsed = append(parsed, parsedToneBlock{
			slotID:  fmt.Sprintf("fitout.%s.%s", req.Slug, docID),
			docID:   docID,
			titleEN: titleEN,
			titleZH: titleZH,
			doc:     doc,
			raw:     rawBytes,
		})
	}

	// Compute deterministic content fingerprint across all parsed Tone IR docs for created/updated/reused reporting.
	var fpBuf bytes.Buffer
	for _, tb := range parsed {
		fpBuf.WriteString(tb.slotID)
		fpBuf.WriteByte(':')
		fpBuf.Write(bytes.TrimSpace(tb.raw))
		fpBuf.WriteByte('\n')
	}
	fingerprint := fpBuf.String()

	if m.deps.Container == nil {
		for _, tb := range parsed {
			summary.Reused++
			summary.IDs = append(summary.IDs, tb.slotID)
		}
		return nil
	}

	m.mu.Lock()
	prevScope := m.fitoutScope[req.Slug]
	prevFP, hadPrev := m.fitoutHash[req.Slug]
	if hadPrev && prevFP == fingerprint && prevScope != nil {
		m.mu.Unlock()
		for _, tb := range parsed {
			summary.Reused++
			summary.IDs = append(summary.IDs, tb.slotID)
		}
		return nil
	}

	newScope := m.deps.Container.RootScope().ForkPlugin("fitout:"+req.Slug, req.Slug, extsdk.ScopeLevelHost, nil)
	for idx, tb := range parsed {
		slot := extsdk.UISlotContribution{
			ID:         tb.slotID,
			PluginSlug: req.Slug,
			Slot:       extsdk.UISlotViewRoute,
			Title: map[string]string{
				"en":    tb.titleEN,
				"zh-CN": tb.titleZH,
			},
			Icon:         "layout-dashboard",
			Path:         fmt.Sprintf("/fitouts/%s/%s", req.Slug, tb.docID),
			Order:        100 + idx,
			RequiredRole: extsdk.RoleMember,
			Props: map[string]any{
				"render_tier":    "L1",
				"fitout_slug":    req.Slug,
				"fitout_version": req.Version,
				"tone_ir":        tb.doc,
			},
		}
		if _, err := newScope.RegisterUISlotE(slot); err != nil {
			m.mu.Unlock()
			_ = newScope.Dispose(ctx)
			return fmt.Errorf("register tone_blocks UI slot %q: %w", tb.slotID, err)
		}
	}
	m.fitoutScope[req.Slug] = newScope
	m.fitoutHash[req.Slug] = fingerprint
	m.mu.Unlock()

	if prevScope != nil {
		_ = prevScope.Dispose(ctx)
	}

	for _, tb := range parsed {
		if hadPrev {
			summary.Updated++
		} else {
			summary.Created++
		}
		summary.IDs = append(summary.IDs, tb.slotID)
	}
	return nil
}

var (
	reNonSpaceSlug = regexp.MustCompile(`[^a-z0-9-]+`)
	reMultiDash    = regexp.MustCompile(`-{2,}`)
	reNonTableSlug = regexp.MustCompile(`[^a-z0-9_-]+`)
)

func normalizeSpaceSlug(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	s = strings.ReplaceAll(s, "_", "-")
	s = reNonSpaceSlug.ReplaceAllString(s, "-")
	s = reMultiDash.ReplaceAllString(s, "-")
	s = strings.Trim(s, "-")
	if len(s) > 49 {
		s = strings.TrimRight(s[:49], "-")
	}
	if len(s) < 2 {
		s = "sp-" + s + "0"
	}
	return s
}

func normalizeTableSlug(slug, id, assetPath string) string {
	raw := strings.TrimSpace(slug)
	if raw == "" {
		raw = strings.TrimPrefix(strings.TrimSpace(id), "tbl_")
	}
	if raw == "" {
		raw = stemOf(assetPath)
	}
	s := strings.ToLower(strings.TrimSpace(raw))
	s = reNonTableSlug.ReplaceAllString(s, "_")
	s = strings.Trim(s, "_-")
	if len(s) > 62 {
		s = strings.TrimRight(s[:62], "_-")
	}
	if s == "" {
		s = "fitout_table"
	}
	return s
}

func deriveSkillSlug(fitoutSlug, assetPath, fmName string) string {
	if n := strings.TrimSpace(fmName); n != "" {
		return normalizeSkillSlug(n)
	}
	if strings.EqualFold(assetPath, "SKILL.md") {
		return normalizeSkillSlug(fitoutSlug)
	}
	dir := path.Dir(assetPath)
	base := stemOf(assetPath)
	if strings.EqualFold(base, "skill") && dir != "." && dir != "" {
		return normalizeSkillSlug(fitoutSlug + "-" + path.Base(dir))
	}
	return normalizeSkillSlug(fitoutSlug + "-" + base)
}

func normalizeSkillSlug(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	s = strings.ReplaceAll(s, "_", "-")
	s = reNonSpaceSlug.ReplaceAllString(s, "-")
	s = reMultiDash.ReplaceAllString(s, "-")
	s = strings.Trim(s, "-")
	if len(s) > 60 {
		s = strings.TrimRight(s[:60], "-")
	}
	if s == "" {
		s = "fitout-skill"
	}
	return s
}

func stemOf(p string) string {
	base := path.Base(p)
	ext := path.Ext(base)
	return strings.TrimSuffix(base, ext)
}

func humanizeSlug(slug string) string {
	parts := strings.FieldsFunc(slug, func(r rune) bool { return r == '-' || r == '_' })
	for i, p := range parts {
		if len(p) > 0 {
			parts[i] = strings.ToUpper(p[:1]) + p[1:]
		}
	}
	if len(parts) == 0 {
		return slug
	}
	return strings.Join(parts, " ")
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if t := strings.TrimSpace(v); t != "" {
			return t
		}
	}
	return ""
}

func validUUIDOrEmpty(raw string) string {
	s := strings.TrimSpace(raw)
	if _, err := uuid.Parse(s); err == nil {
		return s
	}
	return ""
}

func mergeMapCopy(base, patch map[string]any) map[string]any {
	out := make(map[string]any, len(base)+len(patch))
	for k, v := range base {
		out[k] = v
	}
	for k, v := range patch {
		out[k] = v
	}
	return out
}

func jsonMapsEqual(a, b map[string]any) bool {
	ab, errA := json.Marshal(a)
	bb, errB := json.Marshal(b)
	if errA != nil || errB != nil {
		return false
	}
	return bytes.Equal(ab, bb)
}

func (m *Materializer) materializeOntology(
	ctx context.Context,
	req fitout.MaterializeRequest,
	targetSpace storage.Space,
	files map[string][]byte,
) error {
	ontRef := cleanAssetRef(req.Spec.Ontology)
	if ontRef == "" || m.deps.Ontology == nil {
		return nil
	}
	if strings.TrimSpace(req.OrgID) == "" || strings.TrimSpace(targetSpace.ID) == "" {
		return nil
	}
	rawBytes, ok := files[ontRef]
	if !ok || len(bytes.TrimSpace(rawBytes)) == 0 {
		return fmt.Errorf("fitoutwire: ontology file %q declared in fitout.json not found in archive", ontRef)
	}
	schema, err := extsdk.DecodeOntologyRaw(rawBytes)
	if err != nil {
		return fmt.Errorf("fitoutwire: decode ontology %q: %w", ontRef, err)
	}
	if err := schema.Validate(); err != nil {
		return fmt.Errorf("fitoutwire: invalid ontology %q: %w", ontRef, err)
	}
	// Idempotency check: skip re-deploying if an active schema with the exact same base definition already exists.
	if existing, getErr := m.deps.Ontology.GetSchema(ctx, targetSpace.ID, schema.Namespace); getErr == nil && existing != nil {
		wantJSON, errA := json.Marshal(schema)
		curJSON, errB := json.Marshal(existing.BaseSchema)
		if errA == nil && errB == nil && bytes.Equal(wantJSON, curJSON) {
			return nil
		}
	}
	_, _, err = m.deps.Ontology.UpsertSchema(ctx, req.OrgID, targetSpace.ID, targetSpace.Slug, validUUIDOrEmpty(req.Actor), schema)
	if err != nil {
		return fmt.Errorf("fitoutwire: deploy ontology namespace %q: %w", schema.Namespace, err)
	}
	return nil
}

func jsonRawEqual(a, b json.RawMessage) bool {
	var va, vb any
	if err := json.Unmarshal(a, &va); err != nil {
		return bytes.Equal(bytes.TrimSpace(a), bytes.TrimSpace(b))
	}
	if err := json.Unmarshal(b, &vb); err != nil {
		return false
	}
	ca, _ := json.Marshal(va)
	cb, _ := json.Marshal(vb)
	return bytes.Equal(ca, cb)
}
