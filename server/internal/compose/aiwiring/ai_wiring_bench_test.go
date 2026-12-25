package aiwiring

import (
	"fmt"
	"testing"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
)

var (
	benchSkillsSink []contracts.SkillPrompt
	benchPackMDSink string
)

func BenchmarkResolveProgressiveSkills(b *testing.B) {
	skills := make([]contracts.SkillEntry, 0, 40)
	for i := 0; i < 40; i++ {
		skills = append(skills, contracts.SkillEntry{
			Slug:        fmt.Sprintf("skill-domain-%02d", i),
			Name:        fmt.Sprintf("Domain Skill %02d", i),
			Description: fmt.Sprintf("Handles workflow domain %02d operations", i),
			ContentMD: fmt.Sprintf(
				"---\nname: Domain Skill %02d\ndescription: Handles workflow domain %02d\ntriggers:\n  - trigger_alpha_%02d\n  - trigger_beta_%02d\n  - 业务场景%02d\nallowed_tools:\n  - kb_search\n  - table_query\n---\nFollow strict domain %02d checklists and cite every source.",
				i, i, i, i, i, i,
			),
		})
	}
	policy := &contracts.AgentPolicy{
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
	sections := make([]contracts.ContextPackSection, 0, 4)
	for s := 0; s < 4; s++ {
		items := make([]contracts.ContextEvidenceItem, 0, 8)
		for j := 0; j < 8; j++ {
			freshness := "fresh"
			if j%3 == 0 {
				freshness = "stale"
			}
			items = append(items, contracts.ContextEvidenceItem{
				ID:        fmt.Sprintf("item-%d-%d", s, j),
				Title:     fmt.Sprintf("Section %d Evidence #%d", s+1, j+1),
				Content:   "  这是一段包含   多余空格、\n换行符\t以及中英文混合内容的工作区上下文条目，用于测试 Context Pack Markdown 渲染与 Rune 截断在高频调用下的吞吐量与内存分配表现。Repeated context details for realistic payload length and whitespace normalization verification across multiple clauses.  ",
				Citation:  fmt.Sprintf("fdb://org-all/vfs/file/docs/section-%d/item-%d.md", s+1, j+1),
				Freshness: freshness,
			})
		}
		sections = append(sections, contracts.ContextPackSection{
			Key:   fmt.Sprintf("sec_%d", s+1),
			Title: fmt.Sprintf("知识切片分栏 %d", s+1),
			Items: items,
		})
	}
	pack := &contracts.ContextPackDocument{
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
