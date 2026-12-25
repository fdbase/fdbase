package toolproviders

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/compose"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/modules/conversations"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// KBProvider exposes `kb_search` and `space_read_file` tools.
type KBProvider struct {
	Search           *kb.SearchService
	VFS              *kb.VFSService
	GetEmbedder      func() contracts.QueryEmbedder
	ResolveSpaceSlug SpaceSlugResolver
	NormalizeURI     CitationURINormalizer
}

var _ compose.ToolProvider = (*KBProvider)(nil)

func (p *KBProvider) Name() string { return "kb" }

func (p *KBProvider) Handles(toolName string) bool {
	return toolName == "kb_search" || toolName == "space_read_file"
}

func (p *KBProvider) ListTools(_ context.Context, _ conversations.RunRequest) []conversations.ToolDef {
	var defs []conversations.ToolDef
	if p.Search != nil {
		defs = append(defs, conversations.ToolDef{
			Name:        "kb_search",
			Description: "检索当前空间知识库（文档、会议纪要、Git 代码库、对话记录），返回高相关片段与 fdb:// 引用链接。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"query":{"type":"string","description":"检索关键词或自然语言问题"},"top_k":{"type":"integer","description":"返回条数，默认 5，最大 20"}},"required":["query"]}`),
		})
	}
	if p.VFS != nil {
		defs = append(defs, conversations.ToolDef{
			Name:        "space_read_file",
			Description: "读取当前空间 VFS 中的文本/Markdown 文件内容，或当 path 为空时列出空间根目录文件列表。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"path":{"type":"string","description":"空间内相对文件路径，如 docs/plan.md；留空列出根目录"}},"required":[]}`),
		})
	}
	return defs
}

func (p *KBProvider) Execute(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	switch inv.ToolName {
	case "kb_search":
		return p.execKBSearch(ctx, inv)
	case "space_read_file":
		return p.execSpaceReadFile(ctx, inv)
	default:
		return conversations.ToolResult{IsError: true, Content: fmt.Sprintf("unknown kb tool %q", inv.ToolName)}, nil
	}
}

func (p *KBProvider) resolveCaller(ctx context.Context, inv conversations.ToolInvocation) kb.CallerIdentity {
	orgID := strings.TrimSpace(inv.CallerIdentity.OrgID)
	if orgID == "" {
		orgID = strings.TrimSpace(inv.OrgID)
	}
	userID := strings.TrimSpace(inv.CallerIdentity.UserID)
	if userID == "" {
		userID = strings.TrimSpace(inv.UserID)
	}
	role := strings.TrimSpace(inv.CallerIdentity.Role)
	if role == "" {
		role = strings.TrimSpace(inv.UserRole)
	}
	deptID := strings.TrimSpace(inv.CallerIdentity.DepartmentID)
	var attrs map[string]any
	if deptID != "" {
		attrs = map[string]any{"department_id": deptID}
	}
	principal := extsdk.Principal{
		OrgID:  orgID,
		UserID: userID,
		Role:   role,
		Attrs:  attrs,
	}
	if p.VFS != nil {
		caller := p.VFS.ResolveCallerIdentity(ctx, principal)
		if caller.DepartmentID == "" && deptID != "" {
			caller.DepartmentID = deptID
		}
		if caller.OrgID == "" {
			caller.OrgID = orgID
		}
		if caller.UserID == "" {
			caller.UserID = userID
		}
		if caller.Role == "" {
			caller.Role = role
		}
		return caller
	}
	return kb.CallerIdentity{
		OrgID:        orgID,
		UserID:       userID,
		DepartmentID: deptID,
		Role:         role,
	}
}

func (p *KBProvider) resolveHitRelPath(ctx context.Context, h kb.SearchHit) string {
	if h.AnchorMeta != nil {
		if rp, ok := h.AnchorMeta["rel_path"].(string); ok {
			if trimmed := strings.TrimLeft(strings.TrimSpace(rp), "/"); trimmed != "" {
				return trimmed
			}
		}
	}
	if strings.TrimSpace(h.SourceURI) != "" {
		if parsedURI, err := extsdk.ParseURI(h.SourceURI); err == nil {
			rid := strings.TrimSpace(parsedURI.ResourceID)
			if p.VFS != nil && rid != "" {
				if meta, ok := p.VFS.LookupSpaceFile(ctx, h.SpaceID, rid); ok && meta != nil {
					if trimmed := strings.TrimLeft(strings.TrimSpace(meta.RelPath), "/"); trimmed != "" {
						return trimmed
					}
				}
			}
			// If ResourceID is not a UUID (path-addressed fdb://.../vfs/file/<rel_path>), use it as relPath.
			if rid != "" {
				if _, uErr := uuid.Parse(rid); uErr != nil && (parsedURI.Kind == "file" || parsedURI.Kind == "doc") {
					return strings.TrimLeft(rid, "/")
				}
			}
		}
	}
	return ""
}

