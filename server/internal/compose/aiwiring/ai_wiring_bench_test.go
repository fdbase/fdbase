package aiwiring

import (
	"fmt"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	"github.com/realchendahuang/fdbase/server/internal/modules/projects"
)

var (
	benchToolsSink  []conversations.ToolDef
	benchSlugsSink  []string
	benchSkillsSink []conversations.SkillPrompt
	benchPackMDSink string
)

func BenchmarkFilterRoomTools(b *testing.B) {
	defs := []conversations.ToolDef{
		{Name: "kb_search"},
		{Name: "kb_read_file"},
		{Name: "kb_list_files"},
		{Name: "table_query"},
		{Name: "table_upsert_record"},
		{Name: "table_list"},
		{Name: "conversation_history"},
		{Name: "approval_create"},
		{Name: "approval_list"},
		{Name: "resource_resolve"},
		{Name: "git_read_file"},
		{Name: "git_search"},
		{Name: "meeting_list"},
		{Name: "meeting_summary"},
		{Name: "project_context_pack"},
		{Name: "project_memory_write"},
		{Name: "collab_read_doc"},
		{Name: "workflow_trigger"},
		{Name: "workflow_list"},
		{Name: "mcp_slack_post"},
		{Name: "mcp_github_issue"},
		{Name: "mcp_jira_search"},
		{Name: "mcp_notion_query"},
		{Name: "mcp_linear_issue"},
	}

	b.Run("NilPolicy", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			benchToolsSink = filterRoomTools(defs, nil)
		}
	})

	policy := &conversations.AgentPolicy{
		AllowedTools: []string{
			"kb_search", "kb_read_file", "table_query", "meeting_summary",
			"project_context_pack", "workflow_trigger", "mcp_github_issue",
		},
		DeniedTools: []string{"mcp_github_issue", "approval_create"},
	}
	b.Run("WithPolicy", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			benchToolsSink = filterRoomTools(defs, policy)
		}
	})
}

func BenchmarkExtractMentionSlugs(b *testing.B) {
	msg := `主持人拆解本轮议题：
1. 请 @architect-lead 评估 Layer 3 插件隔离边界与 schema 迁移成本；
2. 请 @Security_Reviewer 和 @perf-engineer 复核并发锁与热路径分配；
3. 请 @architect-lead 补充与 @product_pm 的交付排期对齐，并同步 @qa-bot 跑回归；
注意普通文本和孤立 @ 符号以及中文语境下的@data_analyst分析。`

	b.Run("WithMentions", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			benchSlugsSink = extractMentionSlugs(msg)
		}
	})

	plain := "这是一段不包含任何智能体提及的普通中文和 English 会议纪要文本，用于测试无提及快路径。"
	b.Run("NoMentions", func(b *testing.B) {
		b.ReportAllocs()
		b.ResetTimer()
		for i := 0; i < b.N; i++ {
			benchSlugsSink = extractMentionSlugs(plain)
		}
	})
}

func BenchmarkResolveProgressiveSkills(b *testing.B) {
	skills := make([]devstudio.Skill, 0, 40)
	for i := 0; i < 40; i++ {
		skills = append(skills, devstudio.Skill{
			Slug:        fmt.Sprintf("skill-domain-%02d", i),
			Name:        fmt.Sprintf("Domain Skill %02d", i),
			Description: fmt.Sprintf("Handles workflow domain %02d operations", i),
			ContentMD: fmt.Sprintf(
				"---\nname: Domain Skill %02d\ndescription: Handles workflow domain %02d\ntriggers:\n  - trigger_alpha_%02d\n  - trigger_beta_%02d\n  - 业务场景%02d\nallowed_tools:\n  - kb_search\n  - table_query\n---\nFollow strict domain %02d checklists and cite every source.",
				i, i, i, i, i, i,
			),
		})
	}
	policy := &conversations.AgentPolicy{
		SkillSlugs: []string{"skill-domain-02", "skill-domain-17"},
	}
	prompt := "请帮我执行 /skill-domain-10 并结合 业务场景25 输出本周季度复盘报告与行动项。"

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		benchSkillsSink = resolveProgressiveSkills(skills, prompt, policy)
	}
}

func BenchmarkRenderContextPackMarkdown(b *testing.B) {
	sections := make([]projects.ContextSection, 0, 4)
	for s := 0; s < 4; s++ {
		items := make([]projects.ContextItem, 0, 8)
		for j := 0; j < 8; j++ {
			freshness := projects.FreshnessFresh
			if j%3 == 0 {
				freshness = "stale"
			}
			items = append(items, projects.ContextItem{
				ID:        fmt.Sprintf("item-%d-%d", s, j),
				Title:     fmt.Sprintf("Section %d Evidence #%d", s+1, j+1),
				Content:   "  这是一段包含   多余空格、\n换行符\t以及中英文混合内容的工作区上下文条目，用于测试 Context Pack Markdown 渲染与 Rune 截断在高频调用下的吞吐量与内存分配表现。Repeated context details for realistic payload length and whitespace normalization verification across multiple clauses.  ",
				Citation:  fmt.Sprintf("fdb://org-all/vfs/file/docs/section-%d/item-%d.md", s+1, j+1),
				Freshness: freshness,
			})
		}
		sections = append(sections, projects.ContextSection{
			Key:   fmt.Sprintf("sec_%d", s+1),
			Title: fmt.Sprintf("知识切片分栏 %d", s+1),
			Items: items,
		})
	}
	pack := &projects.ContextPack{
		L1Invariants: []string{
			"All Layer 3 plugins must isolate storage in app_<slug> schemas.",
			"Zero cross-brick SQL joins; use Layer 2 SPI bridges only.",
			"Preserve RFC 7396 three-layer overlay immutability.",
		},
		Sections: sections,
	}

	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		benchPackMDSink = RenderContextPackMarkdown(pack)
	}
}
