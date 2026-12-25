package main

import (
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func checkFitoutSkillFiles(bundleDir string, declaredScopes map[string]bool) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "fitout.skill_safety",
		Category: "security",
		Name:     "SKILL.md Frontmatter & Safety Scan",
		Required: true,
	}

	absRoot, evalRoot, err := resolveBundleRoot(bundleDir)
	if err != nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("resolve bundle dir: %v", err)
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	type skillCandidate struct {
		path      string
		isSymlink bool
	}
	candidateMap := make(map[string]skillCandidate)

	// Walk ENTIRE bundle (never skipping .git or node_modules) for SKILL.md files.
	_ = filepath.WalkDir(absRoot, func(path string, d fs.DirEntry, wErr error) error {
		if wErr != nil || d == nil || d.IsDir() {
			return nil
		}
		if strings.EqualFold(d.Name(), "SKILL.md") {
			candidateMap[filepath.Clean(path)] = skillCandidate{
				path:      path,
				isSymlink: d.Type()&os.ModeSymlink != 0,
			}
		}
		return nil
	})

	var findings []fitoutFinding

	skillPaths := make([]string, 0, len(candidateMap))
	for p := range candidateMap {
		skillPaths = append(skillPaths, p)
	}
	sort.Strings(skillPaths)

	if len(skillPaths) == 0 && len(findings) == 0 {
		res.Status = StatusPass
		res.Detail = "no SKILL.md files bundled"
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	for _, p := range skillPaths {
		cand := candidateMap[p]
		rel, _ := filepath.Rel(absRoot, p)
		rel = filepath.ToSlash(rel)

		raw, isDir, oversized, escaped, readErr := readBoundedBundleFile(evalRoot, cand.path, cand.isSymlink, maxFitoutScanFileBytes)
		if escaped {
			findings = append(findings, fitoutFinding{
				RuleID: "SKILL-SYMLINK-001",
				File:   rel,
				Detail: "SKILL.md symlink escapes bundle root or is broken",
			})
			continue
		}
		if isDir {
			findings = append(findings, fitoutFinding{
				RuleID: "SKILL-IO-001",
				File:   rel,
				Detail: "SKILL.md target is a directory",
			})
			continue
		}
		if oversized {
			findings = append(findings, fitoutFinding{
				RuleID: "SKILL-SIZE-001",
				File:   rel,
				Detail: fmt.Sprintf("SKILL.md exceeds max scan size (%d bytes)", maxFitoutScanFileBytes),
			})
			continue
		}
		if readErr != nil {
			findings = append(findings, fitoutFinding{
				RuleID: "SKILL-IO-001",
				File:   rel,
				Detail: fmt.Sprintf("read error: %v", readErr),
			})
			continue
		}
		findings = append(findings, scanFitoutSkillMarkdown(rel, string(raw), declaredScopes)...)
	}

	if len(findings) > 0 {
		res.Status = StatusFail
		res.Detail = formatFitoutFindings("SKILL.md security violation(s)", findings)
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	res.Status = StatusPass
	res.Detail = fmt.Sprintf("%d SKILL.md document(s) passed frontmatter, permission, shell-escape, and prompt-injection scans", len(skillPaths))
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

// scanFitoutSkillMarkdown delegates to the single canonical extsdk SKILL.md scanner with
// bundle frontmatter envelope enforcement enabled (zero drift vs server ext/manifest).
func scanFitoutSkillMarkdown(relFile, content string, declaredScopes map[string]bool) []fitoutFinding {
	report := extsdk.ScanSkillMarkdownWithOptions(content, extsdk.SkillScanOptions{
		CheckFrontmatterEnvelopes: true,
		DeclaredScopes:            declaredScopes,
	})
	if report.Safe {
		return nil
	}
	out := make([]fitoutFinding, len(report.Findings))
	for i, f := range report.Findings {
		out[i] = fitoutFinding{
			RuleID: f.RuleID,
			File:   relFile,
			Line:   f.Line,
			Detail: f.Description,
		}
	}
	return out
}
