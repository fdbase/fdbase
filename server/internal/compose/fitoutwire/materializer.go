package fitoutwire

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"path"
	"regexp"
	"sort"
	"strings"
	"sync"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/ext/fitout"
	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/devstudio"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/modules/ontology"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/modules/workflows"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// Deps holds Layer 1/2/3 services used by Materializer to turn declarative Fit-Out
// bundles into live spaces, tables, workflows, skills, KB documents, VFS templates,
// controlled demo seeds, and Tone IR UI slots.
type Deps struct {
	Store       storage.Store
	Tables      *tables.Store
	Workflows   *workflows.Service
	DevStudio   *devstudio.Service
	Ontology    *ontology.Service
	KBVFS       *kb.VFSService
	Container   *extruntime.Container
	ExtRegistry *registry.Registry
	SecretProbe func(ctx context.Context, orgID, spaceID, key, scope string) bool
}

// Materializer implements fitout.TransactionalAssetMaterializer and fitout.FitoutUICleaner.
type Materializer struct {
	deps Deps

	mu             sync.Mutex
	fitoutScope    map[string]*extruntime.Scope
	fitoutHash     map[string]string
	baseOntologies map[string]*extsdk.OntologySchema // key: orgID + ":" + slug
	ontologySpaces map[string]storage.Space          // key: orgID + ":" + slug
}

var (
	_ fitout.AssetMaterializer              = (*Materializer)(nil)
	_ fitout.TransactionalAssetMaterializer = (*Materializer)(nil)
	_ fitout.FitoutUICleaner                = (*Materializer)(nil)
)

// NewMaterializer constructs a real declarative Fit-Out asset materializer.
func NewMaterializer(deps Deps) *Materializer {
	return &Materializer{
		deps:           deps,
		fitoutScope:    make(map[string]*extruntime.Scope),
		fitoutHash:     make(map[string]string),
		baseOntologies: make(map[string]*extsdk.OntologySchema),
		ontologySpaces: make(map[string]storage.Space),
	}
}

func (m *Materializer) resolveKBVFS() *kb.VFSService {
	if m == nil {
		return nil
	}
	if m.deps.KBVFS != nil {
		return m.deps.KBVFS
	}
	if m.deps.Container != nil {
		if svc, ok := extruntime.LookupOne(m.deps.Container, kb.CapVFSService); ok && svc != nil {
			return svc
		}
	}
	return nil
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

// UnregisterFitoutUI disposes any live Cordis UI slots and ExtRegistry entries owned by a Fit-Out slug.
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
	if m.deps.ExtRegistry != nil {
		_ = m.deps.ExtRegistry.Unregister(slug)
		_ = m.deps.ExtRegistry.Unregister("fitout." + slug)
	}
}

// Materialize idempotently materializes all Fit-Out assets and commits UI registrations immediately.
// LifecycleStore prefers MaterializeStaged so DB transactions commit before UI slots flip.
func (m *Materializer) Materialize(ctx context.Context, req fitout.MaterializeRequest) (*fitout.MaterializeReport, error) {
	staged, err := m.MaterializeStaged(ctx, req)
	if err != nil {
		return nil, err
	}
	if staged.CommitUI != nil {
		if err := staged.CommitUI(ctx); err != nil {
			if staged.RollbackDB != nil {
				_ = staged.RollbackDB(context.WithoutCancel(ctx))
			}
			return nil, err
		}
	}
	return staged.Report.Normalize(), nil
}

type rollbackJournal struct {
	steps []func(context.Context) error
}

func (j *rollbackJournal) push(fn func(context.Context) error) {
	if fn != nil {
		j.steps = append(j.steps, fn)
	}
}

