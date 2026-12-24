package main

import (
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func checkFitoutToneIRFiles(bundleDir string, mV2 *extsdk.ManifestV2, mV1 *extsdk.Manifest) CheckResult {
	start := time.Now()
	res := CheckResult{
		ID:       "fitout.tone_ir",
		Category: "ui",
		Name:     "L1 Tone IR Declarative Schema & XSS Safety",
		Required: true,
	}

	absRoot, evalRoot, err := resolveBundleRoot(bundleDir)
	if err != nil {
		res.Status = StatusFail
		res.Detail = fmt.Sprintf("resolve bundle dir: %v", err)
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	candidates := make(map[string]bool)
	defaultFile := filepath.Join(absRoot, "tone-blocks.json")
	if fi, sErr := os.Lstat(defaultFile); sErr == nil && !fi.IsDir() {
		candidates[defaultFile] = true
	}

	// Scan all blocks/*.json (and nested blocks/**/*.json) files inside the bundle!
	blocksDir := filepath.Join(absRoot, "blocks")
	if fi, sErr := os.Stat(blocksDir); sErr == nil && fi.IsDir() {
		_ = filepath.WalkDir(blocksDir, func(path string, d fs.DirEntry, wErr error) error {
			if wErr != nil || d == nil || d.IsDir() {
				return nil
			}
			if hasJSONSuffixFold(d.Name()) {
				candidates[filepath.Clean(path)] = true
			}
			return nil
		})
	}

	if mV1 != nil && mV1.Contributes.UI != nil {
		for _, blk := range mV1.Contributes.UI.Blocks {
			if blk.Kind == "tone_blocks_ir" && strings.TrimSpace(blk.Entry) != "" {
				if isSafeFitoutEntryURL(blk.Entry) && !strings.HasPrefix(blk.Entry, "/") {
					candidates[filepath.Clean(filepath.Join(absRoot, blk.Entry))] = true
				}
			}
		}
	}

	// Also inspect ManifestV2.UISlots relative .json entries and inline Tone IR props!
	var findings []fitoutFinding
	inlineDocs := 0
	totalBlocks := 0
	if mV2 != nil {
		for i, sl := range mV2.UISlots {
			entry := strings.TrimSpace(sl.Entry)
			if entry != "" && !strings.HasPrefix(entry, "/") && hasJSONSuffixFold(entry) && isSafeFitoutEntryURL(entry) {
				candidates[filepath.Clean(filepath.Join(absRoot, entry))] = true
			}
			if hasInlineToneIR(sl.Props) {
				inlineDocs++
				n, vErr := extsdk.ValidateToneIRProps(sl.Props)
				if vErr != nil {
					findings = append(findings, fitoutFinding{
						RuleID: "TONEIR-INLINE-001",
						File:   fmt.Sprintf("uiSlots[%d](%s)", i, sl.ID),
						Detail: vErr.Error(),
					})
				} else {
					totalBlocks += n
				}
			}
		}
	}

	paths := make([]string, 0, len(candidates))
	for p := range candidates {
		paths = append(paths, p)
	}
	sort.Strings(paths)

	if len(paths) == 0 && inlineDocs == 0 && len(findings) == 0 {
		res.Status = StatusPass
		res.Detail = "no L1 Tone IR JSON documents bundled"
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	for _, p := range paths {
		rel, _ := filepath.Rel(absRoot, p)
		rel = filepath.ToSlash(rel)
		linfo, lErr := os.Lstat(p)
		if lErr != nil {
			findings = append(findings, fitoutFinding{
				RuleID: "TONEIR-IO-001",
				File:   rel,
				Detail: fmt.Sprintf("read Tone IR: %v", lErr),
			})
			continue
		}
		raw, isDir, oversized, escaped, readErr := readBoundedBundleFile(evalRoot, p, linfo.Mode()&os.ModeSymlink != 0, maxFitoutScanFileBytes)
		if escaped {
			findings = append(findings, fitoutFinding{
				RuleID: "TONEIR-SYMLINK-001",
				File:   rel,
				Detail: "Tone IR symlink escapes bundle root or is broken",
			})
			continue
		}
		if isDir {
			findings = append(findings, fitoutFinding{
				RuleID: "TONEIR-IO-001",
				File:   rel,
				Detail: "Tone IR target is a directory",
			})
			continue
		}
		if oversized {
			findings = append(findings, fitoutFinding{
				RuleID: "TONEIR-SIZE-001",
				File:   rel,
				Detail: fmt.Sprintf("Tone IR file exceeds max scan size (%d bytes)", maxFitoutScanFileBytes),
			})
			continue
		}
		if readErr != nil {
			findings = append(findings, fitoutFinding{
				RuleID: "TONEIR-IO-001",
				File:   rel,
				Detail: fmt.Sprintf("read Tone IR: %v", readErr),
			})
			continue
		}
		n, vErr := validateToneIRBytes(raw)
		if vErr != nil {
			findings = append(findings, fitoutFinding{
				RuleID: "TONEIR-SCHEMA-001",
				File:   rel,
				Detail: vErr.Error(),
			})
			continue
		}
		totalBlocks += n
	}

	if len(findings) > 0 {
		res.Status = StatusFail
		res.Detail = formatFitoutFindings("L1 Tone IR violation(s)", findings)
		res.DurationMS = time.Since(start).Milliseconds()
		return res
	}

	res.Status = StatusPass
	res.Detail = fmt.Sprintf("%d L1 Tone IR document(s) (%d widget node(s)) validated against canonical 14 blocks, fld_* keys, and zero-XSS rules",
		len(paths)+inlineDocs, totalBlocks)
	res.DurationMS = time.Since(start).Milliseconds()
	return res
}

func hasInlineToneIR(props map[string]any) bool {
	if props == nil {
		return false
	}
	if _, ok := props["tone_ir"]; ok {
		return true
	}
	if _, ok := props["root"]; ok {
		return true
	}
	if _, ok := props["blocks"]; ok {
		return true
	}
	return false
}

// validateToneIRBytes delegates to extsdk.ValidateToneIRDocument (canonical SSOT).
func validateToneIRBytes(raw []byte) (int, error) {
	return extsdk.ValidateToneIRDocument(raw)
}

func hasJSONSuffixFold(s string) bool {
	return len(s) >= 5 && strings.EqualFold(s[len(s)-5:], ".json")
}
