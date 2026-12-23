package samples

import (
	"context"
	"embed"
	"encoding/json"
	"fmt"
	"io/fs"
	"sort"
	"strings"
	"sync"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

//go:embed kits/*.json
var embeddedKitsFS embed.FS

type declarativeFileSpec struct {
	RelPath  string `json:"rel_path"`
	MimeType string `json:"mime_type"`
	Content  string `json:"content"`
}

type declarativeTableSpec struct {
	Slug               string       `json:"slug"`
	Name               string       `json:"name"`
	Description        string       `json:"description"`
	ApprovalLockFields []string     `json:"approval_lock_fields,omitempty"`
	Fields             []FieldSpec  `json:"fields"`
	Records            []RecordSpec `json:"records"`
}

type declarativeApprovalSpec struct {
	Kind           string         `json:"kind"`
	SampleKey      string         `json:"sample_key"`
	ContextSummary map[string]any `json:"context_summary"`
	Payload        map[string]any `json:"payload"`
	ImpactMetrics  map[string]any `json:"impact_metrics,omitempty"`
}

type declarativeKitSpec struct {
	Info               SampleKitInfo           `json:"info"`
	Aliases            []string                `json:"aliases,omitempty"`
	LowMarginHighlight bool                    `json:"low_margin_highlight,omitempty"`
	Files              []declarativeFileSpec   `json:"files"`
	Table              declarativeTableSpec    `json:"table"`
	Approval           declarativeApprovalSpec `json:"approval"`
}

var (
	kitsOnce   sync.Once
	kitsByID   map[string]declarativeKitSpec
	kitAliases map[string]string
	kitOrder   []string
)

func loadDeclarativeKits() {
	kitsOnce.Do(func() {
		kitsByID = make(map[string]declarativeKitSpec)
		kitAliases = make(map[string]string)

		entries, err := fs.ReadDir(embeddedKitsFS, "kits")
		if err != nil {
			return
		}
		var specs []declarativeKitSpec
		for _, entry := range entries {
			if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".json") {
				continue
			}
			raw, rErr := embeddedKitsFS.ReadFile("kits/" + entry.Name())
			if rErr != nil {
				continue
			}
			var spec declarativeKitSpec
			if uErr := json.Unmarshal(raw, &spec); uErr != nil || strings.TrimSpace(spec.Info.ID) == "" {
				continue
			}
			specs = append(specs, spec)
		}
		// Keep flagship kits first, then sort alphabetically by ID for deterministic ListKits order.
		sort.Slice(specs, func(i, j int) bool {
			if specs[i].Info.Flagship != specs[j].Info.Flagship {
				return specs[i].Info.Flagship
			}
			return specs[i].Info.ID < specs[j].Info.ID
		})
		for _, spec := range specs {
			kitsByID[spec.Info.ID] = spec
			kitOrder = append(kitOrder, spec.Info.ID)
			for _, alias := range spec.Aliases {
				if a := strings.TrimSpace(alias); a != "" {
					kitAliases[a] = spec.Info.ID
				}
			}
		}
	})
}

func normalizeKitID(kitID string) string {
	loadDeclarativeKits()
	id := strings.TrimSpace(kitID)
	if canonical, ok := kitAliases[id]; ok {
		return canonical
	}
	return id
}

// ListKits returns the catalog of declarative zero-API-key bilingual sample kits.
func ListKits() []SampleKitInfo {
	loadDeclarativeKits()
	out := make([]SampleKitInfo, 0, len(kitOrder))
	for _, id := range kitOrder {
		out = append(out, kitsByID[id].Info)
	}
	return out
}

// GetKit looks up a declarative sample kit by ID (accepting canonical aliases).
func GetKit(kitID string) (SampleKitInfo, bool) {
	loadDeclarativeKits()
	spec, ok := kitsByID[normalizeKitID(kitID)]
	if !ok {
		return SampleKitInfo{}, false
	}
	return spec.Info, true
}

// InstallKit dispatches idempotent installation for any declarative sample kit.
func InstallKit(ctx context.Context, kitID string, deps Dependencies, in InstallInput) (InstallResult, error) {
	loadDeclarativeKits()
	spec, ok := kitsByID[normalizeKitID(kitID)]
	if !ok {
		return InstallResult{}, fmt.Errorf("%w: %q", ErrUnknownKit, kitID)
	}
	return installDeclarativeKit(ctx, spec, deps, in)
}

