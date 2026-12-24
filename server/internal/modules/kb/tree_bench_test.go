package kb

import (
	"fmt"
	"testing"
	"time"
)

func buildBenchPaths(n int) []string {
	paths := make([]string, n)
	for i := 0; i < n; i++ {
		switch i % 4 {
		case 0:
			paths[i] = fmt.Sprintf("org/dept-%02d/project-%03d/q4/reports/summary-%04d.md", i%10, i%50, i)
		case 1:
			paths[i] = fmt.Sprintf("  docs/specs/v2/module-%03d/design/  ", i%100)
		case 2:
			paths[i] = fmt.Sprintf(`finance\2026\ledger\region-%02d\entry-%04d.csv`, i%12, i)
		default:
			paths[i] = fmt.Sprintf("knowledge/zh/第%d章/附件_%04d.pdf", i%20+1, i)
		}
	}
	return paths
}

func buildBenchTreeEntries(n int) []TreeEntry {
	now := time.Now().UTC()
	entries := make([]TreeEntry, n)
	for i := 0; i < n; i++ {
		isDir := i%5 == 0
		prefix := "File"
		if i%2 == 0 {
			prefix = "file"
		}
		if isDir {
			prefix = "Folder"
			if i%3 == 0 {
				prefix = "folder"
			}
		}
		name := fmt.Sprintf("%s_%04d_Report.md", prefix, (i*37)%n)
		entries[i] = TreeEntry{
			ID:        fmt.Sprintf("id-%04d", i),
			Name:      name,
			RelPath:   "docs/" + name,
			Kind:      "file",
			IsDir:     isDir,
			UpdatedAt: now,
		}
	}
	return entries
}

func BenchmarkVFSPathNormalize_Batch1000(b *testing.B) {
	paths := buildBenchPaths(1000)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		for _, p := range paths {
			norm, err := normalizeParentPath(p)
			if err != nil {
				b.Fatal(err)
			}
			_ = ancestorPaths(norm)
			_ = escapeLikePrefix(norm)
		}
	}
}

func BenchmarkBuildTree_Sort2000Entries(b *testing.B) {
	base := buildBenchTreeEntries(2000)
	work := make([]TreeEntry, len(base))
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		copy(work, base)
		sortTreeEntries(work)
	}
}

func BenchmarkBuildTree_ParentChainAndSort(b *testing.B) {
	rawPaths := buildBenchPaths(1000)
	now := time.Now().UTC()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		byParent := make(map[string]map[string]TreeEntry, 128)
		for idx, raw := range rawPaths {
			norm, err := normalizeParentPath(raw)
			if err != nil {
				b.Fatal(err)
			}
			for _, anc := range ancestorPaths(norm) {
				p := parentOfRelPath(anc)
				m := byParent[p]
				if m == nil {
					m = make(map[string]TreeEntry)
					byParent[p] = m
				}
				if _, ok := m[anc]; !ok {
					m[anc] = TreeEntry{Name: anc, RelPath: anc, ParentPath: p, Kind: "folder", IsDir: true, UpdatedAt: now}
				}
			}
			p := parentOfRelPath(norm)
			m := byParent[p]
			if m == nil {
				m = make(map[string]TreeEntry)
				byParent[p] = m
			}
			m[norm] = TreeEntry{ID: fmt.Sprintf("f-%d", idx), Name: norm, RelPath: norm, ParentPath: p, Kind: "file", UpdatedAt: now}
		}
		for _, dirMap := range byParent {
			out := make([]TreeEntry, 0, len(dirMap))
			for _, e := range dirMap {
				out = append(out, e)
			}
			sortTreeEntries(out)
		}
	}
}
