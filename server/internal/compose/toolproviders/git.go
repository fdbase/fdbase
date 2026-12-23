package toolproviders

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/realchendahuang/fdbase/server/internal/compose"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/modules/gitkb"
)

// GitProvider exposes native Git inspection tools (`git_list_repos`, `git_tree`, `git_read_file`,
// `git_grep`, `git_log`) directly over bare Git mirrors with zero dependency on document_chunks or pgvector.
type GitProvider struct {
	GetService       func() *gitkb.Service
	ResolveSpaceSlug SpaceSlugResolver
}

var _ compose.ToolProvider = (*GitProvider)(nil)

func (p *GitProvider) Name() string { return "git" }

func (p *GitProvider) service() *gitkb.Service {
	if p == nil || p.GetService == nil {
		return nil
	}
	return p.GetService()
}

func (p *GitProvider) Handles(toolName string) bool {
	switch toolName {
	case "git_list_repos", "git_tree", "git_read_file", "git_grep", "git_log":
		return true
	default:
		return false
	}
}

func (p *GitProvider) ListTools(_ context.Context, _ conversations.RunRequest) []conversations.ToolDef {
	if p.service() == nil {
		return nil
	}
	return []conversations.ToolDef{
		{
			Name:        "git_list_repos",
			Description: "列出当前空间绑定的原生 Git 知识仓库（ID、名称、分支、同步状态）。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{},"required":[]}`),
		},
		{
			Name:        "git_tree",
			Description: "原生 `git ls-tree` 浏览指定 Git 仓库目录树（无需切片索引）。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"repo_id":{"type":"string","description":"Git 仓库 UUID"},"ref":{"type":"string","description":"分支或 commit（可选，默认仓库默认分支）"},"path":{"type":"string","description":"目录相对路径（留空列出根目录）"}},"required":["repo_id"]}`),
		},
		{
			Name:        "git_read_file",
			Description: "原生 `git show` 读取指定 Git 仓库中的源码或文档文件内容（无需切片索引）。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"repo_id":{"type":"string","description":"Git 仓库 UUID"},"ref":{"type":"string","description":"分支或 commit（可选）"},"path":{"type":"string","description":"仓库内相对文件路径"}},"required":["repo_id","path"]}`),
		},
		{
			Name:        "git_grep",
			Description: "原生 `git grep` 在指定 Git 仓库中精确搜索代码与文档片段（零向量依赖）。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"repo_id":{"type":"string","description":"Git 仓库 UUID"},"pattern":{"type":"string","description":"搜索关键词或模式"},"ref":{"type":"string","description":"分支或 commit（可选）"},"limit":{"type":"integer","description":"最大匹配数，默认 20，最大 50"}},"required":["repo_id","pattern"]}`),
		},
		{
			Name:        "git_log",
			Description: "原生 `git log` 查看指定 Git 仓库的近期提交记录。",
			Parameters:  json.RawMessage(`{"type":"object","properties":{"repo_id":{"type":"string","description":"Git 仓库 UUID"},"ref":{"type":"string","description":"分支或 commit（可选）"},"limit":{"type":"integer","description":"最大提交条数，默认 10，最大 30"}},"required":["repo_id"]}`),
		},
	}
}

