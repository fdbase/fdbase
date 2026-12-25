package projects

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"net/url"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/platform/textutil"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// EvidenceFetcher optionally resolves live source evidence items for a project's linked URIs
// and query (for example from KB hybrid search, git-kb, tables, or meetings).
type EvidenceFetcher func(ctx context.Context, project *Project, links []ProjectLink, query string) ([]ContextItem, error)

// DefaultWorkItemInterface is the default industry-neutral Ontology Interface name queried
// in Context Pack Section 7 ("tasks") when an OntologyInterfaceQuerier is injected.
const DefaultWorkItemInterface = "work_item"

// AssembleInput configures Context Pack IR assembly for a project.
type AssembleInput struct {
	ProjectID         string           `json:"project_id"`
	Query             string           `json:"query,omitempty"`
	BudgetTokens      int              `json:"budget_tokens,omitempty"`
	L1Invariants      []string         `json:"l1_invariants,omitempty"`
	WorkItemInterface string           `json:"work_item_interface,omitempty"`
	Principal         extsdk.Principal `json:"-"`
	EvidenceFetcher   EvidenceFetcher  `json:"-"`
}

// ContextItem is a single cited, authority- and freshness-tagged entry inside a ContextSection.
type ContextItem struct {
	ID          string `json:"id,omitempty"`
	Kind        string `json:"kind,omitempty"`
	Title       string `json:"title"`
	Content     string `json:"content"`
	Citation    string `json:"citation"`
	Authority   string `json:"authority"` // human | agent | inferred
	Freshness   string `json:"freshness"` // fresh | stale | unknown
	StaleReason string `json:"stale_reason,omitempty"`
	SourceRev   string `json:"source_rev,omitempty"`
	Pinned      bool   `json:"pinned,omitempty"`
	Compressed  bool   `json:"compressed,omitempty"`
	Tokens      int    `json:"tokens"`
}

// ContextSection represents one of the 7 ordered sections of a Context Pack IR.
type ContextSection struct {
	Key             string        `json:"key"`
	Title           string        `json:"title"`
	Weight          float64       `json:"weight"`
	AllocatedTokens int           `json:"allocated_tokens"`
	Tokens          int           `json:"tokens"`
	CompressedCount int           `json:"compressed_count,omitempty"`
	DroppedCount    int           `json:"dropped_count,omitempty"`
	Items           []ContextItem `json:"items"`
}

// ContextManifest records reproducible provenance and budget accounting for a ContextPack.
// Identical memory_version + query + budget + L1 invariants + source revisions deterministically
// produce the exact same PackHash.
type ContextManifest struct {
	ProjectID       string            `json:"project_id"`
	SpaceID         string            `json:"space_id,omitempty"`
	SpaceSlug       string            `json:"space_slug,omitempty"`
	MemoryVersion   int               `json:"memory_version"`
	QueryHash       string            `json:"query_hash"`
	PackHash        string            `json:"pack_hash"`
	BudgetTokens    int               `json:"budget_tokens"`
	UsedTokens      int               `json:"used_tokens"`
	L1Tokens        int               `json:"l1_tokens"`
	SourceRevisions map[string]string `json:"source_revisions"`
}

// ContextPack is the 7-section Context Pack IR delivered to Agent harnesses and preview UIs.
type ContextPack struct {
	Manifest     ContextManifest  `json:"manifest"`
	L1Invariants []string         `json:"l1_invariants"`
	Sections     []ContextSection `json:"sections"`
	TotalTokens  int              `json:"total_tokens"`
}

var sectionTitles = map[string]string{
	SectionBrief:       "Project Brief",
	SectionDecisions:   "Decisions & Lessons",
	SectionConstraints: "Constraints & Stakeholders",
	SectionGlossary:    "Glossary & Facts",
	SectionSources:     "Source Evidence",
	SectionSessions:    "Recent Session Summaries",
	SectionTasks:       "Open Questions & Approvals",
}

var sectionKeepPriority = map[string]int{
	SectionSessions:    1,
	SectionSources:     2,
	SectionTasks:       3,
	SectionGlossary:    4,
	SectionBrief:       5,
	SectionDecisions:   6,
	SectionConstraints: 7,
}

// EstimateTokens computes a conservative UTF-8-aware token estimate for mixed ASCII/English and CJK text.
// Never splits multi-byte runes and always returns >= 1 for non-empty strings.
func EstimateTokens(text string) int {
	return textutil.EstimateTokens(text)
}

func calcEstimateTokens(cjkCount, otherBytes int) int {
	tokens := (cjkCount*3+3)/4 + (otherBytes+3)/4
	if tokens < 1 {
		return 1
	}
	return tokens
}