func (j *rollbackJournal) runLIFO(ctx context.Context) error {
	if j == nil || len(j.steps) == 0 {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	var firstErr error
	for i := len(j.steps) - 1; i >= 0; i-- {
		if err := j.steps[i](ctx); err != nil && firstErr == nil {
			firstErr = err
		}
	}
	j.steps = nil
	return firstErr
}

// MaterializeStaged executes declarative Fit-Out materialization with a LIFO compensating rollback
// journal (reverting all partial DB mutations immediately on any step error) and defers in-memory
// Cordis Tone IR UI slot + ExtRegistry activation until CommitUI is invoked after DB Commit.
func (m *Materializer) MaterializeStaged(ctx context.Context, req fitout.MaterializeRequest) (*fitout.StagedMaterialization, error) {
	if m == nil {
		rep := (&fitout.MaterializeReport{}).Normalize()
		return &fitout.StagedMaterialization{Report: rep}, nil
	}
	report := (&fitout.MaterializeReport{}).Normalize()
	files := normalizeFileMap(req.Files)
	journal := &rollbackJournal{}
	var ledger []fitout.AssetLedgerEntry

	abortWithRollback := func(err error) (*fitout.StagedMaterialization, error) {
		_ = journal.runLIFO(context.WithoutCancel(ctx))
		return nil, err
	}

	// 1. Materialize declared spaces (+ default space grants) and build multi-space routing index.
	firstSpace, spaceMap, err := m.materializeSpacesStaged(ctx, req, files, &report.Spaces, &ledger, journal)
	if err != nil {
		return abortWithRollback(err)
	}
	defaultSpace, err := m.resolveTargetSpace(ctx, req.OrgID, req.SpaceID, firstSpace)
	if err != nil {
		return abortWithRollback(err)
	}

	// 2. Materialize declarative industry/domain business roles.
	if err := m.materializeRolesStaged(req, &report.Roles, &ledger); err != nil {
		return abortWithRollback(err)
	}

	// 3. Materialize multi-dimensional tables (with space_slug routing & Day-2 3-way drift protection).
	if err := m.materializeTablesStaged(ctx, req, defaultSpace, spaceMap, files, &report.Tables, &report.AssetDrifts, &ledger, journal); err != nil {
		return abortWithRollback(err)
	}

	// 4. Materialize declarative workflows (with space_slug routing & Day-2 L5 drift protection).
	if err := m.materializeWorkflowsStaged(ctx, req, defaultSpace, spaceMap, files, &report.Workflows, &report.AssetDrifts, &ledger, journal); err != nil {
		return abortWithRollback(err)
	}

	// 5. Materialize SKILL.md assets via DevStudio (with static security scan & Day-2 L5 drift protection).
	if err := m.materializeSkillsStaged(ctx, req, defaultSpace, files, &report.Skills, &report.AssetDrifts, &ledger, journal); err != nil {
		return abortWithRollback(err)
	}

	// 6. Materialize Living KB handbooks (kb_documents + legacy assets.brand.kb_handbooks).
	if err := m.materializeKBDocumentsStaged(ctx, req, defaultSpace, spaceMap, files, &report.KBDocuments, &report.AssetDrifts, &ledger, journal); err != nil {
		return abortWithRollback(err)
	}

	// 7. Materialize VFS document templates (.docx/.xlsx/.md).
	if err := m.materializeVFSTemplatesStaged(ctx, req, defaultSpace, spaceMap, files, &report.VFSTemplates, &report.AssetDrifts, &ledger, journal); err != nil {
		return abortWithRollback(err)
	}

	// 8. Materialize controlled demo_seeds inside audited approved execution context (zero lock stripping).
	if err := m.materializeDemoSeedsStaged(ctx, req, defaultSpace, spaceMap, files, &report.DemoSeeds, &ledger, journal); err != nil {
		return abortWithRollback(err)
	}

	// 9. Validate L1 Tone IR dashboards and stage deferred CommitUI closure (zero premature memory mutation).
	commitUI, err := m.stageToneBlocksUI(req, files, &report.ToneBlocks, &ledger)
	if err != nil {
		return abortWithRollback(err)
	}

	// 10. Materialize Enterprise Ontology schema with live L5 Tenant Overlay composition.
	if err := m.materializeOntologyStaged(ctx, req, defaultSpace, files, &ledger, journal); err != nil {
		return abortWithRollback(err)
	}

	// 11. Evaluate required_secrets readiness probes and required_ecosystem_packages.
	report.SecretReadiness = m.evaluateSecretReadiness(ctx, req, defaultSpace, files)
	pendingEco, err := m.resolvePendingEcosystemPackages(req, files)
	if err != nil {
		return abortWithRollback(err)
	}
	report.PendingEcosystemPackages = pendingEco

	return &fitout.StagedMaterialization{
		Report:        report.Normalize(),
		LedgerEntries: ledger,
		CommitUI:      commitUI,
		RollbackDB:    journal.runLIFO,
	}, nil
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
	Slug        string                  `json:"slug"`
	Name        string                  `json:"name"`
	Kind        string                  `json:"kind"`
	Description string                  `json:"description"`
	Grants      []fitout.SpaceGrantSpec `json:"grants,omitempty"`
}

func (m *Materializer) materializeSpacesStaged(
	ctx context.Context,
	req fitout.MaterializeRequest,
	files map[string][]byte,
	summary *fitout.MaterializedResourceSummary,
	ledger *[]fitout.AssetLedgerEntry,
	journal *rollbackJournal,
) (storage.Space, map[string]storage.Space, error) {
	spaceMap := make(map[string]storage.Space)
	if len(req.Spec.Assets.Spaces) == 0 || m.deps.Store == nil || strings.TrimSpace(req.OrgID) == "" {
		return storage.Space{}, spaceMap, nil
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
				return storage.Space{}, nil, fmt.Errorf("parse space asset %q: %w", refPath, err)
			}
			if strings.TrimSpace(def.Slug) == "" {
				def.Slug = stemOf(refPath)
			}
		} else {
			def.Slug = entry
		}

		slug := normalizeSpaceSlug(def.Slug)
		if err := storage.ValidateSlug(slug); err != nil {
			return storage.Space{}, nil, fmt.Errorf("invalid space slug %q (from %q): %w", slug, entry, err)
		}
		if seen[slug] {
			continue
		}
		seen[slug] = true

		var resolvedSpace storage.Space
		if existing, err := m.deps.Store.GetSpaceBySlug(ctx, req.OrgID, slug); err == nil {
			summary.Reused++
			summary.IDs = append(summary.IDs, existing.ID)
			resolvedSpace = existing
		} else if !errors.Is(err, storage.ErrNotFound) {
			return storage.Space{}, nil, fmt.Errorf("lookup space %q: %w", slug, err)
		} else {
			name := strings.TrimSpace(def.Name)
			if name == "" {
				name = humanizeSlug(slug)
			}
			kind := strings.TrimSpace(def.Kind)
			if kind == "" {
				kind = "department"
			}
			created, cErr := m.deps.Store.CreateSpace(ctx, storage.CreateSpaceInput{
				OrgID:       req.OrgID,
				OwnerID:     ownerID,
				Slug:        slug,
				Name:        name,
				Kind:        kind,
				Description: strings.TrimSpace(def.Description),
			})
			if errors.Is(cErr, storage.ErrConflict) {
				existing, getErr := m.deps.Store.GetSpaceBySlug(ctx, req.OrgID, slug)
				if getErr != nil {
					return storage.Space{}, nil, fmt.Errorf("re-fetch space %q after conflict: %w", slug, getErr)
				}
				summary.Reused++
				summary.IDs = append(summary.IDs, existing.ID)
				resolvedSpace = existing
			} else if cErr != nil {
				return storage.Space{}, nil, fmt.Errorf("create space %q: %w", slug, cErr)
			} else {
				createdID := created.ID
				orgID := req.OrgID
				journal.push(func(rCtx context.Context) error {
					if deleter, ok := m.deps.Store.(interface {
						DeleteSpace(ctx context.Context, spaceID, orgID string) error
					}); ok {
						return deleter.DeleteSpace(rCtx, createdID, orgID)
					}
					return nil
				})
				summary.Created++
				summary.IDs = append(summary.IDs, created.ID)
				resolvedSpace = created
			}
		}

		if first.ID == "" {
			first = resolvedSpace
		}
		spaceMap[slug] = resolvedSpace
		*ledger = append(*ledger, fitout.AssetLedgerEntry{
			OrgID:              req.OrgID,
			FitoutSlug:         req.Slug,
			AssetKind:          fitout.AssetKindSpace,
			AssetSlug:          slug,
			SpaceID:            resolvedSpace.ID,
			SpaceSlug:          resolvedSpace.Slug,
			ResourceID:         resolvedSpace.ID,
			BaseHash:           hashCanonicalJSON(map[string]any{"slug": slug, "name": resolvedSpace.Name, "kind": resolvedSpace.Kind}),
			LastAppliedVersion: req.Version,
		})

		for gi, g := range def.Grants {
			grantKey := fmt.Sprintf("%s/grant-%d-%s-%s-%s", slug, gi, g.SubjectType, firstNonEmpty(g.Role, g.Department, g.SubjectID), g.Permission)
			var grantID string
			if req.SpaceGrants != nil {
				applied, gid, gErr := req.SpaceGrants.ApplySpaceGrant(ctx, req.OrgID, resolvedSpace.ID, g)
				if gErr != nil {
					return storage.Space{}, nil, fmt.Errorf("apply space grant on %q: %w", slug, gErr)
				}
				if applied && gid != "" {
					grantID = gid
					applier := req.SpaceGrants
					journal.push(func(rCtx context.Context) error {
						return applier.RemoveSpaceGrantByID(rCtx, gid)
					})
				}
			}
			*ledger = append(*ledger, fitout.AssetLedgerEntry{
				OrgID:              req.OrgID,
				FitoutSlug:         req.Slug,
				AssetKind:          fitout.AssetKindSpaceGrant,
				AssetSlug:          grantKey,
				SpaceID:            resolvedSpace.ID,
				SpaceSlug:          resolvedSpace.Slug,
				ResourceID:         grantID,
				BaseHash:           hashCanonicalJSON(g),
				LastAppliedVersion: req.Version,
				Metadata: map[string]any{
					"subject_type": g.SubjectType,
					"subject_id":   g.SubjectID,
					"department":   g.Department,
					"role":         g.Role,
					"permission":   g.Permission,
				},
			})
		}
	}
	return first, spaceMap, nil
}