func (p *GitProvider) Execute(ctx context.Context, inv conversations.ToolInvocation) (conversations.ToolResult, error) {
	svc := p.service()
	if svc == nil {
		return conversations.ToolResult{IsError: true, Content: "git-kb service unavailable"}, nil
	}
	spaceSlug := resolveSlug(ctx, p.ResolveSpaceSlug, inv)

	switch inv.ToolName {
	case "git_list_repos":
		repos, err := svc.ListRepositories(ctx, inv.SpaceID)
		if err != nil {
			return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
		}
		if len(repos) == 0 {
			return conversations.ToolResult{
				Content: fmt.Sprintf("空间 `%s` 暂无绑定的 Git 仓库。", spaceSlug),
				Data:    json.RawMessage(`{"items":[]}`),
			}, nil
		}
		var sb strings.Builder
		citations := make([]conversations.CitationRef, 0, len(repos))
		for _, r := range repos {
			uri := fmt.Sprintf("fdb://%s/git/repo/%s", spaceSlug, r.ID)
			branch := "HEAD"
			if len(r.TrackedRefs) > 0 {
				branch = r.TrackedRefs[0]
			}
			fmt.Fprintf(&sb, "- **%s** (`%s`, branch=`%s`, status=`%s`, head=`%s`)\n", r.Name, r.ID, branch, r.Status, r.LastSyncedCommit)
			citations = append(citations, conversations.CitationRef{URI: uri, Title: r.Name, Kind: "git_repo"})
		}
		return conversations.ToolResult{
			Content:   strings.TrimSpace(sb.String()),
			Citations: citations,
			Data:      conversations.FormatJSON(map[string]any{"items": repos}),
		}, nil

	case "git_tree":
		var args struct {
			RepoID string `json:"repo_id"`
			Ref    string `json:"ref"`
			Path   string `json:"path"`
		}
		_ = json.Unmarshal(inv.Arguments, &args)
		repo, err := p.verifyRepoInSpace(ctx, svc, args.RepoID, inv.SpaceID)
		if err != nil {
			return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
		}
		tree, err := svc.ListRepoTree(ctx, repo.ID, strings.TrimSpace(args.Ref), strings.TrimSpace(args.Path))
		if err != nil {
			return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
		}
		var sb strings.Builder
		fmt.Fprintf(&sb, "Git 目录 `%s` (`%s` @ `%s`):\n", tree.Path, repo.Name, tree.Ref)
		for i, e := range tree.Entries {
			if i >= 60 {
				fmt.Fprintf(&sb, "... 共 %d 项\n", len(tree.Entries))
				break
			}
			fmt.Fprintf(&sb, "- [%s] %s (%d bytes)\n", e.Kind, e.Path, e.Size)
		}
		return conversations.ToolResult{
			Content: strings.TrimSpace(sb.String()),
			Data:    conversations.FormatJSON(tree),
		}, nil

	case "git_read_file":
		var args struct {
			RepoID string `json:"repo_id"`
			Ref    string `json:"ref"`
			Path   string `json:"path"`
		}
		_ = json.Unmarshal(inv.Arguments, &args)
		filePath := strings.TrimSpace(args.Path)
		if filePath == "" {
			return conversations.ToolResult{IsError: true, Content: "path is required"}, nil
		}
		repo, err := p.verifyRepoInSpace(ctx, svc, args.RepoID, inv.SpaceID)
		if err != nil {
			return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
		}
		blob, err := svc.ReadFileBlob(ctx, repo.ID, strings.TrimSpace(args.Ref), filePath)
		if err != nil {
			return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
		}
		uri := fmt.Sprintf("fdb://%s/git/file/%s/%s", spaceSlug, repo.ID, strings.TrimPrefix(blob.Path, "/"))
		content := ClipRunes(blob.Content, 8000)
		return conversations.ToolResult{
			Content:   fmt.Sprintf("Git 文件 `%s` (`%s` @ `%s`):\n\n%s", blob.Path, repo.Name, blob.Ref, content),
			Citations: []conversations.CitationRef{{URI: uri, Title: blob.Path, Kind: "git_file"}},
			Data:      conversations.FormatJSON(blob),
		}, nil

	case "git_grep":
		var args struct {
			RepoID  string `json:"repo_id"`
			Pattern string `json:"pattern"`
			Ref     string `json:"ref"`
			Limit   int    `json:"limit"`
		}
		_ = json.Unmarshal(inv.Arguments, &args)
		pattern := strings.TrimSpace(args.Pattern)
		if pattern == "" {
			return conversations.ToolResult{IsError: true, Content: "pattern is required"}, nil
		}
		limit := args.Limit
		if limit <= 0 {
			limit = 20
		}
		if limit > 50 {
			limit = 50
		}
		repo, err := p.verifyRepoInSpace(ctx, svc, args.RepoID, inv.SpaceID)
		if err != nil {
			return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
		}
		matches, err := svc.RepoGrep(ctx, repo.ID, strings.TrimSpace(args.Ref), pattern, limit)
		if err != nil {
			return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
		}
		if len(matches) == 0 {
			return conversations.ToolResult{
				Content: fmt.Sprintf("仓库 `%s` 中未命中 `%s`。", repo.Name, pattern),
				Data:    json.RawMessage(`{"matches":[]}`),
			}, nil
		}
		var sb strings.Builder
		citations := make([]conversations.CitationRef, 0, len(matches))
		for i, m := range matches {
			uri := fmt.Sprintf("fdb://%s/git/file/%s/%s#L%d", spaceSlug, repo.ID, strings.TrimPrefix(m.Path, "/"), m.LineNumber)
			fmt.Fprintf(&sb, "%d. `%s:%d` — %s\n", i+1, m.Path, m.LineNumber, ClipRunes(strings.TrimSpace(m.Line), 180))
			citations = append(citations, conversations.CitationRef{URI: uri, Title: fmt.Sprintf("%s:%d", m.Path, m.LineNumber), Kind: "git_file", Snippet: ClipRunes(m.Line, 140)})
		}
		return conversations.ToolResult{
			Content:   strings.TrimSpace(sb.String()),
			Citations: citations,
			Data:      conversations.FormatJSON(map[string]any{"matches": matches}),
		}, nil

	case "git_log":
		var args struct {
			RepoID string `json:"repo_id"`
			Ref    string `json:"ref"`
			Limit  int    `json:"limit"`
		}
		_ = json.Unmarshal(inv.Arguments, &args)
		limit := args.Limit
		if limit <= 0 {
			limit = 10
		}
		if limit > 30 {
			limit = 30
		}
		repo, err := p.verifyRepoInSpace(ctx, svc, args.RepoID, inv.SpaceID)
		if err != nil {
			return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
		}
		entries, err := svc.RepoLog(ctx, repo.ID, strings.TrimSpace(args.Ref), limit)
		if err != nil {
			return conversations.ToolResult{IsError: true, Content: err.Error()}, nil
		}
		var sb strings.Builder
		for _, e := range entries {
			sha := e.Commit
			if len(sha) > 10 {
				sha = sha[:10]
			}
			fmt.Fprintf(&sb, "- `%s` %s (%s, %s)\n", sha, e.Subject, e.AuthorName, e.AuthoredAt.Format("2006-01-02"))
		}
		return conversations.ToolResult{
			Content: strings.TrimSpace(sb.String()),
			Data:    conversations.FormatJSON(map[string]any{"entries": entries}),
		}, nil

	default:
		return conversations.ToolResult{IsError: true, Content: fmt.Sprintf("unknown git tool %q", inv.ToolName)}, nil
	}
}

func (p *GitProvider) verifyRepoInSpace(ctx context.Context, svc *gitkb.Service, repoID, spaceID string) (*gitkb.Repository, error) {
	repoID = strings.TrimSpace(repoID)
	if repoID == "" {
		return nil, fmt.Errorf("repo_id is required")
	}
	repo, err := svc.GetRepository(ctx, repoID)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(spaceID) != "" && repo.SpaceID != spaceID {
		return nil, fmt.Errorf("repository %q does not belong to current space", repoID)
	}
	return repo, nil
}