// TruncateToTokens truncates text along valid UTF-8 rune boundaries so EstimateTokens(result) <= maxTokens.
func TruncateToTokens(text string, maxTokens int) string {
	if maxTokens <= 0 || text == "" {
		return ""
	}
	trimmed := strings.TrimSpace(text)
	if trimmed == "" {
		return ""
	}

	const ellipsis = "…"
	const ellipsisBytes = len(ellipsis) // 3 non-CJK UTF-8 bytes

	var (
		cjkCount          int
		otherBytes        int
		bestNoEllipsisEnd int
		bestEllipsisEnd   int
		hasInvalidUTF8    bool
	)

	sliceOut := func(end int) string {
		if end == 0 {
			return ""
		}
		sub := trimmed[:end]
		if hasInvalidUTF8 {
			return string([]rune(sub))
		}
		return sub
	}

	for i := 0; i < len(trimmed); {
		b := trimmed[i]
		var sz int
		var isSpace bool
		if b < utf8.RuneSelf {
			sz = 1
			otherBytes++
			isSpace = b == ' ' || b == '\t' || b == '\n' || b == '\r' || b == '\v' || b == '\f'
		} else {
			var r rune
			r, sz = utf8.DecodeRuneInString(trimmed[i:])
			if r == utf8.RuneError && sz == 1 {
				hasInvalidUTF8 = true
			}
			isSpace = unicode.IsSpace(r)
			if unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Hangul) {
				cjkCount++
			} else {
				n := utf8.RuneLen(r)
				if n < 1 {
					n = 1
				}
				otherBytes += n
			}
		}

		next := i + sz
		if !isSpace {
			toks := calcEstimateTokens(cjkCount, otherBytes)
			if toks > maxTokens {
				if maxTokens <= 2 {
					return sliceOut(bestNoEllipsisEnd)
				}
				if bestEllipsisEnd == 0 {
					return ""
				}
				return sliceOut(bestEllipsisEnd) + ellipsis
			}
			bestNoEllipsisEnd = next
			if maxTokens > 2 && calcEstimateTokens(cjkCount, otherBytes+ellipsisBytes) <= maxTokens {
				bestEllipsisEnd = next
			}
		} else if maxTokens <= 2 && bestNoEllipsisEnd > 0 {
			// Trailing spaces after a fitting prefix do not increase EstimateTokens (which trims).
			bestNoEllipsisEnd = next
		}
		i = next
	}

	return trimmed
}

func estimateItemTokens(item ContextItem) int {
	t := EstimateTokens(item.Title) + EstimateTokens(item.Content)
	if t < 1 && (strings.TrimSpace(item.Title) != "" || strings.TrimSpace(item.Content) != "") {
		return 1
	}
	return t
}