func (m *Materializer) resolveAssetSpace(
	ctx context.Context,
	orgID, explicitSpaceSlug string,
	spaceMap map[string]storage.Space,
	defaultSpace storage.Space,
) (storage.Space, error) {
	trimmed := strings.TrimSpace(explicitSpaceSlug)
	if trimmed == "" {
		return defaultSpace, nil
	}
	normSlug := normalizeSpaceSlug(trimmed)
	if sp, ok := spaceMap[normSlug]; ok && (sp.ID != "" || sp.Slug != "") {
		return sp, nil
	}
	if m.deps.Store != nil && strings.TrimSpace(orgID) != "" {
		sp, err := m.deps.Store.GetSpaceBySlug(ctx, strings.TrimSpace(orgID), normSlug)
		if err == nil {
			spaceMap[normSlug] = sp
			return sp, nil
		}
		if !errors.Is(err, storage.ErrNotFound) {
			return storage.Space{}, fmt.Errorf("lookup asset space_slug %q: %w", normSlug, err)
		}
		return storage.Space{}, fmt.Errorf("declared asset space_slug %q not found in organization spaces", normSlug)
	}
	return storage.Space{Slug: normSlug, OrgID: orgID}, nil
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

// stageToneBlocksUI validates all Tone IR documents up front (so invalid JSON/IR aborts the
// entire installation before DB commit) and returns a CommitUI closure that atomically flips
// m.fitoutScope[req.Slug] and ExtRegistry ONLY AFTER PostgreSQL commit succeeds.
func (m *Materializer) stageToneBlocksUI(
	req fitout.MaterializeRequest,
	files map[string][]byte,
	summary *fitout.MaterializedResourceSummary,
	ledger *[]fitout.AssetLedgerEntry,
) (func(context.Context) error, error) {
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
		return func(c context.Context) error {
			if req.IsRollback {
				m.UnregisterFitoutUI(c, req.Slug)
			}
			m.registerDeclarativeFitoutInRegistry(req)
			return nil
		}, nil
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
			return nil, fmt.Errorf("declared tone_blocks asset %q not found in archive", p)
		}
		if _, err := extsdk.ValidateToneIRDocument(rawBytes); err != nil {
			return nil, fmt.Errorf("tone_blocks %q failed L1 Tone IR validation: %w", p, err)
		}
		var doc map[string]any
		if err := json.Unmarshal(rawBytes, &doc); err != nil || doc == nil {
			return nil, fmt.Errorf("parse tone_blocks %q: %w", p, err)
		}
		docID, _ := doc["id"].(string)
		docID = normalizeSkillSlug(firstNonEmpty(docID, fmt.Sprintf("%s-view-%d", req.Slug, idx+1)))
		if seenDocIDs[docID] {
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

		tb := parsedToneBlock{
			slotID:  fmt.Sprintf("fitout.%s.%s", req.Slug, docID),
			docID:   docID,
			titleEN: titleEN,
			titleZH: titleZH,
			doc:     doc,
			raw:     rawBytes,
		}
		parsed = append(parsed, tb)
		*ledger = append(*ledger, fitout.AssetLedgerEntry{
			OrgID:              req.OrgID,
			FitoutSlug:         req.Slug,
			AssetKind:          fitout.AssetKindToneBlock,
			AssetSlug:          tb.slotID,
			ResourceID:         tb.slotID,
			BaseHash:           sha256HexBytes(bytes.TrimSpace(rawBytes)),
			LastAppliedVersion: req.Version,
		})
	}

	var fpBuf bytes.Buffer
	fpBuf.WriteString(req.Version)
	fpBuf.WriteByte('\n')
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
		return func(context.Context) error {
			m.registerDeclarativeFitoutInRegistry(req)
			return nil
		}, nil
	}

	m.mu.Lock()
	prevScope := m.fitoutScope[req.Slug]
	prevFP, hadPrev := m.fitoutHash[req.Slug]
	m.mu.Unlock()

	if hadPrev && prevFP == fingerprint && prevScope != nil {
		for _, tb := range parsed {
			summary.Reused++
			summary.IDs = append(summary.IDs, tb.slotID)
		}
		return func(context.Context) error {
			m.registerDeclarativeFitoutInRegistry(req)
			return nil
		}, nil
	}

	for _, tb := range parsed {
		if hadPrev {
			summary.Updated++
		} else {
			summary.Created++
		}
		summary.IDs = append(summary.IDs, tb.slotID)
	}

	commitFn := func(c context.Context) error {
		if c == nil {
			c = context.Background()
		}
		m.mu.Lock()
		oldScope := m.fitoutScope[req.Slug]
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
				_ = newScope.Dispose(c)
				return fmt.Errorf("register tone_blocks UI slot %q: %w", tb.slotID, err)
			}
		}
		m.fitoutScope[req.Slug] = newScope
		m.fitoutHash[req.Slug] = fingerprint
		m.mu.Unlock()

		if oldScope != nil {
			_ = oldScope.Dispose(c)
		}
		m.registerDeclarativeFitoutInRegistry(req)
		return nil
	}

	return commitFn, nil
}

