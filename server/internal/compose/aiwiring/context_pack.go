package aiwiring

import (
	"context"
	"fmt"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	"golang.org/x/sync/errgroup"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type fdbaseContextProvider struct {
	deps *Deps
}

func (p *fdbaseContextProvider) BuildContext(ctx context.Context, req contracts.RunRequest) (contracts.PromptContext, error) {
	var out contracts.PromptContext
	if p == nil || p.deps == nil {
		return out, nil
	}

	out.ConvMemoryMD = strings.TrimSpace(req.Conversation.MemoryMD)
	out.SummaryText = strings.TrimSpace(req.Conversation.SummaryText)
	if req.AgentPolicy != nil && strings.TrimSpace(req.AgentPolicy.PersonaMD) != "" {
		out.PersonaMD = strings.TrimSpace(req.AgentPolicy.PersonaMD)
	}

	var (
		history          []contracts.Message
		spaceMemoryMD    string
		projectContextMD string
		skillsPrompt     []contracts.SkillPrompt
		spaceTables      []tables.Table
	)

	g, gCtx := errgroup.WithContext(ctx)

	// 1. Recent 80 conversation messages.
	if p.deps.ConvStore != nil && strings.TrimSpace(req.Conversation.ID) != "" {
		g.Go(func() error {
			if recentStore, ok := p.deps.ConvStore.(interface {
				ListRecentMessages(ctx context.Context, convID string, limit int) ([]contracts.Message, error)
			}); ok {
				if msgs, err := recentStore.ListRecentMessages(gCtx, req.Conversation.ID, 80); err == nil {
					history = msgs
				}
				return nil
			}
			if msgs, err := p.deps.ConvStore.ListMessages(gCtx, req.Conversation.ID, 0, 80); err == nil {
				history = msgs
			}
			return nil
		})
	}

	// 2. Space-level MEMORY.md (read-only best-effort from VFS).
	if p.deps.KBVFS != nil && strings.TrimSpace(req.Conversation.SpaceSlug) != "" {
		g.Go(func() error {
			for _, memPath := range []string{".fdbase/MEMORY.md", "MEMORY.md"} {
				if rawMem, _, err := p.deps.KBVFS.ReadFile(gCtx, req.Conversation.SpaceSlug, memPath); err == nil && len(rawMem) > 0 {
					spaceMemoryMD = clipRunes(strings.TrimSpace(string(rawMem)), 3000)
					break
				}
			}
			return nil
		})
	}

	// 3. Dynamic Context Pack Contributors (e.g. mod-projects) discovered via Cordis Container.
	if p.deps.Container != nil {
		contributors := extruntime.Lookup(p.deps.Container, extruntime.CapContextPackContributor)
		if len(contributors) > 0 {
			g.Go(func() error {
				callerUserID := strings.TrimSpace(req.Actor.UserID)
				callerRole := strings.TrimSpace(req.Actor.Role)
				if extsdk.IsPublicChannelVisibility(req.Conversation.Visibility) {
					// DECISIONS #20 / L2-06: downgrade caller identity for dynamic ContextPack
					// contributors in public #channels so private project memory never leaks.
					callerRole = extsdk.RoleChannelPublic
					if sid := strings.TrimSpace(req.SpaceID); sid != "" {
						callerUserID = "space:" + sid
					} else {
						callerUserID = ""
					}
				}
				cpReq := contracts.ContextPackRequest{
					OrgID:           req.OrgID,
					SpaceID:         req.SpaceID,
					SpaceSlug:       req.Conversation.SpaceSlug,
					ConversationID:  req.Conversation.ID,
					ProjectID:       strings.TrimSpace(req.Conversation.ProjectID),
					CallerUserID:    callerUserID,
					CallerRole:      callerRole,
					Query:           req.UserMessage.ContentMD,
					BudgetTokens:    4000,
					EvidenceFetcher: p.deps.BuildContextEvidenceFetcher(),
				}
				var parts []string
				for _, c := range contributors {
					if c == nil {
						continue
					}
					if md, err := c.BuildContextPackMarkdown(gCtx, cpReq); err == nil && strings.TrimSpace(md) != "" {
						parts = append(parts, strings.TrimSpace(md))
					}
				}
				if len(parts) > 0 {
					projectContextMD = strings.Join(parts, "\n\n")
				}
				return nil
			})
		}
	}

	// 4. Progressive Skills Disclosure (dynamically discovered via Cordis CapSkillCatalogReader).
	if p.deps.Container != nil && strings.TrimSpace(req.OrgID) != "" {
		if skillCatalog, ok := extruntime.LookupOne(p.deps.Container, extruntime.CapSkillCatalogReader); ok && skillCatalog != nil {
			g.Go(func() error {
				if skills, err := skillCatalog.ListEnabledSkills(gCtx, req.OrgID, req.SpaceID, 100); err == nil && len(skills) > 0 {
					skillsPrompt = resolveProgressiveSkills(skills, req.UserMessage.ContentMD, req.AgentPolicy)
				}
				return nil
			})
		}
	}

	// 5. Space tables summary.
	if p.deps.TablesStore != nil && strings.TrimSpace(req.SpaceID) != "" {
		g.Go(func() error {
			if tbls, err := p.deps.TablesStore.ListTables(gCtx, tables.ListTablesFilter{
				OrgID:   req.OrgID,
				SpaceID: req.SpaceID,
			}); err == nil {
				spaceTables = tbls
			}
			return nil
		})
	}

	_ = g.Wait()

	out.History = history
	out.SpaceMemoryMD = spaceMemoryMD
	out.ProjectContextMD = projectContextMD
	out.Skills = skillsPrompt

	var wsParts []string
	spaceLabel := req.Conversation.SpaceSlug
	if spaceLabel == "" {
		spaceLabel = req.SpaceID
	}
	if spaceLabel != "" {
		wsParts = append(wsParts, fmt.Sprintf("- 当前空间: `%s`", spaceLabel))
	}
	if req.Conversation.ProjectID != "" {
		wsParts = append(wsParts, fmt.Sprintf("- 关联项目 ID: `%s`", req.Conversation.ProjectID))
	}
	if len(spaceTables) > 0 {
		names := make([]string, 0, min(6, len(spaceTables)))
		for i, t := range spaceTables {
			if i >= 6 {
				break
			}
			names = append(names, fmt.Sprintf("%s (`%s`)", t.Name, t.Slug))
		}
		wsParts = append(wsParts, fmt.Sprintf("- 空间数据表 (%d): %s", len(spaceTables), strings.Join(names, "、")))
	}
	out.WorkspaceSummary = strings.Join(wsParts, "\n")
	return out, nil
}

// RenderContextPackMarkdown renders a business-neutral ContextPackDocument as concise Markdown.
func RenderContextPackMarkdown(pack *contracts.ContextPackDocument) string {
	if pack == nil {
		return ""
	}
	est := 0
	if len(pack.L1Invariants) > 0 {
		est += 40
		for _, inv := range pack.L1Invariants {
			est += len(inv) + 4
		}
	}
	for _, sec := range pack.Sections {
		if len(sec.Items) == 0 {
			continue
		}
		est += len(sec.Title) + len(sec.Key) + 8
		for _, it := range sec.Items {
			cLen := len(it.Content)
			if cLen > 360*3 {
				cLen = 360 * 3
			}
			est += len(it.Title) + cLen + len(it.Citation) + 24
		}
	}
	if est == 0 {
		return ""
	}

	var sb strings.Builder
	sb.Grow(est)
	if len(pack.L1Invariants) > 0 {
		sb.WriteString("### 核心不变式 (L1 Invariants)\n")
		for _, inv := range pack.L1Invariants {
			sb.WriteString("- ")
			sb.WriteString(inv)
			sb.WriteByte('\n')
		}
		sb.WriteByte('\n')
	}
	for _, sec := range pack.Sections {
		if len(sec.Items) == 0 {
			continue
		}
		title := sec.Title
		if title == "" {
			title = sec.Key
		}
		sb.WriteString("### ")
		sb.WriteString(title)
		sb.WriteByte('\n')
		for _, it := range sec.Items {
			sb.WriteString("- **")
			sb.WriteString(it.Title)
			sb.WriteString("**: ")
			writeCollapsedClippedRunes(&sb, it.Content, 360)
			if it.Citation != "" {
				sb.WriteString(" (`")
				sb.WriteString(it.Citation)
				sb.WriteString("`)")
			}
			if it.Freshness == "stale" {
				sb.WriteString(" [stale]")
			}
			sb.WriteByte('\n')
		}
		sb.WriteByte('\n')
	}
	return strings.TrimSpace(sb.String())
}

// writeCollapsedClippedRunes writes s to sb with runs of Unicode whitespace collapsed
// to a single ASCII space, leading/trailing whitespace trimmed, and output clipped
// to at most maxRunes runes (appending "…" if additional non-space content remains).
// Semantically identical to sb.WriteString(clipRunes(collapseWhitespace(s), maxRunes)).
func writeCollapsedClippedRunes(sb *strings.Builder, s string, maxRunes int) {
	if maxRunes <= 0 || s == "" {
		return
	}
	if !utf8.ValidString(s) {
		sb.WriteString(clipRunes(collapseWhitespace(s), maxRunes))
		return
	}
	emitted := 0
	started := false
	pendingSpace := false

	for i := 0; i < len(s); {
		b := s[i]
		if b < utf8.RuneSelf {
			if b == ' ' || b == '\t' || b == '\n' || b == '\r' || b == '\v' || b == '\f' {
				if started {
					pendingSpace = true
				}
				i++
				continue
			}
			if pendingSpace {
				if emitted == maxRunes {
					sb.WriteString("…")
					return
				}
				sb.WriteByte(' ')
				emitted++
				pendingSpace = false
			}
			if emitted == maxRunes {
				sb.WriteString("…")
				return
			}
			chunkStart := i
			limit := i + (maxRunes - emitted)
			if limit > len(s) {
				limit = len(s)
			}
			for i < limit {
				c := s[i]
				if c >= utf8.RuneSelf || c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\v' || c == '\f' {
					break
				}
				i++
			}
			sb.WriteString(s[chunkStart:i])
			emitted += i - chunkStart
			started = true
			continue
		}

		r, size := utf8.DecodeRuneInString(s[i:])
		if unicode.IsSpace(r) {
			if started {
				pendingSpace = true
			}
			i += size
			continue
		}
		if pendingSpace {
			if emitted == maxRunes {
				sb.WriteString("…")
				return
			}
			sb.WriteByte(' ')
			emitted++
			pendingSpace = false
		}
		if emitted == maxRunes {
			sb.WriteString("…")
			return
		}
		chunkStart := i
		for i < len(s) && emitted < maxRunes {
			if s[i] < utf8.RuneSelf {
				break
			}
			r2, sz2 := utf8.DecodeRuneInString(s[i:])
			if unicode.IsSpace(r2) {
				break
			}
			emitted++
			i += sz2
		}
		if i > chunkStart {
			sb.WriteString(s[chunkStart:i])
		}
		started = true
	}
}