// AssembleContextPack builds a deterministic, budget-bounded 7-section Context Pack IR for a project.
//   - Always outputs the 7 canonical sections: brief, decisions, constraints, glossary, sources, sessions, tasks.
//   - Every item carries citation (fdb:// or https://), authority, freshness (fresh|stale|unknown), and UTF-8 token estimate.
//   - L1 safety & approval invariants are preserved verbatim and NEVER compressed or dropped.
//   - On token overflow, low-authority and stale items are compressed/evicted first so TotalTokens <= BudgetTokens.
//   - Produces a deterministic ContextManifest.PackHash for identical memory_version + inputs + source revisions.
func (s *Service) AssembleContextPack(ctx context.Context, in AssembleInput) (*ContextPack, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(in.ProjectID)); err != nil {
		return nil, fmt.Errorf("%w: invalid project_id", ErrInvalidInput)
	}

	project, err := s.GetProject(ctx, in.ProjectID)
	if err != nil {
		return nil, err
	}

	policy := project.ContextPolicy.Normalize()
	budget := in.BudgetTokens
	if budget <= 0 {
		budget = policy.BudgetTokens
	}
	if budget <= 0 {
		budget = DefaultBudgetTokens
	}

	// Preserve L1 safety & approval invariants verbatim (never compressed or dropped).
	l1Invariants := make([]string, 0, len(in.L1Invariants))
	l1Tokens := 0
	for _, inv := range in.L1Invariants {
		clean := strings.TrimSpace(inv)
		if clean == "" {
			continue
		}
		l1Invariants = append(l1Invariants, clean)
		l1Tokens += EstimateTokens(clean)
	}

	// Fetch active, non-expired memories ordered deterministically.
	memories, err := s.loadActiveMemoriesForPack(ctx, project.ID)
	if err != nil {
		return nil, err
	}

	// Fetch mounted project links ordered deterministically.
	links, err := s.ListLinks(ctx, project.ID)
	if err != nil {
		return nil, err
	}

	// Track canonical source revisions for reproducible PackHash.
	sourceRevisions := make(map[string]string)

	// Initialize the 7 canonical sections.
	sectionMap := make(map[string]*ContextSection, len(OrderedContextSections))
	sections := make([]ContextSection, len(OrderedContextSections))
	for i, key := range OrderedContextSections {
		weight := policy.Sections[key]
		alloc := int(math.Floor(float64(budget) * weight))
		sections[i] = ContextSection{
			Key:             key,
			Title:           sectionTitles[key],
			Weight:          weight,
			AllocatedTokens: alloc,
			Items:           make([]ContextItem, 0),
		}
		sectionMap[key] = &sections[i]
	}

	// Section 1: brief
	if brief := strings.TrimSpace(project.BriefMD); brief != "" {
		item := ContextItem{
			ID:        project.ID,
			Kind:      "brief",
			Title:     project.Name,
			Content:   brief,
			Citation:  projectResourceURI(project.SpaceSlug, project.ID) + "#brief",
			Authority: AuthorityHuman,
			Freshness: FreshnessFresh,
			Pinned:    true,
		}
		item.Tokens = estimateItemTokens(item)
		sectionMap[SectionBrief].Items = append(sectionMap[SectionBrief].Items, item)
	}

	// Sections 2, 3, 4, and open_question portion of Section 7 from active project_memory.
	for _, mem := range memories {
		freshness := FreshnessFresh
		if mem.Stale {
			freshness = FreshnessStale
		}
		memRev := fmt.Sprintf("v%d:%s", mem.Version, freshness)
		citation := memoryResourceURI(project.SpaceSlug, mem.ID)
		sourceRevisions[citation] = memRev

		item := ContextItem{
			ID:          mem.ID,
			Kind:        mem.Kind,
			Title:       mem.Title,
			Content:     mem.ContentMD,
			Citation:    citation,
			Authority:   mem.Authority,
			Freshness:   freshness,
			StaleReason: mem.StaleReason,
			SourceRev:   memRev,
			Pinned:      mem.Authority == AuthorityHuman && !mem.Stale,
		}
		item.Tokens = estimateItemTokens(item)

		switch mem.Kind {
		case MemoryKindDecision, MemoryKindLesson:
			sectionMap[SectionDecisions].Items = append(sectionMap[SectionDecisions].Items, item)
		case MemoryKindConstraint, MemoryKindStakeholder:
			sectionMap[SectionConstraints].Items = append(sectionMap[SectionConstraints].Items, item)
		case MemoryKindGlossary, MemoryKindFact:
			sectionMap[SectionGlossary].Items = append(sectionMap[SectionGlossary].Items, item)
		case MemoryKindOpenQuestion:
			sectionMap[SectionTasks].Items = append(sectionMap[SectionTasks].Items, item)
		default:
			sectionMap[SectionGlossary].Items = append(sectionMap[SectionGlossary].Items, item)
		}
	}

	// Section 5: sources (via EvidenceFetcher when provided, plus optional RAG chunk lookup & project_links).
	sourceItems, err := s.buildSourceItems(ctx, project, links, in.Query, in.EvidenceFetcher, sourceRevisions)
	if err != nil {
		return nil, err
	}
	sectionMap[SectionSources].Items = append(sectionMap[SectionSources].Items, sourceItems...)

	// Section 6: sessions (read-only conversations.summary_text only, never raw messages, bounded by recency_days).
	sessionItems, err := s.loadProjectSessionSummaries(ctx, project, policy.RecencyDays, sourceRevisions)
	if err != nil {
		return nil, err
	}
	sectionMap[SectionSessions].Items = append(sectionMap[SectionSessions].Items, sessionItems...)

	// Section 7: tasks (task-relation links + pending space approvals).
	for _, link := range links {
		if link.Relation != RelationTask {
			continue
		}
		content := strings.TrimSpace(link.Note)
		if content == "" {
			content = link.TargetURI
		}
		item := ContextItem{
			ID:        link.ID,
			Kind:      "task_link",
			Title:     "Task: " + link.TargetURI,
			Content:   content,
			Citation:  link.TargetURI,
			Authority: AuthorityHuman,
			Freshness: FreshnessUnknown,
			Pinned:    link.Pinned,
		}
		item.Tokens = estimateItemTokens(item)
		sectionMap[SectionTasks].Items = append(sectionMap[SectionTasks].Items, item)
	}
	approvalItems, err := s.loadProjectApprovals(ctx, project, sourceRevisions)
	if err != nil {
		return nil, err
	}
	sectionMap[SectionTasks].Items = append(sectionMap[SectionTasks].Items, approvalItems...)

	// Dynamically aggregate polymorphic linked work items via injected generic OntologyInterfaceQuerier
	// (gracefully degrades to empty when no querier or matching interface schema is active).
	workItemPrincipal := in.Principal
	if strings.TrimSpace(workItemPrincipal.UserID) == "" {
		if ctxPrincipal, ok := extsdk.PrincipalFromContext(ctx); ok {
			workItemPrincipal = ctxPrincipal
		}
	}
	if strings.TrimSpace(workItemPrincipal.OrgID) == "" {
		workItemPrincipal.OrgID = project.OrgID
	}
	if strings.TrimSpace(workItemPrincipal.Role) == "" {
		workItemPrincipal.Role = extsdk.RoleMember
	}
	if strings.TrimSpace(workItemPrincipal.SpaceSlug) == "" {
		workItemPrincipal.SpaceSlug = project.SpaceSlug
	}
	workItemItems := s.loadProjectInterfaceWorkItems(ctx, project, workItemPrincipal, in.WorkItemInterface, sourceRevisions)
	sectionMap[SectionTasks].Items = append(sectionMap[SectionTasks].Items, workItemItems...)

	// Sort each section's items deterministically so PackHash is reproducible.
	for i := range sections {
		sortContextItemsDeterministic(sections[i].Items)
	}

	// Enforce hard budget constraint: L1 invariants are NEVER compressed;
	// overflow compresses/evicts low-authority and stale items first.
	enforceBudget(sections, budget, l1Tokens)

	// Recompute section totals and grand total.
	sectionsTotal := 0
	for i := range sections {
		secTok := 0
		for _, item := range sections[i].Items {
			secTok += item.Tokens
		}
		sections[i].Tokens = secTok
		sectionsTotal += secTok
	}
	totalTokens := l1Tokens + sectionsTotal

	queryHash := sha256Hex(strings.TrimSpace(in.Query))
	manifest := ContextManifest{
		ProjectID:       project.ID,
		SpaceID:         project.SpaceID,
		SpaceSlug:       project.SpaceSlug,
		MemoryVersion:   project.MemoryVersion,
		QueryHash:       queryHash,
		BudgetTokens:    budget,
		UsedTokens:      totalTokens,
		L1Tokens:        l1Tokens,
		SourceRevisions: sourceRevisions,
	}
	manifest.PackHash = computePackHash(manifest, l1Invariants, sections)

	return &ContextPack{
		Manifest:     manifest,
		L1Invariants: l1Invariants,
		Sections:     sections,
		TotalTokens:  totalTokens,
	}, nil
}

