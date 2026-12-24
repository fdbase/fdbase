package projects

import (
	"fmt"
	"strings"
	"testing"
)

func buildBenchContextSections(itemsPerSection int) []ContextSection {
	longContent := strings.Repeat("Architecture decision record: preserve deterministic PackHash and UTF-8 CJK boundaries. 核心架构原则确保高吞吐与低延迟。 ", 25)
	authorities := []string{AuthorityHuman, AuthorityAgent, AuthorityInferred}
	freshnesses := []string{FreshnessFresh, FreshnessUnknown, FreshnessStale}

	sections := make([]ContextSection, len(OrderedContextSections))
	for si, key := range OrderedContextSections {
		items := make([]ContextItem, itemsPerSection)
		for ii := 0; ii < itemsPerSection; ii++ {
			it := ContextItem{
				ID:        fmt.Sprintf("item-%d-%04d", si, ii),
				Kind:      key,
				Title:     fmt.Sprintf("Section %s Entry %04d", key, ii),
				Content:   fmt.Sprintf("[%d:%d] %s", si, ii, longContent),
				Citation:  fmt.Sprintf("fdb://bench/vfs/file/doc-%d-%04d.md", si, ii),
				Authority: authorities[(si+ii)%len(authorities)],
				Freshness: freshnesses[(si*2+ii)%len(freshnesses)],
				Pinned:    ii%7 == 0,
			}
			it.Tokens = estimateItemTokens(it)
			items[ii] = it
		}
		sections[si] = ContextSection{
			Key:             key,
			Title:           sectionTitles[key],
			Weight:          1.0 / float64(len(OrderedContextSections)),
			AllocatedTokens: 600,
			Items:           items,
		}
	}
	return sections
}

func cloneBenchSections(src []ContextSection) []ContextSection {
	dst := make([]ContextSection, len(src))
	for i := range src {
		dst[i] = src[i]
		dst[i].Items = make([]ContextItem, len(src[i].Items))
		copy(dst[i].Items, src[i].Items)
	}
	return dst
}

func BenchmarkContextPack_TruncateToTokens(b *testing.B) {
	largeText := strings.Repeat("The Context Pack IR guarantees deterministic truncation along UTF-8 rune boundaries without splitting multi-byte CJK characters. 上下文包预算截断算法必须兼顾性能与准确性。 ", 120)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		_ = TruncateToTokens(largeText, 24)
		_ = TruncateToTokens(largeText, 128)
		_ = TruncateToTokens(largeText, 512)
	}
}

func BenchmarkContextPack_EnforceBudget_Overflow(b *testing.B) {
	base := buildBenchContextSections(45) // 315 items total, ~200k tokens -> tight 4,000 budget
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		b.StopTimer()
		work := cloneBenchSections(base)
		b.StartTimer()
		enforceBudget(work, 4000, 200)
	}
}

func BenchmarkContextPack_SortAndScore500(b *testing.B) {
	secs := buildBenchContextSections(80)
	base := make([]ContextItem, 0, 560)
	for _, s := range secs {
		base = append(base, s.Items...)
	}
	work := make([]ContextItem, len(base))
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		copy(work, base)
		sortContextItemsDeterministic(work)
	}
}