// BuildContextEvidenceFetcher returns a business-neutral contracts.ContextEvidenceFetcher
// backed by KBSearch + optional GatewayEmbedder.
func (d *Deps) BuildContextEvidenceFetcher() contracts.ContextEvidenceFetcher {
	if d == nil || d.KBSearch == nil {
		return nil
	}
	return func(fCtx context.Context, orgID, spaceID, query string) ([]contracts.ContextEvidenceItem, error) {
		q := strings.TrimSpace(query)
		if q == "" || strings.TrimSpace(spaceID) == "" {
			return nil, nil
		}
		searchIn := kb.SearchInput{
			AllowedSpaceIDs: []string{spaceID},
			Query:           q,
			TopK:            6,
		}
		embedder := d.kbEmbedder()
		if embedder != nil && d.KBSearch.HasPGVector(fCtx) {
			if vec, model, dim, ok := embedder.EmbedQuery(fCtx, orgID, spaceID, q); ok {
				searchIn.QueryEmbedding = vec
				searchIn.EmbeddingModel = model
				searchIn.EmbeddingDim = dim
			}
		}
		hits, sErr := d.KBSearch.Search(fCtx, searchIn)
		if sErr != nil || len(hits) == 0 {
			return nil, nil
		}
		items := make([]contracts.ContextEvidenceItem, 0, len(hits))
		for _, h := range hits {
			citeURI := normalizeVFSFileCitationURI(fCtx, d.KBVFS, h.SourceURI, h.AnchorMeta)
			title := h.HeadingPath
			if title == "" {
				title = citeURI
			}
			items = append(items, contracts.ContextEvidenceItem{
				ID:        h.ChunkID,
				Kind:      h.SourceKind,
				Title:     title,
				Content:   h.Snippet,
				Citation:  citeURI,
				Authority: "inferred",
				Freshness: "fresh",
				SourceRev: h.SourceRev,
			})
		}
		return items, nil
	}
}

func normalizeVFSFileCitationURI(ctx context.Context, vfs *kb.VFSService, rawURI string, anchorMeta map[string]any) string {
	parsed, err := extsdk.ParseURI(strings.TrimSpace(rawURI))
	if err != nil || parsed.Provider != "vfs" || parsed.Kind != "file" {
		return rawURI
	}
	if _, err := uuid.Parse(strings.TrimSpace(parsed.ResourceID)); err != nil {
		return rawURI
	}

	var relPath string
	if anchorMeta != nil {
		if rp, ok := anchorMeta["rel_path"].(string); ok {
			relPath = strings.TrimPrefix(strings.TrimSpace(rp), "/")
		}
	}
	if relPath == "" && vfs != nil {
		qCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		defer cancel()
		if dbPath, ok := vfs.LookupRelPathByID(qCtx, parsed.ResourceID); ok {
			relPath = dbPath
		}
	}
	if relPath == "" {
		return rawURI
	}
	parsed.ResourceID = relPath
	return parsed.Format()
}