func (s *Service) loadActiveMemoriesForPack(ctx context.Context, projectID string) ([]ProjectMemory, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT id::text, org_id::text, project_id::text, kind, title, content_md,
		       status, authority, confidence, source_links, COALESCE(supersedes_id::text, ''),
		       version, stale, stale_reason, COALESCE(proposed_by::text, ''),
		       COALESCE(approved_by::text, ''), approved_at, expires_at, created_at, updated_at
		FROM project_memory
		WHERE project_id = $1::uuid
		  AND status = 'active'
		  AND (expires_at IS NULL OR expires_at > now())
		ORDER BY stale ASC,
		         CASE authority WHEN 'human' THEN 0 WHEN 'agent' THEN 1 ELSE 2 END ASC,
		         title ASC,
		         id ASC
	`, projectID)
	if err != nil {
		return nil, fmt.Errorf("projects: load active memories for context pack: %w", err)
	}
	defer rows.Close()

	out := make([]ProjectMemory, 0)
	for rows.Next() {
		mem, err := scanMemory(rows)
		if err != nil {
			return nil, fmt.Errorf("projects: scan active memory: %w", err)
		}
		out = append(out, *mem)
	}
	return out, rows.Err()
}

func (s *Service) buildSourceItems(
	ctx context.Context,
	project *Project,
	links []ProjectLink,
	query string,
	fetcher EvidenceFetcher,
	sourceRevisions map[string]string,
) ([]ContextItem, error) {
	items := make([]ContextItem, 0)
	seenCitations := make(map[string]struct{})

	// 1. Custom EvidenceFetcher takes precedence when supplied.
	if fetcher != nil {
		fetched, err := fetcher(ctx, project, links, query)
		if err != nil {
			return nil, fmt.Errorf("projects: evidence fetcher failed: %w", err)
		}
		for _, raw := range fetched {
			item := normalizeContextItem(raw, project.SpaceSlug)
			if item.Citation != "" {
				seenCitations[item.Citation] = struct{}{}
				if item.SourceRev != "" {
					sourceRevisions[item.Citation] = item.SourceRev
				} else {
					sourceRevisions[item.Citation] = item.Freshness
				}
			}
			items = append(items, item)
		}
	}

	// 2. Optional read-only lookup of indexed chunks for linked fdb:// URIs in the same space
	// (gracefully skipped when the RAG plugin is disabled).
	// Bridges both UUID-based (fdb://<space>/vfs/file/<uuid>) and path-based (fdb://<space>/vfs/file/<rel_path>)
	// links against space_files so mounted vault documents always resolve their indexed chunks and source_rev.
	linkURIs := make([]string, 0, len(links)*2)
	uriAliasToBase := make(map[string]string, len(links)*2)
	relPathToBases := make(map[string][]string)
	for _, l := range links {
		if l.Relation == RelationTask {
			continue
		}
		base := stripURIAnchor(l.TargetURI)
		linkURIs = append(linkURIs, l.TargetURI)
		uriAliasToBase[l.TargetURI] = base
		if base != l.TargetURI {
			linkURIs = append(linkURIs, base)
		}
		uriAliasToBase[base] = base

		if parsed, parseErr := extsdk.ParseURI(base); parseErr == nil &&
			(parsed.Provider == "vfs" || parsed.Provider == "kb") &&
			parsed.Kind == "file" &&
			parsed.Space == project.SpaceSlug {
			if _, uuidErr := uuid.Parse(parsed.ResourceID); uuidErr != nil {
				rawRel := strings.TrimPrefix(parsed.ResourceID, "/")
				if rawRel != "" {
					relPathToBases[rawRel] = append(relPathToBases[rawRel], base)
				}
				if unesc, uErr := url.PathUnescape(rawRel); uErr == nil {
					unesc = strings.TrimPrefix(strings.TrimSpace(unesc), "/")
					if unesc != "" && unesc != rawRel {
						relPathToBases[unesc] = append(relPathToBases[unesc], base)
					}
				}
			}
		}
	}

	if len(relPathToBases) > 0 {
		relPaths := make([]string, 0, len(relPathToBases))
		for rp := range relPathToBases {
			relPaths = append(relPaths, rp)
		}
		var idByRelPath map[string]string
		if vb := s.resolveVFSBridge(); vb != nil {
			if resolved, err := vb.ResolveVFSFileIDsByRelPaths(ctx, project.SpaceID, relPaths); err == nil {
				idByRelPath = resolved
			}
		} else if rr := s.resolveResolverRegistry(); rr != nil {
			idByRelPath = make(map[string]string, len(relPaths))
			for _, rp := range relPaths {
				if res, err := rr.Resolve(ctx, extsdk.Principal{OrgID: project.OrgID}, extsdk.ResourceURI{
					Space:      project.SpaceSlug,
					Provider:   "vfs",
					Kind:       "file",
					ResourceID: rp,
				}); err == nil && res != nil {
					if fid, ok := res.Metadata["file_id"].(string); ok && strings.TrimSpace(fid) != "" {
						idByRelPath[rp] = strings.TrimSpace(fid)
					}
				}
			}
		}
		for rp, fid := range idByRelPath {
			if fid == "" {
				continue
			}
			canonicalUUIDURI := fmt.Sprintf("fdb://%s/vfs/file/%s", project.SpaceSlug, fid)
			linkURIs = append(linkURIs, canonicalUUIDURI)
			for _, origBase := range relPathToBases[rp] {
				uriAliasToBase[canonicalUUIDURI] = origBase
			}
		}
	}

	chunkRevs := make(map[string]string)
	chunkContents := make(map[string]string)
	if ci := s.resolveChunkIndex(); ci != nil && len(linkURIs) > 0 {
		if recs, err := ci.ListByURIs(ctx, project.SpaceID, linkURIs, 48); err == nil {
			for _, rec := range recs {
				rawBase := stripURIAnchor(rec.SourceURI)
				mappedBase, ok := uriAliasToBase[rawBase]
				if !ok {
					mappedBase = rawBase
				}
				snippet := rec.Content
				if rec.HeadingPath != "" {
					snippet = rec.HeadingPath + ": " + rec.Content
				}
				for _, key := range []string{rawBase, mappedBase} {
					if rec.SourceRev != "" {
						chunkRevs[key] = rec.SourceRev
					}
					if _, exists := chunkContents[key]; !exists {
						chunkContents[key] = snippet
					}
				}
			}
		}
	}

	// 3. Emit project_links that were not already returned by EvidenceFetcher.
	for _, l := range links {
		if l.Relation == RelationTask {
			continue
		}
		if _, exists := seenCitations[l.TargetURI]; exists {
			continue
		}
		base := stripURIAnchor(l.TargetURI)
		rev := chunkRevs[base]
		freshness := FreshnessUnknown
		if rev != "" {
			freshness = FreshnessFresh
		}
		content := chunkContents[base]
		if content == "" {
			content = strings.TrimSpace(l.Note)
		}
		if content == "" {
			content = fmt.Sprintf("Linked %s resource (%s)", l.Relation, l.TargetURI)
		}

		item := ContextItem{
			ID:        l.ID,
			Kind:      l.Relation,
			Title:     l.TargetURI,
			Content:   content,
			Citation:  l.TargetURI,
			Authority: AuthorityHuman,
			Freshness: freshness,
			SourceRev: rev,
			Pinned:    l.Pinned,
		}
		item.Tokens = estimateItemTokens(item)
		items = append(items, item)

		if rev != "" {
			sourceRevisions[l.TargetURI] = rev
		} else {
			sourceRevisions[l.TargetURI] = fmt.Sprintf("link:%s:%v", l.Relation, l.Pinned)
		}
	}

	return items, nil
}

func (s *Service) loadProjectSessionSummaries(
	ctx context.Context,
	project *Project,
	recencyDays int,
	sourceRevisions map[string]string,
) ([]ContextItem, error) {
	if recencyDays <= 0 {
		recencyDays = DefaultRecencyDays
	}
	cb := s.resolveConversationBridge()
	if cb == nil {
		return []ContextItem{}, nil
	}
	summaries, err := cb.ListProjectSessionSummaries(ctx, project.ID, project.SpaceID, recencyDays, 10)
	if err != nil {
		return []ContextItem{}, nil
	}

	items := make([]ContextItem, 0, len(summaries))
	for _, sm := range summaries {
		citation := fmt.Sprintf("fdb://%s/conversations/conversation/%s", project.SpaceSlug, sm.ID)
		rev := fmt.Sprintf("conv-v%d", sm.MemoryVersion)
		sourceRevisions[citation] = rev
		item := ContextItem{
			ID:        sm.ID,
			Kind:      "session_summary",
			Title:     sm.Title,
			Content:   sm.SummaryText,
			Citation:  citation,
			Authority: AuthorityAgent,
			Freshness: FreshnessFresh,
			SourceRev: rev,
		}
		item.Tokens = estimateItemTokens(item)
		items = append(items, item)
	}
	return items, nil
}

func (s *Service) loadProjectApprovals(
	ctx context.Context,
	project *Project,
	sourceRevisions map[string]string,
) ([]ContextItem, error) {
	ab := s.resolveApprovalBridge()
	if ab == nil {
		return []ContextItem{}, nil
	}
	var convIDs []string
	if cb := s.resolveConversationBridge(); cb != nil {
		convIDs, _ = cb.ListProjectConversationIDs(ctx, project.ID, project.SpaceID)
	}
	pending, err := ab.ListPendingProjectApprovals(ctx, project.SpaceID, project.ID, convIDs, 10)
	if err != nil {
		return []ContextItem{}, nil
	}

	items := make([]ContextItem, 0, len(pending))
	for _, p := range pending {
		citation := fmt.Sprintf("fdb://%s/approvals/approval/%s", project.SpaceSlug, p.ID)
		sourceRevisions[citation] = p.Status
		content := strings.TrimSpace(string(p.ContextSummary))
		if content == "" || content == "{}" {
			content = fmt.Sprintf("Pending %s approval", p.Kind)
		}
		item := ContextItem{
			ID:        p.ID,
			Kind:      "approval:" + p.Kind,
			Title:     fmt.Sprintf("Approval (%s): %s", p.Kind, p.Status),
			Content:   content,
			Citation:  citation,
			Authority: AuthorityHuman,
			Freshness: FreshnessFresh,
			SourceRev: p.Status,
			Pinned:    true,
		}
		item.Tokens = estimateItemTokens(item)
		items = append(items, item)
	}
	return items, nil
}

func (s *Service) loadProjectInterfaceWorkItems(
	ctx context.Context,
	project *Project,
	principal extsdk.Principal,
	ifaceName string,
	sourceRevisions map[string]string,
) []ContextItem {
	querier := s.resolveOntologyInterfaceQuerier()
	if querier == nil || project == nil {
		return nil
	}
	iface := strings.TrimSpace(ifaceName)
	if iface == "" {
		iface = DefaultWorkItemInterface
	}
	projURI := projectResourceURI(project.SpaceSlug, project.ID)
	rawItems, err := querier.QueryInterface(ctx, project.SpaceID, project.SpaceSlug, principal, contracts.OntologyInterfaceQuery{
		Interface: iface,
		Filters: []contracts.OntologyInterfaceFilter{
			{Property: "context_project_uri", Op: "eq", Value: projURI},
		},
		Limit: 20,
	})
	if err != nil || len(rawItems) == 0 {
		return nil
	}

	items := make([]ContextItem, 0, len(rawItems))
	for _, wi := range rawItems {
		citation := strings.TrimSpace(wi.URI)
		if citation == "" {
			citation = fmt.Sprintf("fdb://%s/ontology/%s/%s:%s", project.SpaceSlug, wi.ObjectType, wi.Namespace, wi.ID)
		}
		itemKey := strings.TrimSpace(fmt.Sprint(wi.Properties["item_key"]))
		if itemKey == "<nil>" {
			itemKey = ""
		}
		title := strings.TrimSpace(wi.Title)
		if title == "" {
			if rawT, ok := wi.Properties["title"]; ok && rawT != nil {
				title = strings.TrimSpace(fmt.Sprint(rawT))
			}
		}
		if title == "" {
			title = wi.ID
		}
		if itemKey != "" && !strings.HasPrefix(title, itemKey) {
			title = itemKey + " " + title
		}

		var parts []string
		for _, field := range []struct {
			key   string
			label string
		}{
			{"status_category", "status"},
			{"priority", "priority"},
			{"due_date", "due"},
			{"assignee_id", "assignee"},
			{"source_system", "source"},
		} {
			if val, ok := wi.Properties[field.key]; ok && val != nil {
				str := strings.TrimSpace(fmt.Sprint(val))
				if str != "" && str != "<nil>" {
					parts = append(parts, field.label+"="+str)
				}
			}
		}
		content := strings.Join(parts, " | ")
		if content == "" {
			content = title
		}

		rev := wi.Namespace + ":" + wi.ObjectType
		if etag, ok := wi.Properties["source_etag"]; ok && etag != nil && strings.TrimSpace(fmt.Sprint(etag)) != "" {
			rev += ":" + strings.TrimSpace(fmt.Sprint(etag))
		} else if wi.UpdatedAt != nil && !wi.UpdatedAt.IsZero() {
			rev += ":" + wi.UpdatedAt.UTC().Format("2006-01-02T15:04:05Z")
		} else {
			rev += ":" + wi.ID
		}
		sourceRevisions[citation] = rev

		statusCat := strings.ToLower(strings.TrimSpace(fmt.Sprint(wi.Properties["status_category"])))
		prio := strings.ToUpper(strings.TrimSpace(fmt.Sprint(wi.Properties["priority"])))
		pinned := statusCat == "blocked" || prio == "P0"

		kind := "work_item"
		if strings.TrimSpace(wi.ObjectType) != "" {
			kind = "work_item:" + strings.TrimSpace(wi.ObjectType)
		}
		item := ContextItem{
			ID:        wi.ID,
			Kind:      kind,
			Title:     title,
			Content:   content,
			Citation:  citation,
			Authority: AuthorityHuman,
			Freshness: FreshnessFresh,
			SourceRev: rev,
			Pinned:    pinned,
		}
		item.Tokens = estimateItemTokens(item)
		items = append(items, item)
	}
	return items
}

func normalizeContextItem(item ContextItem, spaceSlug string) ContextItem {
	item.Title = strings.TrimSpace(item.Title)
	item.Content = strings.TrimSpace(item.Content)
	item.Citation = strings.TrimSpace(item.Citation)
	if item.Citation == "" && item.ID != "" {
		item.Citation = fmt.Sprintf("fdb://%s/ext:projects/source/%s", spaceSlug, item.ID)
	}
	switch strings.ToLower(strings.TrimSpace(item.Authority)) {
	case AuthorityHuman, AuthorityAgent, AuthorityInferred:
		item.Authority = strings.ToLower(strings.TrimSpace(item.Authority))
	default:
		item.Authority = AuthorityInferred
	}
	switch strings.ToLower(strings.TrimSpace(item.Freshness)) {
	case FreshnessFresh, FreshnessStale, FreshnessUnknown:
		item.Freshness = strings.ToLower(strings.TrimSpace(item.Freshness))
	default:
		item.Freshness = FreshnessUnknown
	}
	item.Tokens = estimateItemTokens(item)
	return item
}

func freshnessRank(f string) int {
	switch f {
	case FreshnessFresh:
		return 2
	case FreshnessUnknown:
		return 1
	default: // stale
		return 0
	}
}

func authorityRank(a string) int {
	switch a {
	case AuthorityHuman:
		return 2
	case AuthorityAgent:
		return 1
	default: // inferred
		return 0
	}
}

func sectionKeepPriorityValue(secKey string) int {
	switch secKey {
	case SectionSessions:
		return 1
	case SectionSources:
		return 2
	case SectionTasks:
		return 3
	case SectionGlossary:
		return 4
	case SectionBrief:
		return 5
	case SectionDecisions:
		return 6
	case SectionConstraints:
		return 7
	default:
		return sectionKeepPriority[secKey]
	}
}

// itemKeepScore computes a deterministic retention score.
// Lower scores are compressed and evicted FIRST when the Context Pack overflows budget:
//   - stale items are ALWAYS below non-stale items;
//   - inferred < agent < human authority;
//   - unpinned < pinned.
func itemKeepScore(secKey string, item ContextItem) int {
	staleBand := 1
	if item.Freshness == FreshnessStale {
		staleBand = 0
	}
	pinnedBoost := 0
	if item.Pinned {
		pinnedBoost = 1
	}
	return staleBand*10000 +
		authorityRank(item.Authority)*1000 +
		freshnessRank(item.Freshness)*100 +
		pinnedBoost*20 +
		sectionKeepPriorityValue(secKey)
}

func sortContextItemsDeterministic(items []ContextItem) {
	if len(items) <= 1 {
		return
	}
	slices.SortStableFunc(items, func(a, b ContextItem) int {
		// Higher keep priority first (fresh human pinned before agent/inferred/stale).
		sa := itemKeepScore(SectionSources, a)
		sb := itemKeepScore(SectionSources, b)
		if sa != sb {
			if sa > sb {
				return -1
			}
			return 1
		}
		if a.Title != b.Title {
			if a.Title < b.Title {
				return -1
			}
			return 1
		}
		if a.Citation != b.Citation {
			if a.Citation < b.Citation {
				return -1
			}
			return 1
		}
		if a.ID < b.ID {
			return -1
		}
		if a.ID > b.ID {
			return 1
		}
		return 0
	})
}

type itemRef struct {
	secIdx  int
	itemIdx int
	score   int
}

func totalSectionTokens(sections []ContextSection) int {
	total := 0
	for i := range sections {
		for _, item := range sections[i].Items {
			total += item.Tokens
		}
	}
	return total
}

// enforceBudget trims/evicts non-L1 section items whenever l1Tokens + sectionTokens > budget.
// L1 invariants are NEVER touched. Lowest-keepScore (stale, inferred, agent) items are
// compressed and evicted first.
func enforceBudget(sections []ContextSection, budget, l1Tokens int) {
	remainingBudget := budget - l1Tokens
	if remainingBudget < 0 {
		remainingBudget = 0
	}

	globalTokens := totalSectionTokens(sections)
	if globalTokens <= remainingBudget {
		return
	}

	// If no budget remains after L1 invariants, drop all section items cleanly.
	if remainingBudget == 0 {
		for i := range sections {
			sections[i].DroppedCount += len(sections[i].Items)
			sections[i].Items = []ContextItem{}
		}
		return
	}

	// Build candidate list sorted from lowest keepScore (evict/compress first) to highest.
	buildRefs := func() []itemRef {
		totalItems := 0
		for si := range sections {
			totalItems += len(sections[si].Items)
		}
		refs := make([]itemRef, 0, totalItems)
		for si := range sections {
			secKey := sections[si].Key
			items := sections[si].Items
			for ii := range items {
				refs = append(refs, itemRef{
					secIdx:  si,
					itemIdx: ii,
					score:   itemKeepScore(secKey, items[ii]),
				})
			}
		}
		slices.SortStableFunc(refs, func(a, b itemRef) int {
			if a.score != b.score {
				if a.score < b.score {
					return -1
				}
				return 1
			}
			ia := &sections[a.secIdx].Items[a.itemIdx]
			ib := &sections[b.secIdx].Items[b.itemIdx]
			if ia.Tokens != ib.Tokens {
				if ia.Tokens > ib.Tokens {
					return -1 // compress/drop larger low-priority items first
				}
				return 1
			}
			if ia.Citation != ib.Citation {
				if ia.Citation > ib.Citation {
					return -1
				}
				return 1
			}
			if ia.ID > ib.ID {
				return -1
			}
			if ia.ID < ib.ID {
				return 1
			}
			return 0
		})
		return refs
	}

	// Phase 0: Per-section soft-compression pass respecting AllocatedTokens weights so one verbose
	// section cannot starve sibling sections before global compression/eviction kicks in.
	const minCompactContentTokens = 24
	for si := range sections {
		if globalTokens <= remainingBudget {
			return
		}
		alloc := sections[si].AllocatedTokens
		if alloc <= 0 || len(sections[si].Items) == 0 {
			continue
		}
		secTok := 0
		for _, it := range sections[si].Items {
			secTok += it.Tokens
		}
		if secTok <= alloc {
			continue
		}
		// Order items within this section from lowest keepScore (compress first) to highest.
		secKey := sections[si].Key
		secItems := sections[si].Items
		secRefs := make([]itemRef, len(secItems))
		for ii := range secItems {
			secRefs[ii] = itemRef{
				secIdx:  si,
				itemIdx: ii,
				score:   itemKeepScore(secKey, secItems[ii]),
			}
		}
		slices.SortStableFunc(secRefs, func(a, b itemRef) int {
			if a.score != b.score {
				if a.score < b.score {
					return -1
				}
				return 1
			}
			ta := secItems[a.itemIdx].Tokens
			tb := secItems[b.itemIdx].Tokens
			if ta > tb {
				return -1
			}
			if ta < tb {
				return 1
			}
			return 0
		})
		for _, ref := range secRefs {
			secExcess := secTok - alloc
			globalExcess := globalTokens - remainingBudget
			if secExcess <= 0 || globalExcess <= 0 {
				break
			}
			trimNeed := secExcess
			if globalExcess < trimNeed {
				trimNeed = globalExcess
			}
			item := &secItems[ref.itemIdx]
			if item.Tokens <= minCompactContentTokens {
				continue
			}
			titleTokens := EstimateTokens(item.Title)
			contentTokens := item.Tokens - titleTokens
			if contentTokens <= minCompactContentTokens {
				contentTokens = EstimateTokens(item.Content)
				if contentTokens <= minCompactContentTokens {
					continue
				}
			} else if contentTokens <= 0 {
				contentTokens = EstimateTokens(item.Content)
			}
			targetContentTokens := contentTokens - trimNeed
			if targetContentTokens < minCompactContentTokens {
				targetContentTokens = minCompactContentTokens
			}
			if targetContentTokens < contentTokens {
				newContent := TruncateToTokens(item.Content, targetContentTokens)
				if newContent != item.Content && utf8.ValidString(newContent) {
					oldTok := item.Tokens
					item.Content = newContent
					item.Compressed = true
					item.Tokens = titleTokens + EstimateTokens(item.Content)
					delta := oldTok - item.Tokens
					secTok -= delta
					globalTokens -= delta
					sections[si].CompressedCount++
				}
			}
		}
	}

	if globalTokens <= remainingBudget {
		return
	}

	// Phase 1: Soft-compress verbose low-priority items down to compact excerpts.
	for _, ref := range buildRefs() {
		excess := globalTokens - remainingBudget
		if excess <= 0 {
			return
		}
		item := &sections[ref.secIdx].Items[ref.itemIdx]
		if item.Tokens <= minCompactContentTokens {
			continue
		}
		titleTokens := EstimateTokens(item.Title)
		contentTokens := item.Tokens - titleTokens
		if contentTokens <= minCompactContentTokens {
			contentTokens = EstimateTokens(item.Content)
			if contentTokens <= minCompactContentTokens {
				continue
			}
		}
		targetContentTokens := contentTokens - excess
		if targetContentTokens < minCompactContentTokens {
			targetContentTokens = minCompactContentTokens
		}
		if targetContentTokens < contentTokens {
			newContent := TruncateToTokens(item.Content, targetContentTokens)
			if newContent != item.Content && utf8.ValidString(newContent) {
				oldTok := item.Tokens
				item.Content = newContent
				item.Compressed = true
				item.Tokens = titleTokens + EstimateTokens(item.Content)
				globalTokens -= (oldTok - item.Tokens)
				sections[ref.secIdx].CompressedCount++
			}
		}
	}

	if globalTokens <= remainingBudget {
		return
	}

	// Phase 2: Evict lowest-priority items in a single O(M log M) pass until within remainingBudget.
	refs := buildRefs()
	if len(refs) == 0 {
		return
	}

	dropped := make([][]bool, len(sections))
	anyDropped := make([]bool, len(sections))
	remainingCount := len(refs)

	for _, victim := range refs {
		if globalTokens <= remainingBudget {
			break
		}

		// If only one item remains across all sections and it alone exceeds remainingBudget,
		// try compressing it to fit instead of dropping it (unless even its title doesn't fit).
		if remainingCount == 1 {
			item := &sections[victim.secIdx].Items[victim.itemIdx]
			titleTokens := EstimateTokens(item.Title)
			if remainingBudget > titleTokens {
				oldTok := item.Tokens
				contentBudget := remainingBudget - titleTokens
				item.Content = TruncateToTokens(item.Content, contentBudget)
				item.Compressed = true
				item.Tokens = estimateItemTokens(*item)
				globalTokens -= (oldTok - item.Tokens)
				sections[victim.secIdx].CompressedCount++
				if globalTokens <= remainingBudget {
					break
				}
			}
			// Even title alone exceeds remainingBudget -> compress title or drop.
			if remainingBudget >= 3 {
				oldTok := item.Tokens
				item.Title = TruncateToTokens(item.Title, remainingBudget)
				item.Content = ""
				item.Compressed = true
				item.Tokens = estimateItemTokens(*item)
				globalTokens -= (oldTok - item.Tokens)
				sections[victim.secIdx].CompressedCount++
				if globalTokens <= remainingBudget {
					break
				}
			}
		}

		if dropped[victim.secIdx] == nil {
			dropped[victim.secIdx] = make([]bool, len(sections[victim.secIdx].Items))
		}
		dropped[victim.secIdx][victim.itemIdx] = true
		anyDropped[victim.secIdx] = true
		globalTokens -= sections[victim.secIdx].Items[victim.itemIdx].Tokens
		sections[victim.secIdx].DroppedCount++
		remainingCount--
	}

	for si := range sections {
		if !anyDropped[si] {
			continue
		}
		mask := dropped[si]
		items := sections[si].Items
		dst := items[:0]
		for ii := range items {
			if !mask[ii] {
				dst = append(dst, items[ii])
			}
		}
		sections[si].Items = dst
	}
}

func sha256Hex(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func computePackHash(manifest ContextManifest, l1Invariants []string, sections []ContextSection) string {
	type hashPayload struct {
		ProjectID       string            `json:"project_id"`
		MemoryVersion   int               `json:"memory_version"`
		QueryHash       string            `json:"query_hash"`
		BudgetTokens    int               `json:"budget_tokens"`
		UsedTokens      int               `json:"used_tokens"`
		L1Tokens        int               `json:"l1_tokens"`
		L1Invariants    []string          `json:"l1_invariants"`
		SourceRevisions map[string]string `json:"source_revisions"`
		Sections        []ContextSection  `json:"sections"`
	}
	payload := hashPayload{
		ProjectID:       manifest.ProjectID,
		MemoryVersion:   manifest.MemoryVersion,
		QueryHash:       manifest.QueryHash,
		BudgetTokens:    manifest.BudgetTokens,
		UsedTokens:      manifest.UsedTokens,
		L1Tokens:        manifest.L1Tokens,
		L1Invariants:    l1Invariants,
		SourceRevisions: manifest.SourceRevisions,
		Sections:        sections,
	}
	raw, _ := json.Marshal(payload)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}