func (m *Materializer) registerDeclarativeFitoutInRegistry(req fitout.MaterializeRequest) {
	if m == nil || m.deps.ExtRegistry == nil || strings.TrimSpace(req.Slug) == "" {
		return
	}
	if rawExt, ok := req.Files["fdbase-extension.json"]; ok && len(bytes.TrimSpace(rawExt)) > 0 {
		if parsed, err := extsdk.ParseManifestV2(rawExt); err == nil && parsed != nil {
			_ = m.deps.ExtRegistry.UpsertManifest(parsed, nil)
			return
		}
	}
	ver := strings.TrimPrefix(strings.TrimSpace(req.Version), "v")
	if strings.Count(ver, ".") == 1 {
		ver += ".0"
	}
	if ver == "" {
		ver = "0.1.0"
	}
	manifest := &extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "fitout." + req.Slug,
		Slug:          req.Slug,
		Version:       ver,
		Name: map[string]string{
			"en":    firstNonEmpty(req.Spec.Name.EN, req.Spec.Name.ZH, req.Slug),
			"zh-CN": firstNonEmpty(req.Spec.Name.ZH, req.Spec.Name.EN, req.Slug),
		},
		License: "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:      extsdk.TierDeclarative,
			Transport: extsdk.TransportNone,
		},
	}
	if manifest.Validate() != nil {
		manifest.Version = "0.1.0"
	}
	_ = m.deps.ExtRegistry.UpsertManifest(manifest, nil)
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