func (p *KBProvider) execKBSearch(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	if p.Search == nil {
		return conversations.ToolResult{IsError: true, Content: "kb_search service not configured"}, nil
	}
	var args struct {
		Query string `json:"query"`
		TopK  int    `json:"top_k"`
	}
	_ = json.Unmarshal(inv.Arguments, &args)
	query := strings.TrimSpace(args.Query)
	if query == "" {
		return conversations.ToolResult{IsError: true, Content: "query is required"}, nil
	}
	topK := args.TopK
	if topK <= 0 {
		topK = 5
	}
	if topK > 20 {
		topK = 20
	}

	caller := p.resolveCaller(ctx, inv)
	isPublicChannel := kb.IsPublicChannelVisibility(inv.ConversationVisibility)
	l1Perm := kb.ACLPermAdmin
	if p.VFS != nil {
		perm, err := p.VFS.ResolveCallerSpacePermByID(ctx, inv.SpaceID, caller.OrgID, caller)
		if err != nil || perm == "" || perm == "none" {
			return conversations.ToolResult{IsError: true, Content: kb.ErrACLForbidden.Error()}, nil
		}
		l1Perm = perm
	}

	var allowedPrincipals []string
	if isPublicChannel {
		// DECISIONS #20: narrow public #channel retrieval strictly to ['space:<space_id>'].
		allowedPrincipals = kb.BuildPublicChannelPrincipals(inv.SpaceID)
	} else {
		allowedPrincipals = kb.BuildCallerPrincipals(inv.SpaceID, caller.UserID, caller.DepartmentID)
	}

	searchIn := kb.SearchInput{
		AllowedSpaceIDs:   []string{inv.SpaceID},
		AllowedPrincipals: allowedPrincipals,
		Query:             query,
		TopK:              topK,
	}
	if p.GetEmbedder != nil && p.Search.HasPGVector(ctx) {
		if embedder := p.GetEmbedder(); embedder != nil {
			if vec, model, dim, ok := embedder.EmbedQuery(ctx, inv.OrgID, inv.SpaceID, query); ok {
				searchIn.QueryEmbedding = vec
				searchIn.EmbeddingModel = model
				searchIn.EmbeddingDim = dim
			}
		}
	}

	hits, err := p.Search.Search(ctx, searchIn)
	if err != nil {
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}
	if p.VFS != nil && len(hits) > 0 {
		filtered := make([]kb.SearchHit, 0, len(hits))
		for _, h := range hits {
			if h.SourceProvider == kb.SourceProviderVFS || h.SourceProvider == "kb" {
				relPath := p.resolveHitRelPath(ctx, h)
				if relPath == "" {
					continue
				}
				if isPublicChannel {
					if _, aclErr := p.VFS.EnforcePublicChannelPathACL(ctx, h.SpaceID, relPath, false, l1Perm); aclErr != nil {
						continue
					}
				} else {
					if _, aclErr := p.VFS.EnforcePathACL(ctx, h.SpaceID, relPath, false, caller, l1Perm, kb.ACLPermRead); aclErr != nil {
						continue
					}
				}
			}
			filtered = append(filtered, h)
		}
		hits = filtered
	}
	if len(hits) == 0 {
		msg := fmt.Sprintf("未在当前空间知识库找到与「%s」匹配的片段。", query)
		if loc := strings.ToLower(strings.TrimSpace(inv.Locale)); loc != "" && loc != "zh" && !strings.HasPrefix(loc, "zh-") {
			msg = fmt.Sprintf("No matching passages were found in this space's knowledge base for %q.", query)
		}
		return conversations.ToolResult{
			Content: msg,
			Data:    json.RawMessage(`{"hits":[]}`),
		}, nil
	}

	var sb strings.Builder
	citations := make([]conversations.CitationRef, 0, len(hits))
	for i, h := range hits {
		citeURI := normalizeCitation(ctx, p.NormalizeURI, h.SourceURI, h.AnchorMeta)
		title := h.HeadingPath
		if title == "" {
			if rp, ok := h.AnchorMeta["rel_path"].(string); ok && strings.TrimSpace(rp) != "" {
				title = strings.TrimSpace(rp)
			} else if parsed, err := extsdk.ParseURI(citeURI); err == nil && parsed.Provider == "vfs" && parsed.Kind == "file" {
				title = parsed.ResourceID
			} else {
				title = citeURI
			}
		}
		fmt.Fprintf(&sb, "%d. **%s** (`%s`, score=%.3f)\n   %s\n", i+1, title, citeURI, h.Score, CollapseWhitespace(h.Snippet))
		citations = append(citations, conversations.CitationRef{
			URI:     citeURI,
			Title:   title,
			Kind:    h.SourceKind,
			Snippet: ClipRunes(CollapseWhitespace(h.Snippet), 160),
		})
	}
	return conversations.ToolResult{
		Content:   strings.TrimSpace(sb.String()),
		Citations: citations,
		Data:      conversations.FormatJSON(map[string]any{"hits": hits}),
	}, nil
}