func installDeclarativeKit(ctx context.Context, spec declarativeKitSpec, deps Dependencies, in InstallInput) (InstallResult, error) {
	spaceSlug := strings.TrimSpace(in.SpaceSlug)
	if spaceSlug == "" {
		return InstallResult{}, fmt.Errorf("%w: space_slug is required", ErrInvalidInput)
	}
	if deps.Files == nil {
		return InstallResult{}, fmt.Errorf("%w: Files dependency (FileWriter) is required", ErrInvalidInput)
	}
	if deps.Tables == nil {
		return InstallResult{}, fmt.Errorf("%w: Tables dependency (TableSeeder) is required", ErrInvalidInput)
	}
	if deps.Approvals == nil {
		return InstallResult{}, fmt.Errorf("%w: Approvals dependency (ApprovalSeeder) is required", ErrInvalidInput)
	}

	fileResults := make(map[string]FileWriteResult, len(spec.Files))
	filesWritten := make([]string, 0, len(spec.Files))
	for _, doc := range spec.Files {
		res, err := deps.Files.WriteAndIndexFile(ctx, FileWriteInput{
			SpaceID:   in.SpaceID,
			SpaceSlug: spaceSlug,
			RelPath:   doc.RelPath,
			MimeType:  doc.MimeType,
			Content:   []byte(doc.Content),
			ActorID:   in.ActorID,
		})
		if err != nil {
			return InstallResult{}, fmt.Errorf("samples: write %s: %w", doc.RelPath, err)
		}
		if res.RelPath == "" {
			res.RelPath = doc.RelPath
		}
		fileResults[doc.RelPath] = res
		filesWritten = append(filesWritten, res.RelPath)
	}

	resolveToken := func(val any, tableRes *TableSeedResult) any {
		s, ok := val.(string)
		if !ok {
			return val
		}
		if strings.HasPrefix(s, "$uri:") {
			rest := strings.TrimPrefix(s, "$uri:")
			relPath, anchor := rest, ""
			if idx := strings.IndexByte(rest, '#'); idx >= 0 {
				relPath, anchor = rest[:idx], rest[idx+1:]
			}
			return buildProvenanceURI(spaceSlug, fileResults[relPath], relPath, anchor)
		}
		if strings.HasPrefix(s, "$file_id:") {
			relPath := strings.TrimPrefix(s, "$file_id:")
			return fileResults[relPath].FileID
		}
		if tableRes != nil {
			switch s {
			case "$table_id":
				return tableRes.TableID
			case "$first_record_id":
				return tableRes.FirstRecordID
			case "$low_margin_row_id":
				return tableRes.LowMarginRowID
			}
		}
		return val
	}

	resolveMap := func(src map[string]any, tableRes *TableSeedResult) map[string]any {
		if src == nil {
			return nil
		}
		out := make(map[string]any, len(src))
		for k, v := range src {
			out[k] = resolveToken(v, tableRes)
		}
		return out
	}

	records := make([]RecordSpec, len(spec.Table.Records))
	for i, r := range spec.Table.Records {
		rec := RecordSpec{
			Data:     resolveMap(r.Data, nil),
			Computed: resolveMap(r.Computed, nil),
		}
		if len(r.CellSources) > 0 {
			rec.CellSources = make(map[string]map[string]any, len(r.CellSources))
			for col, meta := range r.CellSources {
				rec.CellSources[col] = resolveMap(meta, nil)
			}
		}
		records[i] = rec
	}

	tableRes, err := deps.Tables.EnsureSampleTable(ctx, TableSeedInput{
		OrgID:              in.OrgID,
		SpaceID:            in.SpaceID,
		SpaceSlug:          spaceSlug,
		Slug:               spec.Table.Slug,
		Name:               spec.Table.Name,
		Description:        spec.Table.Description,
		ApprovalLockFields: append([]string(nil), spec.Table.ApprovalLockFields...),
		Fields:             append([]FieldSpec(nil), spec.Table.Fields...),
		Records:            records,
		ActorID:            in.ActorID,
	})
	if err != nil {
		return InstallResult{}, fmt.Errorf("samples: seed %s table: %w", spec.Table.Slug, err)
	}

	apvRes, err := deps.Approvals.EnsureSampleApproval(ctx, ApprovalSeedInput{
		OrgID:          in.OrgID,
		SpaceID:        in.SpaceID,
		SpaceSlug:      spaceSlug,
		Kind:           spec.Approval.Kind,
		SampleKey:      spec.Approval.SampleKey,
		RequestedBy:    in.ActorID,
		ContextSummary: resolveMap(spec.Approval.ContextSummary, &tableRes),
		Payload:        resolveMap(spec.Approval.Payload, &tableRes),
		ImpactMetrics:  resolveMap(spec.Approval.ImpactMetrics, &tableRes),
	})
	if err != nil {
		return InstallResult{}, fmt.Errorf("samples: seed %s approval: %w", spec.Info.ID, err)
	}

	return InstallResult{
		KitID:              spec.Info.ID,
		SpaceID:            in.SpaceID,
		SpaceSlug:          spaceSlug,
		AlreadyInstalled:   !tableRes.Created && !apvRes.Created,
		FilesWritten:       filesWritten,
		TableID:            tableRes.TableID,
		TableSlug:          spec.Table.Slug,
		RecordsSeeded:      tableRes.RecordsSeeded,
		ApprovalID:         apvRes.ApprovalID,
		LowMarginHighlight: spec.LowMarginHighlight,
	}, nil
}

func buildProvenanceURI(spaceSlug string, res FileWriteResult, relPath, anchor string) string {
	base := strings.TrimSpace(res.SourceURI)
	if base != "" {
		if idx := strings.IndexByte(base, '#'); idx >= 0 {
			base = base[:idx]
		}
		candidate := base
		if anchor != "" {
			candidate = base + "#" + anchor
		}
		if _, err := extsdk.ParseURI(candidate); err == nil {
			return candidate
		}
	}

	resourceID := strings.TrimSpace(res.FileID)
	if resourceID == "" {
		resourceID = strings.TrimLeft(relPath, "/")
	}
	u := extsdk.ResourceURI{
		Space:      spaceSlug,
		Provider:   "vfs",
		Kind:       "file",
		ResourceID: resourceID,
		Anchor:     anchor,
	}
	return u.Format()
}