func stringSetsEqual(a, b []string) bool {
	sa := append([]string(nil), a...)
	sb := append([]string(nil), b...)
	sort.Strings(sa)
	sort.Strings(sb)
	if len(sa) != len(sb) {
		return false
	}
	for i := range sa {
		if sa[i] != sb[i] {
			return false
		}
	}
	return true
}

func (m *Materializer) materializeOntologyStaged(
	ctx context.Context,
	req fitout.MaterializeRequest,
	targetSpace storage.Space,
	files map[string][]byte,
	ledger *[]fitout.AssetLedgerEntry,
	journal *rollbackJournal,
) error {
	ontRef := cleanAssetRef(req.Spec.Ontology)
	if ontRef == "" {
		for _, candidate := range []string{"ontology.yaml", "ontology.yml", "ontology.json"} {
			if _, has := files[candidate]; has {
				ontRef = candidate
				break
			}
		}
	}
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
	baseSchema, err := extsdk.DecodeOntologyRaw(rawBytes)
	if err != nil {
		return fmt.Errorf("fitoutwire: decode ontology %q: %w", ontRef, err)
	}
	if err := baseSchema.Validate(); err != nil {
		return fmt.Errorf("fitoutwire: invalid ontology %q: %w", ontRef, err)
	}

	effectiveSchema, _, err := fitout.ApplyTenantOntologyOverlay(baseSchema, req.TenantOverlay)
	if err != nil {
		return fmt.Errorf("fitoutwire: apply tenant ontology overlay on %q: %w", ontRef, err)
	}

	var prevSchema *extsdk.OntologySchema
	if existing, getErr := m.deps.Ontology.GetSchema(ctx, targetSpace.ID, effectiveSchema.Namespace); getErr == nil && existing != nil {
		cp := existing.BaseSchema
		prevSchema = &cp
		wantJSON, errA := json.Marshal(effectiveSchema)
		curJSON, errB := json.Marshal(existing.BaseSchema)
		if errA == nil && errB == nil && bytes.Equal(wantJSON, curJSON) {
			m.cacheBaseOntology(req.OrgID, req.Slug, targetSpace, baseSchema)
			*ledger = append(*ledger, fitout.AssetLedgerEntry{
				OrgID:              req.OrgID,
				FitoutSlug:         req.Slug,
				AssetKind:          fitout.AssetKindOntology,
				AssetSlug:          effectiveSchema.Namespace,
				SpaceID:            targetSpace.ID,
				SpaceSlug:          targetSpace.Slug,
				ResourceID:         effectiveSchema.Namespace,
				BaseHash:           hashCanonicalJSON(baseSchema),
				LastAppliedVersion: req.Version,
			})
			return nil
		}
	}

	_, _, err = m.deps.Ontology.UpsertSchema(ctx, req.OrgID, targetSpace.ID, targetSpace.Slug, validUUIDOrEmpty(req.Actor), effectiveSchema)
	if err != nil {
		return fmt.Errorf("fitoutwire: deploy ontology namespace %q: %w", effectiveSchema.Namespace, err)
	}
	if prevSchema != nil {
		restoreCopy := prevSchema
		orgID, spID, spSlug, actorID := req.OrgID, targetSpace.ID, targetSpace.Slug, validUUIDOrEmpty(req.Actor)
		journal.push(func(rCtx context.Context) error {
			_, _, rErr := m.deps.Ontology.UpsertSchema(rCtx, orgID, spID, spSlug, actorID, restoreCopy)
			return rErr
		})
	}
	m.cacheBaseOntology(req.OrgID, req.Slug, targetSpace, baseSchema)
	*ledger = append(*ledger, fitout.AssetLedgerEntry{
		OrgID:              req.OrgID,
		FitoutSlug:         req.Slug,
		AssetKind:          fitout.AssetKindOntology,
		AssetSlug:          effectiveSchema.Namespace,
		SpaceID:            targetSpace.ID,
		SpaceSlug:          targetSpace.Slug,
		ResourceID:         effectiveSchema.Namespace,
		BaseHash:           hashCanonicalJSON(baseSchema),
		LastAppliedVersion: req.Version,
	})
	return nil
}