func (p *KBProvider) execSpaceReadFile(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	if p.VFS == nil {
		return conversations.ToolResult{IsError: true, Content: "VFS service not configured"}, nil
	}
	var args struct {
		Path string `json:"path"`
	}
	_ = json.Unmarshal(inv.Arguments, &args)
	spaceSlug := resolveSlug(ctx, p.ResolveSpaceSlug, inv)
	relPath := strings.TrimSpace(args.Path)

	caller := p.resolveCaller(ctx, inv)
	isPublicChannel := kb.IsPublicChannelVisibility(inv.ConversationVisibility)
	l1Perm, err := p.VFS.ResolveCallerSpacePermByID(ctx, inv.SpaceID, caller.OrgID, caller)
	if err != nil || l1Perm == "" || l1Perm == "none" {
		return conversations.ToolResult{IsError: true, Content: kb.ErrACLForbidden.Error()}, nil
	}

	if relPath == "" {
		var listing *kb.TreeListing
		if isPublicChannel {
			listing, err = p.VFS.ListTreeChildrenForPublicChannel(ctx, spaceSlug, "", false, l1Perm)
		} else {
			listing, err = p.VFS.ListTreeChildrenForCaller(ctx, spaceSlug, "", false, caller, l1Perm)
		}
		if err != nil {
			return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
		}
		if listing == nil || len(listing.Entries) == 0 {
			return conversations.ToolResult{Content: fmt.Sprintf("空间 `%s` 暂无文件。", spaceSlug)}, nil
		}
		var sb strings.Builder
		citations := make([]conversations.CitationRef, 0, len(listing.Entries))
		for i, e := range listing.Entries {
			if i >= 30 {
				break
			}
			uri := fmt.Sprintf("fdb://%s/vfs/file/%s", spaceSlug, strings.TrimPrefix(e.RelPath, "/"))
			kind := "file"
			if e.IsDir {
				kind = "dir"
			}
			fmt.Fprintf(&sb, "- [%s] %s (`%s`, %d bytes)\n", kind, e.RelPath, uri, e.SizeBytes)
			if !e.IsDir {
				citations = append(citations, conversations.CitationRef{URI: uri, Title: e.Name, Kind: "file"})
			}
		}
		return conversations.ToolResult{
			Content:   strings.TrimSpace(sb.String()),
			Citations: citations,
			Data:      conversations.FormatJSON(map[string]any{"entries": listing.Entries}),
		}, nil
	}

	var effPerm string
	if isPublicChannel {
		effPerm, err = p.VFS.EnforcePublicChannelPathACL(ctx, inv.SpaceID, relPath, false, l1Perm)
	} else {
		effPerm, err = p.VFS.EnforcePathACL(ctx, inv.SpaceID, relPath, false, caller, l1Perm, kb.ACLPermRead)
	}
	if err != nil {
		return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
	}

	fc, err := p.VFS.ReadTextFileForView(ctx, spaceSlug, relPath, effPerm, "")
	var text string
	cleanRelPath := strings.TrimPrefix(relPath, "/")
	if err != nil {
		if errors.Is(err, kb.ErrTooLarge) {
			if pubRaw, _, _, usedPub, pErr := p.VFS.ReadPublishedSnapshotBytesIfNeeded(ctx, spaceSlug, relPath, effPerm); pErr == nil && usedPub {
				text = ClipRunes(string(pubRaw), 6000)
			} else {
				raw, sf, rErr := p.VFS.ReadFile(ctx, spaceSlug, relPath)
				if rErr != nil {
					return conversations.ToolResult{IsError: true, Content: rErr.Error()}, nil
				}
				if sf != nil && strings.TrimSpace(sf.RelPath) != "" {
					cleanRelPath = strings.TrimPrefix(strings.TrimSpace(sf.RelPath), "/")
				}
				text = ClipRunes(string(raw), 6000)
			}
		} else {
			return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
		}
	} else {
		if strings.TrimSpace(fc.RelPath) != "" {
			cleanRelPath = strings.TrimPrefix(strings.TrimSpace(fc.RelPath), "/")
		}
		text = ClipRunes(fc.Content, 6000)
	}
	uri := fmt.Sprintf("fdb://%s/vfs/file/%s", spaceSlug, cleanRelPath)
	return conversations.ToolResult{
		Content:   fmt.Sprintf("文件 `%s` (`%s`):\n\n%s", relPath, uri, text),
		Citations: []conversations.CitationRef{{URI: uri, Title: relPath, Kind: "file"}},
	}, nil
}