func (m *Materializer) cacheBaseOntology(orgID, slug string, sp storage.Space, base *extsdk.OntologySchema) {
	if m == nil || base == nil {
		return
	}
	key := strings.TrimSpace(orgID) + ":" + strings.TrimSpace(slug)
	m.mu.Lock()
	m.baseOntologies[key] = base
	m.ontologySpaces[key] = sp
	m.mu.Unlock()
}

// GetDeployedBaseOntology returns the active base OntologySchema for (orgID, spaceID, slug).
func (m *Materializer) GetDeployedBaseOntology(ctx context.Context, orgID, spaceID, slug, hintNamespace string) (*extsdk.OntologySchema, error) {
	if m == nil {
		return nil, nil
	}
	key := strings.TrimSpace(orgID) + ":" + strings.TrimSpace(slug)
	m.mu.Lock()
	cached := m.baseOntologies[key]
	sp := m.ontologySpaces[key]
	m.mu.Unlock()
	if cached != nil {
		return cached, nil
	}
	if m.deps.Ontology == nil {
		return nil, nil
	}
	targetSpaceID := strings.TrimSpace(spaceID)
	if targetSpaceID == "" {
		targetSpaceID = sp.ID
	}
	if targetSpaceID == "" {
		if resolved, err := m.resolveTargetSpace(ctx, orgID, "", storage.Space{}); err == nil {
			targetSpaceID = resolved.ID
		}
	}
	if targetSpaceID == "" {
		return nil, nil
	}
	if ns := strings.TrimSpace(hintNamespace); ns != "" {
		if rec, err := m.deps.Ontology.GetSchema(ctx, targetSpaceID, ns); err == nil && rec != nil {
			cp := rec.BaseSchema
			return &cp, nil
		}
	}
	list, err := m.deps.Ontology.ListSchemas(ctx, targetSpaceID)
	if err == nil && len(list) == 1 {
		cp := list[0].BaseSchema
		return &cp, nil
	}
	return nil, nil
}

// ApplyEffectiveOntology deploys a recomputed effective OntologySchema (Base <- L5 Tenant Overlay).
func (m *Materializer) ApplyEffectiveOntology(ctx context.Context, orgID, spaceID, slug, actor string, schema *extsdk.OntologySchema) error {
	if m == nil || m.deps.Ontology == nil || schema == nil {
		return nil
	}
	key := strings.TrimSpace(orgID) + ":" + strings.TrimSpace(slug)
	m.mu.Lock()
	sp := m.ontologySpaces[key]
	m.mu.Unlock()
	if strings.TrimSpace(spaceID) != "" || sp.ID == "" {
		resolved, err := m.resolveTargetSpace(ctx, orgID, spaceID, sp)
		if err != nil {
			return err
		}
		sp = resolved
	}
	if strings.TrimSpace(sp.ID) == "" {
		return nil
	}
	_, _, err := m.deps.Ontology.UpsertSchema(ctx, strings.TrimSpace(orgID), sp.ID, sp.Slug, validUUIDOrEmpty(actor), schema)
	return err
}

func sha256HexBytes(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func hashCanonicalJSON(v any) string {
	raw, err := json.Marshal(v)
	if err != nil {
		return ""
	}
	return sha256HexBytes(raw)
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
